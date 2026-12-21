import { NextRequest, NextResponse } from "next/server";
import { randomInt } from "crypto";
import type { VideoHistoryParams } from "@/lib/video-history-settings";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { uploadBufferToStorage, uploadToStorage } from "@/lib/upload-to-storage";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import { MODEL_IDS, buildCostSettings, type GenerationCostInfo } from "@/lib/generation-cost";
import { creditsForGeneration, insufficientCreditsMessage } from "@/lib/pricing";
import { costColumnsFromSettings, insertGenerationHistory } from "@/lib/generation-history-insert";
import { submitSirayTask, waitForSirayTask } from "@/lib/siray";
import {
  WAN_MIN_DURATION,
  WAN_MAX_DURATION,
  MAX_REF_IMAGES,
  MAX_REF_VIDEOS,
  MAX_REF_AUDIOS,
  MAX_REF_AUDIO_BYTES,
  REF_KIND_LABEL,
  MAX_REF_VIDEO_BYTES,
  MAX_REF_IMAGE_BYTES,
  MIN_REF_VIDEO_SEC,
  MAX_REF_VIDEO_SEC,
  MAX_REF_VIDEO_TOTAL_SEC,
  MIN_REF_AUDIO_SEC,
  MAX_REF_AUDIO_SEC,
  MAX_REF_AUDIO_TOTAL_SEC,
  WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC,
  REF_DURATION_TOLERANCE_SEC,
  isOwnRefUrl,
  refExtension,
  refPublicPrefix,
  refR2PublicPrefix,
} from "@/lib/video-ref";
import { r2PublicBase } from "@/lib/r2";
import { deleteStoredFilesByUrl } from "@/lib/storage-delete";

// Siray（siray.ai）の動画生成。Wan 3.0 ref2v Spicy（参照画像（最大10枚）・参照動画（最大5本）・参照音声（最大5つ） → 動画）。
// imageMode=start のときは Wan 3.0 i2v Spicy（スタートフレーム画像 1 枚 + 任意のエンドフレーム画像 → 動画）に切り替える。
//   i2v の入力: image（スタート）/ end_image（エンド・任意）/ prompt / duration 2〜30 / size 480p・720p・1080p /
//   aspect_ratio（adaptive 可）/ audio_enable / prompt_expansion_enable / seed。参照画像の追加・参照動画・参照音声は無い。
// 参照ファイルはブラウザから Supabase Storage または R2 へ直接アップロード済み（/api/siray-video/upload-url）で、
// このルートには公開 URL（imageUrls / videoUrls の JSON 配列）だけが届く。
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
    // API は 2〜30 秒の整数に対応。
    durations: Array.from({ length: WAN_MAX_DURATION - WAN_MIN_DURATION + 1 }, (_, i) => WAN_MIN_DURATION + i),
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
  creditsUsed: number,
  seed?: number,
  videoParams?: VideoHistoryParams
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
  // 使ったシードは settings（jsonb）に保存する（DB マイグレーション不要）
  if (typeof seed === "number") (settings as Record<string, unknown>).seed = seed;
  // 生成時の設定一式（履歴の表示・「同じ設定で再生成」用）
  if (videoParams) (settings as Record<string, unknown>).video_params = videoParams;
  await insertGenerationHistory(adminClient, {
    shop_id: shopId,
    prompt: HISTORY_PREFIX + JSON.stringify({ kind: "video", prompt: label + "動画: " + prompt, url }),
    image_urls: [url],
    settings,
    credits_used: creditsUsed,
  }, costColumnsFromSettings(settings));
}


