import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { historyShopIds } from "@/lib/history-favorites";

// 自分の生成履歴の画像・動画をサーバー経由で返す。
// ブラウザから R2 / Supabase のファイルを直接 fetch できない（CORS など）ときのフォールバック。

function getAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

const MAX_BYTES = 200 * 1024 * 1024;
const HISTORY_PREFIX = "LUMIVEIL_HISTORY::";

export async function GET(req: NextRequest) {
  try {
    const token = req.headers.get("authorization")?.replace("Bearer ", "");
    if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const admin = getAdminClient();
    const { data: { user }, error: authError } = await admin.auth.getUser(token);
    if (authError || !user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const url = req.nextUrl.searchParams.get("url") ?? "";
    if (!/^https:\/\//i.test(url)) return NextResponse.json({ error: "URLが不正です" }, { status: 400 });

    const shopIds = await historyShopIds(admin, user.id);
    let owned = false;
    const byUrls = await admin
      .from("generation_history")
      .select("id")
      .in("shop_id", shopIds)
      .contains("image_urls", [url])
      .limit(1);
    if (!byUrls.error && (byUrls.data ?? []).length > 0) owned = true;
    if (!owned) {
      // 古い履歴は URL が prompt 列の JSON にだけ入っていることがある
      const legacy = await admin
        .from("generation_history")
        .select("id, prompt")
        .in("shop_id", shopIds)
        .like("prompt", HISTORY_PREFIX + "%")
        .limit(2000);
      owned = (legacy.data ?? []).some(row => {
        if (typeof row.prompt !== "string" || !row.prompt.startsWith(HISTORY_PREFIX)) return false;
        try {
          const parsed = JSON.parse(row.prompt.slice(HISTORY_PREFIX.length)) as { url?: string };
          return parsed.url === url;
        } catch {
          return false;
        }
      });
    }
    if (!owned) return NextResponse.json({ error: "このファイルは自分の履歴にありません" }, { status: 403 });

    const upstream = await fetch(url, { cache: "no-store" });
    if (!upstream.ok) return NextResponse.json({ error: "ファイルを読み込めませんでした" }, { status: 502 });
    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    const buf = await upstream.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) return NextResponse.json({ error: "ファイルが大きすぎます" }, { status: 413 });

    return new NextResponse(buf, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (error) {
    console.error("History media proxy error:", error);
    return NextResponse.json({ error: "ファイルを読み込めませんでした" }, { status: 500 });
  }
}
