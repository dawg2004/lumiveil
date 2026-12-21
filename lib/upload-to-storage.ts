import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "crypto";
import { isR2Configured, uploadToR2 } from "@/lib/r2";

const BUCKET = "generated-images";

function getAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

function extensionForContentType(contentType: string, kind: "image" | "video"): string {
  return (
    contentType.includes("webp") ? "webp" :
    contentType.includes("png") ? "png" :
    contentType.includes("mp4") ? "mp4" :
    contentType.includes("webm") ? "webm" :
    kind === "video" ? "mp4" : "jpg"
  );
}

async function uploadBlobToStorage(
  blob: Blob,
  contentType: string,
  kind: "image" | "video"
): Promise<string> {
  const ext = extensionForContentType(contentType, kind);
  const folder = kind === "video" ? "videos" : "images";
  const path = `${folder}/${randomUUID()}.${ext}`;

  // R2 の環境変数がそろっていれば R2 に保存する。未設定なら従来どおり Supabase Storage。
  if (isR2Configured()) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return uploadToR2(path, bytes, contentType);
  }

  const { error } = await getAdminClient()
    .storage
    .from(BUCKET)
    .upload(path, blob, { contentType, upsert: false });

  if (error) {
    throw new Error(`Storage upload failed: ${error.message}`);
  }

  const { data } = getAdminClient()
    .storage
    .from(BUCKET)
    .getPublicUrl(path);

  return data.publicUrl;
}

export async function uploadToStorage(
  sourceUrl: string,
  kind: "image" | "video"
): Promise<string> {
  const response = await fetch(sourceUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch source file: ${response.status}`);
  }

  const blob = await response.blob();
  const contentType = blob.type || (kind === "video" ? "video/mp4" : "image/jpeg");

  return uploadBlobToStorage(blob, contentType, kind);
}

// サーバー側で生成した画像/動画バイト列（Buffer）を直接アップロードする。
// mosaic のように外部URLを持たず、その場で生成したバイナリを保存する場合に使う。
export async function uploadBufferToStorage(
  buffer: Buffer,
  contentType: string,
  kind: "image" | "video"
): Promise<string> {
  const blob = new Blob([new Uint8Array(buffer)], { type: contentType });
  return uploadBlobToStorage(blob, contentType, kind);
}

/**
 * サーバー側で受け取ったファイルを、指定したパスに保存して公開 URL を返す（アバター写真など）。
 * R2 設定時は R2 の keyPrefix/path、未設定なら Supabase の bucket/path に保存する。
 */
export async function uploadFileToStoragePath(
  path: string,
  body: Buffer | ArrayBuffer,
  contentType: string,
  supabaseBucket: string,
  keyPrefix = ""
): Promise<string> {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (isR2Configured()) {
    const key = keyPrefix ? `${keyPrefix.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}` : path;
    return uploadToR2(key, buffer, contentType);
  }
  const admin = getAdminClient();
  const { error } = await admin.storage.from(supabaseBucket).upload(path, buffer, { contentType });
  if (error) throw new Error(`Storage upload failed: ${error.message}`);
  const { data } = admin.storage.from(supabaseBucket).getPublicUrl(path);
  return data.publicUrl;
}
