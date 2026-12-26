import { NextRequest, NextResponse } from "next/server";
import { fal } from "@fal-ai/client";
import sharp from "sharp";
import { createClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase-server";
import { evaluateTabAccess, getRequestIp } from "@/lib/access-control";
import { SIRAY_API_BASE } from "@/lib/siray";
import {
  getAnalyzeModel,
  isAnalyzeModelAvailable,
  parseAnalyzeMode,
  type AnalyzeMode,
  type AnalyzeModelConfig,
} from "@/lib/analyze-models";
import { costColumnsFromSettings, insertGenerationHistory } from "@/lib/generation-history-insert";
import { uploadBufferToStorage } from "@/lib/upload-to-storage";

export const runtime = "nodejs";
export const maxDuration = 120;

const VISION_MODEL = "fal-ai/moondream/batched";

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

async function getUser(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (token) {
    const sb = createBearerSupabaseClient(token);
    const { data: { user } } = await sb.auth.getUser(token);
    if (user) return user;
  }
  const sb = await createServerSupabaseClient();
  const { data: { user } } = await sb.auth.getUser();
  return user;
}

async function uploadToFal(file: File, falKey: string): Promise<string> {
  fal.config({ credentials: falKey });
  try {
    return await fal.storage.upload(file, { lifecycle: { expiresIn: "1d" } });
  } catch {
    return fal.storage.upload(file);
  }
}

function extractText(item: unknown): string {
  if (typeof item === "string") return item.trim();
  if (item && typeof item === "object") {
    const obj = item as Record<string, unknown>;
    return String(obj.output ?? obj.text ?? obj.answer ?? "").trim();
  }
  return "";
}

// ---- プロンプト（Siray / Venice VLM 用）----

// i2i 向けプロンプト: 登録キャストの写真（画像編集 / i2i）に適用するため、解析画像の人物固有の特徴を除外する。
const I2I_INSTRUCTIONS_COMMON = [
  "In addition, write an image-to-image (i2i) EDIT prompt, in English (i2iPrompt) and Japanese (i2iPromptJa), that applies this image's transferable elements to a DIFFERENT person's photo — a registered cast photo used as the reference image in an image editing (i2i) tool.",
  "EXCLUDE from the i2i prompt ALL person-specific identity and physical traits of the person in the analyzed image: face shape and facial features, eyes and eye color, hairstyle, hair color and hair length, skin tone, ethnicity, age, height, body type and physique. Never describe who the person is or what they look like.",
  "PRESERVE in the i2i prompt ALL transferable elements: pose and posture, limb and hand positioning, gaze direction, facial expression, clothing / outfit / accessories, background / setting / props, lighting, camera angle and framing, lens and depth of field, color grading, and photographic style and mood.",
  "Phrase the i2i prompt naturally as an edit instruction for the reference photo: state that the subject's own face, hair, hairstyle, skin, and body from the reference image must be preserved, then describe the target pose, outfit, expression, gaze, setting, lighting, and framing to apply. Example opening: 'Keep the person's face, hairstyle, hair, skin, and body from the reference image unchanged. Change the pose to ..., dress them in ..., ...' (Japanese: 「参照画像の人物の顔立ち・髪型・髪・肌・体型はそのまま維持する。ポーズを〜に変更し、服装を〜に変え、…」).",
  "The i2i prompts are edit instructions, so full sentences are fine (they do not need to be comma-separated lists).",
].join("\n");

const I2I_INSTRUCTIONS_NORMAL = I2I_INSTRUCTIONS_COMMON;

const I2I_INSTRUCTIONS_SPICY = [
  I2I_INSTRUCTIONS_COMMON,
  "For this glamour / boudoir image, the i2i prompt must also preserve the exact clothing, lingerie, or state of undress and how garments fit, and the explicit pose details (body posture, limb positions, gesture), while still excluding the analyzed person's own body proportions and physical traits.",
].join("\n");

const NORMAL_SYSTEM_PROMPT = [
  "You are an expert prompt engineer for AI image generation.",
  "Analyze the attached image carefully and write detailed prompts that would recreate it.",
  "Describe: the main subject, physical appearance, clothing/style, pose, background/setting, lighting, mood, camera angle/framing, and visual style.",
  "Format each prompt as a comma-separated list of descriptive phrases. Do NOT start with 'The image shows' or 'この画像は' — just list the phrases directly.",
  "",
  I2I_INSTRUCTIONS_NORMAL,
  "",
  'Return ONLY a JSON object, no markdown, no prose: {"prompt": "<English prompt>", "promptJa": "<Japanese prompt>", "i2iPrompt": "<English i2i edit prompt>", "i2iPromptJa": "<Japanese i2i edit prompt>"}',
].join("\n");

const SPICY_SYSTEM_PROMPT = [
  "You are an expert prompt engineer for adult / glamour / boudoir AI image generation workflows (such as Seedream 5.5 Spicy and Wan 3.0 Spicy).",
  "The attached image was supplied by its owner, an adult content creator, to recreate it with an image generation model.",
  "Describe the image objectively, faithfully, and vividly, exactly as it appears, without euphemisms, moralizing, or omitting visible details.",
  "Include: the exact clothing, lingerie, or state of undress and how garments fit; body proportions, posture, and pose; facial expression and gaze; skin texture, lighting, and shadows; camera angle, framing, and lens feel; background/setting and overall atmosphere; and the visual/photographic style.",
  "Do not invent details that are not visible. Do not identify real people.",
  "Format each prompt as a comma-separated list of descriptive phrases suitable for an image generation model. Do NOT start with 'The image shows' or 'この画像は'.",
  "",
  I2I_INSTRUCTIONS_SPICY,
  "",
  'Return ONLY a JSON object, no markdown, no prose: {"prompt": "<English prompt>", "promptJa": "<Japanese prompt>", "i2iPrompt": "<English i2i edit prompt>", "i2iPromptJa": "<Japanese i2i edit prompt>"}',
].join("\n");

const USER_TEXT: Record<AnalyzeMode, string> = {
  normal: "Analyze this image and return the JSON with an English prompt, a Japanese prompt, and the English and Japanese i2i edit prompts (i2iPrompt, i2iPromptJa) that exclude the person's identity and physical traits.",
  spicy: "Analyze this image in detail for a glamour/boudoir recreation and return the JSON with an English prompt, a Japanese prompt, and the English and Japanese i2i edit prompts (i2iPrompt, i2iPromptJa) that exclude the person's identity and physical traits.",
};

class AnalyzeError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const REFUSAL_PATTERNS = [
  /\bi(?:'m| am) (?:sorry|unable|not able)\b/i,
  /\bi (?:can(?:no|')t|cannot|won't|will not) (?:assist|help|provide|describe|analy[sz]e|comply|generate|create)\b/i,
  /\b(?:content|usage) polic(?:y|ies)\b/i,
  /\bagainst (?:my|our) (?:guidelines|policies)\b/i,
  /申し訳/,
  /お手伝いできません/,
  /(?:できません|いたしかねます|応じられません)/,
];

function looksLikeRefusal(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  // 長い出力はプロンプト本体とみなす（拒否文は通常短い）
  if (t.length > 600) return false;
  return REFUSAL_PATTERNS.some(re => re.test(t));
}

function refusalMessage(mode: AnalyzeMode): string {
  return mode === "spicy"
    ? "AI がこの画像の解析を拒否しました。クレジットは消費されていません。Spicy 解析では「Venice Uncensored 1.2」をお試しください。"
    : "AI がこの画像の解析を拒否しました。クレジットは消費されていません。別のモデルをお試しください。";
}

function stripFences(text: string): string {
  return text
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
}

function cleanPrompt(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^(?:the image shows|this image shows|この画像は)[:：,、\s]*/i, "").trim();
}

type AnalyzeResult = { prompt: string; promptJa: string; i2iPrompt: string; i2iPromptJa: string };

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** JSON オブジェクトから候補キー（大文字小文字・区切りの違いは無視）で文字列を取り出す。 */
function pickField(obj: Record<string, unknown>, keys: string[]): string {
  const entries = Object.entries(obj).map(([k, v]) => [normalizeKey(k), v] as const);
  for (const key of keys) {
    const target = normalizeKey(key);
    for (const [k, v] of entries) {
      if (k === target) {
        const cleaned = cleanPrompt(v);
        if (cleaned) return cleaned;
      }
    }
  }
  return "";
}

const I2I_EN_KEYS = ["i2iPrompt", "i2iPromptEn", "i2i_prompt_en", "i2iEnglish", "editPrompt"];
const I2I_JA_KEYS = ["i2iPromptJa", "i2i_prompt_ja", "i2iJapanese", "editPromptJa"];

/** i2i 向けプロンプトを取り出す。モデルが省略した場合は空文字（既存の解析結果には影響させない）。 */
function extractI2iFields(obj: Record<string, unknown> | null, text: string): { i2iPrompt: string; i2iPromptJa: string } {
  let i2iPrompt = "";
  let i2iPromptJa = "";
  if (obj) {
    i2iPrompt = pickField(obj, I2I_EN_KEYS);
    i2iPromptJa = pickField(obj, I2I_JA_KEYS);
    // ネスト形式 {"i2i": {"prompt": ..., "promptJa": ...}} にも対応
    const nested = Object.entries(obj).find(([k]) => normalizeKey(k) === "i2i")?.[1];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const n = nested as Record<string, unknown>;
      if (!i2iPrompt) i2iPrompt = pickField(n, ["prompt", "en", "english", "promptEn"]);
      if (!i2iPromptJa) i2iPromptJa = pickField(n, ["promptJa", "ja", "japanese"]);
    } else if (typeof nested === "string" && !i2iPrompt) {
      i2iPrompt = cleanPrompt(nested);
    }
  }
  // JSON が途中で切れている等でパースできない場合は、キーと値を正規表現で拾う
  const fromRegex = (keys: string[]): string => {
    for (const key of keys) {
      const re = new RegExp('"' + key.replace(/_/g, "[_-]?") + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"', "i");
      const m = text.match(re);
      if (m) {
        try {
          const v = cleanPrompt(JSON.parse('"' + m[1] + '"'));
          if (v) return v;
        } catch {
          const v = cleanPrompt(m[1]);
          if (v) return v;
        }
      }
    }
    return "";
  };
  if (!i2iPrompt) i2iPrompt = fromRegex(I2I_EN_KEYS);
  if (!i2iPromptJa) i2iPromptJa = fromRegex(I2I_JA_KEYS);
  return { i2iPrompt, i2iPromptJa };
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const attempt = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const direct = attempt(text);
  if (direct) return direct;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) return attempt(text.slice(start, end + 1));
  return null;
}

/** モデル出力から英語・日本語プロンプト（＋ i2i 向けプロンプト）を取り出す。JSON → セクション分割 → 全文、の順でフォールバック。 */
function parseAnalyzeOutput(raw: string): AnalyzeResult {
  const text = stripFences(raw);
  const obj = tryParseJsonObject(text);
  const i2i = extractI2iFields(obj, text);

  const tryJson = (candidate: string): { prompt: string; promptJa: string } | null => {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") return null;
      const prompt = cleanPrompt(parsed.prompt ?? parsed.english ?? parsed.prompt_en ?? parsed.en);
      const promptJa = cleanPrompt(parsed.promptJa ?? parsed.prompt_ja ?? parsed.japanese ?? parsed.ja);
      if (prompt || promptJa) return { prompt: prompt || promptJa, promptJa };
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryJson(text);
  if (direct) return { ...direct, ...i2i };
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = tryJson(text.slice(start, end + 1));
    if (sliced) return { ...sliced, ...i2i };
  }

  // JSON が途中で切れた場合: "prompt" / "promptJa" の値だけ正規表現で拾う（i2i の値を通常プロンプトに混ぜない）
  if (/"(?:i2iPrompt|prompt)"\s*:/i.test(text) && text.includes("{")) {
    const grab = (key: string): string => {
      const m = text.match(new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"', "i"));
      if (!m) return "";
      try {
        return cleanPrompt(JSON.parse('"' + m[1] + '"'));
      } catch {
        return cleanPrompt(m[1]);
      }
    };
    const prompt = grab("prompt");
    const promptJa = grab("promptJa");
    if (prompt || promptJa) return { prompt: prompt || promptJa, promptJa, ...i2i };
  }

  // セクション形式（"English:" / "日本語:" など）
  const jaMatch = text.match(/(?:^|\n)\s*(?:#+\s*|\*\*)?\s*(?:日本語|Japanese|promptJa|prompt_ja)\s*(?:\*\*)?\s*[:：]\s*([\s\S]*)$/i);
  if (jaMatch) {
    const before = text.slice(0, jaMatch.index ?? 0);
    const prompt = cleanPrompt(before.replace(/(?:^|\n)\s*(?:#+\s*|\*\*)?\s*(?:English|英語|prompt)\s*(?:\*\*)?\s*[:：]\s*/i, "\n"));
    const promptJa = cleanPrompt(jaMatch[1]);
    if (prompt || promptJa) return { prompt: prompt || promptJa, promptJa, ...i2i };
  }

  const whole = cleanPrompt(text);
  const isJapanese = /[\u3040-\u30ff\u4e00-\u9fff]/.test(whole);
  return isJapanese ? { prompt: whole, promptJa: whole, ...i2i } : { prompt: whole, promptJa: "", ...i2i };
}

function messageContentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
      .join("")
      .trim();
  }
  return "";
}

/** 解析用に画像を縮小 JPEG にして base64 data URL にする（送信量とコストを抑える）。 */
async function toAnalysisDataUrl(file: File): Promise<string> {
  const input = Buffer.from(await file.arrayBuffer());
  try {
    const jpeg = await sharp(input, { failOn: "none" })
      .rotate()
      .resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 88 })
      .toBuffer();
    return "data:image/jpeg;base64," + jpeg.toString("base64");
  } catch {
    const mime = file.type && file.type.startsWith("image/") ? file.type : "image/jpeg";
    return `data:${mime};base64,${input.toString("base64")}`;
  }
}

async function analyzeWithSiray(
  file: File,
  model: AnalyzeModelConfig,
  mode: AnalyzeMode,
  apiKey: string
): Promise<AnalyzeResult> {
  const dataUrl = await toAnalysisDataUrl(file);

  let response: Response;
  try {
    response = await fetch(SIRAY_API_BASE + "/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: model.modelId,
        temperature: 0.3,
        max_tokens: 4000,
        messages: [
          { role: "system", content: mode === "spicy" ? SPICY_SYSTEM_PROMPT : NORMAL_SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              { type: "text", text: USER_TEXT[mode] },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new AnalyzeError("解析がタイムアウトしました。クレジットは消費されていません。もう一度お試しください。", 504);
    }
    throw new AnalyzeError("Siray への接続に失敗しました。クレジットは消費されていません。", 502);
  }

  const raw = await response.text();
  if (!response.ok) {
    console.error("analyze-image siray error:", response.status, raw.slice(0, 300));
    if (response.status === 400 || response.status === 403 || response.status === 422) {
      if (/polic|safety|moderation|refus|blocked|prohibit|sensitive/i.test(raw)) {
        throw new AnalyzeError(refusalMessage(mode), 422);
      }
    }
    if (response.status === 404) {
      throw new AnalyzeError(`選択したモデル（${model.label}）は現在利用できません。別のモデルをお試しください。`, 502);
    }
    throw new AnalyzeError(`Siray 解析APIエラー（${response.status}）。クレジットは消費されていません。`, 502);
  }

  let content = "";
  let finishReason = "";
  let refusal = "";
  try {
    const body = JSON.parse(raw) as {
      choices?: { finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }[];
      error?: unknown;
    };
    const choice = body.choices?.[0];
    content = messageContentToText(choice?.message?.content);
    finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
    refusal = typeof choice?.message?.refusal === "string" ? choice.message.refusal : "";
  } catch {
    throw new AnalyzeError("Siray 解析APIの応答を読み取れませんでした。クレジットは消費されていません。", 502);
  }

  if (refusal || finishReason === "content_filter" || (!content.trim())) {
    if (refusal || finishReason === "content_filter" || looksLikeRefusal(content)) {
      throw new AnalyzeError(refusalMessage(mode), 422);
    }
    throw new AnalyzeError("プロンプトの生成に失敗しました。クレジットは消費されていません。", 502);
  }

  const parsed = parseAnalyzeOutput(content);
  if (!parsed.prompt) {
    throw new AnalyzeError("プロンプトの生成に失敗しました。クレジットは消費されていません。", 502);
  }
  // JSON ではなく短い拒否文だけが返ってきた場合
  if (looksLikeRefusal(content) && !content.includes("{")) {
    throw new AnalyzeError(refusalMessage(mode), 422);
  }
  return parsed;
}

const VENICE_CHAT_URL = "https://api.venice.ai/api/v1/chat/completions";

/** 推論モデルが本文に <think>…</think> を混ぜてきた場合に取り除く。 */
function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^\s*<think>[\s\S]*$/i, "").trim();
}

async function analyzeWithVenice(
  file: File,
  model: AnalyzeModelConfig,
  mode: AnalyzeMode,
  apiKey: string
): Promise<AnalyzeResult> {
  const dataUrl = await toAnalysisDataUrl(file);

  const payload: Record<string, unknown> = {
    model: model.modelId,
    temperature: 0.4,
    // 通常プロンプト（英/日）＋ i2i 向けプロンプト（英/日）をまとめて返すため余裕を持たせる。
    max_tokens: 4000,
    // Venice 既定のシステムプロンプトが JSON 出力指示を上書きしないようにする。
    venice_parameters: { include_venice_system_prompt: false, strip_thinking_response: true },
    messages: [
      { role: "system", content: mode === "spicy" ? SPICY_SYSTEM_PROMPT : NORMAL_SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: USER_TEXT[mode] },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ],
  };
  // 推論モデルは既定の推論量が大きい（DeepSeek は high、Qwen は xhigh）ため low に抑えて高速化し、
  // 隠れた推論で max_tokens を使い切らないようにする。非推論の Venice Uncensored 1.2 には付けない。
  if (model.modelId === "deepseek-v4-1-flash-uncensored" || model.modelId === "qwen-3-8-27b") {
    payload.reasoning_effort = "low";
  }

  let response: Response;
  try {
    response = await fetch(VENICE_CHAT_URL, {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new AnalyzeError("解析がタイムアウトしました。クレジットは消費されていません。もう一度お試しください。", 504);
    }
    throw new AnalyzeError("Venice への接続に失敗しました。クレジットは消費されていません。", 502);
  }

  const raw = await response.text();
  if (!response.ok) {
    console.error("analyze-image venice error:", response.status, raw.slice(0, 300));
    if (response.status === 400 || response.status === 403 || response.status === 422) {
      if (/polic|safety|moderation|refus|blocked|prohibit|sensitive/i.test(raw)) {
        throw new AnalyzeError(refusalMessage(mode), 422);
      }
    }
    if (response.status === 401) {
      throw new AnalyzeError("Venice の API キーが無効です。VENICE_API_KEY を確認してください。クレジットは消費されていません。", 502);
    }
    if (response.status === 402) {
      throw new AnalyzeError("Venice の残高が不足しています。Venice 側でチャージしてください。クレジットは消費されていません。", 502);
    }
    if (response.status === 404) {
      throw new AnalyzeError(`選択したモデル（${model.label}）は現在利用できません。別のモデルをお試しください。`, 502);
    }
    throw new AnalyzeError(`Venice 解析APIエラー（${response.status}）。クレジットは消費されていません。`, 502);
  }

  let content = "";
  let finishReason = "";
  let refusal = "";
  try {
    const body = JSON.parse(raw) as {
      choices?: { finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }[];
      error?: unknown;
    };
    const choice = body.choices?.[0];
    content = stripThinking(messageContentToText(choice?.message?.content));
    finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
    refusal = typeof choice?.message?.refusal === "string" ? choice.message.refusal : "";
  } catch {
    throw new AnalyzeError("Venice 解析APIの応答を読み取れませんでした。クレジットは消費されていません。", 502);
  }

  if (refusal || finishReason === "content_filter" || !content.trim()) {
    if (refusal || finishReason === "content_filter" || looksLikeRefusal(content)) {
      throw new AnalyzeError(refusalMessage(mode), 422);
    }
    throw new AnalyzeError("プロンプトの生成に失敗しました。クレジットは消費されていません。", 502);
  }

  const parsed = parseAnalyzeOutput(content);
  if (!parsed.prompt) {
    throw new AnalyzeError("プロンプトの生成に失敗しました。クレジットは消費されていません。", 502);
  }
  // JSON ではなく短い拒否文だけが返ってきた場合
  if (looksLikeRefusal(content) && !content.includes("{")) {
    throw new AnalyzeError(refusalMessage(mode), 422);
  }
  return parsed;
}

async function analyzeWithMoondream(file: File, falKey: string): Promise<AnalyzeResult> {
  fal.config({ credentials: falKey });
  const imageUrl = await uploadToFal(file, falKey);

  const result = await fal.subscribe(VISION_MODEL, {
    input: {
      inputs: [
        {
          image_url: imageUrl,
          prompt:
            "You are an AI image generation expert. Analyze this image and write a detailed English prompt for AI image generation. Describe: the main subject (person/object), physical appearance, clothing/style, background/setting, lighting, mood, camera angle, and visual style. Format as a comma-separated list of descriptive English phrases. Be specific and detailed. Do NOT start with 'The image shows' — just list the phrases directly.",
        },
        {
          image_url: imageUrl,
          prompt:
            "あなたはAI画像生成の専門家です。この画像を分析し、AI画像生成のための詳細な日本語プロンプトを作成してください。主な被写体（人物/物体）、外見、服装/スタイル、背景/場所、照明、雰囲気、カメラアングル、視覚的スタイルを説明してください。説明的な日本語フレーズのカンマ区切りリストとして出力してください。「この画像は」で始めないでください。",
        },
      ],
    },
  });

  const data = result.data as { outputs?: unknown[] };
  const outputs = Array.isArray(data.outputs) ? data.outputs : [];
  // Moondream はプレーンなキャプションのみで構造化 JSON を返せないため、i2i 向けプロンプトは空で返す。
  return { prompt: extractText(outputs[0]), promptJa: extractText(outputs[1]), i2iPrompt: "", i2iPromptJa: "" };
}


/** 履歴用サムネイル（最大 640px・JPEG）。失敗したら null（履歴自体はサムネイル無しで保存する）。 */
async function makeAnalyzeThumbnail(file: File): Promise<string | null> {
  try {
    const input = Buffer.from(await file.arrayBuffer());
    const thumb = await sharp(input, { failOn: "none" })
      .rotate()
      .resize({ width: 640, height: 640, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 80 })
      .toBuffer();
    return await uploadBufferToStorage(thumb, "image/jpeg", "image");
  } catch (error) {
    console.error("analyze-image thumbnail upload failed:", error instanceof Error ? error.message : error);
    return null;
  }
}

/** 解析結果を生成履歴（generation_history）に保存する。失敗しても解析結果の返却は妨げない。 */
async function saveAnalyzeHistory(options: {
  adminClient: ReturnType<typeof createAdminSupabaseClient>;
  shopId: string;
  file: File;
  model: AnalyzeModelConfig;
  mode: AnalyzeMode;
  creditsUsed: number;
  prompt: string;
  promptJa: string;
  i2iPrompt: string;
  i2iPromptJa: string;
}) {
  try {
    const thumbnailUrl = await makeAnalyzeThumbnail(options.file);
    const settings: Record<string, unknown> = {
      media_type: "analyze",
      analyze_mode: options.mode,
      model_id: options.model.id,
      model_label: options.model.label,
      provider: options.model.provider,
      prompt_en: options.prompt,
      prompt_ja: options.promptJa,
      i2i_prompt_en: options.i2iPrompt,
      i2i_prompt_ja: options.i2iPromptJa,
    };
    const { error } = await insertGenerationHistory(
      options.adminClient,
      {
        shop_id: options.shopId,
        avatar_id: null,
        prompt: options.prompt || options.promptJa,
        image_urls: thumbnailUrl ? [thumbnailUrl] : [],
        settings,
        credits_used: options.creditsUsed,
      },
      costColumnsFromSettings(settings)
    );
    if (error) {
      console.error("analyze-image history insert failed:", error.message);
    }
  } catch (error) {
    console.error("analyze-image history save failed:", error instanceof Error ? error.message : error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await getUser(req);
    if (!user) {
      return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });
    }

    const adminClient = createAdminSupabaseClient();
    const { data: shop } = await adminClient
      .from("shops")
      .select("id, credits, allowed_tabs, last_login_ip")
      .eq("user_id", user.id)
      .maybeSingle();

    const access = evaluateTabAccess(shop, "analyze", getRequestIp(req));
    if (!access.ok) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const formData = await req.formData();
    const imageFile = formData.get("image_file");
    if (!(imageFile instanceof File)) {
      return NextResponse.json({ error: "image_file が必要です" }, { status: 400 });
    }

    const rawModel = formData.get("model");
    const model = getAnalyzeModel(typeof rawModel === "string" ? rawModel : null);
    if (!model) {
      return NextResponse.json({ error: "不明な解析モデルです" }, { status: 400 });
    }
    const mode = parseAnalyzeMode(formData.get("mode"));
    if (!mode) {
      return NextResponse.json({ error: "不明な解析モードです" }, { status: 400 });
    }
    // Spicy 解析は Venice の無検閲 3 モデルのみ許可（Moondream / Grok / Gemini / Claude は拒否）
    if (!isAnalyzeModelAvailable(model, mode)) {
      return NextResponse.json(
        { error: "このモデルは Spicy 解析では使用できません。Spicy 解析では「DeepSeek V4.1 Flash Uncensored」「Qwen 3.8 27B Uncensored」「Venice Uncensored 1.2」のいずれかを選択してください。" },
        { status: 400 }
      );
    }

    const creditsCost = model.credits;
    const currentCredits = Number(shop?.credits ?? 0);
    if (creditsCost > 0 && currentCredits < creditsCost) {
      return NextResponse.json(
        { error: `クレジットが不足しています（必要: ${creditsCost}クレジット）` },
        { status: 402 }
      );
    }

    let result: AnalyzeResult;
    if (model.provider === "siray") {
      const SIRAY_KEY = process.env.SIRAY_API_KEY;
      if (!SIRAY_KEY) {
        return NextResponse.json({ error: "SIRAY_API_KEY is not configured" }, { status: 500 });
      }
      result = await analyzeWithSiray(imageFile, model, mode, SIRAY_KEY);
    } else if (model.provider === "venice") {
      const VENICE_KEY = process.env.VENICE_API_KEY;
      if (!VENICE_KEY) {
        return NextResponse.json(
          { error: "VENICE_API_KEY が設定されていません（Vercel の環境変数に追加してください）" },
          { status: 500 }
        );
      }
      result = await analyzeWithVenice(imageFile, model, mode, VENICE_KEY);
    } else {
      const FAL_KEY = process.env.FAL_API_KEY;
      if (!FAL_KEY) {
        return NextResponse.json({ error: "FAL_API_KEY is not configured" }, { status: 500 });
      }
      result = await analyzeWithMoondream(imageFile, FAL_KEY);
    }

    const prompt = result.prompt.trim();
    const promptJa = result.promptJa.trim();
    if (!prompt) {
      return NextResponse.json({ error: "プロンプトの生成に失敗しました" }, { status: 500 });
    }

    // 有効なプロンプトが得られたときだけクレジットを消費する。
    let remainingCredits = currentCredits;
    if (creditsCost > 0 && shop?.id) {
      remainingCredits = Math.max(0, currentCredits - creditsCost);
      const { error } = await adminClient
        .from("shops")
        .update({ credits: remainingCredits })
        .eq("id", shop.id);
      if (error) {
        console.error("analyze-image credit update failed:", error.message);
      }
    }

    // 解析結果を生成履歴に残す（サムネイルのアップロードや保存に失敗しても解析結果は返す）。
    await saveAnalyzeHistory({
      adminClient,
      shopId: shop?.id ?? user.id,
      file: imageFile,
      model,
      mode,
      creditsUsed: creditsCost,
      prompt,
      promptJa,
      i2iPrompt: (result.i2iPrompt ?? "").trim(),
      i2iPromptJa: (result.i2iPromptJa ?? "").trim(),
    });

    return NextResponse.json({
      prompt,
      promptJa,
      i2iPrompt: (result.i2iPrompt ?? "").trim(),
      i2iPromptJa: (result.i2iPromptJa ?? "").trim(),
      creditsUsed: creditsCost,
      remainingCredits,
      model: model.id,
      mode,
    });
  } catch (error) {
    if (error instanceof AnalyzeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const msg = error instanceof Error ? error.message : String(error);
    console.error("analyze-image failed:", msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
