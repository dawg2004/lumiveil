// 生成1回あたりの API 実費（USD）を計算・表示するための共通ロジック。
// 管理画面の「生成履歴」で使う。料金は各社の公式ページ（2026-12-09 時点）を参照。
//
// 記録方法:
//   generation_history.settings（jsonb）に cost_usd / model_id / cost_detail を保存する。
//   専用カラムを追加するマイグレーション（supabase/migrations/20261209_generation_history_cost.sql）を
//   実行済みなら cost_usd / model_id カラムにも保存する（未実行でも壊れないようフォールバックする）。

export const COST_SCHEMA_VERSION = 1;

export type GenerationCostInfo = {
  /** 実際に呼び出したモデル ID（例: xai/grok-imagine-image/v2.0/edit） */
  model_id: string;
  /** 出力解像度（1k / 2k / 480p / 720p など） */
  resolution?: string | null;
  /** 動画の長さ（秒） */
  duration_sec?: number | null;
  /** 入力画像の枚数 */
  input_images?: number | null;
  /** 入力（参照）動画の合計秒数。Wan 3.0 ref2v は出力秒数に加えて入力動画も秒課金（合計 5 秒まで） */
  input_video_sec?: number | null;
  /** FLUX.2 系: 出力のメガピクセル数（指定 image_size から計算） */
  output_megapixels?: number | null;
  /** API が返した実請求額（あれば最優先） */
  provider_cost_usd?: number | null;
  /** 推定値かどうか（公式の仮価格・サイズ不明など） */
  estimated?: boolean;
};

export type CostResult = {
  usd: number | null;
  estimated: boolean;
  /** 表示用モデル名 */
  label: string;
  note?: string;
};

export const MODEL_IDS = {
  /** fal 経由の Grok Imagine 2.0 Edit（2026-12-13 まで画像編集タブで使用。履歴の表示・料金計算のために残す） */
  grokImagineEditV20: "xai/grok-imagine-image/v2.0/edit",
  /** Siray（siray.ai）経由の Grok Imagine Image 2 i2i（2026-12-13〜画像編集タブの Grok Imagine 2.0） */
  sirayGrokImagineImage2I2I: "x-ai/grok-imagine-image-2-i2i",
  qwenImage2Edit: "fal-ai/qwen-image-2/edit",
  seedreamV5ProEdit: "bytedance/seedream/v5/pro/edit",
  /** fal 経由の Seedream 5.5 Edit（2026-12-13 に画像編集タブで一時使用。履歴の表示・料金計算のために残す） */
  seedreamV55Edit: "bytedance/seedream/v5.5/edit",
  fluxKontextMulti: "fal-ai/flux-pro/kontext/multi",
  flux2Edit: "fal-ai/flux-2/edit",
  flux2TurboEdit: "fal-ai/flux-2/turbo/edit",
  /** 旧 SpicyAPI 経由（2026-12-09〜移行前）。履歴の表示・料金計算のために残す */
  spicySeedreamEdit: "bytedance/seedream-5.0-pro/edit",
  /** Siray（siray.ai）経由の Seedream 5.0 Pro i2i Spicy */
  sirayWanSeedream5I2I: "bytedance/seedream-5.0-pro-i2i-spicy",
  /** Siray（siray.ai）経由の Seedream 5.5 i2i Spicy（2026-12-13〜ステップ生成・Spicy の標準） */
  siraySeedream55I2I: "bytedance/seedream-5.5-i2i-spicy",
  /** Siray（siray.ai）経由の Qwen Image 3 Edit Spicy（2026-12-27〜顔ハメ） */
  sirayQwenImage3EditSpicy: "alibaba/qwen-image-3-edit-spicy",
  /** Siray（siray.ai）経由の Qwen Image 3 Pro Edit Spicy（2026-12-27〜顔ハメ） */
  sirayQwenImage3ProEditSpicy: "alibaba/qwen-image-3-pro-edit-spicy",
  /** Venice AI 経由の Qwen Edit Uncensored（2026-12-27〜顔ハメ。/image/multi-edit） */
  veniceQwenEditUncensored: "venice/qwen-edit-uncensored",
  openaiGptImage15: "gpt-image-1.5",
  atlasWan26ImageEdit: "alibaba/wan-2.6/image-edit",
  falFaceSwap: "fal-ai/face-swap",
  falInstantId: "fal-ai/instant-id",
  falFluxDev: "fal-ai/flux/dev",
  mosaicLocal: "local/sharp-mosaic",
  /** 高精度モザイク: Siray の画像対応 LLM（Grok 4.1 fast）で部位を検出し、モザイクは sharp で合成 */
  mosaicAiDetect: "x-ai/grok-4.1-fast-non-reasoning",
  grokImagineVideo: "xai/grok-imagine-video/image-to-video",
  grokImagineVideoV15: "xai/grok-imagine-video/v1.5/image-to-video",
  seedance20FastI2V: "bytedance/seedance-2.0/fast/image-to-video",
  /** Siray（siray.ai）経由の Wan 3.0 ref2v Spicy（参照画像 → 動画） */
  sirayWan30Ref2V: "alibaba/wan-3.0-ref2v-spicy",
  /** Siray（siray.ai）経由の Wan 3.0 i2v Spicy（スタートフレーム画像 → 動画。エンドフレーム任意） */
  sirayWan30I2V: "alibaba/wan-3.0-i2v-spicy",
  atlasWan22TurboSpicyI2V: "atlascloud/wan-2.2-turbo-spicy/image-to-video",
  atlasWan26SpicyI2V: "atlascloud/wan-2.6-spicy/image-to-video",
  atlasWan26FlashI2V: "alibaba/wan-2.6/image-to-video-flash",
} as const;

