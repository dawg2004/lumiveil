import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { decodeFavorite, encodeFavorite, encodePreset } from "@/lib/favorites";
import {
  BACKUP_CATEGORY_LIMITS,
  MAX_BACKUP_CHARS,
  backupItemKey,
  parseFavoritesBackup,
  type BackupCategory,
  type BackupItem,
} from "@/lib/favorites-backup";

// お気に入りの JSON バックアップの読み込み。
// 既存のお気に入りと同じ内容（同じ種類の中）はスキップし、種類ごとの上限を超える分もスキップする
// （通常の追加と違い、上限に達しても古いお気に入りは削除しない）。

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

type Row = { id: string; prompt: string; created_at: string };

/** 保存後に読み出したときと同じ内容にそろえる */
function normalizeForStorage(item: BackupItem): BackupItem {
  if (item.category === "video_preset") return item;
  const d = decodeFavorite(encodeFavorite(item.category, item.prompt));
  if (d && d.type === "prompt") return { category: item.category, prompt: d.text };
  return item;
}

export async function POST(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedClient(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const text = await req.text();
    if (text.length > MAX_BACKUP_CHARS) {
      return NextResponse.json({ error: "ファイルサイズが大きすぎます。" }, { status: 413 });
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return NextResponse.json({ error: "JSON ファイルとして読み込めませんでした。" }, { status: 400 });
    }
    const parsed = parseFavoritesBackup(json);
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

    // 既存のお気に入りを全件取得（新しい順）
    const { data, error } = await client
      .from("prompt_favorites")
      .select("id, prompt, created_at")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(5000);
    if (error) throw new Error(error.message);

    const counts: Record<BackupCategory, number> = { image: 0, video: 0, video_preset: 0 };
    const existing = new Set<string>();
    for (const r of (data ?? []) as Row[]) {
      const d = decodeFavorite(r.prompt);
      if (!d) continue;
      if (d.type === "prompt") {
        counts[d.kind]++;
        existing.add(backupItemKey({ category: d.kind, prompt: d.text }));
      } else {
        counts.video_preset++;
        existing.add(backupItemKey({ category: "video_preset", ...d.preset }));
      }
    }

    let skippedDuplicate = 0;
    let skippedLimit = 0;
    const toInsert: BackupItem[] = [];
    for (const rawItem of parsed.items) {
      // 保存時と同じ整形（モード名ラベルの除去など）をかけてから比較する
      const item = normalizeForStorage(rawItem);
      const key = backupItemKey(item);
      if (existing.has(key)) { skippedDuplicate++; continue; }
      if (counts[item.category] >= BACKUP_CATEGORY_LIMITS[item.category]) { skippedLimit++; continue; }
      existing.add(key);
      counts[item.category]++;
      toInsert.push(item);
    }

    if (toInsert.length > 0) {
      // ファイル内の並び（新しい順）を保つため、先頭の項目ほど新しい created_at にする
      const base = Date.now();
      const rows = toInsert.map((item, i) => ({
        user_id: user.id,
        prompt: item.category === "video_preset"
          ? encodePreset({ name: item.name, settings: item.settings, ...(item.prompt ? { prompt: item.prompt } : {}) })
          : encodeFavorite(item.category, item.prompt),
        created_at: new Date(base - i).toISOString(),
      }));
      const { error: insErr } = await client.from("prompt_favorites").insert(rows);
      if (insErr) throw new Error(insErr.message);
    }

    const addedByCategory: Record<BackupCategory, number> = { image: 0, video: 0, video_preset: 0 };
    for (const item of toInsert) addedByCategory[item.category]++;

    return NextResponse.json({
      added: toInsert.length,
      skippedDuplicate,
      skippedLimit,
      skippedInvalid: parsed.invalid,
      total: parsed.items.length + parsed.invalid,
      addedByCategory,
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "エラー" }, { status: 500 });
  }
}
