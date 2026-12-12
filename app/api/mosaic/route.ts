import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import { uploadBufferToStorage } from "@/lib/upload-to-storage";
import { MODEL_IDS, buildCostSettings } from "@/lib/generation-cost";
import { creditsForGeneration } from "@/lib/pricing";
import { detectMosaicRegions, parseMosaicTargets, type DetectedBox } from "@/lib/mosaic-detect";
import { costColumnsFromSettings, insertGenerationHistory } from "@/lib/generation-history-insert";

export const runtime = "nodejs";
// 高精度モード: AI 検出（最大 50 秒）+ 合成 + アップロード
export const maxDuration = 60;

const HISTORY_PREFIX = "LUMIVEIL_HISTORY::";

function createBearerSupabaseClient(token: string) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { global: { headers: { Authorization: `Bearer ${token}` } } }
  );
}

function createAdminSupabaseClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

async function getAuthenticatedContext(req: NextRequest): Promise<{ user: User | null; client: SupabaseClient }> {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (token) {
    const tokenSupabase = createBearerSupabaseClient(token);
    const { data: { user } } = await tokenSupabase.auth.getUser(token);
    if (user) return { user, client: tokenSupabase };
  }
  const cookieSupabase = await createServerSupabaseClient();
  const { data: { user } } = await cookieSupabase.auth.getUser();
  return { user, client: cookieSupabase };
}

