import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import {
  MAX_FAVORITES,
  MAX_VIDEO_PRESETS,
  decodeFavorite,
  encodeFavorite,
  encodePreset,
  sanitizePresetData,
  type FavoriteKind,
  type VideoPreset,
} from "@/lib/favorites";

// お気に入りは prompt_favorites テーブル 1 つに保存する（スキーマ変更なし）。
// 画像／動画／動画設定の区別は prompt 列の先頭タグで表す（詳しくは lib/favorites.ts）。

function createBearerSupabaseClient(token: string) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { global: { headers: { Authorization: `Bearer ${token}` } } }
  );
}

async function getAuthenticatedClient(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (token) {
    const sb = createBearerSupabaseClient(token);
    const { data: { user } } = await sb.auth.getUser(token);
    if (user) return { user, client: sb };
  }
  const sb = await createServerSupabaseClient();
  const { data: { user } } = await sb.auth.getUser();
  return { user, client: sb };
}

type Client = Awaited<ReturnType<typeof getAuthenticatedClient>>["client"];
type Row = { id: string; prompt: string; created_at: string };
type Classified =
  | { id: string; created_at: string; type: "prompt"; kind: FavoriteKind; text: string }
  | { id: string; created_at: string; type: "preset"; preset: ReturnType<typeof sanitizePresetData> & object };

/** そのユーザーの全行を新しい順に取得して種類を判定する */
async function loadAll(client: Client, userId: string): Promise<Classified[]> {
  // 履歴アイテムの★お気に入り行も同じテーブルにあるので、1000件ずつ最後まで読む
  const data: Row[] = [];
  const pageSize = 1000;
  for (let from = 0; from < 50000; from += pageSize) {
    const { data: page, error } = await client
      .from("prompt_favorites")
      .select("id, prompt, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    const rows = (page ?? []) as Row[];
    data.push(...rows);
    if (rows.length < pageSize) break;
  }
  const out: Classified[] = [];
  for (const r of data) {
    const d = decodeFavorite(r.prompt);
    if (!d) continue;
    if (d.type === "prompt") out.push({ id: r.id, created_at: r.created_at, type: "prompt", kind: d.kind, text: d.text });
    else out.push({ id: r.id, created_at: r.created_at, type: "preset", preset: d.preset });
  }
  return out;
}

/** 上限に達していたら、その種類でいちばん古い 1 件を消す */
async function makeRoom(client: Client, userId: string, rows: Classified[], pick: (r: Classified) => boolean, cap: number) {
  const same = rows.filter(pick);
  if (same.length >= cap) {
    const oldest = same[same.length - 1];
    if (oldest) await client.from("prompt_favorites").delete().eq("id", oldest.id).eq("user_id", userId);
  }
}

function toKind(v: unknown): FavoriteKind | null {
  return v === "image" || v === "video" ? v : null;
}

export async function GET(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedClient(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await loadAll(client, user.id);
    const favorites: { id: string; prompt: string; kind: FavoriteKind }[] = [];
    const presets: VideoPreset[] = [];
    const counts = { image: 0, video: 0, preset: 0 };
    for (const r of rows) {
      if (r.type === "prompt") {
        if (counts[r.kind] >= MAX_FAVORITES) continue;
        counts[r.kind]++;
        favorites.push({ id: r.id, prompt: r.text, kind: r.kind });
      } else {
        if (counts.preset >= MAX_VIDEO_PRESETS) continue;
        counts.preset++;
        presets.push({ id: r.id, ...r.preset });
      }
    }
    return NextResponse.json({ favorites, presets });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "エラー" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedClient(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const rows = await loadAll(client, user.id);

    // 動画設定の保存
    if (body && typeof body === "object" && body.preset) {
      const data = sanitizePresetData(body.preset);
      if (!data) return NextResponse.json({ error: "設定の内容が正しくありません" }, { status: 400 });
      await makeRoom(client, user.id, rows, r => r.type === "preset", MAX_VIDEO_PRESETS);
      const { data: ins, error } = await client
        .from("prompt_favorites")
        .insert({ user_id: user.id, prompt: encodePreset(data) })
        .select("id")
        .single();
      if (error) throw new Error(error.message);
      return NextResponse.json({ id: ins.id });
    }

    // プロンプトお気に入りの保存（kind 未指定なら、ラベル付きの動画プロンプトは動画として扱う）
    const { prompt } = body ?? {};
    const trimmed = typeof prompt === "string" ? prompt.trim() : "";
    if (!trimmed) return NextResponse.json({ error: "prompt が必要です" }, { status: 400 });
    if (trimmed.startsWith("__history_fav__:")) {
      return NextResponse.json({ error: "この内容は保存できません" }, { status: 400 });
    }
    const decoded = decodeFavorite(trimmed);
    const inferred: FavoriteKind = decoded && decoded.type === "prompt" ? decoded.kind : "image";
    const kind = toKind(body?.kind) ?? inferred;
    const stored = encodeFavorite(kind, trimmed);
    const text = decodeFavorite(stored);
    const rawText = text && text.type === "prompt" ? text.text : trimmed;

    // 重複チェック（同じ種類の中だけ）
    const dup = rows.find(r => r.type === "prompt" && r.kind === kind && r.text.trim() === rawText.trim());
    if (dup) return NextResponse.json({ id: dup.id, duplicate: true });

    await makeRoom(client, user.id, rows, r => r.type === "prompt" && r.kind === kind, MAX_FAVORITES);

    const { data, error } = await client
      .from("prompt_favorites")
      .insert({ user_id: user.id, prompt: stored })
      .select("id")
      .single();

    if (error) throw new Error(error.message);
    return NextResponse.json({ id: data.id, kind });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "エラー" }, { status: 500 });
  }
}

