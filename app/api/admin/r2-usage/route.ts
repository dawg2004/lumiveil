import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { ADMIN_PANEL_COOKIE_NAME, isValidAdminPanelSessionToken, getAdminEmails } from "@/lib/admin-auth";
import { getR2BucketUsage } from "@/lib/r2";

// 管理画面用: Cloudflare R2 バケットの使用容量（合計バイト数・ファイル数・フォルダ別内訳）を返す。
// 認証は既存の管理 API（/api/admin/api-balances）と同じ: 管理パネル cookie → Supabase セッション + ADMIN_EMAILS。
// R2 の認証情報は必ず環境変数から読み込み、レスポンスやログには含めない。

export const dynamic = "force-dynamic";

async function requireAdmin(req: NextRequest): Promise<NextResponse | null> {
  const token = req.cookies.get(ADMIN_PANEL_COOKIE_NAME)?.value;
  if (await isValidAdminPanelSessionToken(token)) return null;

  const cookieSupabase = await createServerSupabaseClient();
  const { data: { user } } = await cookieSupabase.auth.getUser();
  const email = user?.email?.toLowerCase();
  if (!email) return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });
  if (!getAdminEmails().includes(email)) return NextResponse.json({ error: "管理者権限が必要です" }, { status: 403 });
  return null;
}

export async function GET(req: NextRequest) {
  const denied = await requireAdmin(req);
  if (denied) return denied;

  try {
    const usage = await getR2BucketUsage();
    return NextResponse.json(usage, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    // エラーメッセージに認証情報が含まれないよう、名前とステータスだけ記録する
    const name = error instanceof Error ? error.name : "unknown";
    const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
    console.error("r2 usage fetch failed:", name, status ?? "");
    const reason =
      status === 401 || status === 403
        ? "R2 の API トークンに読み取り権限がないか、キーが正しくありません"
        : status === 404
          ? "R2 のバケットが見つかりません（R2_BUCKET_NAME を確認してください）"
          : "R2 に接続できませんでした";
    return NextResponse.json({ error: "R2 の使用容量を取得できませんでした", reason }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
