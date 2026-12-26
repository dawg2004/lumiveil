import { NextRequest, NextResponse } from "next/server";
import { fal } from "@fal-ai/client";
import sharp from "sharp";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { computeFlux2ImageSize, type Flux2ImageSize } from "@/lib/flux2-image-size";
import { uploadBufferToStorage, uploadToStorage } from "@/lib/upload-to-storage";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import { MODEL_IDS, buildCostSettings, type GenerationCostInfo } from "@/lib/generation-cost";
import { creditsForGeneration, insufficientCreditsMessage } from "@/lib/pricing";
import { fetchSirayOutput, submitSirayTask, waitForSirayTask } from "@/lib/siray";
import {
  SIRAY_RATIO_INDEX,
  isEditAspectRatio,
  qwenSizeForRatio,
  seedreamProSizeForRatio,
  type EditAspectRatio,
} from "@/lib/edit-aspect-ratio";
import { costColumnsFromSettings, insertGenerationHistory } from "@/lib/generation-history-insert";

export const runtime = "nodejs";
export const maxDuration = 300;

const FAL_KEY = process.env.FAL_API_KEY!;
// Grok Imagine 2.0 は 2026-12-13 から Siray の x-ai/grok-imagine-image-2-i2i を使う（以前は fal xai/grok-imagine-image/v2.0/edit）。
// 仕様: size（"1k" / "1.5k" / "2k"）と aspect_ratio が必須。画質は medium（low / medium から選択）。
const SIRAY_GROK_EDIT_MODEL = MODEL_IDS.sirayGrokImagineImage2I2I;

function toSirayGrokSize(resolution: string): "1k" | "2k" {
  return resolution === "2k" ? "2k" : "1k";
}

// サイズ選択の値を Siray Grok の aspect_ratio に変換する。
// Siray の選択肢に 21:9 は無いので、一番近い 20:9 を使う。"auto" は「元画像に合わせる」。
function toSirayGrokAspectRatio(aspectRatio: EditAspectRatio): string {
  return aspectRatio === "21:9" ? "20:9" : aspectRatio;
}
const QWEN_EDIT_MODEL = "fal-ai/qwen-image-2/edit";
const SEEDREAM_EDIT_MODEL = "bytedance/seedream/v5/pro/edit";
const FLUX_KONTEXT_EDIT_MODEL = "fal-ai/flux-pro/kontext/multi";
// ステップ生成の背景変更・背景合成用。クライアントからは provider 名だけ受け取り、モデル ID はここで固定する。
const FLUX2_EDIT_MODELS = {
  flux2: { id: "fal-ai/flux-2/edit", label: "FLUX.2" },
  "flux2-turbo": { id: "fal-ai/flux-2/turbo/edit", label: "FLUX.2 turbo" },
} as const;
type Flux2Provider = keyof typeof FLUX2_EDIT_MODELS;

function isFlux2Provider(value: string): value is Flux2Provider {
  return value === "flux2" || value === "flux2-turbo";
}
// Siray（siray.ai）の Seedream i2i Spicy。API の詳細は lib/siray.ts を参照。
// クライアントは seedream_model（"5.5" / "5.0-pro"）で選べる。未指定・旧クライアントは標準の 5.5。
// モデル ID はこの許可リストからのみ決める（クライアントから任意のモデル ID は受け取らない）。
const SIRAY_SEEDREAM_MODELS = {
  "5.5": MODEL_IDS.siraySeedream55I2I,
  "5.0-pro": MODEL_IDS.sirayWanSeedream5I2I,
} as const;
type SiraySeedreamChoice = keyof typeof SIRAY_SEEDREAM_MODELS;
const SIRAY_SEEDREAM_DEFAULT: SiraySeedreamChoice = "5.5";

function isSiraySeedreamChoice(value: string): value is SiraySeedreamChoice {
  return Object.prototype.hasOwnProperty.call(SIRAY_SEEDREAM_MODELS, value);
}
// 顔ハメタブ（mode: "headswap"）で選べる Siray の Qwen Image 3 系 Spicy。
// POST /v1/images/generations/async → task_id をポーリング（Seedream / Grok と同じ経路）。
// 必須: model / prompt / images（1〜3 枚）/ size（"1k" / "2k"）/ aspect_ratio（"auto" は無いので元画像に一番近い比率を選ぶ）。
const SIRAY_QWEN3_EDIT_MODELS = {
  qwen3_spicy: MODEL_IDS.sirayQwenImage3EditSpicy,
  qwen3_pro_spicy: MODEL_IDS.sirayQwenImage3ProEditSpicy,
} as const;
type SirayQwen3Provider = keyof typeof SIRAY_QWEN3_EDIT_MODELS;
function isSirayQwen3Provider(value: string): value is SirayQwen3Provider {
  return Object.prototype.hasOwnProperty.call(SIRAY_QWEN3_EDIT_MODELS, value);
}
const SIRAY_QWEN3_ASPECT_RATIOS = [
  "1:1", "1:2", "2:1", "1:3", "3:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "9:21", "21:9",
] as const;
// 顔ハメタブの Venice Qwen Edit 無検閲。POST https://api.venice.ai/api/v1/image/multi-edit（同期・応答は画像バイナリ）。
const VENICE_MULTI_EDIT_URL = "https://api.venice.ai/api/v1/image/multi-edit";
const VENICE_QWEN_EDIT_MODEL = "qwen-edit-uncensored";
// qwen-edit-uncensored のプロンプト上限（GET /models?type=inpaint の promptCharacterLimit）
const VENICE_QWEN_EDIT_PROMPT_LIMIT = 1500;
// 顔ハメの追加プロンプト（任意）を付けるときにクライアントが使う区切り。
const HEADSWAP_CUSTOM_PROMPT_MARKER = "Additional user instructions";

