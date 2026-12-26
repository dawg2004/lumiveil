"use client";

import { useCallback, useEffect, useState } from "react";

// 管理画面用: Cloudflare R2 の使用容量カードと、8GB / 10GB 超過時のアラート。
// データは管理者専用 API /api/admin/r2-usage から取得する（認証情報はクライアントに渡らない）。

export type R2UsageBreakdownItem = {
  prefix: string;
  label: string;
  bytes: number;
  count: number;
};

export type R2UsageResponse =
  | { configured: false }
  | {
      configured: true;
      usedBytes: number;
      usedGb: number;
      freeLimitGb: number;
      warnThresholdGb: number;
      percentOfFree: number;
      isWarning: boolean;
      isOverFree: boolean;
      objectCount: number;
      estimatedMonthlyOverageUsd: number;
      truncated: boolean;
      breakdown: R2UsageBreakdownItem[];
      fetchedAt: string;
    };

export type R2UsageState = {
  data: R2UsageResponse | null;
  loading: boolean;
  error: string;
  reload: () => Promise<void>;
};

export function useAdminR2Usage(): R2UsageState {
  const [data, setData] = useState<R2UsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const reload = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/admin/r2-usage", { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.error) {
        throw new Error(json.reason ?? json.error ?? "R2 の使用容量を取得できませんでした");
      }
      setData(json as R2UsageResponse);
    } catch (e) {
      setData(null);
      setError(e instanceof Error ? e.message : "R2 の使用容量を取得できませんでした");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, loading, error, reload };
}

const BYTES_PER_GB = 1_000_000_000;

function formatGb(bytes: number): string {
  return (bytes / BYTES_PER_GB).toFixed(2);
}

