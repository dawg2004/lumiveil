// 動画生成の「生成時の設定」を generation_history.settings（jsonb）に保存し、履歴画面で表示・再生成に使うための共通処理。
// settings.video_params に入れる（コスト計算用のフィールドと同じ jsonb なので DB マイグレーションは不要）。
// 古い履歴には video_params が無いので、cost_detail と seed から分かる範囲だけ復元する。

export type VideoHistoryModel = "grok" | "grok_v15" | "seedance" | "siray_wan30";

export type VideoHistoryParams = {
  model?: VideoHistoryModel;
  /** ユーザーが入力したプロンプト（モデル名の接頭辞なし） */
  prompt?: string;
  duration?: number;
  resolution?: string;
  aspect_ratio?: string;
  audio_enable?: boolean;
  prompt_expansion_enable?: boolean;
  seed?: number;
  ref_image_count?: number;
  ref_video_count?: number;
  ref_video_sec?: number;
  /** 参照音声（MP3 / WAV）の数。リファレンスのときだけ */
  ref_audio_count?: number;
  /** Wan-3.0 で元画像をどう使ったか。"start" = スタートフレーム（i2v）、未指定 = リファレンス（ref2v） */
  image_mode?: "reference" | "start";
  /** スタートフレームのとき、エンドフレーム画像も使ったか */
  has_end_frame?: boolean;
};

const MODEL_KEYS: VideoHistoryModel[] = ["grok", "grok_v15", "seedance", "siray_wan30"];

export const VIDEO_HISTORY_MODEL_LABEL: Record<VideoHistoryModel, string> = {
  grok: "Grok",
  grok_v15: "Grok v1.5",
  seedance: "Seedance 2",
  siray_wan30: "Wan-3.0",
};

function modelFromModelId(modelId: unknown): VideoHistoryModel | undefined {
  if (typeof modelId !== "string") return undefined;
  if (modelId === "alibaba/wan-3.0-ref2v-spicy" || modelId === "alibaba/wan-3.0-i2v-spicy") return "siray_wan30";
  if (modelId === "xai/grok-imagine-video/image-to-video") return "grok";
  if (modelId === "xai/grok-imagine-video/v1.5/image-to-video") return "grok_v15";
  if (modelId === "bytedance/seedance-2.0/fast/image-to-video") return "seedance";
  return undefined;
}

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** generation_history.settings から動画の生成設定を取り出す。何も分からなければ null。 */
export function readVideoHistoryParams(settings: unknown): VideoHistoryParams | null {
  if (!settings || typeof settings !== "object") return null;
  const s = settings as Record<string, unknown>;
  const out: VideoHistoryParams = {};

  const raw = s.video_params && typeof s.video_params === "object" ? (s.video_params as Record<string, unknown>) : null;
  if (raw) {
    if (typeof raw.model === "string" && (MODEL_KEYS as string[]).includes(raw.model)) out.model = raw.model as VideoHistoryModel;
    if (typeof raw.prompt === "string") out.prompt = raw.prompt;
    if (typeof raw.resolution === "string") out.resolution = raw.resolution;
    if (typeof raw.aspect_ratio === "string") out.aspect_ratio = raw.aspect_ratio;
    if (typeof raw.audio_enable === "boolean") out.audio_enable = raw.audio_enable;
    if (typeof raw.prompt_expansion_enable === "boolean") out.prompt_expansion_enable = raw.prompt_expansion_enable;
    if (raw.image_mode === "start" || raw.image_mode === "reference") out.image_mode = raw.image_mode;
    if (typeof raw.has_end_frame === "boolean") out.has_end_frame = raw.has_end_frame;
    for (const k of ["duration", "seed", "ref_image_count", "ref_video_count", "ref_video_sec", "ref_audio_count"] as const) {
      const n = num(raw[k]);
      if (n !== undefined) out[k] = n;
    }
  }

  // 古い履歴: 料金計算用に保存していた情報から補う
  if (!out.model) out.model = modelFromModelId(s.model_id);
  if (out.image_mode === undefined && s.model_id === "alibaba/wan-3.0-i2v-spicy") out.image_mode = "start";
  const detail = s.cost_detail && typeof s.cost_detail === "object" ? (s.cost_detail as Record<string, unknown>) : null;
  if (detail) {
    if (out.duration === undefined) out.duration = num(detail.duration_sec);
    if (out.resolution === undefined && typeof detail.resolution === "string") out.resolution = detail.resolution;
    if (out.ref_image_count === undefined && out.model === "siray_wan30") out.ref_image_count = num(detail.input_images);
    if (out.ref_video_sec === undefined) out.ref_video_sec = num(detail.input_video_sec);
  }
  if (out.seed === undefined) out.seed = num(s.seed);

  return Object.keys(out).length > 0 ? out : null;
}

/** 履歴に出す 1 行の要約。例: Wan-3.0・10秒・720p・音声あり・拡張オフ・シード123456・参照 画像3/動画1 */
export function formatVideoHistoryParams(p: VideoHistoryParams): string {
  const parts: string[] = [];
  if (p.model) parts.push(VIDEO_HISTORY_MODEL_LABEL[p.model]);
  if (p.duration !== undefined && p.duration > 0) parts.push(p.duration + "秒");
  if (p.resolution) parts.push(p.resolution);
  if (p.aspect_ratio && p.aspect_ratio !== "adaptive" && p.aspect_ratio !== "auto") parts.push(p.aspect_ratio);
  if (p.audio_enable !== undefined) parts.push(p.audio_enable ? "音声あり" : "音声なし");
  if (p.prompt_expansion_enable !== undefined) parts.push(p.prompt_expansion_enable ? "拡張オン" : "拡張オフ");
  if (p.seed !== undefined) parts.push("シード" + p.seed);
  if (p.image_mode === "start") {
    parts.push(p.has_end_frame ? "スタート＋エンドフレーム" : "スタートフレーム");
  } else if (p.model === "siray_wan30" || p.ref_video_count !== undefined) {
    const refs: string[] = [];
    if (p.ref_image_count !== undefined) refs.push("画像" + p.ref_image_count);
    if (p.ref_video_count !== undefined) refs.push("動画" + p.ref_video_count);
    if (p.ref_audio_count !== undefined && p.ref_audio_count > 0) refs.push("音声" + p.ref_audio_count);
    if (refs.length > 0) parts.push("参照 " + refs.join("/"));
  }
  return parts.join("・");
}
