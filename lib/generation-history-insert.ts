import type { SupabaseClient } from "@supabase/supabase-js";

// generation_history への insert。
// cost_usd / model_id カラム（任意マイグレーション）が無い環境でも失敗しないよう、
// 「カラムが存在しない」エラーのときだけそのカラムを外して再試行する。
// コスト情報自体は settings（jsonb）にも入れておくので、カラムが無くても失われない。

const OPTIONAL_COST_COLUMNS = ["cost_usd", "model_id"] as const;

function isMissingColumnError(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  const message = error.message ?? "";
  if (error.code === "PGRST204" || error.code === "42703") return true;
  return OPTIONAL_COST_COLUMNS.some(col => message.includes(`'${col}'`) || message.includes(`column ${col}`) || message.includes(`"${col}"`))
    && /does not exist|could not find/i.test(message);
}

export async function insertGenerationHistory(
  client: SupabaseClient,
  row: Record<string, unknown>,
  cost?: { cost_usd: number | null; model_id: string | null }
): Promise<{ error: { message: string } | null }> {
  const payload = cost ? { ...row, cost_usd: cost.cost_usd, model_id: cost.model_id } : { ...row };
  let result = await client.from("generation_history").insert(payload);

  if (cost && isMissingColumnError(result.error)) {
    result = await client.from("generation_history").insert(row);
  }
  return { error: result.error };
}

/** settings から専用カラム用の値を取り出す */
export function costColumnsFromSettings(settings: Record<string, unknown> | undefined) {
  if (!settings) return undefined;
  const cost = settings.cost_usd;
  const model = settings.model_id;
  return {
    cost_usd: typeof cost === "number" ? cost : null,
    model_id: typeof model === "string" ? model : null,
  };
}
