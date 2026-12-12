// Siray (https://siray.ai) 非同期 API の共通ヘルパー。
// ドキュメント: https://docs.siray.ai （Task Status API / Seedream 5.0 Pro i2i Spicy / Wan 3.0 ref2v Spicy）
//
// 流れ:
//   1. POST {base}/v1/images/generations/async  または  POST {base}/v1/video/generations
//      Authorization: Bearer <SIRAY_API_KEY>
//      ドキュメント上は { code: "success", data: { task_id }, message, fail_code } だが、
//      2026-12-13 時点の実際の応答は { task_id, data: { task_id }, code: 0, message: "" }（code が数値 0、task_id がトップレベルにもある）。
//      そのため task_id は複数の場所から探し、code は文字列 "success" と数値 0 / 200 の両方を成功として扱う。
//   2. GET  {base}/v1/images/generations/async/{task_id}  または  GET {base}/v1/video/generations/{task_id}
//      →  { code, message, data: { status, progress, outputs: [url], fail_code, fail_reason } }
//      status: NOT_START / SUBMITTED / QUEUED / IN_PROGRESS / FAILURE / SUCCESS
//
// API キーは必ず環境変数 SIRAY_API_KEY から取得する（コードに直書きしない）。

export const SIRAY_API_BASE = "https://api.siray.ai";

export type SirayKind = "image" | "video";

const SUBMIT_PATH: Record<SirayKind, string> = {
  image: "/v1/images/generations/async",
  video: "/v1/video/generations",
};

type SirayEnvelope = {
  code?: string | number;
  message?: string;
  fail_code?: string;
  task_id?: string;
  id?: string;
  outputs?: unknown;
  data?: {
    task_id?: string;
    id?: string;
    status?: string;
    progress?: string;
    outputs?: string[];
    fail_code?: string;
    fail_reason?: string;
  };
};

/** Siray の code が成功を表すか。未指定・"success"・"ok"・0・200（文字列含む）を成功とみなす。 */
function isSiraySuccessCode(code: unknown): boolean {
  if (code === undefined || code === null || code === "") return true;
  if (typeof code === "number") return code === 0 || code === 200;
  if (typeof code === "string") {
    const c = code.trim().toLowerCase();
    return c === "success" || c === "ok" || c === "0" || c === "200";
  }
  return false;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** 応答から task_id を探す（data.task_id / トップレベル task_id / data.id / トップレベル id）。 */
function extractSirayTaskId(parsed: SirayEnvelope): string | null {
  return (
    asString(parsed.data?.task_id) ||
    asString(parsed.task_id) ||
    asString(parsed.data?.id) ||
    asString(parsed.id)
  );
}

/** 応答に結果 URL が直接入っている場合（同期的に結果が返る場合）に 1 件目を取り出す。 */
function extractSirayOutput(parsed: SirayEnvelope): string | null {
  const lists: unknown[] = [parsed.data?.outputs, parsed.outputs];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const direct = asString(item);
      if (direct) return direct;
      if (item && typeof item === "object") {
        const url = asString((item as { url?: unknown }).url);
        if (url) return url;
      }
    }
  }
  return null;
}

