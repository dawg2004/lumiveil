import type { SupabaseClient } from "@supabase/supabase-js";
import { readVideoHistoryParams } from "@/lib/video-history-settings";

/**
 * 履歴アイテム自体の「★ お気に入り」（サーバー専用の共通処理）
 *
 * 保存先は既存の prompt_favorites（id, user_id, prompt, created_at）。スキーマ変更なし。
 * 1 件のお気に入り = prompt 列が「__history_fav__:<履歴ID>」の 1 行。
 * プロンプトお気に入り・動画設定とは lib/favorites.ts の decodeFavorite で区別し、
 * 一覧・上限計算・JSON バックアップには出さない。
 */

export const HISTORY_FAVORITE_TAG = "__history_fav__:";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HISTORY_PREFIX = "LUMIVEIL_HISTORY::";

export function isHistoryId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function encodeHistoryFavorite(historyId: string): string {
  return HISTORY_FAVORITE_TAG + historyId.toLowerCase();
}

export function decodeHistoryFavorite(stored: unknown): string | null {
  if (typeof stored !== "string" || !stored.startsWith(HISTORY_FAVORITE_TAG)) return null;
  const id = stored.slice(HISTORY_FAVORITE_TAG.length).trim().toLowerCase();
  return isHistoryId(id) ? id : null;
}

type FavRow = { id: string; prompt: string };

/** そのユーザーの履歴お気に入り行（履歴ID → prompt_favorites の行ID一覧） */
export async function loadHistoryFavoriteRows(client: SupabaseClient, userId: string): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  const pageSize = 1000;
  for (let from = 0; from < 50000; from += pageSize) {
    const { data, error } = await client
      .from("prompt_favorites")
      .select("id, prompt")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as FavRow[];
    for (const r of rows) {
      const hid = decodeHistoryFavorite(r.prompt);
      if (!hid) continue;
      const list = map.get(hid) ?? [];
      list.push(r.id);
      map.set(hid, list);
    }
    if (rows.length < pageSize) break;
  }
  return map;
}

/** 履歴の参照に使う shop_id（自分の user id と自分のショップ id） */
export async function historyShopIds(client: SupabaseClient, userId: string): Promise<string[]> {
  const { data: shop, error } = await client.from("shops").select("id").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(error.message);
  return Array.from(new Set([userId, shop?.id].filter((v): v is string => typeof v === "string" && v.length > 0)));
}

export type FavoriteHistoryItem = {
  id: string;
  avatar_id: string | null;
  prompt: string | null;
  generated_image_url: string;
  media_type: "image" | "video" | "analyze";
  credits_used: number | null;
  created_at: string;
  is_favorite: true;
  seed: number | null;
  video_params: ReturnType<typeof readVideoHistoryParams> | null;
  analyze_result: null | {
    mode: "spicy" | "normal";
    model_id: string;
    model_label: string;
    provider: string;
    prompt_en: string;
    prompt_ja: string;
    i2i_prompt_en: string;
    i2i_prompt_ja: string;
  };
};

function parseHistoryPrompt(prompt: string | null) {
  if (!prompt?.startsWith(HISTORY_PREFIX)) {
    return { prompt, url: "", kind: "image" as "image" | "video" };
  }
  try {
    const parsed = JSON.parse(prompt.slice(HISTORY_PREFIX.length)) as { prompt?: string; url?: string; kind?: string };
    return {
      prompt: parsed.prompt ?? null,
      url: parsed.url ?? "",
      kind: parsed.kind === "video" ? ("video" as const) : ("image" as const),
    };
  } catch {
    return { prompt, url: "", kind: "image" as const };
  }
}

function isVideoUrl(url: string) {
  const clean = url.split("?")[0].toLowerCase();
  return clean.endsWith(".mp4") || clean.endsWith(".webm") || clean.endsWith(".mov");
}

/** お気に入りにした履歴を新しい順に返す（削除済みの履歴は含めない） */
export async function loadFavoriteHistoryItems(
  client: SupabaseClient,
  userId: string
): Promise<{ items: FavoriteHistoryItem[]; favoriteIds: string[] }> {
  const favRows = await loadHistoryFavoriteRows(client, userId);
  const ids = Array.from(favRows.keys());
  if (ids.length === 0) return { items: [], favoriteIds: [] };
  const shopIds = await historyShopIds(client, userId);
  const rows: any[] = [];
  for (let i = 0; i < ids.length; i += 150) {
    const chunk = ids.slice(i, i + 150);
    const { data, error } = await client
      .from("generation_history")
      .select("id, avatar_id, prompt, image_urls, credits_used, created_at, settings")
      .in("id", chunk)
      .in("shop_id", shopIds);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
  }
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  const items = rows
    .map((item): FavoriteHistoryItem => {
      const parsed = parseHistoryPrompt(item.prompt);
      const imageUrls = Array.isArray(item.image_urls) ? item.image_urls : [];
      const url = imageUrls[0] ?? parsed.url ?? "";
      const isAnalyze = item?.settings?.media_type === "analyze";
      const mediaType: FavoriteHistoryItem["media_type"] = isAnalyze
        ? "analyze"
        : item?.settings?.media_type === "video" || parsed.kind === "video" || isVideoUrl(url)
          ? "video"
          : "image";
      const a = isAnalyze ? (item.settings as Record<string, unknown>) : null;
      return {
        id: item.id,
        avatar_id: item.avatar_id ?? null,
        prompt: parsed.prompt,
        generated_image_url: url,
        media_type: mediaType,
        credits_used: item.credits_used ?? null,
        created_at: item.created_at,
        is_favorite: true,
        seed: typeof item?.settings?.seed === "number" ? item.settings.seed : null,
        video_params: mediaType === "video" ? readVideoHistoryParams(item.settings) : null,
        analyze_result: a
          ? {
              mode: a.analyze_mode === "spicy" ? "spicy" : "normal",
              model_id: str(a.model_id),
              model_label: str(a.model_label) || str(a.model_id),
              provider: str(a.provider),
              prompt_en: str(a.prompt_en) || str(parsed.prompt),
              prompt_ja: str(a.prompt_ja),
              i2i_prompt_en: str(a.i2i_prompt_en),
              i2i_prompt_ja: str(a.i2i_prompt_ja),
            }
          : null,
      };
    })
    .sort((x, y) => new Date(y.created_at).getTime() - new Date(x.created_at).getTime());
  return { items, favoriteIds: items.map(i => i.id) };
}
