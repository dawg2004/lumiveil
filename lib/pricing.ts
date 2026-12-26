// 実費（USD）に連動したクレジット計算。画像・動画のすべての有料生成で共通のルールを使う。
//
// ルール（オーナー承認済み）:
//   クレジット = max(1, ceil(実費USD / 0.05))
//   例: $0.028 → 1 / $0.07 → 2 / $0.135 → 3 / $0.50 → 10 / $2.70 → 54
//
// 実費の計算は lib/generation-cost.ts の computeGenerationCost() を唯一の料金表として使い、
// サーバー（各 API ルートの事前残高チェック・消費・履歴の credits_used）と
// 画面の「推定コスト」表示の両方で同じ関数を呼ぶ。
import { MODEL_IDS, computeGenerationCost, type GenerationCostInfo } from "./generation-cost";

/** 1 クレジット = 実費 $0.05 */
export const USD_PER_CREDIT = 0.05;

/** 料金が不明なモデルの代替（保守的に見積もる） */
// 画像: fal face-swap / instant-id など公式料金が確認できないもの。$0.05 = 1 クレジット（最低額）。
export const UNKNOWN_IMAGE_COST_USD = 0.05;
// 動画: 料金表にない解像度などは、判明している動画モデルの最高水準（Seedance fast 720p ≒ $0.25/秒）で見積もる。
export const UNKNOWN_VIDEO_COST_USD_PER_SEC = 0.25;

/** 実費（USD）からクレジット数を求める。浮動小数点誤差（0.15/0.05 = 3.0000000000000004 など）は丸めて吸収する。 */
export function creditsForCost(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 1;
  return Math.max(1, Math.ceil(Number((usd / USD_PER_CREDIT).toFixed(6))));
}

/** 旧名称（互換用）。挙動は creditsForCost と同じ。 */
export function priceToCredits(usd: number): number {
  return creditsForCost(usd);
}

/** 実費（USD）。料金表にない場合は保守的な代替値を返す。 */
export function estimatedUsdForGeneration(info: GenerationCostInfo): number {
  const cost = computeGenerationCost(info);
  if (cost.usd !== null) return cost.usd;
  const duration = Number(info.duration_sec ?? 0);
  if (duration > 0) return UNKNOWN_VIDEO_COST_USD_PER_SEC * duration;
  return UNKNOWN_IMAGE_COST_USD;
}

/** モデル・解像度・秒数・入力枚数から、この生成に必要なクレジット数を返す。 */
export function creditsForGeneration(info: GenerationCostInfo): number {
  return creditsForCost(estimatedUsdForGeneration(info));
}

/** 残高不足のときにユーザーへ返すメッセージ */
export function insufficientCreditsMessage(needed: number, current: number): string {
  return `クレジット不足です。この生成には${needed}クレジット必要です（残り${Math.max(0, current)}クレジット）。チャージ後に再度お試しください。`;
}

// ---- fal 動画（grok / grok_v15 / seedance）----

const FAL_VIDEO_COST_MODEL: Record<string, string> = {
  grok: MODEL_IDS.grokImagineVideo,
  grok_v15: MODEL_IDS.grokImagineVideoV15,
  seedance: MODEL_IDS.seedance20FastI2V,
};

function falVideoCostInfo(model: string, duration: number, resolution: string): GenerationCostInfo {
  // Seedance は API 側で 4〜15 秒に丸められるので、請求もその秒数で計算する
  const sec = model === "seedance" ? Math.min(15, Math.max(4, duration || 5)) : duration;
  return {
    model_id: FAL_VIDEO_COST_MODEL[model] ?? MODEL_IDS.grokImagineVideo,
    duration_sec: sec,
    resolution,
    input_images: 1,
  };
}

export function falVideoEstimatedUsd(model: string, duration: number, resolution: string): number {
  return estimatedUsdForGeneration(falVideoCostInfo(model, duration, resolution));
}

export function falVideoCredits(model: string, duration: number, resolution: string): number {
  return creditsForGeneration(falVideoCostInfo(model, duration, resolution));
}

// ---- 画面（動画タブ）のモデルキー → 料金表のモデル ID ----

/** 動画タブのモデルキー（VideoModel）。fal / Siray を同じ関数で見積もる。 */
const VIDEO_TAB_COST_MODEL: Record<string, string> = {
  ...FAL_VIDEO_COST_MODEL,
  siray_wan30: MODEL_IDS.sirayWan30Ref2V,
};

