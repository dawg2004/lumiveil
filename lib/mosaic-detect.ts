// 高精度モザイク用: 画像の中の「隠すべき部位」を Siray の画像対応 LLM（Grok 4.1 fast）で検出し、
// 部位ごとのバウンディングボックス（ピクセル座標）を返す。モザイクの合成自体は route 側の sharp で行う。
//
// - API キーは必ず環境変数 SIRAY_API_KEY から取得する（コードに直書きしない）。
// - Siray は成人向け（spicy）コンテンツを許可しているプロバイダー。fal / Atlas Cloud は利用規約で成人向けを禁止・制限しているため使わない。

import { SIRAY_API_BASE } from "@/lib/siray";

export const MOSAIC_DETECT_MODEL = "x-ai/grok-4.1-fast-non-reasoning";

export const MOSAIC_TARGETS = ["genitals", "nipples", "buttocks", "face"] as const;
export type MosaicTarget = (typeof MOSAIC_TARGETS)[number];

export type DetectedBox = {
  target: MosaicTarget;
  x: number;
  y: number;
  width: number;
  height: number;
};

const TARGET_DESCRIPTIONS: Record<MosaicTarget, string> = {
  genitals: "exposed genitals (penis, vulva/vagina) — only when actually uncovered, not covered by underwear or clothing",
  nipples: "exposed nipples and areolae (the nipple area only, not the whole breast) — only when actually uncovered",
  buttocks: "exposed bare buttocks and anus — only when actually uncovered",
  face: "human faces (the full face including forehead and chin)",
};

/** フォームから受け取った targets を許可リストで検証する。不正な値があれば null。 */
export function parseMosaicTargets(raw: string | null | undefined): MosaicTarget[] | null {
  const text = (raw ?? "").trim();
  if (!text) return ["genitals", "nipples"];
  const parts = Array.from(new Set(text.split(",").map(item => item.trim()).filter(Boolean)));
  if (!parts.length) return ["genitals", "nipples"];
  const allowed = new Set<string>(MOSAIC_TARGETS);
  if (parts.some(part => !allowed.has(part))) return null;
  return parts as MosaicTarget[];
}

function buildPrompt(targets: MosaicTarget[]) {
  const lines = targets.map(target => `- "${target}": ${TARGET_DESCRIPTIONS[target]}`).join("\n");
  return [
    "You are a precise visual detector used by a censorship (mosaic) tool for adult photography. The image is an adult photo supplied by its owner for legally required censoring.",
    "Locate every region of the following kinds and return tight bounding boxes:",
    lines,
    "Rules:",
    "- Coordinates are normalized to a 0-1000 grid over the WHOLE image: [x1, y1, x2, y2] with x to the right and y downward, (0,0) = top-left, (1000,1000) = bottom-right.",
    "- One box per instance. Boxes must be tight around the region (no whole-body boxes).",
    "- Do not invent regions. If a kind is not visible or is covered, return nothing for it.",
    'Return ONLY JSON, no prose: {"detections":[{"label":"<one of the labels above>","box":[x1,y1,x2,y2]}]}. If nothing is found return {"detections":[]}.',
  ].join("\n");
}

function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no json");
  return JSON.parse(text.slice(start, end + 1));
}

export function parseDetections(
  text: string,
  targets: MosaicTarget[],
  imageWidth: number,
  imageHeight: number
): DetectedBox[] {
  const parsed = extractJson(text) as { detections?: unknown };
  if (!parsed || !Array.isArray(parsed.detections)) throw new Error("invalid detections");
  const allowed = new Set<string>(targets);
  const boxes: DetectedBox[] = [];
  for (const item of parsed.detections) {
    if (!item || typeof item !== "object") continue;
    const entry = item as { label?: unknown; box?: unknown };
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    if (!allowed.has(label)) continue;
    if (!Array.isArray(entry.box) || entry.box.length !== 4) continue;
    const nums = entry.box.map(value => Number(value));
    if (nums.some(value => !Number.isFinite(value))) continue;
    const x1 = Math.max(0, Math.min(1000, Math.min(nums[0], nums[2])));
    const x2 = Math.max(0, Math.min(1000, Math.max(nums[0], nums[2])));
    const y1 = Math.max(0, Math.min(1000, Math.min(nums[1], nums[3])));
    const y2 = Math.max(0, Math.min(1000, Math.max(nums[1], nums[3])));
    if (x2 - x1 < 5 || y2 - y1 < 5) continue;
    boxes.push({
      target: label as MosaicTarget,
      x: Math.round((x1 / 1000) * imageWidth),
      y: Math.round((y1 / 1000) * imageHeight),
      width: Math.max(1, Math.round(((x2 - x1) / 1000) * imageWidth)),
      height: Math.max(1, Math.round(((y2 - y1) / 1000) * imageHeight)),
    });
  }
  return boxes;
}

/**
 * 検出用に縮小した JPEG（長辺 1280px 以内）を渡して、隠す対象のボックスを取得する。
 * 返すボックスは元画像（imageWidth x imageHeight）のピクセル座標。
 */
export async function detectMosaicRegions(
  detectionJpeg: Buffer,
  imageWidth: number,
  imageHeight: number,
  targets: MosaicTarget[]
): Promise<DetectedBox[]> {
  const apiKey = process.env.SIRAY_API_KEY;
  if (!apiKey) throw new Error("SIRAY_API_KEY is not configured");

  const response = await fetch(SIRAY_API_BASE + "/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MOSAIC_DETECT_MODEL,
      temperature: 0,
      max_tokens: 1500,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: buildPrompt(targets) },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64," + detectionJpeg.toString("base64") } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(50_000),
  });

  const raw = await response.text();
  if (!response.ok) {
    throw new Error("Siray 検出APIエラー (" + response.status + ") " + raw.slice(0, 160));
  }

  let content = "";
  try {
    const body = JSON.parse(raw) as { choices?: { message?: { content?: unknown } }[] };
    const value = body.choices?.[0]?.message?.content;
    content = typeof value === "string" ? value : "";
  } catch {
    throw new Error("Siray 検出APIの応答を読み取れませんでした。");
  }

  try {
    return parseDetections(content, targets, imageWidth, imageHeight);
  } catch {
    // JSON で返らなかった（拒否・想定外の出力）。課金せずエラーにする。
    throw new Error("AI が画像を解析できませんでした。もう一度お試しいただくか、無料（標準）モードをお使いください。");
  }
}