// Venice のプロンプト上限に収める。顔ハメで追加指示が末尾に付いている場合は、
// 末尾を切り捨てると追加指示が消えてしまうので、前半（標準の頭部合成プロンプト側）を縮めて追加指示を残す。
function fitVenicePrompt(prompt: string, mode: "headswap" | "edit"): string {
  if (prompt.length <= VENICE_QWEN_EDIT_PROMPT_LIMIT) return prompt;
  const markerIndex = mode === "headswap" ? prompt.lastIndexOf(HEADSWAP_CUSTOM_PROMPT_MARKER) : -1;
  if (markerIndex < 0) return prompt.slice(0, VENICE_QWEN_EDIT_PROMPT_LIMIT);
  // 区切りの直前の空行から後ろを追加指示として扱う
  const suffixStart = prompt.lastIndexOf("\n\n", markerIndex);
  const suffix = prompt.slice(suffixStart >= 0 ? suffixStart : markerIndex);
  if (suffix.length >= VENICE_QWEN_EDIT_PROMPT_LIMIT) return suffix.slice(0, VENICE_QWEN_EDIT_PROMPT_LIMIT);
  return prompt.slice(0, VENICE_QWEN_EDIT_PROMPT_LIMIT - suffix.length).trimEnd() + suffix;
}
const VENICE_EDIT_TIMEOUT_MS = 180_000;
const SIRAY_POLL_TIMEOUT_MS = 180_000;
// 画像編集タブで 1 回の実行で出せる最大枚数
const MAX_OUTPUT_COUNT = 4;
// 画像編集タブで元画像に追加できるリファレンス写真の最大枚数（入力画像は元画像を含めて最大 4 枚）
const MAX_REFERENCE_IMAGES = 3;
// Siray の Seedream は size が固定リスト（aspect_ratio: auto が無い）なので、入力画像の縦横比に一番近いサイズを選ぶ。
// 1k 階層は $0.045、2k 階層は $0.09（公式料金表より）。
const SIRAY_SEEDREAM_SIZES: Record<"1k" | "2k", Array<{ size: string; width: number; height: number }>> = {
  "1k": [
    { size: "1024x1024", width: 1024, height: 1024 },
    { size: "1152x864", width: 1152, height: 864 },
    { size: "864x1152", width: 864, height: 1152 },
    { size: "1424x800", width: 1424, height: 800 },
    { size: "800x1424", width: 800, height: 1424 },
    { size: "1248x832", width: 1248, height: 832 },
    { size: "832x1248", width: 832, height: 1248 },
    { size: "1568x672", width: 1568, height: 672 },
  ],
  "2k": [
    { size: "2048x2048", width: 2048, height: 2048 },
    { size: "2368x1776", width: 2368, height: 1776 },
    { size: "1776x2368", width: 1776, height: 2368 },
    { size: "2816x1584", width: 2816, height: 1584 },
    { size: "1584x2816", width: 1584, height: 2816 },
    { size: "2496x1664", width: 2496, height: 1664 },
    { size: "1664x2496", width: 1664, height: 2496 },
    { size: "3136x1344", width: 3136, height: 1344 },
  ],
};
const HISTORY_PREFIX = "LUMIVEIL_HISTORY::";
const FACE_PRESERVATION_PROMPT =
  "Identity lock: preserve the exact same person from the input image. Keep the face, facial structure, eyes, nose, mouth, jawline, expression, hairstyle, hairline, skin tone, age, and body proportions unchanged. Do not beautify, replace, redraw, stylize, retouch, or reinterpret the face. Edit only the requested non-identity details and keep the image photorealistic.";
const WATERMARK_REMOVAL_PROMPT =
  "Remove all watermarks, logos, text overlays, captions, signatures, brand marks, and UI artifacts from the image. Do not add any watermark, logo, text, caption, signature, or brand mark to the result.";

function createBearerSupabaseClient(token: string) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: {
        headers: { Authorization: `Bearer ${token}` },
      },
    }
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

async function uploadToFal(file: File): Promise<string> {
  fal.config({ credentials: FAL_KEY });
  try {
    return await fal.storage.upload(file, { lifecycle: { expiresIn: "1d" } });
  } catch {
    return fal.storage.upload(file);
  }
}

async function getPersonImageSize(file: File): Promise<Flux2ImageSize | null> {
  try {
    const buffer = Buffer.from(await file.arrayBuffer());
    const meta = await sharp(buffer).rotate().metadata();
    if (meta.width && meta.height) {
      return computeFlux2ImageSize(meta.width, meta.height);
    }
  } catch (error) {
    console.error("FLUX.2 image size detection failed", getErrorMessage(error));
  }
  return null;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "ApiError" && error.message === "Forbidden") {
      return "画像のアップロードに失敗しました（FAL API 認証エラー）。しばらく待ってから再度お試しください。";
    }
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    return `${error.name}: ${error.message}${cause}`;
  }
  return String(error);
}

