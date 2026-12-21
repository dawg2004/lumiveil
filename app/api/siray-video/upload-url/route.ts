import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { randomUUID } from "crypto";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import {
  REF_BUCKET,
  REF_FOLDER,
  refExtension,
  refMaxBytes,
  formatBytes,
  REF_KIND_LABEL,
  type RefKind,
} from "@/lib/video-ref";
import { createR2PresignedPutUrl, isR2Configured } from "@/lib/r2";

// 動画生成の参照画像・参照動画・参照音声を、ブラウザからストレージへ直接アップロードするための署名付き URL を発行する。
// R2 の環境変数がそろっていれば R2 用の署名付き PUT URL（provider: "r2"）を、未設定なら従来の Supabase 署名付き URL を返す。
// （Vercel のサーバーレス関数は本文 約 4.5MB が上限なので、動画を API ルートに通せないため）
// 保存先は refs/{userId}/{uuid}.{ext}。生成ルート（/api/siray-video）が終了時に削除する。
export const runtime = "nodejs";

async function getAuthenticatedContext(req: NextRequest): Promise<{ user: User | null; client: SupabaseClient }> {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (token) {
    const sb = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      { global: { headers: { Authorization: "Bearer " + token } } }
    );
    const { data: { user } } = await sb.auth.getUser(token);
    if (user) return { user, client: sb };
  }
  const sb = await createServerSupabaseClient();
  const { data: { user } } = await sb.auth.getUser();
  return { user, client: sb };
}

export async function POST(req: NextRequest) {
  try {
    const { user, client } = await getAuthenticatedContext(req);
    if (!user) return NextResponse.json({ error: "ログイン状態が切れています" }, { status: 401 });

    const { data: shop, error: shopError } = await client
      .from("shops")
      .select("id, credits, allowed_tabs, last_login_ip")
      .eq("user_id", user.id)
      .maybeSingle();
    if (shopError) throw new Error(shopError.message);
    if (!shop?.id) return NextResponse.json({ error: "ショップ情報が見つかりません" }, { status: 400 });
    const access = evaluateTabAccess(shop, "video", getRequestIp(req));
    if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });

    const body = (await req.json().catch(() => null)) as { kind?: unknown; contentType?: unknown; size?: unknown } | null;
    const kind: RefKind | null = body?.kind === "image" || body?.kind === "video" || body?.kind === "audio" ? body.kind : null;
    const contentType = typeof body?.contentType === "string" ? body.contentType : "";
    const size = Number(body?.size);
    if (!kind) return NextResponse.json({ error: "kind が不正です" }, { status: 400 });

    const ext = refExtension(kind, contentType);
    if (!ext) {
      return NextResponse.json(
        { error: kind === "image" ? "参照画像は JPEG / PNG / WebP のみ使えます" : kind === "video" ? "参照動画は MP4 / MOV のみ使えます" : "参照音声は MP3 / WAV のみ使えます" },
        { status: 400 }
      );
    }
    if (!Number.isFinite(size) || size <= 0 || size > refMaxBytes(kind)) {
      return NextResponse.json(
        { error: REF_KIND_LABEL[kind] + "は1つ " + formatBytes(refMaxBytes(kind)) + " までです" },
        { status: 400 }
      );
    }

    const path = `${REF_FOLDER}/${user.id}/${randomUUID()}.${ext}`;

    if (isR2Configured()) {
      // 音声は MIME の表記ゆれを標準の audio/mpeg / audio/wav にそろえる（クライアントも同じ値で PUT する）
      const storedType = kind === "audio" ? (ext === "mp3" ? "audio/mpeg" : "audio/wav") : contentType.toLowerCase().split(";")[0].trim();
      const signed = await createR2PresignedPutUrl(path, storedType, size);
      return NextResponse.json({ provider: "r2", path, uploadUrl: signed.uploadUrl, headers: signed.headers, publicUrl: signed.publicUrl });
    }

    const admin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
    const { data, error } = await admin.storage.from(REF_BUCKET).createSignedUploadUrl(path);
    if (error || !data) throw new Error("アップロードURLを作れませんでした: " + (error?.message ?? "unknown"));
    const { data: pub } = admin.storage.from(REF_BUCKET).getPublicUrl(path);

    return NextResponse.json({ provider: "supabase", path, token: data.token, publicUrl: pub.publicUrl, bucket: REF_BUCKET });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("siray-video upload-url failed:", msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
