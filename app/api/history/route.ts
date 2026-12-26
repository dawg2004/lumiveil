import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { readVideoHistoryParams } from "@/lib/video-history-settings";
import {
  encodeHistoryFavorite,
  historyShopIds,
  isHistoryId,
  loadFavoriteHistoryItems,
  loadHistoryFavoriteRows,
} from "@/lib/history-favorites";

const DEFAULT_PAGE_SIZE = 500;
const HISTORY_PREFIX = "LUMIVEIL_HISTORY::";

function createBearerSupabaseClient(token: string) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: {
        headers: { Authorization: `Bearer ${token}` },
      },
    }
  );
}

function createAdminSupabaseClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

async function getAuthenticatedContext(req: NextRequest): Promise<{ user: User | null; client: SupabaseClient }> {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (token) {
    const tokenSupabase = createBearerSupabaseClient(token);
    const { data: { user } } = await tokenSupabase.auth.getUser(token);
    if (user) return { user, client: tokenSupabase };
  }

  const cookieSupabase = await createServerSupabaseClient();
  const { data: { user } } = await cookieSupabase.auth.getUser();
  return { user, client: cookieSupabase };
}

function parseHistoryPrompt(prompt: string | null) {
  if (!prompt?.startsWith(HISTORY_PREFIX)) {
    return { prompt, url: "", kind: "image" as "image" | "video" };
  }

  try {
    const parsed = JSON.parse(prompt.slice(HISTORY_PREFIX.length)) as {
      prompt?: string;
      url?: string;
      kind?: string;
    };

    return {
      prompt: parsed.prompt ?? null,
      url: parsed.url ?? "",
      kind: parsed.kind === "video" ? "video" as const : "image" as const,
    };
  } catch {
    return { prompt, url: "", kind: "image" as const };
  }
}