function getFalEditError(providerLabel: string, status: number, body: string) {
  let message = body;

  try {
    const parsed = JSON.parse(body) as { detail?: Array<{ msg?: string }> | string };
    if (Array.isArray(parsed.detail)) {
      message = parsed.detail.map(item => item.msg).filter(Boolean).join(" / ");
    } else if (typeof parsed.detail === "string") {
      message = parsed.detail;
    }
  } catch {
    // noop
  }

  if (message.includes("content could not be processed")) {
    return `${providerLabel}側の安全フィルターで編集できませんでした。露出や性的表現を弱めて、別の表現で試してください。`;
  }

  const redacted = message.replace(/data:image\/[^"'\\s]+/g, "[uploaded image]");
  return `${providerLabel}編集に失敗しました。(${status}) ${redacted.slice(0, 240)}`;
}

async function callFalEditModel(
  modelId: string,
  providerLabel: string,
  imageUrls: string[],
  prompt: string,
  extraBody: Record<string, unknown>
): Promise<{ url: string; revisedPrompt: string }> {
  const response = await fetch(`https://fal.run/${modelId}`, {
    method: "POST",
    headers: {
      "Authorization": `Key ${FAL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt,
      image_urls: imageUrls,
      ...extraBody,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(getFalEditError(providerLabel, response.status, text));
  }

  const data = await response.json();
  // FLUX 等は安全フィルターに掛かると真っ黒な画像を返し has_nsfw_concepts を true にする。
  // 黒画像を保存・クレジット消費しないよう、ここでエラーにする。
  if (Array.isArray(data.has_nsfw_concepts) && data.has_nsfw_concepts[0] === true) {
    throw new Error(`${providerLabel}側の安全フィルターで編集できませんでした（黒い画像が返されました）。露出や性的表現を弱めるか、別のモデルで試してください。`);
  }
  const falUrl = data.images?.[0]?.url;
  if (!falUrl) {
    throw new Error("URL not found");
  }

  let url = falUrl;
  try {
    url = await uploadToStorage(falUrl, "image");
  } catch (err) {
    console.error(`${providerLabel} edit storage upload failed, using fal URL:`, err);
  }

  return { url, revisedPrompt: data.revised_prompt ?? "" };
}

async function isMostlyBlackImage(buffer: Buffer): Promise<boolean> {
  try {
    const { data, info } = await sharp(buffer)
      .rotate()
      .resize(64, 64, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pixels = info.width * info.height;
    if (pixels === 0) return false;

    let dark = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      if (data[i] < 8 && data[i + 1] < 8 && data[i + 2] < 8) {
        dark += 1;
      }
    }
    return dark / pixels >= 0.98;
  } catch (error) {
    console.error("Spicy black-image check failed", getErrorMessage(error));
    return false;
  }
}

async function uploadFilesForSiray(files: File[]): Promise<string[]> {
  const urls: string[] = [];
  for (const file of files) {
    const buffer = Buffer.from(await file.arrayBuffer());
    const contentType = file.type || "image/jpeg";
    urls.push(await uploadBufferToStorage(buffer, contentType, "image"));
  }
  return urls;
}

// 入力画像（1 枚目）の縦横比に最も近い Siray の固定サイズを選ぶ。取得できなければ正方形。
async function pickSirayImageSize(file: File, resolution: "1k" | "2k"): Promise<string> {
  const candidates = SIRAY_SEEDREAM_SIZES[resolution];
  try {
    const meta = await sharp(Buffer.from(await file.arrayBuffer())).metadata();
    let width = meta.width ?? 0;
    let height = meta.height ?? 0;
    // EXIF の向きが 90 度回転系なら縦横を入れ替える
    if ((meta.orientation ?? 1) >= 5) [width, height] = [height, width];
    if (width > 0 && height > 0) {
      const target = Math.log(width / height);
      let best = candidates[0];
      let bestDiff = Infinity;
      for (const candidate of candidates) {
        const diff = Math.abs(Math.log(candidate.width / candidate.height) - target);
        if (diff < bestDiff) {
          best = candidate;
          bestDiff = diff;
        }
      }
      return best.size;
    }
  } catch (error) {
    console.error("Siray size detection failed", getErrorMessage(error));
  }
  return candidates[0].size;
}

// 入力画像のアップロードと出力サイズの決定（複数枚出力でも 1 回だけ行い、全タスクで共有する）
async function prepareSirayEdit(
  files: File[],
  resolution: string,
  aspectRatio: EditAspectRatio
): Promise<{ imageUrls: string[]; size: string }> {
  const tier: "1k" | "2k" = resolution === "2k" ? "2k" : "1k";
  const imageUrls = await uploadFilesForSiray(files);
  // 比率を指定した場合は、その比率 × 解像度の固定サイズ。未指定（auto）は従来どおり元画像に一番近いサイズ。
  const size = aspectRatio === "auto"
    ? await pickSirayImageSize(files[0], tier)
    : SIRAY_SEEDREAM_SIZES[tier][SIRAY_RATIO_INDEX[aspectRatio]].size;
  return { imageUrls, size };
}

// Siray は 1 リクエスト 1 枚。1 枚ぶんのタスク投入 → 完了待ち → 結果の保存までを行う。
// extraBody を渡した場合はそれをリクエスト本文のベースにする（Grok 用）。未指定なら従来の Seedream Spicy の形式。
async function runSirayEditOnce(
  apiKey: string,
  imageUrls: string[],
  size: string,
  prompt: string,
  model: string,
  extraBody?: Record<string, unknown>,
  resultLabel = "Grok"
): Promise<{ url: string; revisedPrompt: string }> {
  const submitted = await submitSirayTask(apiKey, "image", extraBody ?? {
    model,
    prompt,
    images: imageUrls,
    size,
    output_format: "jpg",
  });
  // 通常は task_id をポーリングする。投入時点で結果 URL が返った場合はそれを使う。
  const resultUrl = submitted.taskId
    ? await waitForSirayTask(apiKey, "image", submitted.taskId, { timeoutMs: SIRAY_POLL_TIMEOUT_MS })
    : (submitted.outputUrl as string);

  const resultResponse = await fetchSirayOutput(resultUrl, apiKey);
  if (!resultResponse.ok) {
    throw new Error((extraBody ? resultLabel + "編集" : "Spicy編集") + "の結果画像の取得に失敗しました。(" + resultResponse.status + ")");
  }

  const resultBuffer = Buffer.from(await resultResponse.arrayBuffer());
  if (await isMostlyBlackImage(resultBuffer)) {
    throw new Error((extraBody ? resultLabel : "Spicy") + "側の安全フィルターで編集できませんでした（黒い画像が返されました）。露出や性的表現を弱めるか、別のモデルで試してください。");
  }

  const contentType = resultResponse.headers.get("content-type") || "image/jpeg";
  let url: string;
  try {
    url = await uploadBufferToStorage(resultBuffer, contentType, "image");
  } catch (err) {
    console.error("Siray edit storage upload failed, using Siray URL:", err);
    url = resultUrl;
  }

  return { url, revisedPrompt: "" };
}

function ratioValue(ratio: string): number {
  const [w, h] = ratio.split(":").map(Number);
  return w / h;
}

/** 入力画像（1 枚目 = 体画像）の縦横比に最も近い比率を候補から選ぶ。取得できなければ "1:1"。 */
async function pickClosestAspectRatio(file: File, candidates: readonly string[]): Promise<string> {
  try {
    const meta = await sharp(Buffer.from(await file.arrayBuffer())).metadata();
    let width = meta.width ?? 0;
    let height = meta.height ?? 0;
    if ((meta.orientation ?? 1) >= 5) [width, height] = [height, width];
    if (width > 0 && height > 0) {
      const target = Math.log(width / height);
      let best = candidates[0];
      let bestDiff = Infinity;
      for (const candidate of candidates) {
        const diff = Math.abs(Math.log(ratioValue(candidate)) - target);
        if (diff < bestDiff) {
          best = candidate;
          bestDiff = diff;
        }
      }
      return best;
    }
  } catch (error) {
    console.error("Aspect ratio detection failed", getErrorMessage(error));
  }
  return "1:1";
}

/** 画面で比率を指定していればそれ、"auto"（未指定）なら 1 枚目の画像に一番近い比率。 */
async function resolveQwen3AspectRatio(file: File, aspectRatio: EditAspectRatio): Promise<string> {
  if (aspectRatio !== "auto") {
    return (SIRAY_QWEN3_ASPECT_RATIOS as readonly string[]).includes(aspectRatio) ? aspectRatio : "1:1";
  }
  return pickClosestAspectRatio(file, SIRAY_QWEN3_ASPECT_RATIOS);
}

function veniceEditErrorMessage(status: number, body: string): string {
  let detail = body;
  try {
    const parsed = JSON.parse(body) as { error?: string | { message?: string }; message?: string; details?: unknown };
    const nested = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
    detail = nested || parsed.message || body;
  } catch {
    // noop
  }
  const redacted = String(detail).replace(/data:image\/[^"'\\s]+/g, "[uploaded image]");
  if (status === 401 || status === 403) {
    return "Venice の API キーが無効です。VENICE_API_KEY を確認してください。クレジットは消費されていません。";
  }
  if (status === 402) {
    return "Venice の残高が不足しています。Venice 側でチャージしてください。クレジットは消費されていません。";
  }
  if (status === 429) {
    return "Venice が混み合っています。しばらく待ってから再度お試しください。クレジットは消費されていません。";
  }
  return `Venice の編集に失敗しました。(${status}) ${redacted.slice(0, 240)} クレジットは消費されていません。`;
}

// Venice /image/multi-edit: JSON で画像 URL（または base64）を渡し、結果は画像バイナリで同期的に返る。
// 結果は R2 に保存して URL を返す（Siray と同じ流れ。保存に失敗した場合は data URL で返す）。
async function runVeniceMultiEdit(
  apiKey: string,
  imageUrls: string[],
  prompt: string,
  aspectRatio: EditAspectRatio,
  mode: "headswap" | "edit" = "edit"
): Promise<{ url: string; revisedPrompt: string }> {
  const venicePrompt = fitVenicePrompt(prompt, mode);
  const body: Record<string, unknown> = {
    modelId: VENICE_QWEN_EDIT_MODEL,
    prompt: venicePrompt,
    images: imageUrls,
    output_format: "jpeg",
    // 成人向け表現をぼかさない（キー側の safeMode 設定に左右されないように明示する）
    safe_mode: false,
  };
  // "auto"（未指定）は送らず、Venice 側で 1 枚目の画像から一番近い比率を推定させる
  if (aspectRatio !== "auto") body.aspect_ratio = aspectRatio;

  let response: Response;
  try {
    response = await fetch(VENICE_MULTI_EDIT_URL, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(VENICE_EDIT_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error("Venice の編集がタイムアウトしました。クレジットは消費されていません。もう一度お試しください。");
    }
    throw new Error("Venice への通信に失敗しました。クレジットは消費されていません。");
  }

  const contentType = response.headers.get("content-type") || "";
  if (!response.ok || !contentType.startsWith("image/")) {
    const text = await response.text();
    throw new Error(veniceEditErrorMessage(response.status, text));
  }
  if (response.headers.get("x-venice-is-content-violation") === "true") {
    throw new Error("Venice 側のコンテンツポリシーにより編集できませんでした。クレジットは消費されていません。別のモデルで試してください。");
  }

  const resultBuffer = Buffer.from(await response.arrayBuffer());
  if (resultBuffer.length === 0) {
    throw new Error("Venice から結果画像が返りませんでした。クレジットは消費されていません。");
  }
  if (await isMostlyBlackImage(resultBuffer)) {
    throw new Error("Venice 側の安全フィルターで編集できませんでした（黒い画像が返されました）。クレジットは消費されていません。別のモデルで試してください。");
  }

  let url: string;
  try {
    url = await uploadBufferToStorage(resultBuffer, contentType, "image");
  } catch (err) {
    console.error("Venice edit storage upload failed, returning data URL:", getErrorMessage(err));
    url = `data:${contentType};base64,${resultBuffer.toString("base64")}`;
  }
  return { url, revisedPrompt: "" };
}

type EditOutput = { url: string; revisedPrompt: string };

/** 同じ生成を count 回、並列に実行する。少しずつずらして投入し、成功・失敗を個別に返す。 */
async function runParallel(count: number, run: () => Promise<EditOutput>): Promise<PromiseSettledResult<EditOutput>[]> {
  return Promise.allSettled(
    Array.from({ length: count }, async (_, index) => {
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, 250 * index));
      return run();
    })
  );
}

function encodeHistoryPrompt(input: { kind: "image" | "video"; prompt: string; url: string }) {
  return `${HISTORY_PREFIX}${JSON.stringify(input)}`;
}

async function getShopRecord(client: SupabaseClient, userId: string) {
  const { data, error } = await client
    .from("shops")
    .select("id, credits, allowed_tabs, last_login_ip")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

async function saveGenerationHistory(
  adminClient: SupabaseClient,
  userId: string,
  prompt: string,
  generatedUrl: string,
  costInfo?: GenerationCostInfo,
  creditsUsed = 1
) {
  const { data: shop, error: shopError } = await adminClient
    .from("shops")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();

  if (shopError) {
    throw new Error(shopError.message);
  }

  const shopId = shop?.id ?? userId;

  const { data: existing } = await adminClient
    .from("generation_history")
    .select("id")
    .eq("shop_id", shopId)
    .contains("image_urls", [generatedUrl])
    .maybeSingle();

  if (existing) return;

  const settings = costInfo
    ? buildCostSettings("image", costInfo, { media_type: "image" })
    : { media_type: "image" };

  const { error } = await insertGenerationHistory(adminClient, {
    shop_id: shopId,
    avatar_id: null,
    prompt: encodeHistoryPrompt({
      kind: "image",
      prompt: `画像編集: ${prompt}`,
      url: generatedUrl,
    }),
    image_urls: [generatedUrl],
    settings,
    credits_used: creditsUsed,
  }, costColumnsFromSettings(settings));

  if (error) {
    throw new Error(error.message);
  }
}

async function decrementCredits(adminClient: SupabaseClient, shopId: string, currentCredits: number, amount: number) {
  const nextCredits = Math.max(0, currentCredits - amount);

  const { error } = await adminClient
    .from("shops")
    .update({ credits: nextCredits })
    .eq("id", shopId);

  if (error) {
    throw new Error(error.message);
  }

  return nextCredits;
}

export async function POST(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedContext(req);
    if (!user) {
      return NextResponse.json({ error: "ログイン状態が切れています。もう一度ログインしてください。" }, { status: 401 });
    }

    const shop = await getShopRecord(client, user.id);
    const currentCredits = Number(shop?.credits ?? 0);

    if (!shop?.id) {
      return NextResponse.json({ error: "ショップ情報が見つかりません。" }, { status: 400 });
    }

    const access = evaluateTabAccess(shop, "edit", getRequestIp(req));
    if (!access.ok) {
      const stepAccess = evaluateTabAccess(shop, "step", getRequestIp(req));
      const faceswapAccess = evaluateTabAccess(shop, "faceswap", getRequestIp(req));
      if (!stepAccess.ok && !faceswapAccess.ok) {
        return NextResponse.json({ error: access.error }, { status: access.status });
      }
    }

    if (currentCredits <= 0) {
      return NextResponse.json({ error: "クレジット不足です。チャージ後に再度お試しください。" }, { status: 402 });
    }

    const formData = await req.formData();
    const file = formData.get("file");
    const file2 = formData.get("file2");
    // 画像編集タブの追加リファレンス写真（任意・最大 3 枚）。同じ名前 "ref_files" で複数送られる。
    const refFilesRaw = formData.getAll("ref_files");
    const prompt = String(formData.get("prompt") ?? "").trim();
    const resolution = String(formData.get("resolution") ?? "1k");
    const providerRaw = String(formData.get("provider") ?? "grok");
    const provider =
      // 旧クライアント互換: 以前ステップ生成が送っていた "openai" / "spicy-seedream"（SpicyAPI 時代の名前）も Siray Seedream として扱う
      // 画像編集タブの「Seedream 5.5 Spicy」も Siray の bytedance/seedream-5.5-i2i-spicy（標準）で処理する
      providerRaw === "openai" || providerRaw === "spicy-seedream" || providerRaw === "siray-seedream" || providerRaw === "seedream55" ? "siray-seedream" :
      providerRaw === "qwen" ? "qwen" :
      providerRaw === "seedream" ? "seedream" :
      providerRaw === "flux" ? "flux" :
      isFlux2Provider(providerRaw) ? providerRaw :
      isSirayQwen3Provider(providerRaw) ? providerRaw :
      providerRaw === "venice_qwen_edit" ? "venice_qwen_edit" :
      "grok";
    // 顔ハメページの「AI生成で頭部合成」から呼ばれた場合は "headswap"
    const mode = String(formData.get("mode") ?? "") === "headswap" ? "headswap" : "edit";

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "file is required" }, { status: 400 });
    }

    if (!prompt) {
      return NextResponse.json({ error: "prompt is required" }, { status: 400 });
    }

    if (resolution !== "1k" && resolution !== "2k") {
      return NextResponse.json({ error: "invalid resolution" }, { status: 400 });
    }

    // 画像編集タブの「サイズ（縦横比）」。未指定・空は "auto"（元画像に合わせる = 従来の挙動）。許可リスト以外は拒否する。
    const aspectRatioRaw = String(formData.get("aspect_ratio") ?? "").trim();
    let aspectRatio: EditAspectRatio = "auto";
    if (aspectRatioRaw) {
      if (!isEditAspectRatio(aspectRatioRaw)) {
        return NextResponse.json({ error: "invalid aspect_ratio" }, { status: 400 });
      }
      aspectRatio = aspectRatioRaw;
    }
    const fixedAspectRatio = aspectRatio === "auto" ? null : aspectRatio;

    // 画像編集タブの「出力枚数」（1〜4）。未指定・空は 1 枚（従来の挙動）。範囲外・整数以外は拒否する。
    const outputCountRaw = String(formData.get("output_count") ?? "").trim();
    let outputCount = 1;
    if (outputCountRaw) {
      const parsedCount = Number(outputCountRaw);
      if (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > MAX_OUTPUT_COUNT) {
        return NextResponse.json({ error: "invalid output_count" }, { status: 400 });
      }
      outputCount = parsedCount;
    }

    let outputs: PromiseSettledResult<EditOutput>[];
    let costInfo: GenerationCostInfo;
    // 1 枚あたりの、実費に連動したクレジット数（= max(1, ceil(実費USD / 0.05))）。生成の前に決めて残高を確認する。
    // 複数枚のときは「1 枚あたり × 枚数」を事前に確認し、実際に消費するのは成功した枚数ぶんだけ。
    let creditsPerImage = 1;

    // 顔ハメ（頭部合成）は「1 枚目の人物の顔を 2 枚目の頭部に置き換える」指示なので、
    // 「入力画像の人物をそのまま維持する」顔維持プロンプトを付けると指示が矛盾する。頭部合成では付けない。
    const fullPrompt = mode === "headswap"
      ? `${WATERMARK_REMOVAL_PROMPT}\n\n${prompt}`
      : `${FACE_PRESERVATION_PROMPT}\n${WATERMARK_REMOVAL_PROMPT}\n\n${prompt}`;

    // 追加の入力画像: ref_files があればそれを使い、無ければ従来の file2（ステップ生成・顔ハメ）を使う。
    // 空のファイル（未選択の input が送る size 0 の File）は無視する。
    const refFiles = refFilesRaw.filter((entry): entry is File => entry instanceof File && entry.size > 0);
    if (refFilesRaw.some((entry) => !(entry instanceof File))) {
      return NextResponse.json({ error: "invalid ref_files" }, { status: 400 });
    }
    if (refFiles.length > MAX_REFERENCE_IMAGES) {
      return NextResponse.json({ error: "リファレンス写真は最大" + MAX_REFERENCE_IMAGES + "枚までです。" }, { status: 400 });
    }
    const extraFiles: File[] = refFiles.length > 0 ? refFiles : file2 instanceof File && file2.size > 0 ? [file2] : [];
    if (mode === "headswap" && extraFiles.length === 0) {
      return NextResponse.json({ error: "顔画像（合成する頭部の画像）を選択してください。" }, { status: 400 });
    }
    // 元画像 + 追加画像（最大 4 枚）。各プロバイダーへこの順番で渡す。
    const inputFiles: File[] = [file, ...extraFiles];

    if (provider === "siray-seedream") {
      // API キーは環境変数から取得する（コードに直書きしない）
      const SIRAY_KEY = process.env.SIRAY_API_KEY;
      if (!SIRAY_KEY) {
        return NextResponse.json({ error: "SIRAY_API_KEY is not configured" }, { status: 500 });
      }

      const seedreamModelRaw = String(formData.get("seedream_model") ?? "").trim();
      let seedreamChoice: SiraySeedreamChoice = SIRAY_SEEDREAM_DEFAULT;
      if (seedreamModelRaw) {
        if (!isSiraySeedreamChoice(seedreamModelRaw)) {
          return NextResponse.json({ error: "invalid seedream_model" }, { status: 400 });
        }
        seedreamChoice = seedreamModelRaw;
      }
      const seedreamModel = SIRAY_SEEDREAM_MODELS[seedreamChoice];

      const files = inputFiles;
      costInfo = {
        model_id: seedreamModel,
        resolution: resolution === "2k" ? "2k" : "1k",
        input_images: files.length,
      };
      creditsPerImage = creditsForGeneration(costInfo);
      if (currentCredits < creditsPerImage * outputCount) {
        return NextResponse.json({ error: insufficientCreditsMessage(creditsPerImage * outputCount, currentCredits) }, { status: 402 });
      }

      const prepared = await prepareSirayEdit(files, resolution, aspectRatio);
      outputs = await runParallel(outputCount, () =>
        runSirayEditOnce(SIRAY_KEY, prepared.imageUrls, prepared.size, fullPrompt, seedreamModel)
      );
    } else if (isSirayQwen3Provider(provider)) {
      // Qwen Image 3 Edit Spicy / Qwen Image 3 Pro Edit Spicy（Siray）
      const SIRAY_KEY = process.env.SIRAY_API_KEY;
      if (!SIRAY_KEY) {
        return NextResponse.json({ error: "SIRAY_API_KEY is not configured" }, { status: 500 });
      }
      if (inputFiles.length > 3) {
        return NextResponse.json({ error: "Qwen Image 3 は入力画像を最大3枚まで受け付けます。" }, { status: 400 });
      }

      const qwen3Model = SIRAY_QWEN3_EDIT_MODELS[provider];
      const qwen3Size = resolution === "2k" ? "2k" : "1k";
      costInfo = {
        model_id: qwen3Model,
        resolution: qwen3Size,
        input_images: inputFiles.length,
      };
      creditsPerImage = creditsForGeneration(costInfo);
      if (currentCredits < creditsPerImage * outputCount) {
        return NextResponse.json({ error: insufficientCreditsMessage(creditsPerImage * outputCount, currentCredits) }, { status: 402 });
      }

      const imageUrls = await uploadFilesForSiray(inputFiles);
      const qwen3Body = {
        model: qwen3Model,
        prompt: fullPrompt,
        images: imageUrls,
        size: qwen3Size,
        aspect_ratio: await resolveQwen3AspectRatio(file, aspectRatio),
        n: 1,
        // 頭部合成の指示が書き換えられないよう、プロンプトの自動拡張は無効にする
        prompt_expansion_enable: false,
      };
      outputs = await runParallel(outputCount, () =>
        runSirayEditOnce(SIRAY_KEY, imageUrls, qwen3Size, fullPrompt, qwen3Model, qwen3Body, "Qwen Image 3")
      );
    } else if (provider === "venice_qwen_edit") {
      // Venice Qwen Edit 無検閲（/image/multi-edit）
      const VENICE_KEY = process.env.VENICE_API_KEY;
      if (!VENICE_KEY) {
        return NextResponse.json({ error: "VENICE_API_KEY が設定されていません（Vercel の環境変数に追加してください）。クレジットは消費されていません。" }, { status: 500 });
      }
      if (inputFiles.length > 3) {
        return NextResponse.json({ error: "Venice Qwen Edit は入力画像を最大3枚まで受け付けます。" }, { status: 400 });
      }

      costInfo = {
        model_id: MODEL_IDS.veniceQwenEditUncensored,
        resolution: "1k",
        input_images: inputFiles.length,
      };
      creditsPerImage = creditsForGeneration(costInfo);
      if (currentCredits < creditsPerImage * outputCount) {
        return NextResponse.json({ error: insufficientCreditsMessage(creditsPerImage * outputCount, currentCredits) }, { status: 402 });
      }

      // 入力画像は R2 に保存した URL を渡す（Siray と同じ）
      const imageUrls = await uploadFilesForSiray(inputFiles);
      outputs = await runParallel(outputCount, () =>
        runVeniceMultiEdit(VENICE_KEY, imageUrls, fullPrompt, aspectRatio, mode)
      );
    } else if (provider === "grok") {
      // Grok Imagine 2.0: Siray 経由（API キーは環境変数から取得する。コードに直書きしない）
      const SIRAY_KEY = process.env.SIRAY_API_KEY;
      if (!SIRAY_KEY) {
        return NextResponse.json({ error: "SIRAY_API_KEY is not configured" }, { status: 500 });
      }

      const files = inputFiles;
      const grokSize = toSirayGrokSize(resolution);
      costInfo = {
        model_id: SIRAY_GROK_EDIT_MODEL,
        resolution: grokSize,
        input_images: files.length,
      };
      creditsPerImage = creditsForGeneration(costInfo);
      if (currentCredits < creditsPerImage * outputCount) {
        return NextResponse.json({ error: insufficientCreditsMessage(creditsPerImage * outputCount, currentCredits) }, { status: 402 });
      }

      // 入力画像のアップロードは 1 回だけ行い、複数枚出力の全タスクで共有する
      const imageUrls = await uploadFilesForSiray(files);
      const grokBody = {
        model: SIRAY_GROK_EDIT_MODEL,
        prompt: fullPrompt,
        images: imageUrls,
        size: grokSize,
        aspect_ratio: toSirayGrokAspectRatio(aspectRatio),
        quality: "medium",
      };
      // Siray は 1 リクエスト 1 枚なので、出力枚数ぶん同じタスクを並列に投げる
      outputs = await runParallel(outputCount, () =>
        runSirayEditOnce(SIRAY_KEY, imageUrls, grokSize, fullPrompt, SIRAY_GROK_EDIT_MODEL, grokBody)
      );
    } else {
      if (!FAL_KEY) {
        return NextResponse.json({ error: "FAL_API_KEY is not configured" }, { status: 500 });
      }

      const inputCount = inputFiles.length;
      const flux2ImageSize = isFlux2Provider(provider) ? await getPersonImageSize(file) : null;

      // 実費を先に見積もって残高を確認する（アップロード・生成の前）
      if (provider === "qwen") {
        costInfo = { model_id: MODEL_IDS.qwenImage2Edit, input_images: inputCount };
      } else if (provider === "seedream") {
        costInfo = { model_id: MODEL_IDS.seedreamV5ProEdit, input_images: inputCount };
      } else if (isFlux2Provider(provider)) {
        // 出力サイズ未指定のときは fal の既定（turbo は square_hd = 1024x1024）= 1MP とみなす
        const outputMegapixels = flux2ImageSize
          ? (flux2ImageSize.width * flux2ImageSize.height) / 1_000_000
          : 1;
        costInfo = {
          model_id: provider === "flux2" ? MODEL_IDS.flux2Edit : MODEL_IDS.flux2TurboEdit,
          input_images: inputCount,
          output_megapixels: outputMegapixels,
          // 出力サイズを指定できなかった場合は既定サイズ不明のため推定扱い
          estimated: !flux2ImageSize,
        };
      } else if (provider === "flux") {
        costInfo = { model_id: MODEL_IDS.fluxKontextMulti, input_images: inputCount };
      } else {
        // Grok は上の Siray 分岐で処理済み。ここには来ない想定だが、念のため従来の fal Grok の料金で見積もる
        costInfo = {
          model_id: MODEL_IDS.grokImagineEditV20,
          resolution: resolution === "2k" ? "2k" : "1k",
          input_images: inputCount,
        };
      }
      creditsPerImage = creditsForGeneration(costInfo);
      if (currentCredits < creditsPerImage * outputCount) {
        return NextResponse.json({ error: insufficientCreditsMessage(creditsPerImage * outputCount, currentCredits) }, { status: 402 });
      }

      const imageUrls: string[] = [];
      for (const inputFile of inputFiles) {
        imageUrls.push(await uploadToFal(inputFile));
      }

      const fluxPrompt = `Change the clothing according to this instruction: ${prompt}. Keep the person's face, identity, pose, and background as close as possible. Remove any watermarks.`;

      // fal のモデルは num_images ではなく、同じ 1 枚生成を並列に複数回呼ぶ（どのモデルでも同じ経路・同じ料金体系で扱えるため）
      const generateOne = (): Promise<EditOutput> => provider === "qwen"
        ? callFalEditModel(QWEN_EDIT_MODEL, "Qwen Image", imageUrls, fullPrompt, {
            num_images: 1,
            output_format: "jpeg",
            enable_safety_checker: false,
            ...(fixedAspectRatio ? { image_size: qwenSizeForRatio(fixedAspectRatio, resolution === "2k" ? "2k" : "1k") } : {}),
          })
        : provider === "seedream"
        ? callFalEditModel(SEEDREAM_EDIT_MODEL, "Seedream", imageUrls, fullPrompt, {
            num_images: 1,
            enable_safety_checker: false,
            ...(fixedAspectRatio ? { image_size: seedreamProSizeForRatio(fixedAspectRatio) } : {}),
          })
        : isFlux2Provider(provider)
        ? callFalEditModel(FLUX2_EDIT_MODELS[provider].id, FLUX2_EDIT_MODELS[provider].label, imageUrls, fullPrompt, {
            num_images: 1,
            output_format: "jpeg",
            enable_safety_checker: false,
            ...(flux2ImageSize ? { image_size: flux2ImageSize } : {}),
          })
        : provider === "flux" && mode === "headswap"
        ? callFalEditModel(FLUX_KONTEXT_EDIT_MODEL, "FLUX Kontext", imageUrls, prompt, {
            num_images: 1,
            output_format: "jpeg",
            safety_tolerance: "5",
            guidance_scale: 3.5,
            enhance_prompt: false,
          })
        : provider === "flux"
        ? callFalEditModel(FLUX_KONTEXT_EDIT_MODEL, "FLUX Kontext", imageUrls, fluxPrompt, {
            num_images: 1,
            output_format: "jpeg",
            safety_tolerance: "5",
            guidance_scale: 8,
            enhance_prompt: true,
            ...(fixedAspectRatio ? { aspect_ratio: fixedAspectRatio } : {}),
          })
        : (() => {
            throw new Error("unsupported provider");
          })();

      outputs = await runParallel(outputCount, generateOne);
    }

    const succeeded: EditOutput[] = [];
    const failures: unknown[] = [];
    for (const outcome of outputs) {
      if (outcome.status === "fulfilled") succeeded.push(outcome.value);
      else failures.push(outcome.reason);
    }

    // 1 枚も成功しなかった場合は、クレジットを消費せずエラーを返す
    if (succeeded.length === 0) {
      throw failures[0] ?? new Error("編集に失敗しました");
    }

    const adminClient = createAdminSupabaseClient();
    // 履歴は出力ごとに 1 件（credits_used は 1 枚ぶん）。1 件の保存失敗で成功済みの画像を失わないよう個別に扱う。
    for (const output of succeeded) {
      try {
        await saveGenerationHistory(adminClient, user.id, prompt, output.url, costInfo, creditsPerImage);
      } catch (historyError) {
        console.error("edit history save failed", getErrorMessage(historyError));
      }
    }
    // 消費するのは成功した枚数ぶんだけ（失敗した分は消費しない）
    const creditsCharged = creditsPerImage * succeeded.length;
    const credits = await decrementCredits(adminClient, shop.id, currentCredits, creditsCharged);

    return NextResponse.json({
      url: succeeded[0].url,
      urls: succeeded.map((output) => output.url),
      revisedPrompt: succeeded[0].revisedPrompt,
      credits,
      requested: outputCount,
      failed: outputCount - succeeded.length,
      failedMessage: failures.length > 0 ? (failures[0] instanceof Error ? failures[0].message : String(failures[0])) : null,
      creditsCharged,
    });
  } catch (error) {
    const msg = getErrorMessage(error);
    console.error("edit route failed", msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
