// Cloudflare R2（S3 互換）への保存・削除・署名付きアップロード URL の共通ヘルパー。
// Supabase Free の転送量（Cached Egress）上限対策として、画像・動画の保存と配信を R2 に逃がすために使う。
// 環境変数 R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME / R2_PUBLIC_URL が
// すべて設定されているときだけ R2 を使い、未設定なら呼び出し側が従来の Supabase Storage を使う。
// 認証情報は必ず process.env から読み込み、ログには出さない。
import { DeleteObjectsCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/** 生成ファイルは UUID 名で上書きしないので、長期キャッシュしてよい */
export const R2_CACHE_CONTROL = "public, max-age=31536000, immutable";
/** ブラウザから直接 PUT する署名付き URL の有効期限（秒） */
export const R2_PRESIGN_EXPIRES_SEC = 15 * 60;

type R2Config = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  publicBase: string;
};

function readConfig(): R2Config | null {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = process.env.R2_BUCKET_NAME?.trim();
  const publicUrl = process.env.R2_PUBLIC_URL?.trim();
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicUrl) return null;
  return { accountId, accessKeyId, secretAccessKey, bucket, publicBase: publicUrl.replace(/\/+$/, "") };
}

/** R2 の環境変数 5 つがすべて設定されているか */
export function isR2Configured(): boolean {
  return readConfig() !== null;
}

/** R2 の公開 URL の先頭（末尾スラッシュなし）。R2 未設定なら null */
export function r2PublicBase(): string | null {
  return readConfig()?.publicBase ?? null;
}

let cachedClient: { key: string; client: S3Client } | null = null;

function getClient(cfg: R2Config): S3Client {
  const key = cfg.accountId + ":" + cfg.accessKeyId;
  if (cachedClient && cachedClient.key === key) return cachedClient.client;
  const client = new S3Client({
    region: "auto",
    endpoint: "https://" + cfg.accountId + ".r2.cloudflarestorage.com",
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    // 既定のチェックサム付与を必要なときだけにして、ブラウザからの署名付き PUT と相性を良くする
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  cachedClient = { key, client };
  return client;
}

function requireConfig(): R2Config {
  const cfg = readConfig();
  if (!cfg) throw new Error("R2 is not configured");
  return cfg;
}

function normalizeKey(key: string): string {
  return key.replace(/^\/+/, "");
}

/** R2 上のキーに対応する公開 URL */
export function r2PublicUrl(key: string): string {
  const cfg = requireConfig();
  return cfg.publicBase + "/" + normalizeKey(key).split("/").map(encodeURIComponent).join("/");
}

/** 公開 URL が R2 のものなら、そのオブジェクトキーを返す（違えば null） */
export function r2KeyFromUrl(url: string): string | null {
  const base = r2PublicBase();
  if (!base || typeof url !== "string") return null;
  const prefix = base + "/";
  if (!url.startsWith(prefix)) return null;
  const rest = url.slice(prefix.length).split(/[?#]/)[0];
  if (!rest) return null;
  try {
    return rest.split("/").map(decodeURIComponent).join("/");
  } catch {
    return rest;
  }
}

/** サーバーから R2 にアップロードし、公開 URL を返す */
export async function uploadToR2(key: string, body: Buffer | Uint8Array, contentType: string): Promise<string> {
  const cfg = requireConfig();
  await getClient(cfg).send(
    new PutObjectCommand({
      Bucket: cfg.bucket,
      Key: normalizeKey(key),
      Body: body,
      ContentType: contentType,
      CacheControl: R2_CACHE_CONTROL,
    })
  );
  return r2PublicUrl(key);
}

/**
 * ブラウザから R2 へ直接 PUT するための署名付き URL を作る。
 * Content-Type と Content-Length を署名に含めるので、クライアントは同じ Content-Type で、
 * 申告したサイズとまったく同じファイルを送る必要がある。
 */
export async function createR2PresignedPutUrl(
  key: string,
  contentType: string,
  contentLength: number
): Promise<{ uploadUrl: string; headers: Record<string, string>; publicUrl: string }> {
  const cfg = requireConfig();
  const command = new PutObjectCommand({
    Bucket: cfg.bucket,
    Key: normalizeKey(key),
    ContentType: contentType,
    ContentLength: contentLength,
    CacheControl: R2_CACHE_CONTROL,
  });
  // signableHeaders で content-type も署名対象にする（既定だと content-length と host だけ）
  const uploadUrl = await getSignedUrl(getClient(cfg), command, {
    expiresIn: R2_PRESIGN_EXPIRES_SEC,
    signableHeaders: new Set(["content-type", "content-length"]),
  });
  return {
    uploadUrl,
    // Cache-Control は署名に含まれないので、ブラウザは Content-Type だけ送ればよい（送っても拒否されない）
    headers: { "Content-Type": contentType },
    publicUrl: r2PublicUrl(key),
  };
}

/** R2 のオブジェクトをまとめて削除する（失敗しても throw せずログだけ残す） */
export async function deleteR2Objects(keys: string[]): Promise<void> {
  const cfg = readConfig();
  const unique = Array.from(new Set(keys.map(normalizeKey).filter(Boolean)));
  if (!cfg || unique.length === 0) return;
  try {
    for (let i = 0; i < unique.length; i += 1000) {
      await getClient(cfg).send(
        new DeleteObjectsCommand({
          Bucket: cfg.bucket,
          Delete: { Objects: unique.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
        })
      );
    }
  } catch (err) {
    console.error("R2 delete failed:", err instanceof Error ? err.message : String(err));
  }
}
