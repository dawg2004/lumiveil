import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { uploadBufferToStorage, uploadToStorage } from "@/lib/upload-to-storage";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import { MODEL_IDS, buildCostSettings, type GenerationCostInfo } from "@/lib/generation-cost";
import { creditsForGeneration, insufficientCreditsMessage } from "@/lib/pricing";
import { costColumnsFromSettings, insertGenerationHistory } from "@/lib/generation-history-insert";
import { submitSirayTask, waitForSirayTask } from "@/lib/siray";

// Siray（siray.ai）の動画生成。Wan 3.0 ref2v Spicy（参照画像 → 動画）。
// POST https://api.siray.ai/v1/video/generations → task_id → GET /v1/video/generations/{task_id} をポーリング。
export const runtime = "nodejs";
export const maxDuration = 300;

const HISTORY_PREFIX = "LUMIVEIL_HISTORY::";
const POLL_TIMEOUT_MS = 270_000;

type VariantConfig = {
  model: string;
  label: string;
  resolutions: string[];
  durations: number[];
  defaultResolution: string;
  defaultDuration: number;
};

const VARIANTS: Record<string, VariantConfig> = {
  wan30_ref2v: {
    model: MODEL_IDS.sirayWan30Ref2V,
    label: "Wan-3.0",
    resolutions: ["480p", "720p", "1080p"],
    // API は 2〜30 秒の整数に対応。UI の選択肢（5/10/15）に合わせて許可する。
    durations: [5, 10, 15],
    defaultResolution: "480p",
    defaultDuration: 5,
  },
};

function createBearerSupabaseClient(token: string) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { global: { headers: { Authorization: "Bearer " + token } } }
  );
}

function createAdminSupabaseClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

async function getAuthenticatedContext(req: NextRequest): Promise<{ user: User | null; client: SupabaseClient }> {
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

async function getShopRecord(client: SupabaseClient, userId: string) {
  const { data, error } = await client
    .from("shops")
    .select("id, credits, allowed_tabs, last_login_ip")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function decrementCredits(adminClient: SupabaseClient, shopId: string, currentCredits: number, amount: number) {
  const nextCredits = Math.max(0, currentCredits - amount);
  const { error } = await adminClient.from("shops").update({ credits: nextCredits }).eq("id", shopId);
  if (error) throw new Error(error.message);
  return nextCredits;
}

async function saveHistory(
  adminClient: SupabaseClient,
  userId: string,
  label: string,
  prompt: string,
  url: string,
  costInfo: GenerationCostInfo | undefined,
  creditsUsed: number
) {
  const { data: shop } = await adminClient.from("shops").select("id").eq("user_id", userId).maybeSingle();
  const shopId = shop?.id ?? userId;

  const { data: existing } = await adminClient
    .from("generation_history")
    .select("id")
    .eq("shop_id", shopId)
    .contains("image_urls", [url])
    .maybeSingle();
  if (existing) return;

  const settings = costInfo
    ? buildCostSettings("video", costInfo)
    : { media_type: "video" };
  await insertGenerationHistory(adminClient, {
    shop_id: shopId,
    prompt: HISTORY_PREFIX + JSON.stringify({ kind: "video", prompt: label + "動画: " + prompt, url }),
    image_urls: [url],
    settings,
    credits_used: creditsUsed,
  }, costColumnsFromSettings(settings));
}

export async function POST(req: NextRequest) {
  try {
    // API キーは環境変数から取得する（コードに直書きしない）
    const SIRAY_KEY = process.env.SIRAY_API_KEY;
    if (!SIRAY_KEY) return NextResponse.json({ error: "SIRAY_API_KEY is not configured" }, { status: 500 });

    const { user, client } = await getAuthenticatedContext(req);
    if (!user) return NextResponse.json({ error: "ログイン状態が切れています" }, { status: 401 });

    const shop = await getShopRecord(client, user.id);
    const currentCredits = Number(shop?.credits ?? 0);
    if (!shop?.id) return NextResponse.json({ error: "ショップ情報が見つかりません" }, { status: 400 });

    const access = evaluateTabAccess(shop, "video", getRequestIp(req));
    if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });

    const formData = await req.formData();
    const file = formData.get("file");
    const prompt = String(formData.get("prompt") ?? "").trim();
    const variantKey = String(formData.get("variant") ?? "wan30_ref2v");
    const variant = VARIANTS[variantKey];
    if (!variant) return NextResponse.json({ error: "variant が不正です" }, { status: 400 });

    const resolution = String(formData.get("resolution") ?? variant.defaultResolution);
    const durationRaw = Number(formData.get("duration") ?? variant.defaultDuration);
    const duration = variant.durations.includes(durationRaw) ? durationRaw : variant.defaultDuration;

    if (!(file instanceof File)) return NextResponse.json({ error: "file が必要です" }, { status: 400 });
    if (!prompt) return NextResponse.json({ error: "prompt が必要です" }, { status: 400 });
    if (!variant.resolutions.includes(resolution)) {
      return NextResponse.json({ error: "resolution が不正です" }, { status: 400 });
    }

    // 実費に連動したクレジット（解像度・秒数で変わる）。アップロード・生成の前に残高を確認する。
    const costInfo: GenerationCostInfo = {
      model_id: variant.model,
      duration_sec: duration,
      resolution,
      input_images: 1,
    };
    const creditsNeeded = creditsForGeneration(costInfo);
    if (currentCredits < creditsNeeded) {
      return NextResponse.json({ error: insufficientCreditsMessage(creditsNeeded, currentCredits) }, { status: 402 });
    }

    // 参照画像（images）は URL か data URL を渡せる。公開ストレージに置いた URL を渡す。
    const imageBuffer = Buffer.from(await file.arrayBuffer());
    const imageUrl = await uploadBufferToStorage(imageBuffer, file.type || "image/jpeg", "image");

    const submitted = await submitSirayTask(SIRAY_KEY, "video", {
      model: variant.model,
      prompt,
      images: [imageUrl],
      duration,
      size: resolution,
      aspect_ratio: "adaptive",
      audio_enable: false,
      seed: -1,
    });
    const resultUrl = submitted.taskId
      ? await waitForSirayTask(SIRAY_KEY, "video", submitted.taskId, {
      timeoutMs: POLL_TIMEOUT_MS,
      firstWaitMs: 5000,
      maxWaitMs: 10_000,
    })
      : (submitted.outputUrl as string);

    let url = resultUrl;
    try {
      url = await uploadToStorage(resultUrl, "video");
    } catch (err) {
      console.error("Siray video storage upload failed, using original URL:", err);
    }

    const adminClient = createAdminSupabaseClient();
    await saveHistory(adminClient, user.id, variant.label, prompt, url, costInfo, creditsNeeded);
    const credits = await decrementCredits(adminClient, shop.id, currentCredits, creditsNeeded);

    return NextResponse.json({ url, credits });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("siray-video route failed:", msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
