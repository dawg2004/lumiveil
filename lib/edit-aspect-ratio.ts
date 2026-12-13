// 画像編集タブの「サイズ（縦横比）」の共通定義（クライアント・サーバー両方から使う）。
//
// "auto" = 「元画像に合わせる」（従来の挙動。サイズ指定を上書きしない）。
// それ以外は各モデルの API に合わせて比率を渡す:
//   - Siray Seedream 5.5 / 5.0 Pro Spicy: size は固定リストなので、選んだ比率 × 解像度（1k/2k）の固定サイズを使う
//   - Grok Imagine 2.0 (Siray x-ai/grok-imagine-image-2-i2i): aspect_ratio に渡す（"auto" = 元画像に合わせる）。
//     Siray の選択肢に 21:9 は無いため、21:9 は一番近い 20:9 として送る（app/api/edit/route.ts）
//   - FLUX.1 Kontext multi (fal): aspect_ratio にそのまま渡す（全比率対応。未指定なら入力画像に合わせる）
//   - Qwen Image Edit 2.0 (fal): image_size を { width, height } で指定（総ピクセル 512x512〜2048x2048）
//   - Seedream v5 Pro (fal): image_size を { width, height } で指定（総ピクセル 921,600〜4,624,220）

export const EDIT_ASPECT_RATIOS = ["auto", "1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"] as const;
export type EditAspectRatio = (typeof EDIT_ASPECT_RATIOS)[number];
export type EditFixedAspectRatio = Exclude<EditAspectRatio, "auto">;

export const EDIT_ASPECT_RATIO_LABELS: Record<EditAspectRatio, string> = {
  auto: "元画像に合わせる",
  "1:1": "1:1",
  "4:3": "4:3",
  "3:4": "3:4",
  "16:9": "16:9",
  "9:16": "9:16",
  "3:2": "3:2",
  "2:3": "2:3",
  "21:9": "21:9",
};

export function isEditAspectRatio(value: unknown): value is EditAspectRatio {
  return typeof value === "string" && (EDIT_ASPECT_RATIOS as readonly string[]).includes(value);
}

/** アイコン描画用の横・縦の比率 */
export function aspectRatioParts(ratio: EditAspectRatio): { w: number; h: number } | null {
  if (ratio === "auto") return null;
  const [w, h] = ratio.split(":").map(Number);
  return { w, h };
}

/** Siray Seedream の固定サイズ表（app/api/edit/route.ts の SIRAY_SEEDREAM_SIZES と同じ並び）における比率ごとの位置 */
export const SIRAY_RATIO_INDEX: Record<EditFixedAspectRatio, number> = {
  "1:1": 0,
  "4:3": 1,
  "3:4": 2,
  "16:9": 3,
  "9:16": 4,
  "3:2": 5,
  "2:3": 6,
  "21:9": 7,
};

/**
 * 比率と目標の総ピクセル数から width / height を計算する（16 の倍数に丸め、総ピクセル数の上下限に収める）。
 */
export function computeSizeForRatio(
  ratio: EditFixedAspectRatio,
  targetArea: number,
  limits: { minArea: number; maxArea: number }
): { width: number; height: number } {
  const { w: rw, h: rh } = aspectRatioParts(ratio) as { w: number; h: number };
  const r = rw / rh;
  const round16 = (v: number) => Math.max(16, Math.round(v / 16) * 16);
  const sizeFor = (area: number) => {
    const width = round16(Math.sqrt(area * r));
    const height = round16(width / r);
    return { width, height };
  };
  let area = Math.min(Math.max(targetArea, limits.minArea), limits.maxArea);
  let size = sizeFor(area);
  // 丸めで上下限を外れた場合は少しずつ面積を調整する
  for (let i = 0; i < 20 && size.width * size.height < limits.minArea; i++) {
    area *= 1.03;
    size = sizeFor(area);
  }
  for (let i = 0; i < 20 && size.width * size.height > limits.maxArea; i++) {
    area *= 0.97;
    size = sizeFor(area);
  }
  return size;
}

/** Qwen Image Edit 2.0: 解像度 1k は約 1MP、2k は上限いっぱいの約 4MP */
export function qwenSizeForRatio(ratio: EditFixedAspectRatio, resolution: "1k" | "2k") {
  return computeSizeForRatio(ratio, resolution === "2k" ? 2048 * 2048 : 1024 * 1024, {
    minArea: 512 * 512,
    maxArea: 2048 * 2048,
  });
}

/** Seedream v5 Pro (fal): 既定が auto_2K なので、比率指定時も約 4MP（2K 相当）で出す */
export function seedreamProSizeForRatio(ratio: EditFixedAspectRatio) {
  return computeSizeForRatio(ratio, 2048 * 2048, { minArea: 921_600, maxArea: 4_624_220 });
}
