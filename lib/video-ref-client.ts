// ブラウザ専用: 動画生成の参照画像・参照動画・参照音声をストレージへ直接アップロードする。
// サーバー（/api/siray-video/upload-url）が R2 用の署名付き PUT URL を返したら R2 へ PUT し、
// それ以外（R2 未設定）は従来どおり Supabase Storage の署名付き URL へアップロードする。
// （API ルートの本文 約 4.5MB 制限を避けるため。署名付き URL は /api/siray-video/upload-url が発行する）
import { createClient } from "@/lib/supabase";
import { prepareImageForUpload } from "@/lib/prepare-upload-image";
import { MAX_REF_IMAGE_BYTES, REF_BUCKET, refAudioContentType, refAudioExtension, refExtension, validateRefFile, type RefKind } from "@/lib/video-ref";

function guessContentType(file: File, kind: RefKind): string {
  // 音声は MIME の表記ゆれ（audio/x-wav など）があるので、標準の audio/mpeg / audio/wav にそろえて保存する
  if (kind === "audio") {
    const ext = refAudioExtension(file);
    if (ext) return refAudioContentType(ext);
  }
  if (file.type && refExtension(kind, file.type)) return file.type;
  const name = file.name.toLowerCase();
  if (kind === "video") return name.endsWith(".mov") ? "video/quicktime" : "video/mp4";
  return name.endsWith(".png") ? "image/png" : name.endsWith(".webp") ? "image/webp" : "image/jpeg";
}

/** 参照画像として使えない形式（AVIF など）や大きすぎる画像を JPEG に変換・圧縮する。 */
async function normalizeImage(file: File): Promise<File> {
  const typeOk = Boolean(refExtension("image", file.type));
  if (typeOk && file.size <= MAX_REF_IMAGE_BYTES) return file;
  if (typeOk) return (await prepareImageForUpload(file, MAX_REF_IMAGE_BYTES - 512 * 1024)).file;
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const blob: Blob = await new Promise((resolve, reject) =>
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error("画像を変換できませんでした。"))), "image/jpeg", 0.92)
  );
  const base = file.name.replace(/\.[^.]+$/, "") || "image";
  const converted = new File([blob], base + ".jpg", { type: "image/jpeg" });
  return converted.size > MAX_REF_IMAGE_BYTES ? (await prepareImageForUpload(converted, MAX_REF_IMAGE_BYTES - 512 * 1024)).file : converted;
}

/** 1 ファイルをアップロードして公開 URL を返す。失敗時は日本語のメッセージで throw。 */
export async function uploadRefFile(inputFile: File, kind: RefKind, authToken: string | null): Promise<string> {
  const file = kind === "image" ? await normalizeImage(inputFile) : inputFile;
  const contentType = guessContentType(file, kind);
  const problem = validateRefFile(kind, { name: file.name, type: contentType, size: file.size });
  if (problem) throw new Error(problem);

  const res = await fetch("/api/siray-video/upload-url", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(authToken ? { Authorization: "Bearer " + authToken } : {}) },
    body: JSON.stringify({ kind, contentType, size: file.size }),
  });
  const data = await res.json().catch(() => ({} as Record<string, unknown>));
  if (!res.ok || !data.path || !data.publicUrl) {
    throw new Error(typeof data.error === "string" ? data.error : "アップロードの準備に失敗しました（" + res.status + "）");
  }
  if (data.provider === "r2" || (typeof data.uploadUrl === "string" && data.uploadUrl)) {
    if (typeof data.uploadUrl !== "string" || !data.uploadUrl) {
      throw new Error("アップロードの準備に失敗しました（URL なし）");
    }
    // 署名に Content-Type が含まれているので、サーバーが指定した Content-Type をそのまま送る
    const signedHeaders = (data.headers && typeof data.headers === "object" ? data.headers : {}) as Record<string, string>;
    const put = await fetch(data.uploadUrl, {
      method: "PUT",
      headers: { ...signedHeaders, "Content-Type": signedHeaders["Content-Type"] || contentType },
      body: file,
    });
    if (!put.ok) {
      throw new Error("「" + inputFile.name + "」のアップロードに失敗しました（" + put.status + "）");
    }
    return String(data.publicUrl);
  }
  if (!data.token) {
    throw new Error("アップロードの準備に失敗しました（トークンなし）");
  }
  const { error } = await createClient()
    .storage.from(REF_BUCKET)
    .uploadToSignedUrl(String(data.path), String(data.token), file, { contentType });
  if (error) {
    throw new Error("「" + inputFile.name + "」のアップロードに失敗しました: " + error.message);
  }
  return String(data.publicUrl);
}
