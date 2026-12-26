// 画像解析（AI変換タブ）で選べるモデルと解析モードの定義。
// フロントエンド（app/page.tsx）とバックエンド（app/api/analyze-image/route.ts）で共有する唯一の定義元。

export type AnalyzeProvider = "fal" | "siray" | "venice";
export type AnalyzeMode = "normal" | "spicy";

export type AnalyzeModelConfig = {
  id: string;
  label: string;
  note: string;
  provider: AnalyzeProvider;
  modelId: string;
  credits: number;
  supportsSpicy: boolean;
};

export const ANALYZE_MODELS: readonly AnalyzeModelConfig[] = [
  {
    id: "moondream",
    label: "Moondream（軽量・無料）",
    note: "fal・標準",
    provider: "fal",
    modelId: "fal-ai/moondream/batched",
    credits: 0,
    supportsSpicy: false,
  },
  {
    id: "grok-4.1-fast",
    label: "Grok 4.1 Fast（おすすめ）",
    note: "Siray・高精度",
    provider: "siray",
    modelId: "x-ai/grok-4.1-fast-non-reasoning",
    credits: 1,
    supportsSpicy: false,
  },
  {
    id: "gemini-3-flash",
    label: "Gemini 3 Flash（バランス）",
    note: "Siray・高精度",
    provider: "siray",
    modelId: "google/gemini-3-flash-preview",
    credits: 1,
    supportsSpicy: false,
  },
  {
    id: "gemini-3.1-pro",
    label: "Gemini 3.1 Pro（高精度）",
    note: "Siray・最上位",
    provider: "siray",
    modelId: "google/gemini-3.1-pro-preview",
    credits: 2,
    supportsSpicy: false,
  },
  {
    id: "claude-sonnet-4.6",
    label: "Claude Sonnet 4.6（表現重視）",
    note: "Siray・表現自然",
    provider: "siray",
    modelId: "anthropic/claude-sonnet-4.6",
    credits: 2,
    supportsSpicy: false,
  },
  {
    id: "venice-deepseek-v4.1-flash-uncensored",
    label: "DeepSeek V4.1 Flash Uncensored（無検閲・おすすめ）",
    note: "Venice・無検閲",
    provider: "venice",
    modelId: "deepseek-v4-1-flash-uncensored",
    credits: 1,
    supportsSpicy: true,
  },
  {
    id: "venice-qwen-3.8-27b",
    label: "Qwen 3.8 27B Uncensored（無検閲・高精細）",
    note: "Venice・無検閲",
    provider: "venice",
    modelId: "qwen-3-8-27b",
    credits: 1,
    supportsSpicy: true,
  },
  {
    id: "venice-uncensored-1.2",
    label: "Venice Uncensored 1.2（公式無検閲）",
    note: "Venice・無検閲",
    provider: "venice",
    modelId: "venice-uncensored-1-2",
    credits: 1,
    supportsSpicy: true,
  },
] as const;

export const DEFAULT_ANALYZE_MODEL_ID = "moondream";
export const SPICY_DEFAULT_ANALYZE_MODEL_ID = "venice-deepseek-v4.1-flash-uncensored";

export const ANALYZE_MODES: readonly { id: AnalyzeMode; label: string }[] = [
  { id: "normal", label: "通常解析" },
  { id: "spicy", label: "🌶️ Spicy 解析" },
];

export function getAnalyzeModel(id: string | null | undefined): AnalyzeModelConfig | null {
  const key = (id ?? "").trim() || DEFAULT_ANALYZE_MODEL_ID;
  return ANALYZE_MODELS.find(model => model.id === key) ?? null;
}

export function parseAnalyzeMode(raw: unknown): AnalyzeMode | null {
  if (raw == null || raw === "") return "normal";
  if (raw === "normal" || raw === "spicy") return raw;
  return null;
}

/** そのモードでモデルを使えるか。Spicy 解析は Venice の無検閲 3 モデルのみ（Moondream / Grok / Gemini / Claude は不可）。 */
export function isAnalyzeModelAvailable(model: AnalyzeModelConfig, mode: AnalyzeMode): boolean {
  if (mode === "spicy") return (model.provider === "siray" || model.provider === "venice") && model.supportsSpicy;
  return true;
}

export function analyzeProviderLabel(provider: AnalyzeProvider | undefined): string {
  if (provider === "siray") return "Siray";
  if (provider === "venice") return "Venice";
  return "fal";
}

export function analyzeCreditsLabel(credits: number): string {
  return credits <= 0 ? "無料" : `${credits}クレジット`;
}
