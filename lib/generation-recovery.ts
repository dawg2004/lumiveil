// スマホ（特に iOS の Safari / Brave など WebKit 系）では、生成リクエストの応答待ち中に
// 画面ロック・アプリ切替・電波の瞬断が起きると、ブラウザ側の fetch だけが
// TypeError: "Load failed"（Chrome 系なら "Failed to fetch"）で失敗することがある。
// サーバー側では生成が続いて履歴（generation_history）に保存されているので、
// その場合は履歴を確認して結果を拾い直す。

export const RECOVERY_CHECKING_MESSAGE = "通信が途切れました。生成結果を確認しています…";
export const RECOVERY_MISSING_MESSAGE =
  "通信が途切れました。結果が見つかりませんでした。生成が終わっている場合は履歴タブで確認してね。";

export type HistorySnapshotItem = {
  id: string;
  prompt: string | null;
  generated_image_url: string;
  media_type?: "image" | "video";
  created_at: string;
  seed?: number | null;
  video_params?: unknown;
};

/** fetch 自体がネットワーク都合で失敗したか（サーバーが返したエラーではない） */
export function isNetworkError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: string; message?: string };
  if (err.name === "AbortError") return false;
  const message = String(err.message ?? "");
  if (
    /load failed|failed to fetch|networkerror|network request failed|network connection was lost|internet connection appears to be offline|connection (was )?lost|fetch failed/i.test(
      message
    )
  ) {
    return true;
  }
  return err.name === "TypeError" && /fetch|load|network/i.test(message);
}

export async function fetchHistorySnapshot(token: string | null): Promise<HistorySnapshotItem[] | null> {
  try {
    const headers: Record<string, string> = token ? { Authorization: "Bearer " + token } : {};
    const res = await fetch("/api/history?page=1&pageSize=100", { headers, cache: "no-store" });
    if (!res.ok) return null;
    const data = (await res.json()) as { history?: HistorySnapshotItem[] };
    return Array.isArray(data.history) ? data.history : null;
  } catch {
    return null;
  }
}

export function historyIdSet(items: HistorySnapshotItem[] | null): Set<string> | null {
  return items ? new Set(items.map(item => item.id)) : null;
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

/** 画面が裏に回っている間は待ち、表に戻ったらすぐ次の確認へ進む */
function waitIntervalOrVisible(ms: number): Promise<void> {
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
      window.removeEventListener("online", onVisible);
      resolve();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") finish();
    };
    const timer = setTimeout(finish, ms);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    window.addEventListener("online", onVisible);
  });
}

export type RecoverOptions = {
  getToken: () => Promise<string | null>;
  startedAt: number;
  knownIds: Set<string> | null;
  mediaType: "image" | "video";
  /** 履歴のプロンプトがこの文字列と一致するものだけ拾う */
  promptEquals?: string | string[];
  /** 履歴のプロンプトがこの文字列で始まるものだけ拾う */
  promptStartsWith?: string;
  expectedCount: number;
  timeoutMs: number;
  intervalMs?: number;
  /** 1件以上見つかったあと、残りを待つ最大時間（複数枚出力で一部失敗した場合用） */
  settleMs?: number;
  onTick?: (elapsedMs: number) => void;
};

/**
 * 生成開始以降に履歴へ保存された結果を探す。見つかれば古い順に返す（最大 expectedCount 件）。
 * 見つからなければ空配列。
 */
export async function waitForRecoveredHistory(options: RecoverOptions): Promise<HistorySnapshotItem[]> {
  const interval = options.intervalMs ?? 4000;
  const settleMs = options.settleMs ?? 20000;
  const equals = options.promptEquals == null
    ? null
    : Array.isArray(options.promptEquals) ? options.promptEquals : [options.promptEquals];
  const deadline = Date.now() + options.timeoutMs;
  let firstFoundAt: number | null = null;
  let best: HistorySnapshotItem[] = [];

  const matches = (item: HistorySnapshotItem) => {
    if (!item.generated_image_url) return false;
    const media = item.media_type ?? "image";
    if (media !== options.mediaType) return false;
    if (options.knownIds) {
      if (options.knownIds.has(item.id)) return false;
    } else {
      // 事前スナップショットが取れなかったときは時刻で判定（端末とサーバーの時計ずれを見込んで 2 分余裕を持つ）
      const created = Date.parse(item.created_at);
      if (Number.isFinite(created) && created < options.startedAt - 120000) return false;
    }
    const prompt = item.prompt ?? "";
    if (equals && !equals.includes(prompt)) return false;
    if (options.promptStartsWith && !prompt.startsWith(options.promptStartsWith)) return false;
    return true;
  };

  while (true) {
    let token: string | null = null;
    try {
      token = await options.getToken();
    } catch {
      token = null;
    }
    const items = await fetchHistorySnapshot(token);
    if (items) {
      const found = items.filter(matches).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      if (found.length > best.length) best = found;
      if (best.length >= options.expectedCount) return best.slice(0, options.expectedCount);
      if (best.length > 0 && firstFoundAt == null) firstFoundAt = Date.now();
      if (firstFoundAt != null && Date.now() - firstFoundAt >= settleMs) return best;
    }
    if (Date.now() >= deadline) return best;
    options.onTick?.(Date.now() - options.startedAt);
    await waitIntervalOrVisible(interval);
  }
}

export function scrollIntoViewById(id: string) {
  if (typeof document === "undefined") return;
  requestAnimationFrame(() => {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "center" });
  });
}