/** FormData の値（JSON 配列の文字列）を配列にする。未指定は []。不正なら null。 */
function parseJsonArray(value: FormDataEntryValue | null): unknown[] | null {
  if (value === null || value === "") return [];
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 参照ファイルを HEAD で確認する（存在・サイズ・Content-Type）。問題があれば日本語のエラーを返す。 */
async function verifyRefFiles(imageUrls: string[], videoUrls: string[], audioUrls: string[] = []): Promise<string | null> {
  const targets = [
    ...imageUrls.map((url) => ({ url, kind: "image" as const })),
    ...videoUrls.map((url) => ({ url, kind: "video" as const })),
    ...audioUrls.map((url) => ({ url, kind: "audio" as const })),
  ];
  const results = await Promise.all(
    targets.map(async ({ url, kind }) => {
      try {
        const res = await fetch(url, { method: "HEAD" });
        if (!res.ok) return "参照ファイルが見つかりません。もう一度アップロードしてください";
        const size = Number(res.headers.get("content-length") ?? 0);
        const max = kind === "image" ? MAX_REF_IMAGE_BYTES : kind === "video" ? MAX_REF_VIDEO_BYTES : MAX_REF_AUDIO_BYTES;
        if (size > max) return REF_KIND_LABEL[kind] + "が大きすぎます";
        const type = res.headers.get("content-type") ?? "";
        // 音声はストレージが application/octet-stream などで返すこともあるので、その場合は URL の拡張子（mp3 / wav）で判断する
        const generic = type === "" || type.startsWith("application/octet-stream") || type.startsWith("binary/octet-stream");
        if (kind === "audio" ? !(generic || refExtension("audio", type)) : type && !refExtension(kind, type)) {
          return "参照ファイルの形式が不正です";
        }
        return null;
      } catch {
        return "参照ファイルを確認できませんでした。もう一度お試しください";
      }
    })
  );
  return results.find((r) => r) ?? null;
}

/** Siray の seed の上限（0〜2147483647。-1 はランダムの意味だが、アプリでは使わない） */
const SEED_MAX = 2147483647;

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
    const legacyFile = formData.get("file");
    const prompt = String(formData.get("prompt") ?? "").trim();
    const variantKey = String(formData.get("variant") ?? "wan30_ref2v");
    const variant = VARIANTS[variantKey];
    if (!variant) return NextResponse.json({ error: "variant が不正です" }, { status: 400 });

    const resolution = String(formData.get("resolution") ?? variant.defaultResolution);
    const durationRaw = Number(formData.get("duration") ?? variant.defaultDuration);
    if (!Number.isInteger(durationRaw) || !variant.durations.includes(durationRaw)) {
      return NextResponse.json(
        { error: "動画の長さは " + WAN_MIN_DURATION + "〜" + WAN_MAX_DURATION + " 秒の整数で指定してください" },
        { status: 400 }
      );
    }
    const duration = durationRaw;
    // 音声あり（audio_enable）。Siray の仕様には既定値が書かれていないので必ず明示して送る。未指定なら音声あり。
    const audioRaw = formData.get("audioEnable");
    const audioEnable = !(audioRaw === "false" || audioRaw === "0");
    // プロンプト自動拡張（prompt_expansion_enable）。省略すると Siray 側の既定 true になるので必ず明示して送る。
    // クライアントの値が無いときはオフ（既定オフ）。
    const expansionRaw = formData.get("promptExpansion");
    const promptExpansion = expansionRaw === "true" || expansionRaw === "1";
    // シード: 「シード固定」オンで値が送られたらそれを使う。オフ（未指定）ならサーバーでランダムに決める。
    // どちらの場合も Siray には明示したシードを送り（-1 は送らない）、履歴に残して再利用できるようにする。
    const seedRaw = formData.get("seed");
    let seed: number;
    if (seedRaw !== null && String(seedRaw).trim() !== "") {
      const n = Number(String(seedRaw).trim());
      if (!Number.isInteger(n) || n < 0 || n > SEED_MAX) {
        return NextResponse.json({ error: "シードは 0〜" + SEED_MAX + " の整数で指定してください" }, { status: 400 });
      }
      seed = n;
    } else {
      seed = randomInt(0, SEED_MAX + 1);
    }

    if (!prompt) return NextResponse.json({ error: "prompt が必要です" }, { status: 400 });
    if (!variant.resolutions.includes(resolution)) {
      return NextResponse.json({ error: "resolution が不正です" }, { status: 400 });
    }

    // 参照画像・参照動画の URL（自分のフォルダの Storage URL のみ許可）
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
    // Supabase に保存された参照ファイルと、R2 に保存された参照ファイル（R2 設定時）の両方を許可する
    const r2Base = r2PublicBase();
    const prefix = [refPublicPrefix(supabaseUrl, user.id), ...(r2Base ? [refR2PublicPrefix(r2Base, user.id)] : [])].filter(
      (p) => !p.startsWith("/")
    );
    const imageUrlsParsed = parseJsonArray(formData.get("imageUrls"));
    const videoUrlsParsed = parseJsonArray(formData.get("videoUrls"));
    const videoDurationsParsed = parseJsonArray(formData.get("videoDurations"));
    const audioUrlsParsed = parseJsonArray(formData.get("audioUrls"));
    if (!imageUrlsParsed || !videoUrlsParsed || !videoDurationsParsed || !audioUrlsParsed) {
      return NextResponse.json({ error: "参照ファイルの指定が不正です" }, { status: 400 });
    }
    if (imageUrlsParsed.length > MAX_REF_IMAGES) {
      return NextResponse.json({ error: "参照画像は最大" + MAX_REF_IMAGES + "枚までです" }, { status: 400 });
    }
    if (videoUrlsParsed.length > MAX_REF_VIDEOS) {
      return NextResponse.json({ error: "参照動画は最大" + MAX_REF_VIDEOS + "本までです" }, { status: 400 });
    }
    if (audioUrlsParsed.length > MAX_REF_AUDIOS) {
      return NextResponse.json({ error: "参照音声は最大" + MAX_REF_AUDIOS + "つまでです" }, { status: 400 });
    }
    if (
      !imageUrlsParsed.every((u) => isOwnRefUrl(u, prefix)) ||
      !videoUrlsParsed.every((u) => isOwnRefUrl(u, prefix)) ||
      !audioUrlsParsed.every((u) => isOwnRefUrl(u, prefix))
    ) {
      return NextResponse.json({ error: "参照ファイルのURLが不正です。もう一度アップロードしてください" }, { status: 400 });
    }
    // 画像の使い方: reference（既定。ref2v）/ start（スタートフレーム。i2v）
    const imageModeRaw = String(formData.get("imageMode") ?? "reference");
    if (imageModeRaw !== "reference" && imageModeRaw !== "start") {
      return NextResponse.json({ error: "imageMode が不正です" }, { status: 400 });
    }
    const startFrameMode = imageModeRaw === "start";
    // エンドフレーム画像（スタートフレームのときだけ使える。任意）
    const endImageRaw = formData.get("endImageUrl");
    const endImageUrl = typeof endImageRaw === "string" && endImageRaw.trim() !== "" ? endImageRaw.trim() : null;
    if (endImageUrl && (!startFrameMode || !isOwnRefUrl(endImageUrl, prefix) || !/\.(jpg|png|webp)$/i.test(endImageUrl))) {
      return NextResponse.json({ error: "エンドフレームの指定が不正です（スタートフレームのときだけ使えます）" }, { status: 400 });
    }
    const imageUrlsIn = imageUrlsParsed as string[];
    // スタートフレームは 1 枚だけ。参照動画・追加の参照画像は i2v モデルでは使えない。
    if (startFrameMode && (imageUrlsIn.length > 1 || (videoUrlsParsed as unknown[]).length > 0 || audioUrlsParsed.length > 0)) {
      return NextResponse.json({ error: "スタートフレームのときは、画像1枚だけを指定できます（参照動画・参照音声・追加の参照画像は使えません）" }, { status: 400 });
    }
    const videoUrls = videoUrlsParsed as string[];
    // 参照音声はリファレンス（ref2v）のときだけ使う。スタートフレーム（i2v）には audios を送らない。
    const audioUrls = startFrameMode ? [] : (audioUrlsParsed as string[]);
    // 拡張子が画像／動画の種類と合っているか
    if (
      imageUrlsIn.some((u) => !/\.(jpg|png|webp)$/i.test(u)) ||
      videoUrls.some((u) => !/\.(mp4|mov)$/i.test(u)) ||
      audioUrls.some((u) => !/\.(mp3|wav)$/i.test(u))
    ) {
      return NextResponse.json({ error: "参照ファイルの形式が不正です" }, { status: 400 });
    }
    // 参照動画の長さ（クライアントが <video> から読み取った秒数）。範囲外は拒否。
    if (videoDurationsParsed.length !== videoUrls.length) {
      return NextResponse.json({ error: "参照動画の長さの情報が足りません" }, { status: 400 });
    }
    const videoDurations = videoDurationsParsed.map((v) => Number(v));
    if (videoDurations.some((v) => !Number.isFinite(v) || v < MIN_REF_VIDEO_SEC - REF_DURATION_TOLERANCE_SEC || v > MAX_REF_VIDEO_SEC + REF_DURATION_TOLERANCE_SEC)) {
      return NextResponse.json(
        { error: "参照動画は1本あたり " + MIN_REF_VIDEO_SEC + "〜" + MAX_REF_VIDEO_SEC + " 秒にしてください" },
        { status: 400 }
      );
    }
    const inputVideoSec = videoDurations.reduce((sum, v) => sum + v, 0);
    if (inputVideoSec > MAX_REF_VIDEO_TOTAL_SEC + REF_DURATION_TOLERANCE_SEC) {
      return NextResponse.json(
        { error: "参照動画は合計 " + MAX_REF_VIDEO_TOTAL_SEC + " 秒までです（今 " + inputVideoSec.toFixed(1) + " 秒）" },
        { status: 400 }
      );
    }
    // Wan 3.0: 参照動画を入れたときは、参照動画の合計 + 出力秒数が 30 秒まで
    if (videoUrls.length > 0 && inputVideoSec + duration > WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC + REF_DURATION_TOLERANCE_SEC) {
      return NextResponse.json(
        {
          error:
            "参照動画を入れるときは、参照動画の合計と出力の長さを合わせて " + WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC +
            " 秒までです（参照動画 " + inputVideoSec.toFixed(1) + " 秒 + 出力 " + duration + " 秒）。出力の長さを短くしてください",
        },
        { status: 400 }
      );
    }
    // 参照音声の長さ（クライアントが <audio> から読み取った秒数。読めなかったものは null）。送られてきたときだけ確認する。
    const audioDurationsRaw = formData.get("audioDurations");
    if (!startFrameMode && audioDurationsRaw !== null && audioUrls.length > 0) {
      const parsed = parseJsonArray(audioDurationsRaw);
      if (!parsed || parsed.length !== audioUrls.length) {
        return NextResponse.json({ error: "参照音声の長さの情報が足りません" }, { status: 400 });
      }
      let totalAudio = 0;
      for (const v of parsed) {
        if (v === null) continue;
        const d = Number(v);
        if (!Number.isFinite(d)) return NextResponse.json({ error: "参照音声の長さの情報が不正です" }, { status: 400 });
        if (d < MIN_REF_AUDIO_SEC - REF_DURATION_TOLERANCE_SEC || d > MAX_REF_AUDIO_SEC + REF_DURATION_TOLERANCE_SEC) {
          return NextResponse.json(
            { error: "参照音声は1つあたり " + MIN_REF_AUDIO_SEC + "〜" + MAX_REF_AUDIO_SEC + " 秒にしてください（" + d.toFixed(1) + " 秒）" },
            { status: 400 }
          );
        }
        totalAudio += d;
      }
      if (totalAudio > MAX_REF_AUDIO_TOTAL_SEC + REF_DURATION_TOLERANCE_SEC) {
        return NextResponse.json(
          { error: "参照音声は合計 " + MAX_REF_AUDIO_TOTAL_SEC + " 秒までです（今 " + totalAudio.toFixed(1) + " 秒）" },
          { status: 400 }
        );
      }
    }

    // 旧形式（file を直接送る）との互換。参照画像が 1 枚も無いときだけ使う。
    const hasLegacyFile = legacyFile instanceof File;
    const imageCount = imageUrlsIn.length + (imageUrlsIn.length === 0 && hasLegacyFile ? 1 : 0);
    if (imageCount === 0) return NextResponse.json({ error: "参照画像が必要です" }, { status: 400 });

    const refUrls = [...imageUrlsIn, ...(endImageUrl ? [endImageUrl] : []), ...videoUrls, ...audioUrls];
    try {
      // 実費に連動したクレジット（解像度・秒数・参照動画の秒数で変わる）。アップロード・生成の前に残高を確認する。
      const costInfo: GenerationCostInfo = {
        model_id: startFrameMode ? MODEL_IDS.sirayWan30I2V : variant.model,
        duration_sec: duration,
        resolution,
        input_images: startFrameMode ? imageCount + (endImageUrl ? 1 : 0) : imageCount,
        input_video_sec: inputVideoSec,
      };
      const creditsNeeded = creditsForGeneration(costInfo);
      if (currentCredits < creditsNeeded) {
        return NextResponse.json({ error: insufficientCreditsMessage(creditsNeeded, currentCredits) }, { status: 402 });
      }

      // アップロード済みの参照ファイルが実在し、サイズ・種類が上限内か確認する（クライアントの申告を信用しない）
      const checkError = await verifyRefFiles([...imageUrlsIn, ...(endImageUrl ? [endImageUrl] : [])], videoUrls, audioUrls);
      if (checkError) return NextResponse.json({ error: checkError }, { status: 400 });

      let imageUrls = imageUrlsIn;
      if (imageUrls.length === 0 && legacyFile instanceof File) {
        const imageBuffer = Buffer.from(await legacyFile.arrayBuffer());
        imageUrls = [await uploadBufferToStorage(imageBuffer, legacyFile.type || "image/jpeg", "image")];
      }

      const submitted = await submitSirayTask(SIRAY_KEY, "video", {
        model: startFrameMode ? MODEL_IDS.sirayWan30I2V : variant.model,
        prompt,
        ...(startFrameMode
          ? { image: imageUrls[0], ...(endImageUrl ? { end_image: endImageUrl } : {}) }
          : { images: imageUrls, ...(videoUrls.length > 0 ? { videos: videoUrls } : {}), ...(audioUrls.length > 0 ? { audios: audioUrls } : {}) }),
        duration,
        size: resolution,
        aspect_ratio: "adaptive",
        audio_enable: audioEnable,
        prompt_expansion_enable: promptExpansion,
        seed,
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
      const videoParams: VideoHistoryParams = {
        model: "siray_wan30",
        prompt,
        duration,
        resolution,
        aspect_ratio: "adaptive",
        audio_enable: audioEnable,
        prompt_expansion_enable: promptExpansion,
        seed,
        ref_image_count: imageCount,
        ref_video_count: videoUrls.length,
        ref_video_sec: Math.round(inputVideoSec * 100) / 100,
        ref_audio_count: audioUrls.length,
        ...(startFrameMode ? { image_mode: "start" as const, has_end_frame: Boolean(endImageUrl) } : {}),
      };
      await saveHistory(adminClient, user.id, variant.label, prompt, url, costInfo, creditsNeeded, seed, videoParams);
      const credits = await decrementCredits(adminClient, shop.id, currentCredits, creditsNeeded);

      return NextResponse.json({ url, credits, seed, video_params: videoParams });
    } finally {
      // 参照ファイルは生成が終わったら（成功・失敗とも）ストレージから消す（失敗しても無視）
      if (refUrls.length > 0) {
        // URL が R2 由来なら R2、Supabase 由来なら Supabase から消す
        await deleteStoredFilesByUrl(refUrls).catch(() => undefined);
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("siray-video route failed:", msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
