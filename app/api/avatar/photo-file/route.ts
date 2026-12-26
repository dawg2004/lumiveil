import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { castPhotoList } from "@/lib/cast-photos";

// 登録キャストの写真をサーバー経由で返す（ブラウザから R2 / Supabase の画像を fetch したときに
// CORS で読めない場合のフォールバック）。ログイン中のユーザー自身のキャスト写真だけを返す。

function getAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

const MAX_BYTES = 25 * 1024 * 1024;

export async function GET(req: NextRequest) {
  try {
    const token = req.headers.get("authorization")?.replace("Bearer ", "");
    if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const admin = getAdminClient();
    const { data: { user }, error: authError } = await admin.auth.getUser(token);
    if (authError || !user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const url = req.nextUrl.searchParams.get("url") ?? "";
    if (!/^https:\/\//i.test(url)) return NextResponse.json({ error: "画像URLが不正です" }, { status: 400 });

    const { data: shopData } = await admin.from("shops").select("id").eq("user_id", user.id).single();
    if (!shopData?.id) return NextResponse.json({ error: "画像が見つかりません" }, { status: 404 });

    let owned = false;
    const full = await admin.from("avatars").select("face_image_url, all_photo_urls").eq("shop_id", shopData.id);
    if (!full.error) {
      owned = (full.data ?? []).some(row => castPhotoList(row.all_photo_urls, row.face_image_url).includes(url));
    } else {
      const basic = await admin.from("avatars").select("face_image_url").eq("shop_id", shopData.id);
      owned = (basic.data ?? []).some(row => row.face_image_url === url);
    }
    if (!owned) return NextResponse.json({ error: "この画像は登録キャストの写真ではありません" }, { status: 403 });

    const upstream = await fetch(url, { cache: "no-store" });
    if (!upstream.ok) return NextResponse.json({ error: "画像を読み込めませんでした" }, { status: 502 });
    const contentType = upstream.headers.get("content-type") || "image/jpeg";
    if (!contentType.startsWith("image/") && contentType !== "application/octet-stream") {
      return NextResponse.json({ error: "画像ではないファイルです" }, { status: 415 });
    }
    const buf = await upstream.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) return NextResponse.json({ error: "画像が大きすぎます" }, { status: 413 });

    return new NextResponse(buf, {
      status: 200,
      headers: {
        "Content-Type": contentType.startsWith("image/") ? contentType : "image/jpeg",
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (error) {
    console.error("Cast photo proxy error:", error);
    return NextResponse.json({ error: "画像を読み込めませんでした" }, { status: 500 });
  }
}
