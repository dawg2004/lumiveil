import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "crypto";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import { uploadFileToStoragePath } from "@/lib/upload-to-storage";
import { deleteStoredFilesByUrl } from "@/lib/storage-delete";
import {
  MAX_CAST_PHOTOS,
  MISSING_PHOTO_COLUMN_MESSAGE,
  castPhotoList,
  extensionForImageType,
  isMissingColumnError,
} from "@/lib/cast-photos";

// 登録済みキャストへの写真の追加（無料）と、写真1枚の削除。
// 写真は public.avatars.all_photo_urls に保存し、face_image_url は1枚目と同期する。

function getAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

const MAX_PHOTO_BYTES = 15 * 1024 * 1024;

type OwnedAvatar = {
  id: string;
  shop_id: string;
  face_image_url: string | null;
  all_photo_urls: unknown;
};

async function loadOwnedAvatar(userId: string, avatarId: string): Promise<
  | { ok: true; avatar: OwnedAvatar }
  | { ok: false; response: NextResponse }
> {
  const admin = getAdminClient();
  const { data: shopData } = await admin.from("shops").select("id").eq("user_id", userId).single();
  if (!shopData?.id) {
    return { ok: false, response: NextResponse.json({ error: "キャストが見つかりません" }, { status: 404 }) };
  }
  const { data, error } = await admin
    .from("avatars")
    .select("id, shop_id, face_image_url, all_photo_urls")
    .eq("id", avatarId)
    .eq("shop_id", shopData.id)
    .maybeSingle();
  if (error && isMissingColumnError(error)) {
    return { ok: false, response: NextResponse.json({ error: MISSING_PHOTO_COLUMN_MESSAGE }, { status: 500 }) };
  }
  if (error) {
    console.error("Avatar load error:", error.message);
    return { ok: false, response: NextResponse.json({ error: "キャスト情報を取得できませんでした" }, { status: 500 }) };
  }
  if (!data) {
    return { ok: false, response: NextResponse.json({ error: "キャストが見つかりません" }, { status: 404 }) };
  }
  return { ok: true, avatar: data as OwnedAvatar };
}

async function authenticate(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return null;
  const { data: { user }, error } = await getAdminClient().auth.getUser(token);
  if (error || !user) return null;
  return user;
}

export async function POST(req: NextRequest) {
  try {
    const user = await authenticate(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const formData = await req.formData();
    const avatarId = String(formData.get("avatarId") ?? "");
    const files = (formData.getAll("photos") as File[]).filter(f => f && typeof f.arrayBuffer === "function");
    if (!avatarId) return NextResponse.json({ error: "キャストが指定されていません" }, { status: 400 });
    if (files.length === 0) return NextResponse.json({ error: "追加する写真を選んでください" }, { status: 400 });

    const { data: shopData } = await getAdminClient()
      .from("shops").select("id, allowed_tabs, last_login_ip").eq("user_id", user.id).single();
    const access = evaluateTabAccess(shopData, "avatar", getRequestIp(req));
    if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });

    const owned = await loadOwnedAvatar(user.id, avatarId);
    if (!owned.ok) return owned.response;

    const current = castPhotoList(owned.avatar.all_photo_urls, owned.avatar.face_image_url);
    const room = MAX_CAST_PHOTOS - current.length;
    if (room <= 0) {
      return NextResponse.json({ error: `このキャストの写真はすでに${MAX_CAST_PHOTOS}枚登録されています。不要な写真を削除してから追加してください。` }, { status: 400 });
    }
    if (files.length > room) {
      return NextResponse.json({ error: `写真は1人のキャストにつき${MAX_CAST_PHOTOS}枚までです（あと${room}枚追加できます）。` }, { status: 400 });
    }

    const uploaded: string[] = [];
    let failed = 0;
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (file.type && !file.type.startsWith("image/")) { failed++; continue; }
      if (file.size <= 0 || file.size > MAX_PHOTO_BYTES) { failed++; continue; }
      const buffer = await file.arrayBuffer();
      const ext = extensionForImageType(file.type, file.name);
      const path = `avatars/${user.id}/${avatarId}/${Date.now()}_${i}_${randomUUID().slice(0, 8)}.${ext}`;
      try {
        const url = await uploadFileToStoragePath(path, buffer, file.type || "image/jpeg", "cast-photos", "cast-photos");
        uploaded.push(url);
      } catch (e) {
        failed++;
        console.error("Cast photo upload failed:", e instanceof Error ? e.message : String(e));
      }
    }

    if (uploaded.length === 0) {
      return NextResponse.json({ error: "写真のアップロードに失敗しました。画像ファイルか確認して、もう一度お試しください。" }, { status: 500 });
    }

    const next = [...current, ...uploaded];
    const face = owned.avatar.face_image_url || next[0] || null;
    const { error: updateError } = await getAdminClient()
      .from("avatars")
      .update({ all_photo_urls: next, face_image_url: face })
      .eq("id", avatarId)
      .eq("shop_id", owned.avatar.shop_id);

    if (updateError) {
      await deleteStoredFilesByUrl(uploaded);
      if (isMissingColumnError(updateError)) {
        return NextResponse.json({ error: MISSING_PHOTO_COLUMN_MESSAGE }, { status: 500 });
      }
      console.error("Cast photo update error:", updateError.message);
      return NextResponse.json({ error: "写真の保存に失敗しました" }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      added: uploaded.length,
      failed,
      avatar: { id: avatarId, face_image_url: face, photo_urls: next },
      maxPhotos: MAX_CAST_PHOTOS,
    });
  } catch (error) {
    console.error("Cast photo add error:", error);
    return NextResponse.json({ error: "写真の追加中にエラーが発生しました" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = await authenticate(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const avatarId = typeof body?.avatarId === "string" ? body.avatarId : "";
    const url = typeof body?.url === "string" ? body.url : "";
    if (!avatarId || !url) return NextResponse.json({ error: "削除する写真が指定されていません" }, { status: 400 });

    const owned = await loadOwnedAvatar(user.id, avatarId);
    if (!owned.ok) return owned.response;

    const current = castPhotoList(owned.avatar.all_photo_urls, owned.avatar.face_image_url);
    if (!current.includes(url)) {
      return NextResponse.json({ error: "この写真は見つかりませんでした" }, { status: 404 });
    }
    const next = current.filter(u => u !== url);

    // 1枚目（face_image_url）が消えた、または空だった場合は残りの先頭に合わせる
    let face: string | null = owned.avatar.face_image_url;
    if (!face || face === url || !next.includes(face)) face = next[0] ?? null;

    const { error: updateError } = await getAdminClient()
      .from("avatars")
      .update({ all_photo_urls: next, face_image_url: face })
      .eq("id", avatarId)
      .eq("shop_id", owned.avatar.shop_id);

    if (updateError) {
      if (isMissingColumnError(updateError)) {
        return NextResponse.json({ error: MISSING_PHOTO_COLUMN_MESSAGE }, { status: 500 });
      }
      console.error("Cast photo delete update error:", updateError.message);
      return NextResponse.json({ error: "写真の削除に失敗しました" }, { status: 500 });
    }

    // 保存先（R2 / Supabase Storage）からも削除。失敗しても DB の更新は成立しているので続行する。
    await deleteStoredFilesByUrl([url]);

    return NextResponse.json({
      success: true,
      avatar: { id: avatarId, face_image_url: face, photo_urls: next },
      maxPhotos: MAX_CAST_PHOTOS,
    });
  } catch (error) {
    console.error("Cast photo delete error:", error);
    return NextResponse.json({ error: "写真の削除中にエラーが発生しました" }, { status: 500 });
  }
}
