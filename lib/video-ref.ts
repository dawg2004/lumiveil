// 動画生成（Siray Wan 3.0 ref2v）の参照画像・参照動画に関する共通の上限と検証。
// クライアント（app/page.tsx / components/VideoRefPanel.tsx）とサーバー（app/api/siray-video/*）の両方から使う。
// Vercel のサーバーレス関数はリクエスト本文が約 4.5MB までなので、参照ファイルは API 本体には載せず、
// ブラウザから Supabase Storage へ署名付き URL で直接アップロードし、公開 URL だけをルートに渡す。

export const REF_BUCKET = "generated-images";
/** 参照ファイルを置くフォルダ。refs/{userId}/{uuid}.{ext}。生成の終了時にサーバーが削除する。 */
export const REF_FOLDER = "refs";

export const MAX_REF_IMAGES = 10;
export const MAX_REF_VIDEOS = 5;
export const MAX_REF_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_REF_VIDEO_BYTES = 50 * 1024 * 1024;
/** 参照動画 1 本あたりの長さ（秒） */
export const MIN_REF_VIDEO_SEC = 2;
export const MAX_REF_VIDEO_SEC = 30;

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

export type RefKind = "image" | "video";

export function refExtension(kind: RefKind, contentType: string): string | null {
  const type = contentType.toLowerCase().split(";")[0].trim();
  return (kind === "image" ? REF_IMAGE_TYPES : REF_VIDEO_TYPES)[type] ?? null;
}

export function refMaxBytes(kind: RefKind): number {
  return kind === "image" ? MAX_REF_IMAGE_BYTES : MAX_REF_VIDEO_BYTES;
}

export function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + "MB" : Math.max(1, Math.round(bytes / 1024)) + "KB";
}

/** ファイルの種類・サイズを検証し、問題があれば日本語のエラーメッセージを返す（問題なしは null）。 */
export function validateRefFile(kind: RefKind, file: { name: string; type: string; size: number }): string | null {
  if (!refExtension(kind, file.type)) {
    return kind === "image"
      ? `「${file.name}」は参照画像に使えない形式です（JPEG / PNG / WebP のみ）。`
      : `「${file.name}」は参照動画に使えない形式です（MP4 / MOV のみ）。`;
  }
  const max = refMaxBytes(kind);
  if (file.size > max) {
    return `「${file.name}」は大きすぎます（${formatBytes(file.size)}）。${kind === "image" ? "参照画像" : "参照動画"}は1つ ${formatBytes(max)} までです。`;
  }
  if (file.size <= 0) return `「${file.name}」は空のファイルです。`;
  return null;
}

/** 参照ファイルの公開 URL の接頭辞（そのユーザー専用フォルダ）。 */
export function refPublicPrefix(supabaseUrl: string, userId: string): string {
  return `${supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/public/${REF_BUCKET}/${REF_FOLDER}/${userId}/`;
}

/** URL が「自分のストレージの自分のフォルダ」の中の安全なファイルか。 */
export function isOwnRefUrl(url: unknown, prefix: string): url is string {
  if (typeof url !== "string" || !url.startsWith(prefix)) return false;
  const rest = url.slice(prefix.length);
  return /^[0-9a-f-]{36}\.(jpg|png|webp|mp4|mov)$/i.test(rest);
}

/** 参照URLから Storage 上のパス（refs/...）を取り出す */
export function refStoragePath(url: string): string | null {
  const marker = `/public/${REF_BUCKET}/`;
  const i = url.indexOf(marker);
  return i >= 0 ? url.slice(i + marker.length) : null;
}
