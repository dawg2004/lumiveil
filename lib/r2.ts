// Cloudflare R2（S3 互換）への保存・削除・署名付きアップロード URL の共通ヘルパー。
// Supabase Free の転送量（Cached Egress）上限対策として、画像・動画の保存と配信を R2 に逃がすために使う。
// 環境変数 R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME / R2_PUBLIC_URL が
// すべて設定されているときだけ R2 を使い、未設定なら呼び出し側が従来の Supabase Storage を使う。
// 認証情報は必ず process.env から読み込み、ログには出さない。
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client, type ListObjectsV2CommandOutput } from "@aws-sdk/client-s3";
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


// ===== R2 使用容量の集計（管理画面用） =====

/** Cloudflare R2 の課金基準に合わせ、1 GB = 1,000,000,000 bytes（10^9）で計算する */
export const R2_BYTES_PER_GB = 1_000_000_000;
/** R2 Standard の無料枠（月 10 GB-月） */
export const R2_FREE_LIMIT_GB = 10;
/** 管理画面で警告を出すしきい値（8 GB） */
export const R2_WARN_THRESHOLD_GB = 8;
/** 無料枠を超えた分の保存料金（USD / GB-月） */
export const R2_OVERAGE_USD_PER_GB = 0.015;
/** ListObjectsV2 のページ上限（1 ページ最大 1,000 件 → 最大 10 万件）。無限ループ防止用 */
const R2_USAGE_MAX_PAGES = 100;
const R2_USAGE_PAGE_SIZE = 1000;

export type R2UsageBreakdownItem = {
  /** キーの先頭フォルダ（例: images, videos, refs, cast-photos）。フォルダなしは "(root)" */
  prefix: string;
  label: string;
  bytes: number;
  count: number;
};

export type R2BucketUsage =
  | { configured: false }
  | {
      configured: true;
      usedBytes: number;
      usedGb: number;
      freeLimitGb: number;
      warnThresholdGb: number;
      /** 無料枠 10GB に対する使用率（%）。100 を超えることもある */
      percentOfFree: number;
      /** 8GB 以上 */
      isWarning: boolean;
      /** 10GB 以上 */
      isOverFree: boolean;
      objectCount: number;
      /** 無料枠超過分の月額目安（USD） */
      estimatedMonthlyOverageUsd: number;
      /** ページ上限に達して全件を数えきれなかった場合 true（実際の使用量はこれ以上） */
      truncated: boolean;
      breakdown: R2UsageBreakdownItem[];
      fetchedAt: string;
    };

const R2_PREFIX_LABELS: Record<string, string> = {
  images: "画像",
  videos: "動画",
  refs: "参照ファイル（動画生成）",
  "cast-photos": "キャスト写真",
  "(root)": "その他（フォルダなし）",
};

function roundTo(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/**
 * R2 バケット内の全オブジェクトを ListObjectsV2 で列挙し、合計サイズと件数を集計する。
 * ContinuationToken でページングし、最大 R2_USAGE_MAX_PAGES ページで打ち切る。
 * R2 未設定なら { configured: false } を返す（エラーにしない）。
 * 認証情報は process.env からのみ読み込み、戻り値やログには含めない。
 */
export async function getR2BucketUsage(): Promise<R2BucketUsage> {
  const cfg = readConfig();
  if (!cfg) return { configured: false };

  const client = getClient(cfg);
  let usedBytes = 0;
  let objectCount = 0;
  let truncated = false;
  const groups = new Map<string, { bytes: number; count: number }>();

  let continuationToken: string | undefined = undefined;
  for (let page = 0; ; page++) {
    if (page >= R2_USAGE_MAX_PAGES) {
      truncated = true;
      break;
    }
    const res: ListObjectsV2CommandOutput = await client.send(
      new ListObjectsV2Command({
        Bucket: cfg.bucket,
        MaxKeys: R2_USAGE_PAGE_SIZE,
        ContinuationToken: continuationToken,
      })
    );
    for (const obj of res.Contents ?? []) {
      const size = typeof obj.Size === "number" && Number.isFinite(obj.Size) ? obj.Size : 0;
      usedBytes += size;
      objectCount += 1;
      const key = obj.Key ?? "";
      const slash = key.indexOf("/");
      const prefix = slash > 0 ? key.slice(0, slash) : "(root)";
      const g = groups.get(prefix) ?? { bytes: 0, count: 0 };
      g.bytes += size;
      g.count += 1;
      groups.set(prefix, g);
    }
    if (!res.IsTruncated || !res.NextContinuationToken) break;
    continuationToken = res.NextContinuationToken;
  }

  const usedGb = usedBytes / R2_BYTES_PER_GB;
  const overGb = Math.max(0, usedGb - R2_FREE_LIMIT_GB);
  const breakdown = Array.from(groups.entries())
    .map(([prefix, g]) => ({
      prefix,
      label: R2_PREFIX_LABELS[prefix] ?? prefix,
      bytes: g.bytes,
      count: g.count,
    }))
    .sort((a, b) => b.bytes - a.bytes);

  return {
    configured: true,
    usedBytes,
    usedGb: roundTo(usedGb, 4),
    freeLimitGb: R2_FREE_LIMIT_GB,
    warnThresholdGb: R2_WARN_THRESHOLD_GB,
    percentOfFree: roundTo((usedGb / R2_FREE_LIMIT_GB) * 100, 2),
    isWarning: usedBytes >= R2_WARN_THRESHOLD_GB * R2_BYTES_PER_GB,
    isOverFree: usedBytes >= R2_FREE_LIMIT_GB * R2_BYTES_PER_GB,
    objectCount,
    estimatedMonthlyOverageUsd: roundTo(overGb * R2_OVERAGE_USD_PER_GB, 4),
    truncated,
    breakdown,
    fetchedAt: new Date().toISOString(),
  };
}