function sirayErrorMessage(status: number, body: string, fallback: string) {
  let message = fallback;
  try {
    const parsed = JSON.parse(body) as SirayEnvelope & { error?: string | { message?: string; code?: string } };
    const nested = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
    let detail = parsed.data?.fail_reason || nested || parsed.message || parsed.fail_code || parsed.data?.fail_code;
    // code が成功以外なら、それも分かるように添える
    if (!isSiraySuccessCode(parsed.code)) {
      detail = detail ? detail + " (code: " + String(parsed.code) + ")" : "code: " + String(parsed.code);
    }
    if (detail) message = detail;
  } catch {
    if (body.trim()) message = body;
  }
  const redacted = message.replace(/data:[a-z]+\/[^"'\s]+/g, "[uploaded file]");
  return "Siray APIエラー (" + status + ") " + redacted.slice(0, 240);
}

/** 生成タスクの投入結果。通常は taskId、投入時点で結果まで返った場合は outputUrl が入る。 */
export type SiraySubmitResult = { taskId: string | null; outputUrl: string | null };

/** 生成タスクを投入する。task_id（または同期的に返った結果 URL）を返す。 */
export async function submitSirayTask(
  apiKey: string,
  kind: SirayKind,
  body: Record<string, unknown>
): Promise<SiraySubmitResult> {
  const response = await fetch(SIRAY_API_BASE + SUBMIT_PATH[kind], {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(sirayErrorMessage(response.status, text, "タスクの作成に失敗しました。"));
  }

  let parsed: SirayEnvelope;
  try {
    parsed = JSON.parse(text) as SirayEnvelope;
  } catch {
    throw new Error(sirayErrorMessage(response.status, text, "タスクの作成に失敗しました。"));
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error(sirayErrorMessage(response.status, text, "タスクの作成に失敗しました。"));
  }

  const taskId = extractSirayTaskId(parsed);
  if (taskId) return { taskId, outputUrl: null };

  // task_id が無くても、結果 URL が直接返っていればそれを使う
  const outputUrl = extractSirayOutput(parsed);
  if (outputUrl && isSiraySuccessCode(parsed.code)) return { taskId: null, outputUrl };

  // HTTP 200 でもエラー内容が返っている場合は、Siray のメッセージ・code を表示する
  throw new Error(sirayErrorMessage(response.status, text, "task_id が返りませんでした。"));
}

/** 生成タスクを投入して task_id を返す（結果 URL が直接返った場合はエラーにする旧形式。互換用）。 */
export async function createSirayTask(
  apiKey: string,
  kind: SirayKind,
  body: Record<string, unknown>
): Promise<string> {
  const result = await submitSirayTask(apiKey, kind, body);
  if (result.taskId) return result.taskId;
  throw new Error("Siray から task_id が返りませんでした。");
}

/** タスクが完了するまでポーリングし、成果物（1 件目）の URL を返す。 */
export async function waitForSirayTask(
  apiKey: string,
  kind: SirayKind,
  taskId: string,
  options: { timeoutMs: number; firstWaitMs?: number; maxWaitMs?: number }
): Promise<string> {
  const url = SIRAY_API_BASE + SUBMIT_PATH[kind] + "/" + encodeURIComponent(taskId);
  const started = Date.now();
  let wait = options.firstWaitMs ?? 2000;
  const maxWait = options.maxWaitMs ?? 10_000;

  while (true) {
    if (Date.now() - started > options.timeoutMs) {
      throw new Error("Siray の生成が時間内に完了しませんでした。しばらくしてから再度お試しください。");
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(Math.round(wait * 1.5), maxWait);

    const response = await fetch(url, { headers: { Authorization: "Bearer " + apiKey } });
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after") ?? "2");
      wait = Math.max(1, Number.isFinite(retryAfter) ? retryAfter : 2) * 1000;
      continue;
    }
    const text = await response.text();
    if (!response.ok) {
      throw new Error(sirayErrorMessage(response.status, text, "タスクの確認に失敗しました。"));
    }

    let parsed: SirayEnvelope;
    try {
      parsed = JSON.parse(text) as SirayEnvelope;
    } catch {
      throw new Error(sirayErrorMessage(response.status, text, "タスク情報を読み取れませんでした。"));
    }
    // ステータス情報は data の中が基本だが、トップレベルに直接入っている場合にも対応する
    const data = (parsed.data && typeof parsed.data === "object" ? parsed.data : (parsed as SirayEnvelope["data"])) ?? {};
    const status = String(data.status ?? "").toUpperCase();
    if (status === "SUCCESS") {
      const output = extractSirayOutput(parsed);
      if (!output) throw new Error("Siray の結果URLを取得できませんでした。");
      return output;
    }
    if (status === "FAILURE" || status === "FAILED") {
      // 失敗理由が URL になっていることはない想定だが、理由が空なら code だけ表示する
      const detail = [data.fail_code, data.fail_reason].filter(Boolean).join(": ");
      throw new Error(detail ? "Siray の生成に失敗しました。(" + detail + ")" : "Siray の生成に失敗しました。");
    }
    // NOT_START / SUBMITTED / QUEUED / IN_PROGRESS はそのまま待つ
  }
}

/** 成果物 URL（api.siray.ai/redirect/...）を取得する。認証なしで 401/403 の場合のみ Bearer 付きで再試行する。 */
export async function fetchSirayOutput(url: string, apiKey: string): Promise<Response> {
  const first = await fetch(url);
  if (first.status === 401 || first.status === 403) {
    return fetch(url, { headers: { Authorization: "Bearer " + apiKey } });
  }
  return first;
}