export async function GET(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedContext(req);
    if (!user) {
      return NextResponse.json({ error: "ログイン状態が切れています。もう一度ログインしてください。" }, { status: 401 });
    }

    const searchParams = req.nextUrl.searchParams;

    // ★ お気に入りにした履歴だけを返す（ページをまたいで全件。選択シートや「★ お気に入り」絞り込み用）
    if (searchParams.get("favorites") === "1") {
      const { items, favoriteIds } = await loadFavoriteHistoryItems(client, user.id);
      return NextResponse.json({ history: items, favoriteIds, total: items.length });
    }

    const page = Math.max(1, parseInt(searchParams.get("page") ?? "1", 10));
    const pageSize = Math.max(1, Math.min(500, parseInt(searchParams.get("pageSize") ?? String(DEFAULT_PAGE_SIZE), 10)));
    const offset = (page - 1) * pageSize;

    const { data: shop, error: shopError } = await client
      .from("shops")
      .select("id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (shopError) {
      throw new Error(shopError.message);
    }

    const shopIds = Array.from(new Set([user.id, shop?.id].filter(Boolean)));

    const { data, error, count } = await client
      .from("generation_history")
      .select("id, avatar_id, prompt, image_urls, credits_used, created_at, settings", { count: "exact" })
      .in("shop_id", shopIds)
      .order("created_at", { ascending: false })
      .range(offset, offset + pageSize - 1);

    if (error) {
      throw new Error(error.message);
    }

    let favoriteIds = new Set<string>();
    try {
      favoriteIds = new Set((await loadHistoryFavoriteRows(client, user.id)).keys());
    } catch (favError) {
      console.error("history favorites load failed", favError instanceof Error ? favError.message : favError);
    }

    const history = (data ?? []).map((item: any) => {
      const parsed = parseHistoryPrompt(item.prompt);
      const imageUrls = Array.isArray(item.image_urls) ? item.image_urls : [];
      const generatedImageUrl = imageUrls[0] ?? parsed.url ?? "";
      const isAnalyze = item?.settings?.media_type === "analyze";
      const mediaType = isAnalyze
        ? "analyze"
        : item?.settings?.media_type === "video" || parsed.kind === "video"
          ? "video"
          : "image";
      const analyzeSettings = isAnalyze ? (item.settings as Record<string, unknown>) : null;
      const str = (value: unknown) => (typeof value === "string" ? value : "");

      return {
        id: item.id,
        is_favorite: favoriteIds.has(String(item.id).toLowerCase()),
        avatar_id: item.avatar_id,
        prompt: parsed.prompt,
        generated_image_url: generatedImageUrl,
        media_type: mediaType,
        credits_used: item.credits_used,
        created_at: item.created_at,
        // 動画生成（Wan-3.0）で使ったシード。settings（jsonb）に保存している。無ければ null
        seed: typeof item?.settings?.seed === "number" ? item.settings.seed : null,
        // 動画の生成設定（古い履歴は分かる範囲だけ。無ければ null）
        video_params: mediaType === "video" ? readVideoHistoryParams(item.settings) : null,
        // AI解析の結果（通常 / Spicy、モデル、通常プロンプト・i2i 向けプロンプトの英日）
        analyze_result: analyzeSettings
          ? {
              mode: analyzeSettings.analyze_mode === "spicy" ? "spicy" : "normal",
              model_id: str(analyzeSettings.model_id),
              model_label: str(analyzeSettings.model_label) || str(analyzeSettings.model_id),
              provider: str(analyzeSettings.provider),
              prompt_en: str(analyzeSettings.prompt_en) || str(parsed.prompt),
              prompt_ja: str(analyzeSettings.prompt_ja),
              i2i_prompt_en: str(analyzeSettings.i2i_prompt_en),
              i2i_prompt_ja: str(analyzeSettings.i2i_prompt_ja),
            }
          : null,
      };
    });

    return NextResponse.json({ history, favoriteIds: Array.from(favoriteIds), total: count ?? 0, page, pageSize });
  } catch (error) {
    const message = error instanceof Error ? error.message : "履歴を取得できませんでした";
    console.error("history fetch failed", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedContext(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const {
      prompt,
      generated_image_url,
      media_type,
      credits_used,
      avatar_id,
    } = body ?? {};

    const { data: shop, error: shopError } = await client
      .from("shops")
      .select("id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (shopError) {
      throw new Error(shopError.message);
    }

    const shop_id = shop?.id || user.id;

    const cleanPrompt = typeof prompt === "string" ? prompt : "";
    const cleanUrl = typeof generated_image_url === "string" ? generated_image_url : "";
    const cleanMediaType = media_type === "video" ? "video" : "image";
    const cleanCreditsUsed = typeof credits_used === "number" ? credits_used : 1;
    const cleanAvatarId = typeof avatar_id === "string" && avatar_id.length > 0 ? avatar_id : null;

    if (!cleanUrl) {
      throw new Error("generated_image_url がありません");
    }

    const historyPrompt = `${HISTORY_PREFIX}${JSON.stringify({
      prompt: cleanPrompt,
      url: cleanUrl,
      kind: cleanMediaType,
    })}`;

    const adminClient = createAdminSupabaseClient();

    const { error } = await adminClient.from("generation_history").insert({
      shop_id,
      avatar_id: cleanAvatarId,
      prompt: historyPrompt,
      image_urls: [cleanUrl],
      settings: { media_type: cleanMediaType },
      credits_used: cleanCreditsUsed,
    });

    if (error) {
      throw new Error(error.message);
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "履歴の保存に失敗しました";
    console.error("history save failed", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedContext(req);
    if (!user) {
      return NextResponse.json({ error: "ログイン状態が切れています。もう一度ログインしてください。" }, { status: 401 });
    }

    const body = await req.json();
    const ids = Array.isArray(body.ids)
      ? body.ids.filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
      : [];

    if (ids.length === 0) {
      return NextResponse.json({ error: "削除する履歴を選択してください。" }, { status: 400 });
    }

    const { data: shop, error: shopError } = await client
      .from("shops")
      .select("id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (shopError) {
      throw new Error(shopError.message);
    }

    const shopIds = Array.from(new Set([user.id, shop?.id].filter(Boolean)));

    const { data, error } = await client
      .from("generation_history")
      .delete()
      .in("id", ids)
      .in("shop_id", shopIds)
      .select("id");

    if (error) {
      throw new Error(error.message);
    }

    const deletedIds = (data ?? []).map((item: any) => String(item.id));

    // 削除した履歴の★お気に入り行も片付ける（失敗しても削除自体は成功扱い）
    try {
      if (deletedIds.length > 0) {
        const favRows = await loadHistoryFavoriteRows(client, user.id);
        const rowIds = deletedIds.flatMap(hid => favRows.get(hid.toLowerCase()) ?? []);
        if (rowIds.length > 0) {
          await client.from("prompt_favorites").delete().in("id", rowIds).eq("user_id", user.id);
        }
      }
    } catch (cleanupError) {
      console.error("history favorite cleanup failed", cleanupError instanceof Error ? cleanupError.message : cleanupError);
    }

    return NextResponse.json({ success: true, deletedIds });
  } catch (error) {
    const message = error instanceof Error ? error.message : "履歴の削除に失敗しました";
    console.error("history delete failed", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * 履歴アイテムの★お気に入りを切り替える。
 * body: { id: 履歴ID, favorite?: boolean }  favorite 省略時は切り替え。
 * 保存先は既存の prompt_favorites（"__history_fav__:<履歴ID>" の行）。
 */
export async function PATCH(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedContext(req);
    if (!user) {
      return NextResponse.json({ error: "ログイン状態が切れています。もう一度ログインしてください。" }, { status: 401 });
    }
    const body = await req.json().catch(() => ({}));
    const id = typeof body?.id === "string" ? body.id.trim().toLowerCase() : "";
    if (!isHistoryId(id)) {
      return NextResponse.json({ error: "履歴IDが不正です。" }, { status: 400 });
    }

    const shopIds = await historyShopIds(client, user.id);
    const { data: owned, error: ownError } = await client
      .from("generation_history")
      .select("id")
      .eq("id", id)
      .in("shop_id", shopIds)
      .maybeSingle();
    if (ownError) throw new Error(ownError.message);
    if (!owned) {
      return NextResponse.json({ error: "履歴が見つかりません。" }, { status: 404 });
    }

    const rows = await loadHistoryFavoriteRows(client, user.id);
    const existing = rows.get(id) ?? [];
    const want = typeof body?.favorite === "boolean" ? body.favorite : existing.length === 0;

    if (want) {
      if (existing.length === 0) {
        const { error } = await client
          .from("prompt_favorites")
          .insert({ user_id: user.id, prompt: encodeHistoryFavorite(id) });
        if (error) throw new Error(error.message);
      }
    } else if (existing.length > 0) {
      const { error } = await client
        .from("prompt_favorites")
        .delete()
        .in("id", existing)
        .eq("user_id", user.id);
      if (error) throw new Error(error.message);
    }

    return NextResponse.json({ id, is_favorite: want });
  } catch (error) {
    const message = error instanceof Error ? error.message : "お気に入りを更新できませんでした";
    console.error("history favorite toggle failed", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