function formatBytesShort(bytes: number): string {
  if (bytes >= BYTES_PER_GB) return (bytes / BYTES_PER_GB).toFixed(2) + " GB";
  if (bytes >= 1_000_000) return (bytes / 1_000_000).toFixed(1) + " MB";
  if (bytes >= 1_000) return (bytes / 1_000).toFixed(1) + " KB";
  return bytes + " B";
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

type AlertLevel = "warn" | "over" | null;

function alertLevel(data: R2UsageResponse | null): AlertLevel {
  if (!data || !data.configured) return null;
  if (data.isOverFree) return "over";
  if (data.isWarning) return "warn";
  return null;
}

function alertMessage(data: Extract<R2UsageResponse, { configured: true }>, level: Exclude<AlertLevel, null>): string {
  const used = formatGb(data.usedBytes);
  const approx = data.truncated ? "以上" : "";
  if (level === "over") {
    const overGb = Math.max(0, data.usedBytes / BYTES_PER_GB - data.freeLimitGb);
    return `🚨 Cloudflare R2 の使用容量が無料枠 ${data.freeLimitGb}GB を超えました（現在 ${used}${approx} GB / 無料枠 ${data.freeLimitGb}GB）。超過分 約${overGb.toFixed(2)} GB の月額目安は約 $${data.estimatedMonthlyOverageUsd.toFixed(3)}（$0.015/GB）。不要な古い履歴・ファイルの整理をおすすめします。`;
  }
  return `⚠️ Cloudflare R2 の使用容量が ${data.warnThresholdGb}GB を超えました（現在 ${used}${approx} GB / 無料枠 ${data.freeLimitGb}GB）。不要な古い履歴・ファイルの整理をおすすめします。`;
}

const alertBaseStyle = {
  borderRadius: 10,
  padding: "12px 14px",
  fontSize: 13,
  fontWeight: 700,
  lineHeight: 1.6,
} as const;

const warnStyle = {
  ...alertBaseStyle,
  background: "#fff1dc",
  border: "2px solid #e08a1e",
  color: "#8a4b00",
} as const;

const overStyle = {
  ...alertBaseStyle,
  background: "#fde2e2",
  border: "2px solid #c62828",
  color: "#8b1414",
} as const;

/** 管理画面上部に出すアラート。8GB 未満・R2 未設定・取得失敗のときは何も表示しない */
export function AdminR2UsageAlert({ state }: { state: R2UsageState }) {
  const level = alertLevel(state.data);
  if (!level || !state.data || !state.data.configured) return null;
  return (
    <div role="alert" style={level === "over" ? overStyle : warnStyle}>
      {alertMessage(state.data, level)}
    </div>
  );
}

const cardStyle = {
  background: "#d0cabd",
  borderRadius: 8,
  padding: 14,
  border: "1px solid #9f9686",
  color: "#171717",
} as const;

const refreshButtonStyle = {
  padding: "6px 10px",
  borderRadius: 8,
  background: "#b0a898",
  border: "1px solid #a89e8e",
  color: "#111",
  fontWeight: 500,
  fontSize: 11,
  cursor: "pointer",
} as const;

/** Cloudflare R2 ストレージ使用量カード */
export function AdminR2UsageCard({ state }: { state: R2UsageState }) {
  const { data, loading, error, reload } = state;
  const level = alertLevel(data);
  const configured = data && data.configured ? data : null;
  const percent = configured ? Math.min(100, Math.max(0, configured.percentOfFree)) : 0;
  const barColor = level === "over" ? "#c62828" : level === "warn" ? "#e08a1e" : "#2a7a4a";
  const borderColor = level === "over" ? "#c62828" : level === "warn" ? "#e08a1e" : "#9f9686";

  return (
    <section style={{ ...cardStyle, border: `${level ? 2 : 1}px solid ${borderColor}` }} aria-label="Cloudflare R2 ストレージ使用量">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div style={{ color: "#4e4a43", fontSize: 12, fontWeight: 700 }}>Cloudflare R2 ストレージ使用量</div>
        <button onClick={() => void reload()} disabled={loading} style={refreshButtonStyle}>
          {loading ? "更新中..." : "更新"}
        </button>
      </div>

      {loading && !data ? (
        <div style={{ marginTop: 10, color: "#6a6258", fontSize: 14 }}>取得中...</div>
      ) : error ? (
        <div style={{ marginTop: 10, color: "#8a4a3a", fontSize: 13, lineHeight: 1.5 }}>
          取得できません：{error}
        </div>
      ) : data && !data.configured ? (
        <div style={{ marginTop: 10, fontSize: 13, lineHeight: 1.6 }}>
          <span style={{ fontWeight: 700 }}>R2 未設定</span>（現在 Supabase Storage を使用中）
          <div style={{ color: "#6a6258", fontSize: 11, marginTop: 4 }}>
            Vercel に R2 の環境変数 5 つを設定して再デプロイすると、ここに使用容量が表示されます。
          </div>
        </div>
      ) : configured ? (
        <>
          <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", marginTop: 8 }}>
            <div style={{ fontSize: 24, fontWeight: 600, color: level === "over" ? "#8b1414" : level === "warn" ? "#8a4b00" : "#111" }}>
              {formatGb(configured.usedBytes)}{configured.truncated ? "+" : ""} GB
              <span style={{ fontSize: 14, fontWeight: 500, color: "#4e4a43" }}> / {configured.freeLimitGb} GB</span>
            </div>
            <div style={{ fontSize: 13, color: "#4e4a43" }}>使用率 {configured.percentOfFree.toFixed(1)}%</div>
            <div style={{ fontSize: 13, color: "#4e4a43" }}>ファイル数 {configured.objectCount.toLocaleString("ja-JP")} 件</div>
          </div>

          <div style={{ position: "relative", marginTop: 10, height: 12, borderRadius: 6, background: "#bdb6a8", overflow: "hidden" }}>
            <div style={{ width: `${percent}%`, height: "100%", background: barColor, transition: "width 0.3s" }} />
            {/* 8GB（無料枠の 80%）の位置に目印 */}
            <div
              title={`警告ライン ${configured.warnThresholdGb}GB`}
              style={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: `${(configured.warnThresholdGb / configured.freeLimitGb) * 100}%`,
                width: 2,
                background: "#8a4b00",
              }}
            />
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", color: "#6a6258", fontSize: 10, marginTop: 3 }}>
            <span>0 GB</span>
            <span>警告 {configured.warnThresholdGb} GB</span>
            <span>無料枠 {configured.freeLimitGb} GB</span>
          </div>

          {level ? (
            <div role="alert" style={{ ...(level === "over" ? overStyle : warnStyle), marginTop: 10, fontSize: 12 }}>
              {alertMessage(configured, level)}
            </div>
          ) : null}

          {configured.breakdown.length > 0 ? (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
              {configured.breakdown.map(item => (
                <span
                  key={item.prefix}
                  style={{ background: "#c2bbad", border: "1px solid #a89e8e", borderRadius: 14, padding: "3px 9px", fontSize: 11, color: "#171717" }}
                >
                  {item.label}: {formatBytesShort(item.bytes)}（{item.count.toLocaleString("ja-JP")}件）
                </span>
              ))}
            </div>
          ) : null}

          {configured.truncated ? (
            <div style={{ color: "#8a4b00", fontSize: 11, marginTop: 8 }}>
              ファイル数が多いため一部のみ集計しました。実際の使用量はこれ以上の可能性があります。
            </div>
          ) : null}

          <div style={{ color: "#6a6258", fontSize: 10, marginTop: 8, lineHeight: 1.5 }}>
            1 GB = 1,000,000,000 bytes（Cloudflare の課金基準）で計算。無料枠は保存容量 10GB、データ転送量は無料です。
            {configured.fetchedAt ? ` 最終取得: ${formatTime(configured.fetchedAt)}` : ""}
          </div>
        </>
      ) : null}
    </section>
  );
}