async function getShopRecord(client: SupabaseClient, userId: string) {
  const { data, error } = await client
    .from("shops")
    .select("id, credits, allowed_tabs, last_login_ip")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function decrementCredits(client: SupabaseClient, shopId: string, currentCredits: number, amount = 1) {
  if (amount <= 0) return currentCredits;
  const nextCredits = Math.max(0, currentCredits - amount);
  const { error } = await client.from("shops").update({ credits: nextCredits }).eq("id", shopId);
  if (error) throw new Error(error.message);
  return nextCredits;
}

type MosaicPrecision = "standard" | "precise";

function parsePrecision(raw: FormDataEntryValue | null): MosaicPrecision | null {
  const value = String(raw ?? "").trim();
  if (!value || value === "standard") return "standard";
  if (value === "precise") return "precise";
  return null;
}

async function saveMosaicHistory(
  adminClient: SupabaseClient,
  shopId: string,
  url: string,
  options: { precision: MosaicPrecision; creditsUsed: number; detected?: DetectedBox[] }
) {
  const modelId = options.precision === "precise" ? MODEL_IDS.mosaicAiDetect : MODEL_IDS.mosaicLocal;
  const settings = buildCostSettings("image", { model_id: modelId }, {
    mosaic_precision: options.precision,
    ...(options.detected ? { mosaic_detected: options.detected.map(box => box.target) } : {}),
  });
  const { error } = await insertGenerationHistory(adminClient, {
    shop_id: shopId,
    avatar_id: null,
    prompt: `${HISTORY_PREFIX}${JSON.stringify({ kind: "image", prompt: options.precision === "precise" ? "モザイク加工（AI高精度）" : "モザイク加工", url })}`,
    image_urls: [url],
    settings,
    credits_used: options.creditsUsed,
  }, costColumnsFromSettings(settings));
  if (error) {
    console.error("mosaic history insert failed", error.message);
  }
}

type Scope = "face" | "eyes_only" | "mouth_only" | "bust_up";
type Style = "blur" | "lens" | "mosaic" | "simple_mosaic";
type MaskShape = "face" | "capsule" | "oval";

type Region = {
  left: number;
  top: number;
  width: number;
  height: number;
  ellipseRx: number;
  ellipseRy: number;
  blurMask: number;
  maskShape: MaskShape;
};

type FacePoint = {
  x: number;
  y: number;
};

function clampRegion(
  left: number,
  top: number,
  width: number,
  height: number,
  imageWidth: number,
  imageHeight: number
) {
  const safeLeft = Math.max(0, Math.min(Math.floor(left), imageWidth - 1));
  const safeTop = Math.max(0, Math.min(Math.floor(top), imageHeight - 1));
  const safeWidth = Math.max(1, Math.min(Math.floor(width), imageWidth - safeLeft));
  const safeHeight = Math.max(1, Math.min(Math.floor(height), imageHeight - safeTop));

  return {
    left: safeLeft,
    top: safeTop,
    width: safeWidth,
    height: safeHeight,
  };
}

function expandRegion(
  region: Pick<Region, "left" | "top" | "width" | "height">,
  imageWidth: number,
  imageHeight: number,
  ratioX: number,
  ratioY: number
) {
  const padX = region.width * ratioX;
  const padY = region.height * ratioY;

  return clampRegion(
    region.left - padX,
    region.top - padY,
    region.width + padX * 2,
    region.height + padY * 2,
    imageWidth,
    imageHeight
  );
}

function isMouthScope(scope: Scope) {
  return scope === "mouth_only" || scope === "bust_up";
}

function tunePartialRegion(region: Region, scope: Scope, imageWidth: number, imageHeight: number): Region {
  if (scope === "face") {
    return region;
  }

  const mouthScope = isMouthScope(scope);
  const expanded = expandRegion(
    region,
    imageWidth,
    imageHeight,
    scope === "eyes_only" ? 0.22 : 0.2,
    scope === "eyes_only" ? 0.45 : 0.42
  );

  return {
    ...region,
    ...expanded,
    ellipseRx: scope === "eyes_only" ? 0.42 : 0.44,
    ellipseRy: scope === "eyes_only" ? 0.42 : 0.38,
    blurMask: mouthScope ? 5 : 8,
    maskShape: "capsule",
  };
}

function regionForScope(scope: Scope, width: number, height: number): Region {
  if (scope === "eyes_only") {
    return {
      left: Math.floor(width * 0.2),
      top: Math.floor(height * 0.22),
      width: Math.max(1, Math.floor(width * 0.6)),
      height: Math.max(1, Math.floor(height * 0.22)),
      ellipseRx: 0.34,
      ellipseRy: 0.3,
      blurMask: 18,
      maskShape: "capsule",
    };
  }

  if (isMouthScope(scope)) {
    return {
      left: Math.floor(width * 0.14),
      top: Math.floor(height * 0.08),
      width: Math.max(1, Math.floor(width * 0.72)),
      height: Math.max(1, Math.floor(height * 0.68)),
      ellipseRx: 0.32,
      ellipseRy: 0.4,
      blurMask: 26,
      maskShape: "capsule",
    };
  }

  return {
    left: Math.floor(width * 0.2),
    top: Math.floor(height * 0.12),
    width: Math.max(1, Math.floor(width * 0.6)),
    height: Math.max(1, Math.floor(height * 0.62)),
    ellipseRx: 0.38,
    ellipseRy: 0.48,
    blurMask: 3,
    maskShape: "oval",
  };
}

function regionForFaceBox(
  scope: Scope,
  imageWidth: number,
  imageHeight: number,
  x: number,
  y: number,
  width: number,
  height: number
): Region {
  const padX = width * 0.08;
  const padY = height * 0.1;
  const faceX = x - padX;
  const faceY = y - padY;
  const faceWidth = width + padX * 2;
  const faceHeight = height + padY * 1.5;

  if (scope === "eyes_only") {
    return {
      ...clampRegion(
        faceX + faceWidth * 0.14,
        faceY + faceHeight * 0.2,
        faceWidth * 0.72,
        faceHeight * 0.2,
        imageWidth,
        imageHeight
      ),
      ellipseRx: 0.28,
      ellipseRy: 0.3,
      blurMask: 28,
      maskShape: "capsule",
    };
  }

  if (isMouthScope(scope)) {
    return {
      ...clampRegion(
        faceX + faceWidth * 0.22,
        faceY + faceHeight * 0.62,
        faceWidth * 0.56,
        faceHeight * 0.16,
        imageWidth,
        imageHeight
      ),
      ellipseRx: 0.28,
      ellipseRy: 0.3,
      blurMask: 26,
      maskShape: "capsule",
    };
  }

  return {
    ...clampRegion(faceX, faceY, faceWidth, faceHeight, imageWidth, imageHeight),
    ellipseRx: 0.38,
    ellipseRy: 0.48,
    blurMask: 3,
    maskShape: "oval",
  };
}

function parseStrength(rawStrength: string) {
  const strengthMap: Record<string, number> = {
    "1": 1,
    "2": 2,
    "3": 3,
    "4": 4,
    "5": 5,
    弱: 1,
    中: 3,
    強: 4,
    最強: 5,
  };

  const parsedStrength = strengthMap[rawStrength] ?? Number(rawStrength);
  return Number.isFinite(parsedStrength)
    ? Math.max(1, Math.min(5, parsedStrength))
    : 3;
}

function partialStrengthProfile(strength: number, scope: Scope) {
  const index = Math.max(0, Math.min(4, strength - 1));

  if (isMouthScope(scope)) {
    return {
      simpleRatio: [0.08, 0.18, 0.42, 0.78, 1.15][index],
      simplePreBlur: [2, 7, 20, 44, 72][index],
      simpleSaturation: [0.9, 0.72, 0.5, 0.34, 0.22][index],
      mosaicBlock: [8, 22, 58, 118, 184][index],
      blurSigma: [3, 9, 28, 58, 92][index],
      lensSigma: [4, 12, 36, 74, 112][index],
    };
  }

  return {
    simpleRatio: [0.14, 0.24, 0.38, 0.56, 0.78][index],
    simplePreBlur: [5, 10, 18, 28, 42][index],
    simpleSaturation: [0.82, 0.68, 0.52, 0.4, 0.28][index],
    mosaicBlock: [16, 28, 44, 68, 104][index],
    blurSigma: [6, 12, 22, 34, 52][index],
    lensSigma: [8, 16, 28, 44, 64][index],
  };
}

function parseStyle(formData: FormData): Style {
  const style = String(formData.get("style") ?? "").trim();
  const mode = String(formData.get("mode") ?? "").trim();
  const raw = style || mode;

  if (raw === "blur" || raw === "ブラー") {
    return "blur";
  }

  if (raw === "lens" || raw === "gaussian" || raw === "ガウス") {
    return "lens";
  }

  if (raw === "simple" || raw === "simple_mosaic" || raw === "自動モザイク") {
    return "simple_mosaic";
  }

  return "mosaic";
}

function parseFacePolygon(raw: FormDataEntryValue | null, imageWidth: number, imageHeight: number): FacePoint[] | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }

    const points = parsed
      .map(point => {
        if (!point || typeof point !== "object") {
          return null;
        }

        const maybePoint = point as Partial<FacePoint>;
        const x = Number(maybePoint.x);
        const y = Number(maybePoint.y);

        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          return null;
        }

        return {
          x: Math.max(0, Math.min(imageWidth, x)),
          y: Math.max(0, Math.min(imageHeight, y)),
        };
      })
      .filter((point): point is FacePoint => Boolean(point));

    return points.length >= 8 ? points : null;
  } catch {
    return null;
  }
}

