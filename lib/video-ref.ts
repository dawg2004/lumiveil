// 動画生成（Siray Wan 3.0 ref2v）の参照画像・参照動画・参照音声に関する共通の上限と検証。
// クライアント（app/page.tsx / components/VideoRefPanel.tsx）とサーバー（app/api/siray-video/*）の両方から使う。
// Vercel のサーバーレス関数はリクエスト本文が約 4.5MB までなので、参照ファイルは API 本体には載せず、
// ブラウザから Supabase Storage（R2 設定時は Cloudflare R2）へ署名付き URL で直接アップロードし、公開 URL だけをルートに渡す。

export const REF_BUCKET = "generated-images";
/** 参照ファイルを置くフォルダ。refs/{userId}/{uuid}.{ext}。生成の終了時にサーバーが削除する。 */
export const REF_FOLDER = "refs";

export const MAX_REF_IMAGES = 10;
export const MAX_REF_VIDEOS = 5;
export const MAX_REF_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_REF_VIDEO_BYTES = 50 * 1024 * 1024;
/** 参照動画 1 本あたりの長さ（秒）。Wan 3.0 公式: 1 本 1〜15 秒 */
export const MIN_REF_VIDEO_SEC = 1;
export const MAX_REF_VIDEO_SEC = 15;
/** 参照動画の合計の長さ（秒）。Wan 3.0 公式: 合計 15 秒まで */
export const MAX_REF_VIDEO_TOTAL_SEC = 15;
/** 参照動画を入れたとき、参照動画の合計 + 出力秒数の上限（秒） */
export const WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC = 30;
/** 長さ判定の許容誤差（秒）。ファイルの実長がわずかにずれることがあるため */
export const REF_DURATION_TOLERANCE_SEC = 0.1;
/** 参照音声（MP3 / WAV）の上限。ref2v の audios は最大 5 つ */
export const MAX_REF_AUDIOS = 5;
export const MAX_REF_AUDIO_BYTES = 15 * 1024 * 1024;
/** 参照音声 1 つあたりの長さ（秒）。Wan 3.0 公式: 1 つ 1〜15 秒 */
export const MIN_REF_AUDIO_SEC = 1;
export const MAX_REF_AUDIO_SEC = 15;
/** 参照音声の合計の長さ（秒）。Wan 3.0 公式: 合計 15 秒まで */
export const MAX_REF_AUDIO_TOTAL_SEC = 15;

/** Wan 3.0 の出力秒数（API は 2〜30 の整数） */
export const WAN_MIN_DURATION = 2;
export const WAN_MAX_DURATION = 30;

export const REF_IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};
export const REF_VIDEO_TYPES: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
};

export const REF_AUDIO_TYPES: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mpeg3": "mp3",
  "audio/x-mpeg": "mp3",
  "audio/x-mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/vnd.wave": "wav",
  "audio/x-pn-wav": "wav",
};

export type RefKind = "image" | "video" | "audio";

export const REF_KIND_LABEL: Record<RefKind, string> = {
  image: "参照画像",
  video: "参照動画",
  audio: "参照音声",
};

export function refExtension(kind: RefKind, contentType: string): string | null {
  const type = contentType.toLowerCase().split(";")[0].trim();
  return (kind === "image" ? REF_IMAGE_TYPES : kind === "video" ? REF_VIDEO_TYPES : REF_AUDIO_TYPES)[type] ?? null;
}

/**
 * 参照音声の種類（mp3 / wav）。MIME で判定し、MIME が空・不明（application/octet-stream など）なら拡張子で判定する。
 */
export function refAudioExtension(file: { name: string; type: string }): "mp3" | "wav" | null {
  const byType = refExtension("audio", file.type || "");
  if (byType === "mp3" || byType === "wav") return byType;
  const type = (file.type || "").toLowerCase().split(";")[0].trim();
  const unknownType = type === "" || type === "application/octet-stream" || type === "binary/octet-stream";
  if (!unknownType) return null;
  const name = file.name.toLowerCase();
  return name.endsWith(".mp3") ? "mp3" : name.endsWith(".wav") ? "wav" : null;
}

/** 参照音声をストレージに保存するときの Content-Type（標準的な値にそろえる） */
export function refAudioContentType(ext: "mp3" | "wav"): string {
  return ext === "mp3" ? "audio/mpeg" : "audio/wav";
}

export function refMaxBytes(kind: RefKind): number {
  return kind === "image" ? MAX_REF_IMAGE_BYTES : kind === "video" ? MAX_REF_VIDEO_BYTES : MAX_REF_AUDIO_BYTES;
}

export function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + "MB" : Math.max(1, Math.round(bytes / 1024)) + "KB";
}

/** ファイルの種類・サイズを検証し、問題があれば日本語のエラーメッセージを返す（問題なしは null）。 */
export function validateRefFile(kind: RefKind, file: { name: string; type: string; size: number }): string | null {
  const typeOk = kind === "audio" ? Boolean(refAudioExtension(file)) : Boolean(refExtension(kind, file.type));
  if (!typeOk) {
    return kind === "image"
      ? `「${file.name}」は参照画像に使えない形式です（JPEG / PNG / WebP のみ）。`
      : kind === "video"
        ? `「${file.name}」は参照動画に使えない形式です（MP4 / MOV のみ）。`
        : `「${file.name}」は参照音声に使えない形式です（MP3 / WAV のみ）。`;
  }
  const max = refMaxBytes(kind);
  if (file.size > max) {
    return `「${file.name}」は大きすぎます（${formatBytes(file.size)}）。${REF_KIND_LABEL[kind]}は1つ ${formatBytes(max)} までです。`;
  }
  if (file.size <= 0) return `「${file.name}」は空のファイルです。`;
  return null;
}

/** 参照ファイルの公開 URL の接頭辞（そのユーザー専用フォルダ）。 */
export function refPublicPrefix(supabaseUrl: string, userId: string): string {
  return `${supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/public/${REF_BUCKET}/${REF_FOLDER}/${userId}/`;
}

/** R2 に保存した参照ファイルの公開 URL の接頭辞（そのユーザー専用フォルダ）。 */
export function refR2PublicPrefix(r2PublicBase: string, userId: string): string {
  return `${r2PublicBase.replace(/\/+$/, "")}/${REF_FOLDER}/${userId}/`;
}

/** URL が「自分のストレージの自分のフォルダ」の中の安全なファイルか（接頭辞は複数指定でき、どれかに一致すればよい）。 */
export function isOwnRefUrl(url: unknown, prefix: string | string[]): url is string {
  if (typeof url !== "string") return false;
  const matched = (Array.isArray(prefix) ? prefix : [prefix]).find((p) => p.length > 0 && url.startsWith(p));
  if (!matched) return false;
  const rest = url.slice(matched.length);
  return /^[0-9a-f-]{36}\.(jpg|png|webp|mp4|mov|mp3|wav)$/i.test(rest);
}

