import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { ADMIN_PANEL_COOKIE_NAME, isValidAdminPanelSessionToken, getAdminEmails } from "@/lib/admin-auth";
import { SIRAY_API_BASE } from "@/lib/siray";

// 管理画面「アカウント管理」用: 利用中の有料 API（Siray / fal）のチャージ残高を返す。
// API キーは必ず環境変数から取得し、レスポンスには残高だけを含める（キーやアカウント情報は返さない）。

export const dynamic = "force-dynamic";

type ProviderBalance = {
  id: "siray" | "fal";
  label: string;
  ok: boolean;
  balance: number | null;
  currency: string;
  /** 取得できなかった理由（画面のツールチップ用。キーなどの秘密情報は含めない） */
  reason?: string;
  /** 補足（例: クーポン残高・処理中の予約額） */
  note?: string;
};

const FETCH_TIMEOUT_MS = 10_000;

async function requireAdmin(req: NextRequest): Promise<NextResponse | null> {
  // 既存の管理 API（/api/admin/fal-credits など）と同じ: 管理パネル cookie → Supabase セッション + ADMIN_EMAILS
  const token = req.cookies.get(ADMIN_PANEL_COOKIE_NAME)?.value;
  if (await isValidAdminPanelSessionToken(token)) return null;

  const cookieSupabase = await createServerSupabaseClient();
  const { data: { user } } = await cookieSupabase.auth.getUser();
  const email = user?.email?.toLowerCase();
  if (!email) return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });
  if (!getAdminEmails().includes(email)) return NextResponse.json({ error: "管理者権限が必要です" }, { status: 403 });
  return null;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

async function fetchSirayBalance(): Promise<ProviderBalance> {
  const base: ProviderBalance = { id: "siray", label: "Siray", ok: false, balance: null, currency: "USD" };
  try {
    const SIRAY_KEY = process.env.SIRAY_API_KEY;
    if (!SIRAY_KEY) return { ...base, reason: "SIRAY_API_KEY が設定されていません" };

    // GET https://api.siray.ai/v1/account/balance （USD。available_balance = balance + coupon - frozen）
    const res = await fetch(SIRAY_API_BASE + "/v1/account/balance", {
      headers: { Authorization: `Bearer ${SIRAY_KEY}` },
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Siray のエラー本文（例: {"code":403,"message":"API key is disabled"}）を読み、原因が分かる表示にする。キーは含めない。
      let sirayMessage = "";
      try {
        const errJson = (await res.json()) as { message?: unknown };
        if (typeof errJson.message === "string") sirayMessage = errJson.message.slice(0, 120);
      } catch {
        // JSON でない応答はステータスだけで表示する
      }
      if (res.status === 403 && /disabled|expired/i.test(sirayMessage)) {
        return {
          ...base,
          reason:
            "Siray 側でこの API キーが無効または期限切れと判定されています（API key is disabled）。Siray コンソールの API Keys でキーの状態を確認し、必要なら新しいキーを発行して Vercel の SIRAY_API_KEY を更新してください",
        };
      }
      if (res.status === 401) {
        return {
          ...base,
          reason: `Siray の認証に失敗しました (401${sirayMessage ? `: ${sirayMessage}` : ""})。Vercel の SIRAY_API_KEY を確認してください`,
        };
      }
      return { ...base, reason: `Siray API エラー (${res.status}${sirayMessage ? `: ${sirayMessage}` : ""})` };
    }

    const json = (await res.json()) as {
      code?: number | string;
      data?: { balance?: unknown; coupon_balance?: unknown; available_balance?: unknown; frozen_balance?: unknown };
    };
    const data = json.data ?? {};
    const available = toNumber(data.available_balance) ?? toNumber(data.balance);
    if (available === null) return { ...base, reason: "Siray の応答に残高がありませんでした" };

    const coupon = toNumber(data.coupon_balance) ?? 0;
    const frozen = toNumber(data.frozen_balance) ?? 0;
    const notes: string[] = [];
    if (coupon > 0) notes.push(`クーポン $${coupon.toFixed(2)}`);
    if (frozen > 0) notes.push(`処理中の予約 $${frozen.toFixed(2)}`);
    return { ...base, ok: true, balance: available, note: notes.length ? notes.join("・") : undefined };
  } catch (error) {
    console.error("siray balance fetch failed", error instanceof Error ? error.message : error);
    return { ...base, reason: "Siray に接続できませんでした" };
  }
}

async function fetchFalBalance(): Promise<ProviderBalance> {
  const base: ProviderBalance = { id: "fal", label: "fal", ok: false, balance: null, currency: "USD" };
  try {
    // 残高 API は billing:usage:read 権限（BILLING / READONLY / FULL スコープ）のキーが必要。
    // 通常キーとは別に FAL_ADMIN_API_KEY を設定できるようにし、無ければ FAL_API_KEY を使う。
    const FAL_KEY = process.env.FAL_ADMIN_API_KEY || process.env.FAL_API_KEY;
    if (!FAL_KEY) return { ...base, reason: "FAL_API_KEY が設定されていません" };

    const res = await fetch("https://api.fal.ai/v1/account/billing?expand=credits", {
      headers: { Authorization: `Key ${FAL_KEY}` },
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      return { ...base, reason: "fal の残高取得には billing 権限（BILLING / READONLY / FULL スコープ）の API キーが必要です" };
    }
    if (!res.ok) return { ...base, reason: `fal API エラー (${res.status})` };

    const data = (await res.json()) as {
      currency?: string;
      credits?: { current_balance?: unknown; balance?: unknown; remaining?: unknown };
      balance?: unknown;
    };
    const balance =
      toNumber(data.credits?.current_balance) ??
      toNumber(data.credits?.balance) ??
      toNumber(data.credits?.remaining) ??
      toNumber(data.balance);
    if (balance === null) return { ...base, reason: "fal の応答に残高がありませんでした" };
    return { ...base, ok: true, balance, currency: data.currency ?? "USD" };
  } catch (error) {
    console.error("fal balance fetch failed", error instanceof Error ? error.message : error);
    return { ...base, reason: "fal に接続できませんでした" };
  }
}

export async function GET(req: NextRequest) {
  const denied = await requireAdmin(req);
  if (denied) return denied;

  const providers = await Promise.all([fetchSirayBalance(), fetchFalBalance()]);
  return NextResponse.json(
    { providers, fetched_at: new Date().toISOString() },
    { headers: { "Cache-Control": "no-store" } }
  );
}