function polygonToSvgPoints(points: FacePoint[], width: number, height: number, scaleX = 1.04, scaleY = 1.06) {
  const center = points.reduce(
    (acc, point) => ({ x: acc.x + point.x / points.length, y: acc.y + point.y / points.length }),
    { x: 0, y: 0 }
  );

  return points
    .map(point => {
      const expandedX = center.x + (point.x - center.x) * scaleX;
      const expandedY = center.y + (point.y - center.y) * scaleY;

      return {
        x: Math.max(0, Math.min(width, expandedX)),
        y: Math.max(0, Math.min(height, expandedY)),
      };
    })
    .map(point => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
    .join(" ");
}

function buildFacePath(region: Pick<Region, "left" | "top" | "width" | "height">) {
  const { left, top, width, height } = region;

  return [
    `M ${left + width * 0.5} ${top + height * 0.03}`,
    `C ${left + width * 0.26} ${top + height * 0.03}, ${left + width * 0.1} ${top + height * 0.18}, ${left + width * 0.08} ${top + height * 0.42}`,
    `C ${left + width * 0.06} ${top + height * 0.66}, ${left + width * 0.18} ${top + height * 0.86}, ${left + width * 0.5} ${top + height * 0.98}`,
    `C ${left + width * 0.82} ${top + height * 0.86}, ${left + width * 0.94} ${top + height * 0.66}, ${left + width * 0.92} ${top + height * 0.42}`,
    `C ${left + width * 0.9} ${top + height * 0.18}, ${left + width * 0.74} ${top + height * 0.03}, ${left + width * 0.5} ${top + height * 0.03} Z`,
  ].join(" ");
}

async function buildFullImageMask(
  imageWidth: number,
  imageHeight: number,
  region: Region,
  polygon?: FacePoint[] | null
) {
  const filterPad = region.blurMask * 3;
  const capsuleX = region.left + region.width * 0.12;
  const capsuleY = region.top + region.height * 0.18;
  const capsuleWidth = region.width * 0.76;
  const capsuleHeight = region.height * 0.64;
  const capsuleRadius = Math.min(capsuleWidth, capsuleHeight) * 0.42;

  let shapeMarkup = `<ellipse cx="${region.left + region.width / 2}" cy="${region.top + region.height / 2}" rx="${region.width * region.ellipseRx}" ry="${region.height * region.ellipseRy}" fill="white" filter="url(#soft)" />`;

  if (polygon?.length) {
    const scaleX = region.maskShape === "capsule" ? 1.45 : 1.04;
    const scaleY = region.maskShape === "capsule" ? 1.9 : 1.06;
    shapeMarkup = `<polygon points="${polygonToSvgPoints(polygon, imageWidth, imageHeight, scaleX, scaleY)}" fill="white" filter="url(#soft)" />`;
  } else if (region.maskShape === "face") {
    shapeMarkup = `<path d="${buildFacePath(region)}" fill="white" filter="url(#soft)" />`;
  } else if (region.maskShape === "capsule") {
    shapeMarkup = `<rect x="${capsuleX}" y="${capsuleY}" width="${capsuleWidth}" height="${capsuleHeight}" rx="${capsuleRadius}" ry="${capsuleRadius}" fill="white" filter="url(#soft)" />`;
  }

  const maskSvg = Buffer.from(`
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="${imageWidth}"
      height="${imageHeight}"
      viewBox="0 0 ${imageWidth} ${imageHeight}"
    >
      <rect width="100%" height="100%" fill="black" fill-opacity="0" />
      <defs>
        <filter
          id="soft"
          x="${-filterPad}"
          y="${-filterPad}"
          width="${imageWidth + filterPad * 2}"
          height="${imageHeight + filterPad * 2}"
          filterUnits="userSpaceOnUse"
          color-interpolation-filters="sRGB"
        >
          <feGaussianBlur stdDeviation="${region.blurMask}" />
        </filter>
      </defs>
      ${shapeMarkup}
    </svg>
  `);

  return sharp(maskSvg)
    .resize(imageWidth, imageHeight)
    .ensureAlpha()
    .extractChannel("alpha")
    .raw()
    .toBuffer();
}

function hasUsableMask(alphaMask: Buffer, region: Region) {
  let activePixels = 0;

  for (const value of alphaMask) {
    if (value > 12) {
      activePixels += 1;
    }
  }

  return activePixels >= Math.max(64, region.width * region.height * 0.08);
}

async function buildSoftMask(
  width: number,
  height: number,
  ellipseRx: number,
  ellipseRy: number,
  blurMask: number,
  maskShape: MaskShape,
  polygon?: FacePoint[] | null
) {
  const filterPad = blurMask * 3;
  const facePath = [
    `M ${width * 0.5} ${height * 0.03}`,
    `C ${width * 0.26} ${height * 0.03}, ${width * 0.1} ${height * 0.18}, ${width * 0.08} ${height * 0.42}`,
    `C ${width * 0.06} ${height * 0.66}, ${width * 0.18} ${height * 0.86}, ${width * 0.5} ${height * 0.98}`,
    `C ${width * 0.82} ${height * 0.86}, ${width * 0.94} ${height * 0.66}, ${width * 0.92} ${height * 0.42}`,
    `C ${width * 0.9} ${height * 0.18}, ${width * 0.74} ${height * 0.03}, ${width * 0.5} ${height * 0.03} Z`,
  ].join(" ");
  const capsuleX = width * 0.12;
  const capsuleY = height * 0.18;
  const capsuleWidth = width * 0.76;
  const capsuleHeight = height * 0.64;
  const capsuleRadius = Math.min(capsuleWidth, capsuleHeight) * 0.42;

  let shapeMarkup = `<ellipse cx="${width / 2}" cy="${height / 2}" rx="${width * ellipseRx}" ry="${height * ellipseRy}" fill="white" filter="url(#soft)" />`;

  if (polygon?.length) {
    shapeMarkup = `<polygon points="${polygonToSvgPoints(polygon, width, height)}" fill="white" filter="url(#soft)" />`;
  } else if (maskShape === "face") {
    shapeMarkup = `<path d="${facePath}" fill="white" filter="url(#soft)" />`;
  } else if (maskShape === "capsule") {
    shapeMarkup = `<rect x="${capsuleX}" y="${capsuleY}" width="${capsuleWidth}" height="${capsuleHeight}" rx="${capsuleRadius}" ry="${capsuleRadius}" fill="white" filter="url(#soft)" />`;
  }

  const maskSvg = Buffer.from(`
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="${width}"
      height="${height}"
      viewBox="0 0 ${width} ${height}"
    >
      <rect width="100%" height="100%" fill="black" fill-opacity="0" />
      <defs>
        <filter
          id="soft"
          x="${-filterPad}"
          y="${-filterPad}"
          width="${width + filterPad * 2}"
          height="${height + filterPad * 2}"
          filterUnits="userSpaceOnUse"
          color-interpolation-filters="sRGB"
        >
          <feGaussianBlur stdDeviation="${blurMask}" />
        </filter>
      </defs>
      ${shapeMarkup}
    </svg>
  `);

  return sharp(maskSvg)
    .resize(width, height)
    .ensureAlpha()
    .extractChannel("alpha")
    .raw()
    .toBuffer();
}

async function applySoftMask(
  source: Buffer,
  width: number,
  height: number,
  ellipseRx: number,
  ellipseRy: number,
  blurMask: number,
  maskShape: MaskShape,
  polygon?: FacePoint[] | null
) {
  const alphaMask = await buildSoftMask(width, height, ellipseRx, ellipseRy, blurMask, maskShape, polygon);
  return applyAlphaMask(source, alphaMask, width, height);
}

async function applyBlur(
  source: Buffer,
  style: Style,
  strength: number,
  width: number,
  height: number,
  ellipseRx: number,
  ellipseRy: number,
  blurMask: number,
  maskShape: MaskShape,
  polygon?: FacePoint[] | null
) {
  const sigma = style === "lens" ? Math.max(14, strength * 8) : Math.max(10, strength * 6);

  const region = await sharp(source).blur(sigma).png().toBuffer();

  return applySoftMask(region, width, height, ellipseRx, ellipseRy, blurMask, maskShape, polygon);
}

async function applyPixelate(
  source: Buffer,
  strength: number,
  width: number,
  height: number,
  ellipseRx: number,
  ellipseRy: number,
  blurMask: number,
  maskShape: MaskShape,
  polygon?: FacePoint[] | null
) {
  const block = Math.max(18, Math.floor(24 * strength));
  const downW = Math.max(3, Math.floor(width / block));
  const downH = Math.max(3, Math.floor(height / block));

  const pixelated = await sharp(source)
    .resize(downW, downH, { kernel: "nearest" })
    .resize(width, height, { kernel: "nearest" })
    .png()
    .toBuffer();

  return applySoftMask(pixelated, width, height, ellipseRx, ellipseRy, blurMask, maskShape, polygon);
}

async function applySimplePixelate(
  source: Buffer,
  strength: number,
  width: number,
  height: number,
  ellipseRx: number,
  ellipseRy: number,
  blurMask: number,
  maskShape: MaskShape,
  polygon?: FacePoint[] | null
) {
  const shortSide = Math.min(width, height);
  const ratioByStrength = [0.16, 0.22, 0.28, 0.34, 0.42];
  const ratio = ratioByStrength[Math.max(0, Math.min(4, strength - 1))];
  const blockSize = Math.max(1, Math.round(shortSide * ratio));
  const downW = Math.max(2, Math.floor(width / blockSize));
  const downH = Math.max(2, Math.floor(height / blockSize));

  const preBlurred = await sharp(source)
    .blur(Math.max(10, strength * 7))
    .modulate({ saturation: 0.65, brightness: 1.03 })
    .png()
    .toBuffer();

  const pixelated = await sharp(preBlurred)
    .resize(downW, downH, { kernel: "nearest" })
    .resize(width, height, { kernel: "nearest" })
    .blur(1.2)
    .png()
    .toBuffer();

  return applySoftMask(pixelated, width, height, ellipseRx, ellipseRy, blurMask, maskShape, polygon);
}

async function applyFullImageEffect(
  source: Buffer,
  style: Style,
  strength: number,
  imageWidth: number,
  imageHeight: number,
  region: Region,
  scope: Scope
) {
  const isPartialRegion = region.maskShape === "capsule";
  const partialProfile = isPartialRegion ? partialStrengthProfile(strength, scope) : null;

  if (style === "simple_mosaic") {
    const shortSide = Math.min(region.width, region.height);
    const ratioByStrength = [0.16, 0.22, 0.28, 0.34, 0.42];
    const ratio = partialProfile?.simpleRatio ?? ratioByStrength[Math.max(0, Math.min(4, strength - 1))];
    const blockSize = Math.max(1, Math.round(shortSide * ratio));
    const downW = Math.max(2, Math.floor(imageWidth / blockSize));
    const downH = Math.max(2, Math.floor(imageHeight / blockSize));
    const preBlurred = await sharp(source)
      .blur(partialProfile?.simplePreBlur ?? Math.max(10, strength * 7))
      .modulate({ saturation: partialProfile?.simpleSaturation ?? 0.65, brightness: 1.03 })
      .png()
      .toBuffer();

    return sharp(preBlurred)
      .resize(downW, downH, { kernel: "nearest" })
      .resize(imageWidth, imageHeight, { kernel: "nearest" })
      .blur(1.2)
      .png()
      .toBuffer();
  }

  if (style === "mosaic") {
    const block = partialProfile?.mosaicBlock ?? Math.max(18, Math.floor(24 * strength));
    const downW = Math.max(3, Math.floor(imageWidth / block));
    const downH = Math.max(3, Math.floor(imageHeight / block));

    return sharp(source)
      .resize(downW, downH, { kernel: "nearest" })
      .resize(imageWidth, imageHeight, { kernel: "nearest" })
      .png()
      .toBuffer();
  }

  const sigma = style === "lens"
    ? partialProfile?.lensSigma ?? Math.max(14, strength * 8)
    : partialProfile?.blurSigma ?? Math.max(10, strength * 6);

  return sharp(source).blur(sigma).png().toBuffer();
}

async function applyFullImageMask(
  source: Buffer,
  alphaMask: Buffer,
  imageWidth: number,
  imageHeight: number
) {
  return applyAlphaMask(source, alphaMask, imageWidth, imageHeight);
}

async function applyAlphaMask(
  source: Buffer,
  alphaMask: Buffer,
  width: number,
  height: number
) {
  const sourceRaw = await sharp(source)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const rgba = Buffer.alloc(width * height * 4);

  for (let i = 0; i < width * height; i += 1) {
    const sourceIndex = i * sourceRaw.info.channels;
    const rgbaIndex = i * 4;

    rgba[rgbaIndex] = sourceRaw.data[sourceIndex];
    rgba[rgbaIndex + 1] = sourceRaw.data[sourceIndex + 1];
    rgba[rgbaIndex + 2] = sourceRaw.data[sourceIndex + 2];
    rgba[rgbaIndex + 3] = alphaMask[i] ?? 0;
  }

  return sharp(rgba, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}

// AI が検出したボックスごとに、検出の誤差を見込んで広げた範囲をピクセルモザイクにして元画像へ合成する。
const DETECT_EXPAND: Record<DetectedBox["target"], number> = {
  genitals: 0.3,
  nipples: 0.5,
  buttocks: 0.1,
  face: 0.12,
};

async function applyDetectedMosaic(
  source: Buffer,
  boxes: DetectedBox[],
  imageWidth: number,
  imageHeight: number,
  strength: number
) {
  // 強度 1〜5: ボックスの短辺を何分割するか（小さいほどブロックが大きい）
  const divisor = [12, 9, 7, 5, 4][Math.max(0, Math.min(4, strength - 1))];
  const overlays: sharp.OverlayOptions[] = [];

  for (const box of boxes) {
    const expanded = expandRegion({ left: box.x, top: box.y, width: box.width, height: box.height }, imageWidth, imageHeight, DETECT_EXPAND[box.target], DETECT_EXPAND[box.target]);
    const block = Math.max(6, Math.round(Math.min(expanded.width, expanded.height) / divisor));
    const downW = Math.max(1, Math.round(expanded.width / block));
    const downH = Math.max(1, Math.round(expanded.height / block));
    // sharp は 1 つのパイプラインで resize を 1 回しか実行しないため、縮小と拡大は別々に行う。
    const shrunk = await sharp(source)
      .extract(expanded)
      .resize(downW, downH, { kernel: "cubic" })
      .png()
      .toBuffer();
    const tile = await sharp(shrunk)
      .resize(expanded.width, expanded.height, { kernel: "nearest" })
      .png()
      .toBuffer();
    overlays.push({ input: tile, left: expanded.left, top: expanded.top });
  }

  return sharp(source).composite(overlays).png().toBuffer();
}

export async function POST(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedContext(req);
    if (!user) {
      return NextResponse.json({ error: "ログイン状態が切れています。もう一度ログインしてください。" }, { status: 401 });
    }

    const shop = await getShopRecord(client, user.id);
    if (!shop?.id) {
      return NextResponse.json({ error: "ショップ情報が見つかりません。" }, { status: 400 });
    }

    const access = evaluateTabAccess(shop, "mosaic", getRequestIp(req));
    if (!access.ok) {
      const stepAccess = evaluateTabAccess(shop, "step", getRequestIp(req));
      if (!stepAccess.ok) {
        return NextResponse.json({ error: access.error }, { status: access.status });
      }
    }

    const formData = await req.formData();
    const precision = parsePrecision(formData.get("precision"));
    if (!precision) {
      return NextResponse.json({ error: "precision が不正です。" }, { status: 400 });
    }

    // 標準モード（サーバー内 sharp 処理）は 0 クレジット。高精度（AI 検出）は実費 $0.05 ごとに 1 クレジット（最低 1）。
    const requiredCredits =
      precision === "precise"
        ? creditsForGeneration({ model_id: MODEL_IDS.mosaicAiDetect })
        : 0;
    const currentCredits = Number(shop.credits ?? 0);
    if (requiredCredits > 0 && currentCredits < requiredCredits) {
      return NextResponse.json({ error: "クレジット不足です。チャージ後に再度お試しください。" }, { status: 402 });
    }

    const file = formData.get("file");
    const scope = String(formData.get("scope") ?? "face") as Scope;
    const style = parseStyle(formData);
    const boxMode = String(formData.get("boxMode") ?? "");
    const x = Number(formData.get("x"));
    const y = Number(formData.get("y"));
    const width = Number(formData.get("width"));
    const height = Number(formData.get("height"));
    const strength = parseStrength(String(formData.get("strength") ?? "3"));

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "file is required" }, { status: 400 });
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    const normalizedBytes = await sharp(bytes).rotate().png().toBuffer();
    const meta = await sharp(normalizedBytes).metadata();
    const imageWidth = meta.width ?? 0;
    const imageHeight = meta.height ?? 0;

    if (!imageWidth || !imageHeight) {
      return NextResponse.json({ error: "invalid image" }, { status: 400 });
    }

    let output: Buffer;
    let detectedBoxes: DetectedBox[] | undefined;

    if (precision === "precise") {
      const targets = parseMosaicTargets(String(formData.get("targets") ?? ""));
      if (!targets) {
        return NextResponse.json({ error: "targets が不正です。" }, { status: 400 });
      }

      // 検出は長辺 1280px 以内に縮小した JPEG で行い、得た座標を元画像のピクセルに戻して合成する。
      const detectionJpeg = await sharp(normalizedBytes)
        .resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer();

      try {
        detectedBoxes = await detectMosaicRegions(detectionJpeg, imageWidth, imageHeight, targets);
      } catch (error) {
        console.error("mosaic detect failed", error);
        const message = error instanceof Error && error.message.startsWith("AI が")
          ? error.message
          : "AI 検出に失敗しました。時間をおいて再度お試しください（クレジットは消費していません）。";
        return NextResponse.json({ error: message }, { status: 502 });
      }

      if (!detectedBoxes.length) {
        return NextResponse.json(
          { error: "隠す対象を検出できませんでした。クレジットは消費していません。無料（標準）モードで枠を指定するか、別の画像でお試しください。" },
          { status: 422 }
        );
      }

      output = await applyDetectedMosaic(normalizedBytes, detectedBoxes, imageWidth, imageHeight, strength);
    } else {
      const regionPolygon = parseFacePolygon(
        formData.get("regionPolygon") ?? formData.get("facePolygon"),
        imageWidth,
        imageHeight
      );
      let region: Region;

      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(width) && Number.isFinite(height)) {
        if (boxMode === "region") {
          region = {
            ...clampRegion(x, y, width, height, imageWidth, imageHeight),
            ellipseRx: scope === "face" ? 0.38 : 0.3,
            ellipseRy: scope === "face" ? 0.48 : 0.3,
            blurMask: scope === "face" ? 3 : 10,
            maskShape: scope === "face" ? "oval" : "capsule",
          };
        } else {
          region = regionForFaceBox(scope, imageWidth, imageHeight, x, y, width, height);
        }
      } else {
        region = regionForScope(scope, imageWidth, imageHeight);
      }

      if (style === "simple_mosaic") {
        const expanded = expandRegion(
          region,
          imageWidth,
          imageHeight,
          scope === "face" ? 0.02 : 0.12,
          scope === "face" ? 0.02 : 0.14
        );

        region = {
          ...region,
          ...expanded,
        };
      }

      region = tunePartialRegion(region, scope, imageWidth, imageHeight);

      const fullEffect = await applyFullImageEffect(normalizedBytes, style, strength, imageWidth, imageHeight, region, scope);
      const maskPolygon = scope === "face" ? regionPolygon : null;
      let alphaMask = await buildFullImageMask(imageWidth, imageHeight, region, maskPolygon);
      if (maskPolygon && !hasUsableMask(alphaMask, region)) {
        alphaMask = await buildFullImageMask(imageWidth, imageHeight, region);
      }
      const maskedEffect = await applyFullImageMask(fullEffect, alphaMask, imageWidth, imageHeight);

      output = await sharp(normalizedBytes)
        .composite([
          {
            input: maskedEffect,
            left: 0,
            top: 0,
          },
        ])
        .png()
        .toBuffer();
    }

    const adminClient = createAdminSupabaseClient();
    const nextCredits = await decrementCredits(adminClient, shop.id, currentCredits, requiredCredits);

    let resultUrl: string | undefined;
    try {
      resultUrl = await uploadBufferToStorage(output, "image/png", "image");
      await saveMosaicHistory(adminClient, shop.id, resultUrl, {
        precision,
        creditsUsed: requiredCredits,
        detected: detectedBoxes,
      });
    } catch (err) {
      console.error("mosaic history save failed, continuing:", err);
    }

    const headers: Record<string, string> = {
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
      "X-Credits-Remaining": String(nextCredits),
    };
    if (resultUrl) {
      // 既存のモザイクタブは画像バイナリを使うため、本体のレスポンス形式は変えず
      // ステップ生成側が連鎖できるように URL だけヘッダーで返す。
      headers["X-Result-Url"] = resultUrl;
    }

    return new NextResponse(new Uint8Array(output), { headers });
  } catch (error) {
    console.error("mosaic route failed", error);
    return NextResponse.json({ error: "mosaic failed" }, { status: 500 });
  }
}