/**
 * 動画設定の名前変更 ({ id, name })、プロンプトお気に入りの画像⇄動画の移動 ({ id, kind })。
 * UPDATE の権限（RLS）に依存しないよう、同じ created_at で新しい行を追加してから古い行を消す。
 */
export async function PATCH(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedClient(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const id = typeof body?.id === "string" ? body.id : "";
    if (!id) return NextResponse.json({ error: "id が必要です" }, { status: 400 });

    const rows = await loadAll(client, user.id);
    const target = rows.find(r => r.id === id);
    if (!target) return NextResponse.json({ error: "見つかりません" }, { status: 404 });

    let newStored: string;
    if (target.type === "preset") {
      const name = typeof body?.name === "string" ? body.name.trim().slice(0, 60) : "";
      if (!name) return NextResponse.json({ error: "名前を入力してください" }, { status: 400 });
      newStored = encodePreset({ ...target.preset, name });
    } else {
      const kind = toKind(body?.kind);
      if (!kind) return NextResponse.json({ error: "kind が必要です" }, { status: 400 });
      if (kind === target.kind) return NextResponse.json({ id, kind });
      if (rows.some(r => r.type === "prompt" && r.kind === kind && r.text.trim() === target.text.trim())) {
        // 移動先に同じ内容がある → 重複なので元を消すだけ
        await client.from("prompt_favorites").delete().eq("id", id).eq("user_id", user.id);
        return NextResponse.json({ id, kind, merged: true });
      }
      if (rows.filter(r => r.type === "prompt" && r.kind === kind).length >= MAX_FAVORITES) {
        return NextResponse.json({ error: `移動先のお気に入りが${MAX_FAVORITES}件でいっぱいです` }, { status: 409 });
      }
      newStored = encodeFavorite(kind, target.text);
    }

    const { data, error } = await client
      .from("prompt_favorites")
      .insert({ user_id: user.id, prompt: newStored, created_at: target.created_at })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    await client.from("prompt_favorites").delete().eq("id", id).eq("user_id", user.id);
    return NextResponse.json({ id: data.id });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "エラー" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedClient(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await req.json();
    if (!id || typeof id !== "string") return NextResponse.json({ error: "id が必要です" }, { status: 400 });

    const { error } = await client
      .from("prompt_favorites")
      .delete()
      .eq("id", id)
      .eq("user_id", user.id);

    if (error) throw new Error(error.message);
    return NextResponse.json({ success: true });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "エラー" }, { status: 500 });
  }
}
