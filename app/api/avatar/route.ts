import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import { uploadFileToStoragePath } from "@/lib/upload-to-storage";
import { MAX_CAST_PHOTOS, castPhotoList, extensionForImageType, isMissingColumnError } from "@/lib/cast-photos";

function getAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

const MAX_AVATARS_PER_SHOP = 200;

export async function POST(req: NextRequest) {
  try {
    const token = req.headers.get("authorization")?.replace("Bearer ", "");
    const { data: { user }, error: authError } = await getAdminClient().auth.getUser(token!);
    if (authError || !user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const formData = await req.formData();
    const castName = formData.get("castName") as string;
    const files = formData.getAll("photos") as File[];

    if (!castName || files.length === 0) {
      return NextResponse.json({ error: "キャスト名と写真は必須です" }, { status: 400 });
    }

    if (files.length > MAX_CAST_PHOTOS) {
      return NextResponse.json({ error: `写真は1人のキャストにつき${MAX_CAST_PHOTOS}枚までです（${files.length}枚選択されています）` }, { status: 400 });
    }

    const { data: shopData } = await getAdminClient()
      .from("shops").select("id, credits, allowed_tabs, last_login_ip").eq("user_id", user.id).single();

    const access = evaluateTabAccess(shopData, "avatar", getRequestIp(req));
    if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });

    if (!shopData || shopData.credits < 50) {
      return NextResponse.json({ error: "クレジットが不足しています（アバター作成：50クレジット）" }, { status: 402 });
    }

    const { count: avatarCount, error: countError } = await getAdminClient()
      .from("avatars")
      .select("id", { count: "exact", head: true })
      .eq("shop_id", shopData.id);

    if (countError) throw new Error(countError.message);
    if ((avatarCount ?? 0) >= MAX_AVATARS_PER_SHOP) {
      return NextResponse.json({ error: `登録済みキャストは${MAX_AVATARS_PER_SHOP}人までです` }, { status: 400 });
    }

    const uploadedUrls: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const buffer = await file.arrayBuffer();
      const ext = extensionForImageType(file.type, file.name);
      const fileName = `avatars/${user.id}/temp/${Date.now()}_${i}.${ext}`;
      // R2 設定時は R2 の cast-photos/avatars/... に、未設定なら従来の Supabase バケット cast-photos に保存する。
      // 失敗した写真は従来どおり飛ばす。
      try {
        const publicUrl = await uploadFileToStoragePath(fileName, buffer, file.type || "image/jpeg", "cast-photos", "cast-photos");
        uploadedUrls.push(publicUrl);
      } catch (uploadError) {
        console.error("Avatar photo upload failed:", uploadError instanceof Error ? uploadError.message : String(uploadError));
      }
    }

    const { data: avatarData, error: insertError } = await getAdminClient()
      .from("avatars").insert({
        shop_id: shopData.id, name: castName,
        face_image_url: uploadedUrls[0], all_photo_urls: uploadedUrls, status: "ready",
      }).select().single();

    if (insertError) throw new Error(insertError.message);

    await getAdminClient().from("shops").update({ credits: shopData.credits - 50 }).eq("user_id", user.id);

    return NextResponse.json({
      success: true,
      avatar: { id: avatarData.id, name: avatarData.name, date: new Date().toLocaleDateString("ja") },
      creditsRemaining: shopData.credits - 50,
    });
  } catch (error) {
    console.error("Avatar creation error:", error);
    return NextResponse.json({ error: "アバター作成中にエラーが発生しました" }, { status: 500 });
  }
}

type AvatarRow = {
  id: string;
  name: string | null;
  face_image_url: string | null;
  all_photo_urls?: unknown;
  created_at: string;
  status: string | null;
};

export async function GET(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  const { data: { user } } = await getAdminClient().auth.getUser(token!);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { data: shopData } = await getAdminClient()
    .from("shops").select("id").eq("user_id", user.id).single();

  if (!shopData?.id) {
    return NextResponse.json({ avatars: [], maxAvatars: MAX_AVATARS_PER_SHOP, maxPhotos: MAX_CAST_PHOTOS });
  }

  let rows: AvatarRow[] = [];
  const full = await getAdminClient()
    .from("avatars").select("id, name, face_image_url, all_photo_urls, created_at, status")
    .eq("shop_id", shopData.id)
    .order("created_at", { ascending: false })
    .limit(MAX_AVATARS_PER_SHOP);

  if (full.error && isMissingColumnError(full.error)) {
    // all_photo_urls 列がまだ無い DB でも一覧は表示する（face_image_url を1枚目として扱う）
    const basic = await getAdminClient()
      .from("avatars").select("id, name, face_image_url, created_at, status")
      .eq("shop_id", shopData.id)
      .order("created_at", { ascending: false })
      .limit(MAX_AVATARS_PER_SHOP);
    if (basic.error) {
      console.error("Avatar list error:", basic.error.message);
      return NextResponse.json({ error: "キャスト一覧を取得できませんでした" }, { status: 500 });
    }
    rows = (basic.data ?? []) as AvatarRow[];
  } else if (full.error) {
    console.error("Avatar list error:", full.error.message);
    return NextResponse.json({ error: "キャスト一覧を取得できませんでした" }, { status: 500 });
  } else {
    rows = (full.data ?? []) as AvatarRow[];
  }

  const avatars = rows.map(row => {
    const photos = castPhotoList(row.all_photo_urls, row.face_image_url);
    return {
      id: row.id,
      name: row.name ?? "",
      face_image_url: row.face_image_url || photos[0] || null,
      photo_urls: photos,
      created_at: row.created_at,
      status: row.status ?? "ready",
    };
  });

  return NextResponse.json({ avatars, maxAvatars: MAX_AVATARS_PER_SHOP, maxPhotos: MAX_CAST_PHOTOS });
}