const LABELS: Record<string, string> = {
  [MODEL_IDS.grokImagineEditV20]: "Grok Imagine 2.0 (fal)",
  [MODEL_IDS.sirayGrokImagineImage2I2I]: "Grok Imagine 2.0 (Siray)",
  [MODEL_IDS.qwenImage2Edit]: "Qwen Image Edit 2.0 (fal)",
  [MODEL_IDS.seedreamV5ProEdit]: "Seedream 5.0 Pro (fal)",
  [MODEL_IDS.seedreamV55Edit]: "Seedream 5.5 (fal)",
  [MODEL_IDS.fluxKontextMulti]: "FLUX.1 Kontext multi (fal)",
  [MODEL_IDS.flux2Edit]: "FLUX.2 dev (fal)",
  [MODEL_IDS.flux2TurboEdit]: "FLUX.2 turbo (fal)",
  [MODEL_IDS.spicySeedreamEdit]: "Spicy Seedream 5.0 Pro (SpicyAPI・旧)",
  [MODEL_IDS.sirayWanSeedream5I2I]: "Spicy Seedream 5.0 Pro (Siray)",
  [MODEL_IDS.siraySeedream55I2I]: "Spicy Seedream 5.5 (Siray)",
  [MODEL_IDS.sirayQwenImage3EditSpicy]: "Qwen Image 3 Edit Spicy (Siray)",
  [MODEL_IDS.sirayQwenImage3ProEditSpicy]: "Qwen Image 3 Pro Edit Spicy (Siray)",
  [MODEL_IDS.veniceQwenEditUncensored]: "Qwen Edit 無検閲 (Venice)",
  [MODEL_IDS.openaiGptImage15]: "GPT Image 1.5 (OpenAI)",
  [MODEL_IDS.atlasWan26ImageEdit]: "旧・Wan 2.6 編集 (Atlas Cloud)",
  [MODEL_IDS.falFaceSwap]: "face-swap (fal)",
  [MODEL_IDS.falInstantId]: "instant-id (fal)",
  [MODEL_IDS.falFluxDev]: "FLUX dev (fal)",
  [MODEL_IDS.mosaicLocal]: "モザイク（サーバー内処理）",
  [MODEL_IDS.mosaicAiDetect]: "高精度モザイク AI 検出 (Siray Grok 4.1 fast)",
  [MODEL_IDS.grokImagineVideo]: "Grok 動画 (fal)",
  [MODEL_IDS.grokImagineVideoV15]: "Grok v1.5 動画 (fal)",
  [MODEL_IDS.seedance20FastI2V]: "Seedance 2.0 fast 動画 (fal)",
  [MODEL_IDS.sirayWan30Ref2V]: "Wan-3.0 ref2v 動画 (Siray)",
  [MODEL_IDS.sirayWan30I2V]: "Wan-3.0 i2v（スタートフレーム）動画 (Siray)",
  [MODEL_IDS.atlasWan22TurboSpicyI2V]: "旧・Wan-2.2 Turbo 動画 (Atlas Cloud)",
  [MODEL_IDS.atlasWan26SpicyI2V]: "旧・Wan-2.6 動画 (Atlas Cloud)",
  [MODEL_IDS.atlasWan26FlashI2V]: "旧・Wan-2.6 Flash 動画 (Atlas Cloud)",
};

