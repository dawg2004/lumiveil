// 登録キャストの写真（1人あたり最大10枚）まわりの共通処理。
// DB の列は既存の public.avatars.all_photo_urls（jsonb 配列）。

export const MAX_CAST_PHOTOS = 10;

/** all_photo_urls（jsonb）を文字列配列にそろえる */
export function parsePhotoUrls(value: unknown): string[] {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() && !out.includes(item)) out.push(item);
  }
  return out;
}

/**
 * キャストの写真一覧。all_photo_urls が空なら face_image_url を1枚目として扱う。
 * face_image_url が一覧に無い場合は先頭に足す（古いデータ対策）。
 */
export function castPhotoList(allPhotoUrls: unknown, faceImageUrl: unknown): string[] {
  const list = parsePhotoUrls(allPhotoUrls);
  const face = typeof faceImageUrl === "string" ? faceImageUrl.trim() : "";
  if (face && !list.includes(face)) list.unshift(face);
  return list;
}

/** Supabase の「列が無い」エラーか（マイグレーション前など） */
export function isMissingColumnError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42703" || error.code === "PGRST204") return true;
  const m = (error.message ?? "").toLowerCase();
  return m.includes("all_photo_urls") && (m.includes("does not exist") || m.includes("could not find") || m.includes("column"));
}

export const MISSING_PHOTO_COLUMN_MESSAGE =
  "写真の保存先（avatars.all_photo_urls）が見つかりません。Supabase の SQL Editor で設定用 SQL を実行してください。";

export function extensionForImageType(type: string, name = ""): string {
  const t = (type || "").toLowerCase();
  if (t.includes("png")) return "png";
  if (t.includes("webp")) return "webp";
  if (t.includes("gif")) return "gif";
  if (t.includes("jpeg") || t.includes("jpg")) return "jpg";
  const m = name.toLowerCase().match(/\.(png|webp|gif|jpe?g)$/);
  if (m) return m[1] === "jpeg" ? "jpg" : m[1];
  return "jpg";
}
