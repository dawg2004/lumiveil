import { NextRequest, NextResponse } from "next/server";
import { fal } from "@fal-ai/client";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { uploadToStorage } from "@/lib/upload-to-storage";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import { MODEL_IDS, buildCostSettings } from "@/lib/generation-cost";
import { creditsForGeneration, insufficientCreditsMessage } from "@/lib/pricing";
import { costColumnsFromSettings, insertGenerationHistory } from "@/lib/generation-history-insert";

export const runtime = "nodejs";

const FAL_KEY = process.env.FAL_API_KEY!;
const FACE_SWAP_MODEL = "fal-ai/face-swap";
const HISTORY_PREFIX = "LUMIVEIL_HISTORY::";

function createBearerSupabaseClient(token: string) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { global: { headers: { Authorization: `Bearer ${token}` } } }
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
    const tokenSupabase = createBearerSupabaseClient(token);
    const { data: { user } } = await tokenSupabase.auth.getUser(token);
    if (user) return { user, client: tokenSupabase };
  }
  const cookieSupabase = await createServerSupabaseClient();
  const { data: { user } } = await cookieSupabase.auth.getUser();
  return { user, client: cookieSupabase };
}

async function uploadToFal(file: File): Promise<string> {
  fal.config({ credentials: FAL_KEY });
  try {
    return await fal.storage.upload(file, { lifecycle: { expiresIn: "1d" } });
  } catch {
    return fal.storage.upload(file);
  }
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    return `${error.name}: ${error.message}${cause}`;
  }
  return String(error);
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

async function saveGenerationHistory(adminClient: SupabaseClient, userId: string, generatedUrl: string, creditsUsed: number) {
  const { data: shop } = await adminClient
    .from("shops")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  const shopId = shop?.id ?? userId;

  const { data: existing } = await adminClient
    .from("generation_history")
    .select("id")
    .eq("shop_id", shopId)
    .contains("image_urls", [generatedUrl])
    .maybeSingle();
  if (existing) return;

  const settings = buildCostSettings("image", { model_id: MODEL_IDS.falFaceSwap, input_images: 2 });
  await insertGenerationHistory(adminClient, {
    shop_id: shopId,
    avatar_id: null,
    prompt: `${HISTORY_PREFIX}${JSON.stringify({ kind: "image", prompt: "顔ハメ編集", url: generatedUrl })}`,
    image_urls: [generatedUrl],
    settings,
    credits_used: creditsUsed,
  }, costColumnsFromSettings(settings));
}

async function decrementCredits(adminClient: SupabaseClient, shopId: string, currentCredits: number, amount: number) {
  const nextCredits = Math.max(0, currentCredits - amount);
  await adminClient.from("shops").update({ credits: nextCredits }).eq("id", shopId);
  return nextCredits;
}

export async function POST(req: NextRequest) {
  try {
    if (!FAL_KEY) {
      return NextResponse.json({ error: "FAL_API_KEY is not configured" }, { status: 500 });
    }

    const { user, client } = await getAuthenticatedContext(req);
    if (!user) {
      return NextResponse.json({ error: "ログイン状態が切れています。もう一度ログインしてください。" }, { status: 401 });
    }

    const shop = await getShopRecord(client, user.id);
    const currentCredits = Number(shop?.credits ?? 0);
    if (!shop?.id) {
      return NextResponse.json({ error: "ショップ情報が見つかりません。" }, { status: 400 });
    }

    const access = evaluateTabAccess(shop, "faceswap", getRequestIp(req));
    if (!access.ok) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    // fal face-swap の公式料金は未確認のため、料金表にない場合は保守的な代替値（$0.05 = 1 クレジット）で計算される。
    const creditsNeeded = creditsForGeneration({ model_id: MODEL_IDS.falFaceSwap, input_images: 2 });
    if (currentCredits < creditsNeeded) {
      return NextResponse.json({ error: insufficientCreditsMessage(creditsNeeded, currentCredits) }, { status: 402 });
    }

    const formData = await req.formData();
    const faceFile = formData.get("face_file");
    const targetFile = formData.get("target_file");

    if (!(faceFile instanceof File) || !(targetFile instanceof File)) {
      return NextResponse.json({ error: "face_file と target_file の両方が必要です" }, { status: 400 });
    }

    fal.config({ credentials: FAL_KEY });

    const [faceUrl, targetUrl] = await Promise.all([
      uploadToFal(faceFile),
      uploadToFal(targetFile),
    ]);

    const swapResult = await fal.subscribe(FACE_SWAP_MODEL, {
      input: {
        base_image_url: targetUrl,
        swap_image_url: faceUrl,
      },
    });

    const swapData = swapResult.data as { image?: { url?: string } };
    const swappedUrl = swapData.image?.url;
    if (!swappedUrl) throw new Error("face-swap result url is missing");

    let finalUrl = swappedUrl;
    try {
      finalUrl = await uploadToStorage(swappedUrl, "image");
    } catch (err) {
      console.error("Storage upload failed, using fal URL:", err);
    }

    const adminClient = createAdminSupabaseClient();
    await saveGenerationHistory(adminClient, user.id, finalUrl, creditsNeeded);
    const credits = await decrementCredits(adminClient, shop.id, currentCredits, creditsNeeded);

    return NextResponse.json({ url: finalUrl, credits });
  } catch (error) {
    const msg = getErrorMessage(error);
    console.error("faceswap route failed", msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