export function modelLabel(modelId: string | null | undefined): string {
  if (!modelId) return "";
  return LABELS[modelId] ?? modelId;
}

/** Wan 3.0 ref2v の課金対象になる入力動画の秒数（合計を 5 秒で頭打ち、切り上げ） */
export const WAN_INPUT_VIDEO_BILLABLE_CAP_SEC = 5;
export function wanBillableInputVideoSec(totalSec: number | null | undefined): number {
  const n = Number(totalSec ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(WAN_INPUT_VIDEO_BILLABLE_CAP_SEC, Math.ceil(n));
}

function round6(value: number) {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * モデルと設定から 1 回分の実費（USD）を計算する。
 * 料金が不明なものは usd: null（画面では「—」）。
 */
export function computeGenerationCost(info: GenerationCostInfo): CostResult {
  const label = modelLabel(info.model_id);
  const inputs = Math.max(1, Number(info.input_images ?? 1) || 1);
  const resolution = (info.resolution ?? "").toLowerCase();

  if (typeof info.provider_cost_usd === "number" && Number.isFinite(info.provider_cost_usd)) {
    return { usd: round6(info.provider_cost_usd), estimated: Boolean(info.estimated), label, note: "API 返却の請求額" };
  }

  switch (info.model_id) {
    // fal: $0.04(low)/$0.06(medium) per image 1K、$0.06(low)/$0.08(medium) per image 2K、+ $0.01 per input image
    // quality "auto" は編集では medium（fal スキーマの説明より）
    case MODEL_IDS.grokImagineEditV20: {
      if (resolution === "2k") return { usd: round6(0.08 + 0.01 * inputs), estimated: false, label };
      if (resolution === "1.5k") return { usd: null, estimated: false, label, note: "1.5k の料金は公式に記載なし" };
      return { usd: round6(0.06 + 0.01 * inputs), estimated: false, label };
    }
    // Siray Grok Imagine Image 2 i2i: 画質 medium で 1k $0.042 / 1.5k $0.049 / 2k $0.056 per 枚、
    // 入力画像は 1 枚目を含めて 1 枚ごとに $0.007（Siray の 30% オフ価格。2026-12-13 時点）。
    case MODEL_IDS.sirayGrokImagineImage2I2I: {
      const base = resolution === "2k" ? 0.056 : resolution === "1.5k" ? 0.049 : 0.042;
      return { usd: round6(base + 0.007 * inputs), estimated: false, label };
    }
    // fal: $0.035 per image
    case MODEL_IDS.qwenImage2Edit:
      return { usd: 0.035, estimated: false, label };
    // fal: $0.04 per image
    case MODEL_IDS.fluxKontextMulti:
      return { usd: 0.04, estimated: false, label };
    // fal: 仮価格 $0.0675（〜1536x1536）/ $0.135（〜2048x2048）。既定 image_size は auto_2K なので $0.135 と推定。
    // 追加の入力画像は 1 枚 $0.0045。
    case MODEL_IDS.seedreamV5ProEdit:
      return { usd: round6(0.135 + 0.0045 * (inputs - 1)), estimated: true, label, note: "仮価格・既定 auto_2K 前提" };
    // fal FLUX.2: 入力・出力のメガピクセルごと。入力は 1MP にリサイズ。
    case MODEL_IDS.flux2Edit:
    case MODEL_IDS.flux2TurboEdit: {
      const rate = info.model_id === MODEL_IDS.flux2Edit ? 0.012 : 0.008;
      const outMp = typeof info.output_megapixels === "number" && info.output_megapixels > 0 ? info.output_megapixels : 1;
      return {
        usd: round6(rate * (inputs + outMp)),
        estimated: Boolean(info.estimated),
        label,
      };
    }
    // fal Seedream 5.5 Edit: 1k / 1.5k $0.03、2k $0.0525、4k $0.1185 per 出力。入力画像は 1 枚ごとに $0.012（1 枚目も含む）。
    case MODEL_IDS.seedreamV55Edit: {
      const base = resolution === "2k" ? 0.0525 : 0.03;
      return { usd: round6(base + 0.012 * inputs), estimated: false, label };
    }
    // Siray Seedream 5.0 Pro i2i Spicy: 1k 階層 $0.045 / 2k 階層 $0.09 per 枚、2 枚目以降の入力画像は 1 枚 $0.003
    case MODEL_IDS.sirayWanSeedream5I2I: {
      const base = resolution === "2k" ? 0.09 : 0.045;
      return { usd: round6(base + 0.003 * (inputs - 1)), estimated: false, label };
    }
    // Siray Seedream 5.5 i2i Spicy: 1k 階層 $0.02 / 2k 階層 $0.035 per 枚、入力画像は 1 枚目を含めて 1 枚 $0.008
    case MODEL_IDS.siraySeedream55I2I: {
      const base = resolution === "2k" ? 0.035 : 0.02;
      return { usd: round6(base + 0.008 * inputs), estimated: false, label };
    }
    // Siray Qwen Image 3 Edit Spicy: 1k / 2k とも $0.035 per 枚、入力画像は 1 枚ごとに $0.00345（https://siray.ai/pricing 2026-12-27 時点）
    case MODEL_IDS.sirayQwenImage3EditSpicy:
      return { usd: round6(0.035 + 0.00345 * inputs), estimated: false, label };
    // Siray Qwen Image 3 Pro Edit Spicy: 1k $0.046 / 2k $0.086 per 枚、入力画像は 1 枚ごとに $0.00345（https://siray.ai/pricing 2026-12-27 時点）
    case MODEL_IDS.sirayQwenImage3ProEditSpicy: {
      const base = resolution === "2k" ? 0.086 : 0.046;
      return { usd: round6(base + 0.00345 * inputs), estimated: false, label };
    }
    // Venice Qwen Edit Uncensored: $0.04 / edit（https://docs.venice.ai/models/qwen-edit-uncensored）
    case MODEL_IDS.veniceQwenEditUncensored:
      return { usd: 0.04, estimated: false, label };
    // Siray Wan 3.0 ref2v Spicy: 秒単価 480p $0.045 / 720p $0.09 / 1080p $0.18。
    // 公式: 「入力動画と出力動画の両方を秒数で課金。課金秒数 = 入力動画の長さ（最大 5 秒）+ 出力動画の長さ」。
    // 入力動画 1 秒あたりの単価は出力と同じ（表: 2 秒 480p = $0.09 + $0.045/入力秒）。
    // 公式の料金表に「$0.067/$0.134/$0.269（定価？）」と「$0.045/$0.09/$0.18」の 2 系統が併記されているため、
    // 低い方を採用し、推定扱い（画面では「約」）にする。
    case MODEL_IDS.sirayWan30Ref2V: {
      const d = Number(info.duration_sec ?? 0);
      if (!d) return { usd: null, estimated: false, label, note: "秒数不明" };
      const rate = resolution === "1080p" ? 0.18 : resolution === "720p" ? 0.09 : 0.045;
      const inSec = wanBillableInputVideoSec(info.input_video_sec);
      return { usd: round6(rate * (d + inSec)), estimated: true, label, note: "公式料金表の併記価格のうち低い方で推定（入力動画秒を含む）" };
    }
    // Siray Wan 3.0 i2v Spicy: 出力秒数だけの課金。秒単価は ref2v と同じ 480p $0.045 / 720p $0.09 / 1080p $0.18。
    // 出典: https://siray.ai/pricing （"This model is billed by the output video duration in seconds."）
    // 入力画像（スタート／エンド）・音声・プロンプト拡張による加算はない。ref2v と同じく定価と併記の低い方を採用。
    case MODEL_IDS.sirayWan30I2V: {
      const d = Number(info.duration_sec ?? 0);
      if (!d) return { usd: null, estimated: false, label, note: "秒数不明" };
      const rate = resolution === "1080p" ? 0.18 : resolution === "720p" ? 0.09 : 0.045;
      return { usd: round6(rate * d), estimated: true, label, note: "公式料金表の併記価格のうち低い方で推定（出力秒数のみ課金）" };
    }
    // SpicyAPI（旧）: 1k $0.036 / 1.5k $0.04 / 2k $0.072 per 枚
    case MODEL_IDS.spicySeedreamEdit: {
      if (resolution === "2k") return { usd: 0.072, estimated: false, label };
      if (resolution === "1.5k") return { usd: 0.04, estimated: false, label };
      return { usd: 0.036, estimated: false, label };
    }
    // 【旧】Atlas Cloud（2026-12 に削除）: $0.021 per image。過去の履歴のコスト表示のために残す
    case MODEL_IDS.atlasWan26ImageEdit:
      return { usd: 0.021, estimated: false, label };
    // サーバー内の sharp 処理なので外部 API 料金なし
    case MODEL_IDS.mosaicLocal:
      return { usd: 0, estimated: false, label };
    // 高精度モザイクの AI 検出: 画像入力 約 900 トークン + 出力 約 100〜600 トークン
    // （Siray の Grok 4.1 fast: 入力 $0.20 / 出力 $0.50 per 1M トークン想定）で 1 回 約 $0.001。余裕を見て $0.002 の推定値。
    case MODEL_IDS.mosaicAiDetect:
      return { usd: 0.002, estimated: true, label, note: "トークン課金のため 1 回あたりの推定値" };
    // fal flux/dev: $0.025 / メガピクセル（切り上げ）。text-to-image は portrait_4_3（約 0.8MP）→ 1MP 扱い
    case MODEL_IDS.falFluxDev:
      return { usd: 0.025, estimated: false, label };
    // Atlas Cloud Wan 2.2 Turbo（Spicy）: $0.02 × 秒数（最低 5 秒）× 解像度係数（480p=1 / 720p=2 / 1080p=3）
    // 出典: https://www.atlascloud.ai/models/atlascloud/wan-2.2-turbo/image-to-video （Turbo 本体の料金表）
    //       https://static.atlascloud.ai/model/readme/atlascloud-wan-2.2-turbo-spicy-infinite-image-to-video.md （Spicy Infinite 版・同式）
    // Spicy（非 Infinite）版そのものの料金ページは確認できなかったため、同じ式で推定扱い。
    case MODEL_IDS.atlasWan22TurboSpicyI2V: {
      const d = Number(info.duration_sec ?? 0);
      if (!d) return { usd: null, estimated: false, label, note: "秒数不明" };
      const factor = resolution === "1080p" ? 3 : resolution === "720p" ? 2 : 1;
      return { usd: round6(0.02 * Math.max(5, d) * factor), estimated: true, label, note: "Turbo / Spicy Infinite の料金式から推定" };
    }
    // Atlas Cloud Wan 2.6 Spicy: $0.10/秒（720p）× 秒数（最低 5 秒）× 解像度係数
    //   1080p=1.5 / 1080p-sr=1.2 / 1440p-sr=2.1333（480p は提供なし）。アカウント割引前の定価。
    // 出典: https://static.atlascloud.ai/model/readme/atlascloud-wan-2.6-spicy-image-to-video.md
    case MODEL_IDS.atlasWan26SpicyI2V: {
      const d = Number(info.duration_sec ?? 0);
      if (!d) return { usd: null, estimated: false, label, note: "秒数不明" };
      const factor =
        resolution === "1440p-sr" ? 2.1333 :
        resolution === "1080p-sr" ? 1.2 :
        resolution === "1080p" ? 1.5 : 1;
      return { usd: round6(0.1 * Math.max(5, d) * factor), estimated: false, label };
    }
    // Atlas Cloud Wan 2.6 I2V Flash: 公式ページ内で価格が食い違っている。
    //   モデルページの表: 720p $0.25/5s（= $0.05/秒）、1080p $0.375/5s（= $0.075/秒）、最低 2 秒
    //   Wan 2.6 一覧ページ: Image-to-video $0.07/秒（定価 $0.10/秒）
    // 保守的に高い方の $0.07/秒（720p）、1080p はその 1.5 倍で見積もり、推定扱いにする。
    // 出典: https://www.atlascloud.ai/models/alibaba/wan-2.6/image-to-video-flash , https://www.atlascloud.ai/models/wan2.6
    case MODEL_IDS.atlasWan26FlashI2V: {
      const d = Number(info.duration_sec ?? 0);
      if (!d) return { usd: null, estimated: false, label, note: "秒数不明" };
      const rate = resolution === "1080p" ? 0.105 : 0.07;
      return { usd: round6(rate * Math.max(2, d)), estimated: true, label, note: "公式ページ内の価格差のうち高い方で推定" };
    }
    // fal Grok 動画: 480p $0.05/秒、720p $0.07/秒、+ 入力画像 $0.002
    case MODEL_IDS.grokImagineVideo: {
      const d = Number(info.duration_sec ?? 0);
      if (!d) return { usd: null, estimated: false, label, note: "秒数不明" };
      const rate = resolution === "480p" ? 0.05 : 0.07;
      return { usd: round6(rate * d + 0.002), estimated: false, label };
    }
    // fal Grok v1.5 動画: 480p $0.08/秒、720p $0.14/秒、1080p $0.25/秒
    case MODEL_IDS.grokImagineVideoV15: {
      const d = Number(info.duration_sec ?? 0);
      if (!d) return { usd: null, estimated: false, label, note: "秒数不明" };
      const rate = resolution === "480p" ? 0.08 : resolution === "1080p" ? 0.25 : 0.14;
      return { usd: round6(rate * d), estimated: false, label };
    }
    // fal Seedance 2.0 fast: 720p $0.2419/秒（トークン課金）。他解像度は不明
    case MODEL_IDS.seedance20FastI2V: {
      const d = Number(info.duration_sec ?? 0);
      if (!d || resolution !== "720p") return { usd: null, estimated: false, label, note: "720p 以外は不明" };
      return { usd: round6(0.2419 * d), estimated: false, label };
    }
    // OpenAI gpt-image-1.5 は 2026-12-01 に停止。トークン課金でサイズ依存のため不明扱い
    case MODEL_IDS.openaiGptImage15:
    default:
      return { usd: null, estimated: false, label, note: "料金不明" };
  }
}

/** settings に保存するコスト情報を作る */
export function buildCostSettings(
  mediaType: "image" | "video",
  info: GenerationCostInfo,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const cost = computeGenerationCost(info);
  return {
    ...base,
    media_type: mediaType,
    model_id: info.model_id,
    cost_usd: cost.usd,
    cost_estimated: cost.estimated,
    cost_detail: {
      v: COST_SCHEMA_VERSION,
      resolution: info.resolution ?? null,
      duration_sec: info.duration_sec ?? null,
      input_images: info.input_images ?? null,
      input_video_sec: info.input_video_sec ?? null,
      output_megapixels: info.output_megapixels ?? null,
    },
  };
}

export type ResolvedHistoryCost = {
  usd: number | null;
  estimated: boolean;
  model_id: string | null;
  model_label: string;
};

function toNumberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/**
 * 履歴 1 件のコストを決める。
 * 1. 専用カラム cost_usd（マイグレーション後）
 * 2. settings.cost_usd（生成時に記録）
 * 3. どちらも無い古い行: プロンプトの接頭辞から機能が一意に分かる場合だけ推定
 */
export function resolveHistoryCost(row: {
  prompt: string | null;
  settings?: unknown;
  cost_usd?: unknown;
  model_id?: unknown;
}): ResolvedHistoryCost {
  const settings = row.settings && typeof row.settings === "object" ? (row.settings as Record<string, unknown>) : {};
  const columnCost = toNumberOrNull(row.cost_usd);
  const settingsCost = toNumberOrNull(settings.cost_usd);
  const modelId =
    (typeof row.model_id === "string" && row.model_id) ||
    (typeof settings.model_id === "string" && settings.model_id) ||
    null;

  if (columnCost !== null) {
    return { usd: columnCost, estimated: Boolean(settings.cost_estimated), model_id: modelId, model_label: modelLabel(modelId) };
  }
  if (settingsCost !== null) {
    return { usd: settingsCost, estimated: Boolean(settings.cost_estimated), model_id: modelId, model_label: modelLabel(modelId) };
  }
  // 記録はあるが料金不明（cost_usd: null）の場合
  if (modelId) {
    return { usd: null, estimated: false, model_id: modelId, model_label: modelLabel(modelId) };
  }

  return estimateOldRowCost(row.prompt);
}

/** 古い行: 履歴のプロンプト接頭辞から機能を判定して推定する */
export function estimateOldRowCost(prompt: string | null): ResolvedHistoryCost {
  const text = (prompt ?? "").trim();
  if (text.startsWith("モザイク加工")) {
    const cost = computeGenerationCost({ model_id: MODEL_IDS.mosaicLocal });
    return { usd: cost.usd, estimated: false, model_id: MODEL_IDS.mosaicLocal, model_label: cost.label };
  }
  if (text.startsWith("Wan-2.6編集")) {
    const cost = computeGenerationCost({ model_id: MODEL_IDS.atlasWan26ImageEdit });
    return { usd: cost.usd, estimated: true, model_id: MODEL_IDS.atlasWan26ImageEdit, model_label: cost.label };
  }
  return { usd: null, estimated: false, model_id: null, model_label: "" };
}

export function formatUsd(usd: number | null | undefined, estimated = false): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "—";
  const digits = usd !== 0 && Math.abs(usd) < 0.01 ? 4 : 3;
  return `${estimated ? "約" : ""}$${usd.toFixed(digits)}`;
}
