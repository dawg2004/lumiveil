// Siray (https://siray.ai) 非同期 API の共通ヘルパー。
// ドキュメント: https://docs.siray.ai （Task Status API / Seedream 5.0 Pro i2i Spicy / Wan 3.0 ref2v Spicy）
//
// 流れ:
//   1. POST {base}/v1/images/generations/async  または  POST {base}/v1/video/generations
//      Authorization: Bearer <SIRAY_API_KEY>  →  { code: "success", data: { task_id }, message, fail_code }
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
  code?: string;
  message?: string;
  fail_code?: string;
  data?: {
    task_id?: string;
    status?: string;
    progress?: string;
    outputs?: string[];
    fail_code?: string;
    fail_reason?: string;
  };
};

function sirayErrorMessage(status: number, body: string, fallback: string) {
  let message = fallback;
  try {
    const parsed = JSON.parse(body) as SirayEnvelope & { error?: string | { message?: string } };
    const nested = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
    const detail = parsed.data?.fail_reason || nested || parsed.message || parsed.fail_code || parsed.data?.fail_code;
    if (detail) message = detail;
  } catch {
    if (body.trim()) message = body;
  }
  const redacted = message.replace(/data:[a-z]+\/[^"'\s]+/g, "[uploaded file]");
  return "Siray APIエラー (" + status + ") " + redacted.slice(0, 240);
}

/** 生成タスクを投入して task_id を返す。 */
export async function createSirayTask(
  apiKey: string,
  kind: SirayKind,
  body: Record<string, unknown>
): Promise<string> {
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
  if (parsed.code !== "success" || !parsed.data?.task_id) {
    throw new Error(sirayErrorMessage(response.status, text, "task_id が返りませんでした。"));
  }
  return parsed.data.task_id;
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
    const data = parsed.data;
    if (!data) {
      throw new Error(sirayErrorMessage(response.status, text, "タスク情報を取得できませんでした。"));
    }

    const status = (data.status ?? "").toUpperCase();
    if (status === "SUCCESS") {
      const output = data.outputs?.find((item) => typeof item === "string" && item);
      if (!output) throw new Error("Siray の結果URLを取得できませんでした。");
      return output;
    }
    if (status === "FAILURE") {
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
