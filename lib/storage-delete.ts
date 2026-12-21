// 保存済みファイルの URL を見て、R2 由来なら R2 から、Supabase Storage 由来なら Supabase から削除する。
// R2 へ切り替えたあとも、切り替え前に Supabase に保存されたファイル（新旧混在）を正しく消せるようにする。
import { createClient } from "@supabase/supabase-js";
import { deleteR2Objects, r2KeyFromUrl } from "@/lib/r2";

const SUPABASE_PUBLIC_MARKER = "/storage/v1/object/public/";

/** Supabase の公開 URL からバケット名とパスを取り出す（Supabase の URL でなければ null） */
export function supabaseStorageLocation(url: string): { bucket: string; path: string } | null {
  if (typeof url !== "string") return null;
  const i = url.indexOf(SUPABASE_PUBLIC_MARKER);
  if (i < 0) return null;
  const rest = url.slice(i + SUPABASE_PUBLIC_MARKER.length).split(/[?#]/)[0];
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  let path = rest.slice(slash + 1);
  try {
    path = decodeURIComponent(path);
  } catch {
    // そのまま使う
  }
  return { bucket: rest.slice(0, slash), path };
}

/** 公開 URL の配列を、保存先（R2 / Supabase）ごとに削除する。失敗しても throw しない。 */
export async function deleteStoredFilesByUrl(urls: string[]): Promise<void> {
  const r2Keys: string[] = [];
  const supabaseByBucket = new Map<string, string[]>();
  for (const url of urls) {
    const r2Key = r2KeyFromUrl(url);
    if (r2Key) {
      r2Keys.push(r2Key);
      continue;
    }
    const loc = supabaseStorageLocation(url);
    if (loc) {
      const list = supabaseByBucket.get(loc.bucket) ?? [];
      list.push(loc.path);
      supabaseByBucket.set(loc.bucket, list);
    }
  }

  const tasks: Promise<unknown>[] = [];
  if (r2Keys.length > 0) tasks.push(deleteR2Objects(r2Keys));
  if (supabaseByBucket.size > 0) {
    const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    for (const [bucket, paths] of supabaseByBucket) {
      tasks.push(
        admin.storage
          .from(bucket)
          .remove(paths)
          .then(() => undefined)
          .catch(() => undefined)
      );
    }
  }
  await Promise.all(tasks);
}
