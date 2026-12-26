"use client";

import { useRef, useState, type CSSProperties } from "react";
import { createClient } from "@/lib/supabase";
import {
  BACKUP_CATEGORY_LABELS,
  buildFavoritesBackup,
  favoritesBackupFilename,
  type BackupCategory,
} from "@/lib/favorites-backup";
import type { FavoriteKind } from "@/lib/favorites";

const GOLD = "rgba(155,140,90,0.5)";

const backupButton: CSSProperties = {
  fontSize: 11, padding: "3px 10px", borderRadius: 6, cursor: "pointer",
  border: `1px solid ${GOLD}`, background: "rgba(155,140,90,0.06)", color: "#7a6a40",
  whiteSpace: "nowrap",
};

/** 読み込みファイルの上限（約2MB） */
const MAX_FILE_BYTES = 2_000_000;

async function authHeaders(json = false): Promise<Record<string, string>> {
  const supabase = createClient();
  const { data } = await supabase.auth.getSession();
  let token = data.session?.access_token ?? null;
  const now = Math.floor(Date.now() / 1000);
  if (!token || (data.session?.expires_at && data.session.expires_at <= now + 60)) {
    const { data: refreshed } = await supabase.auth.refreshSession();
    token = refreshed.session?.access_token ?? token;
  }
  return {
    ...(json ? { "Content-Type": "application/json" } : {}),
    ...(token ? { Authorization: "Bearer " + token } : {}),
  };
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

type ImportResult = {
  added?: number;
  skippedDuplicate?: number;
  skippedLimit?: number;
  skippedInvalid?: number;
  addedByCategory?: Partial<Record<BackupCategory, number>>;
  error?: string;
};

function describeImport(r: ImportResult): string {
  const added = r.added ?? 0;
  const parts: string[] = [];
  if ((r.skippedDuplicate ?? 0) > 0) parts.push(`重複${r.skippedDuplicate}件スキップ`);
  if ((r.skippedLimit ?? 0) > 0) parts.push(`上限超過${r.skippedLimit}件スキップ`);
  if ((r.skippedInvalid ?? 0) > 0) parts.push(`不正な項目${r.skippedInvalid}件スキップ`);
  const byCat = r.addedByCategory ?? {};
  const cats = (Object.keys(BACKUP_CATEGORY_LABELS) as BackupCategory[])
    .filter(c => (byCat[c] ?? 0) > 0)
    .map(c => `${BACKUP_CATEGORY_LABELS[c]}${byCat[c]}`);
  let msg = added > 0 ? `${added}件読み込みました` : "新しく読み込んだお気に入りはありません";
  if (added > 0 && cats.length > 0) msg += `（${cats.join("・")}）`;
  if (parts.length > 0) msg += `（${parts.join("、")}）`;
  return msg;
}

/**
 * お気に入り（画像・動画プロンプト、動画設定）の JSON 書き出し／読み込みボタン。
 * どのお気に入りパネルから操作しても、全種類をまとめてバックアップする。
 */
export default function FavoritesBackupButtons({ onImported }: { onImported: () => void | Promise<void> }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const [message, setMessage] = useState("");
  const [isError, setIsError] = useState(false);

  const show = (msg: string, error = false) => {
    setMessage(msg);
    setIsError(error);
  };

  const doExport = async () => {
    setBusy("export");
    show("");
    try {
      const res = await fetch("/api/favorites", { headers: await authHeaders(), cache: "no-store" });
      const data = await readJson(res);
      if (!res.ok) {
        show(typeof data.error === "string" ? data.error : "お気に入りを取得できませんでした", true);
        return;
      }
      const favorites = (Array.isArray(data.favorites) ? data.favorites : []) as { prompt: string; kind?: FavoriteKind }[];
      const presets = (Array.isArray(data.presets) ? data.presets : []) as Parameters<typeof buildFavoritesBackup>[1];
      const backup = buildFavoritesBackup(
        favorites.map(f => ({ prompt: f.prompt, kind: f.kind === "video" ? "video" : "image" })),
        presets
      );
      if (backup.favorites.length === 0) {
        show("書き出すお気に入りがありません", true);
        return;
      }
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = favoritesBackupFilename();
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      show(`${backup.favorites.length}件をお気に入りファイルに書き出しました`);
    } catch {
      show("書き出しに失敗しました。通信環境を確認してください。", true);
    } finally {
      setBusy(null);
    }
  };

  const doImport = async (file: File) => {
    setBusy("import");
    show("読み込み中...");
    try {
      if (file.size > MAX_FILE_BYTES) {
        show("ファイルサイズが大きすぎます（2MB まで）。", true);
        return;
      }
      const text = await file.text();
      try {
        JSON.parse(text);
      } catch {
        show("JSON ファイルとして読み込めませんでした。", true);
        return;
      }
      const res = await fetch("/api/favorites/import", {
        method: "POST",
        headers: await authHeaders(true),
        body: text,
      });
      const data = (await readJson(res)) as ImportResult;
      if (!res.ok) {
        show(typeof data.error === "string" ? data.error : `読み込みに失敗しました（${res.status}）`, true);
        return;
      }
      await onImported();
      show(describeImport(data));
    } catch {
      show("読み込みに失敗しました。通信環境を確認してください。", true);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, maxWidth: "100%" }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <button
          type="button"
          onClick={() => void doExport()}
          disabled={busy !== null}
          title="画像・動画のお気に入りプロンプトと動画設定をまとめて JSON ファイルに保存します"
          style={{ ...backupButton, opacity: busy ? 0.6 : 1 }}
        >
          {busy === "export" ? "書き出し中..." : "⬇ JSON書き出し"}
        </button>
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={busy !== null}
          title="書き出した JSON ファイルからお気に入りを復元します（重複はスキップ）"
          style={{ ...backupButton, opacity: busy ? 0.6 : 1 }}
        >
          {busy === "import" ? "読み込み中..." : "⬆ JSON読み込み"}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          style={{ display: "none" }}
          onChange={e => {
            const file = e.target.files?.[0];
            // 同じファイルをもう一度選んでも読み込めるように値をリセットする
            e.target.value = "";
            if (file) void doImport(file);
          }}
        />
      </div>
      {message && (
        <div role="status" style={{ fontSize: 11, color: isError ? "#b84242" : "#4a8a6a", overflowWrap: "anywhere" }}>
          {message}
        </div>
      )}
    </div>
  );
}
