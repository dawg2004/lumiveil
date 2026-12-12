import { NextRequest, NextResponse } from "next/server";
import { generateImage } from "@/lib/fal";
import { createClient } from "@supabase/supabase-js";
import { uploadToStorage } from "@/lib/upload-to-storage";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import { MODEL_IDS, buildCostSettings } from "@/lib/generation-cost";
import { costColumnsFromSettings, insertGenerationHistory } from "@/lib/generation-history-insert";
import { creditsForGeneration, insufficientCreditsMessage } from "@/lib/pricing";

function getAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}
const HISTORY_PREFIX = "LUMIVEIL_HISTORY::";

export async function POST(req: NextRequest) {
  try {
    const token = req.headers.get("authorization")?.replace("Bearer ", "");
    const { data: { user } } = await getAdminClient().auth.getUser(token!);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { imageUrl, prompt, background, avatarId } = await req.json();
    if (!imageUrl || !prompt) {
      return NextResponse.json({ error: "imageUrlとpromptは必須です" }, { status: 400 });
    }

    const { data: shop } = await getAdminClient()
      .from("shops")
      .select("id, credits, allowed_tabs, last_login_ip")
      .eq("user_id", user.id)
      .maybeSingle();

    const access = evaluateTabAccess(shop, "generate", getRequestIp(req));
    if (!access.ok) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    // 実費に連動したクレジット。instant-id の公式料金は未確認のため、料金表にない場合は保守的な代替値（$0.05 = 1 クレジット）。
    const creditsNeeded = creditsForGeneration({ model_id: MODEL_IDS.falInstantId });
    const currentCredits = Number(shop?.credits ?? 0);
    if (shop && currentCredits < creditsNeeded) {
      return NextResponse.json({ error: insufficientCreditsMessage(creditsNeeded, currentCredits) }, { status: 402 });
    }

    const falUrl = await generateImage(imageUrl, prompt, background);

    let storedUrl = falUrl;
    try {
      storedUrl = await uploadToStorage(falUrl, "image");
    } catch (err) {
      console.error("Storage upload failed, falling back to fal URL:", err);
    }

    const settings = buildCostSettings("image", { model_id: MODEL_IDS.falInstantId });
    await insertGenerationHistory(getAdminClient(), {
      shop_id: shop?.id ?? user.id,
      avatar_id: avatarId || null,
      prompt: `${HISTORY_PREFIX}${JSON.stringify({ kind: "image", prompt, url: storedUrl })}`,
      image_urls: [storedUrl],
      settings,
      credits_used: creditsNeeded,
    }, costColumnsFromSettings(settings));

    // 履歴に記録した分だけ残高から引く（従来は履歴に 1 と書くだけで残高は減っていなかった）
    if (shop?.id) {
      await getAdminClient().from("shops").update({ credits: Math.max(0, currentCredits - creditsNeeded) }).eq("id", shop.id);
    }

    return NextResponse.json({ url: storedUrl });
  } catch (error) {
    console.error("Generation error:", error);
    return NextResponse.json({ error: "画像生成に失敗しました" }, { status: 500 });
  }
}