/**
 * inputVideoSec: 参照動画の合計秒数（Wan-3.0 のみ。課金は合計 5 秒まで）。
 * startFrame: Wan-3.0 で画像を「スタートフレーム」にするとき true（i2v モデル。参照動画は使えず、出力秒数だけの課金）。
 */
export function videoTabCredits(modelKey: string, duration: number, resolution: string, inputVideoSec = 0, startFrame = false): number {
  if (FAL_VIDEO_COST_MODEL[modelKey]) return falVideoCredits(modelKey, duration, resolution);
  if (modelKey === "siray_wan30" && startFrame) {
    return creditsForGeneration({
      model_id: MODEL_IDS.sirayWan30I2V,
      duration_sec: duration,
      resolution,
      input_images: 1,
    });
  }
  return creditsForGeneration({
    model_id: VIDEO_TAB_COST_MODEL[modelKey] ?? modelKey,
    duration_sec: duration,
    resolution,
    input_images: 1,
    input_video_sec: inputVideoSec,
  });
}

// ---- 画像編集タブ（EditModel）----

const EDIT_TAB_COST_MODEL: Record<string, string> = {
  // 画像編集タブの Grok Imagine 2.0 は Siray 経由（2026-12-13〜）
  grok: MODEL_IDS.sirayGrokImagineImage2I2I,
  qwen: MODEL_IDS.qwenImage2Edit,
  seedream: MODEL_IDS.seedreamV5ProEdit,
  // 画像編集タブの Seedream 5.5 は Siray の Spicy 版（ステップ生成と同じ）
  seedream55: MODEL_IDS.siraySeedream55I2I,
  flux: MODEL_IDS.fluxKontextMulti,
};

/** 画像編集タブ・背景タブでモデルを選んだときの必要クレジット数 */
export function editTabCredits(modelKey: string, resolution: "1k" | "2k" = "1k", inputImages = 1): number {
  return creditsForGeneration({
    model_id: EDIT_TAB_COST_MODEL[modelKey] ?? MODEL_IDS.grokImagineEditV20,
    resolution,
    input_images: inputImages,
  });
}

/** テキストから画像（FLUX dev） */
export function textToImageCredits(): number {
  return creditsForGeneration({ model_id: MODEL_IDS.falFluxDev });
}

/** 顔ハメ（fal face-swap）。公式料金が未確認のため保守的な代替値で計算される。 */
export function faceswapCredits(): number {
  return creditsForGeneration({ model_id: MODEL_IDS.falFaceSwap, input_images: 2 });
}

/** ステップ生成の Seedream（Siray）。"5.5" または "5.0-pro"。 */
export function siraySeedreamCredits(choice: "5.5" | "5.0-pro", resolution: "1k" | "2k" = "1k", inputImages = 1): number {
  return creditsForGeneration({
    model_id: choice === "5.5" ? MODEL_IDS.siraySeedream55I2I : MODEL_IDS.sirayWanSeedream5I2I,
    resolution,
    input_images: inputImages,
  });
}

/** ステップ生成の背景（FLUX.2 dev / turbo）。出力は約 1MP とみなす。 */
export function flux2Credits(quality: "dev" | "turbo", inputImages = 1): number {
  return creditsForGeneration({
    model_id: quality === "dev" ? MODEL_IDS.flux2Edit : MODEL_IDS.flux2TurboEdit,
    input_images: inputImages,
    output_megapixels: 1,
  });
}

// ---- 顔ハメタブ（FaceswapModel）----

export type FaceswapModel = "seedream55" | "qwen3_spicy" | "qwen3_pro_spicy" | "venice_qwen_edit" | "grok";

const FACESWAP_TAB_COST_MODEL: Record<FaceswapModel, string> = {
  seedream55: MODEL_IDS.siraySeedream55I2I,
  qwen3_spicy: MODEL_IDS.sirayQwenImage3EditSpicy,
  qwen3_pro_spicy: MODEL_IDS.sirayQwenImage3ProEditSpicy,
  venice_qwen_edit: MODEL_IDS.veniceQwenEditUncensored,
  grok: MODEL_IDS.sirayGrokImagineImage2I2I,
};

/** 顔ハメタブでモデルを選んだときの必要クレジット数（入力は体画像 + 顔画像の 2 枚） */
export function faceswapModelCredits(modelKey: FaceswapModel, resolution: "1k" | "2k" = "1k", inputImages = 2): number {
  return creditsForGeneration({
    model_id: FACESWAP_TAB_COST_MODEL[modelKey] ?? MODEL_IDS.siraySeedream55I2I,
    resolution,
    input_images: inputImages,
  });
}
