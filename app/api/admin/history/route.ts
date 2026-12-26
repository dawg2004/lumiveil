import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { ADMIN_PANEL_COOKIE_NAME, isValidAdminPanelSessionToken } from "@/lib/admin-auth";
import { resolveHistoryCost } from "@/lib/generation-cost";

function getAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

const ADMIN_HISTORY_LIMIT = 100;
const HISTORY_PREFIX = "LUMIVEIL_HISTORY::";

function getAdminEmails() {
  return (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map(email => email.trim().toLowerCase())
    .filter(Boolean);
}

export async function GET(req: NextRequest) {
  try {
    // admin panel cookie による認証
    const token = req.cookies.get(ADMIN_PANEL_COOKIE_NAME)?.value;
    const validCookie = await isValidAdminPanelSessionToken(token);

    if (!validCookie) {
      // Supabase セッションによるフォールバック
      const cookieSupabase = await createServerSupabaseClient();
      const { data: { user } } = await cookieSupabase.auth.getUser();
      const email = user?.email?.toLowerCase();

      if (!email) {
        return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });
      }

      if (!getAdminEmails().includes(email)) {
        return NextResponse.json({ error: "管理者権限が必要です" }, { status: 403 });
      }
    }

    const admin = getAdminClient();
    const baseColumns = "id, shop_id, avatar_id, prompt, image_urls, credits_used, created_at, settings";
    let result: { data: unknown; error: { message: string } | null } = await admin
      .from("generation_history")
      .select(`${baseColumns}, cost_usd, model_id`)
      .order("created_at", { ascending: false })
      .limit(ADMIN_HISTORY_LIMIT);

    // cost_usd / model_id カラムのマイグレーション未実行なら、そのカラム無しで取り直す
    if (result.error && /cost_usd|model_id/.test(result.error.message)) {
      (result = await admin
        .from("generation_history")
        .select(baseColumns)
        .order("created_at", { ascending: false })
        .limit(ADMIN_HISTORY_LIMIT));
    }

    const { error } = result;
    if (error) {
      throw new Error(error.message);
    }

    const history = ((result.data ?? []) as Array<Record<string, any>>).map(item => {
      const parsed = parseHistoryPrompt(item.prompt);
      const isAnalyze = item?.settings?.media_type === "analyze";
      const imageUrls = Array.isArray(item.image_urls) ? item.image_urls : [];
      const analyzeSettings = isAnalyze ? (item.settings as Record<string, unknown>) : null;
      const str = (value: unknown) => (typeof value === "string" ? value : "");
      const cost = resolveHistoryCost({
        prompt: parsed.prompt,
        settings: item.settings,
        cost_usd: item.cost_usd,
        model_id: item.model_id,
      });
      return {
        id: item.id,
        shop_id: item.shop_id,
        avatar_id: item.avatar_id,
        credits_used: item.credits_used,
        created_at: item.created_at,
        prompt: parsed.prompt,
        generated_image_url: parsed.url || (typeof imageUrls[0] === "string" ? imageUrls[0] : ""),
        media_type: isAnalyze ? "analyze" : parsed.kind,
        cost_usd: cost.usd,
        cost_estimated: cost.estimated,
        model_id: cost.model_id,
        // AI解析のモデルは生成モデルの料金表に無いので、解析時に保存した表示名を使う
        model_label: analyzeSettings
          ? str(analyzeSettings.model_label) || str(analyzeSettings.model_id) || cost.model_label
          : cost.model_label,
        analyze_mode: analyzeSettings ? (analyzeSettings.analyze_mode === "spicy" ? "spicy" : "normal") : null,
        analyze_i2i_prompt: analyzeSettings
          ? str(analyzeSettings.i2i_prompt_ja) || str(analyzeSettings.i2i_prompt_en)
          : "",
      };
    });

    return NextResponse.json({ history, limit: ADMIN_HISTORY_LIMIT });
  } catch (error) {
    const message = error instanceof Error ? error.message : "管理者履歴を取得できませんでした";
    console.error("admin history fetch failed", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

function parseHistoryPrompt(prompt: string | null) {
  if (!prompt?.startsWith(HISTORY_PREFIX)) {
    return { prompt, url: "", kind: "image" };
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
      kind: parsed.kind === "video" ? "video" : "image",
    };
  } catch {
    return { prompt, url: "", kind: "image" };
  }
}
