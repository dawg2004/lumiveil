"use client";

import { useState, type CSSProperties } from "react";
import {
  MAX_VIDEO_PRESETS,
  defaultPresetName,
  type VideoPreset,
  type VideoPresetSettings,
} from "@/lib/favorites";

const GOLD = "rgba(155,140,90,0.5)";

const chipButton = (active = false): CSSProperties => ({
  fontSize: 12, padding: "6px 12px", minHeight: 36, borderRadius: 6, cursor: "pointer",
  border: `1px solid ${GOLD}`, background: active ? "rgba(155,140,90,0.2)" : "rgba(155,140,90,0.1)", color: "#7a6a40",
});

const tinyButton: CSSProperties = {
  fontSize: 11, padding: "4px 10px", minHeight: 30, borderRadius: 4, cursor: "pointer", flexShrink: 0,
  border: "1px solid #ccc", background: "transparent", color: "#666",
};

/** 設定の要約（一覧の2行目に出す） */
function summarize(p: VideoPreset): string {
  const s = p.settings;
  const parts = [
    s.resolution,
    `${s.duration}秒`,
    s.audio ? "音声あり" : "音声なし",
    s.promptExpansion ? "自動拡張オン" : "自動拡張オフ",
    s.seedFixed ? `シード固定 ${s.seed}` : "シードランダム",
    s.imageMode === "start" ? "スタートフレーム" : "リファレンス",
  ];
  if (p.prompt) parts.push("プロンプト付き");
  return parts.join(" / ");
}

export default function VideoPresetPanel({
  presets, currentSettings, currentPrompt, disabled, onSave, onApply, onRename, onDelete,
}: {
  presets: VideoPreset[];
  currentSettings: VideoPresetSettings;
  currentPrompt: string;
  disabled?: boolean;
  onSave: (name: string, settings: VideoPresetSettings, prompt: string | undefined) => void | Promise<void>;
  onApply: (preset: VideoPreset) => void;
  onRename: (id: string, name: string) => void | Promise<void>;
  onDelete: (id: string) => void | Promise<void>;
}) {
  const [listOpen, setListOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [withPrompt, setWithPrompt] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [notice, setNotice] = useState("");

  const startSave = () => {
    setName(defaultPresetName(currentSettings));
    setWithPrompt(false);
    setSaving(true);
    setNotice("");
  };

  const doSave = async () => {
    const finalName = name.trim() || defaultPresetName(currentSettings);
    if (presets.length >= MAX_VIDEO_PRESETS) {
      const oldest = presets[presets.length - 1]?.name ?? "";
      const ok = window.confirm(
        `動画設定のお気に入りは最大${MAX_VIDEO_PRESETS}件です。いちばん古い設定「${oldest}」が削除されます。保存しますか？`
      );
      if (!ok) return;
    }
    await onSave(finalName, currentSettings, withPrompt && currentPrompt.trim() ? currentPrompt.trim() : undefined);
    setSaving(false);
    setNotice(`「${finalName}」を保存しました`);
  };

  const textInput: CSSProperties = {
    flex: 1, minWidth: 0, padding: "8px 10px", borderRadius: 6, background: "rgba(0,0,0,0.08)",
    border: "1px solid #a89e8e", color: "#111", fontSize: 14, fontFamily: "inherit",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0, maxWidth: "100%" }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button type="button" disabled={disabled} onClick={() => (saving ? setSaving(false) : startSave())} style={chipButton(saving)}>
          ⭐ 設定を保存
        </button>
        <button type="button" onClick={() => setListOpen(v => !v)} style={chipButton(listOpen)}>
          保存した設定 {listOpen ? "▲" : "▼"} ({presets.length}/{MAX_VIDEO_PRESETS})
        </button>
      </div>

      {notice && !saving && <div style={{ fontSize: 11, color: "#4a8a6a" }}>{notice}</div>}

      {saving && (
        <div style={{ border: "1px solid rgba(155,140,90,0.3)", borderRadius: 8, background: "rgba(0,0,0,0.04)", padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 11, color: "#444" }}>
            今の設定（解像度・秒数・音声・自動拡張・シード・画像の使い方）を保存します。画像や動画ファイルは保存しません。
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              type="text"
              value={name}
              maxLength={60}
              onChange={e => setName(e.target.value)}
              aria-label="設定の名前"
              placeholder="設定の名前"
              style={textInput}
            />
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "#111", minHeight: 32, cursor: currentPrompt.trim() ? "pointer" : "not-allowed", opacity: currentPrompt.trim() ? 1 : 0.5 }}>
            <input
              type="checkbox"
              checked={withPrompt}
              disabled={!currentPrompt.trim()}
              onChange={e => setWithPrompt(e.target.checked)}
              style={{ width: 18, height: 18, accentColor: "#b84242" }}
            />
            <span>プロンプトも一緒に保存する</span>
          </label>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" onClick={() => void doSave()} style={{ ...chipButton(), background: "#9b8c5a", color: "#fff", border: "1px solid #9b8c5a" }}>保存</button>
            <button type="button" onClick={() => setSaving(false)} style={chipButton()}>キャンセル</button>
          </div>
        </div>
      )}

      {listOpen && (
        <div style={{ maxHeight: 260, overflowY: "auto", overflowX: "hidden", minWidth: 0, maxWidth: "100%", border: "1px solid rgba(155,140,90,0.3)", borderRadius: 8, background: "rgba(0,0,0,0.04)" }}>
          {presets.length === 0 && (
            <div style={{ padding: 10, fontSize: 11, color: "#6a6258" }}>まだ保存した設定がありません。「⭐ 設定を保存」から追加できます。</div>
          )}
          {presets.map((p, i) => (
            <div key={p.id} style={{ padding: "8px 10px", borderBottom: i < presets.length - 1 ? "1px solid rgba(155,140,90,0.15)" : "none", display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
              {renamingId === p.id ? (
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input
                    type="text"
                    value={renameText}
                    maxLength={60}
                    autoFocus
                    onChange={e => setRenameText(e.target.value)}
                    aria-label="新しい名前"
                    style={textInput}
                  />
                  <button
                    type="button"
                    disabled={!renameText.trim()}
                    onClick={async () => { await onRename(p.id, renameText.trim()); setRenamingId(null); }}
                    style={{ ...tinyButton, background: "#9b8c5a", color: "#fff", border: "1px solid #9b8c5a" }}
                  >
                    保存
                  </button>
                  <button type="button" onClick={() => setRenamingId(null)} style={tinyButton}>取消</button>
                </div>
              ) : (
                <>
                  <div style={{ fontSize: 12, fontWeight: 600, color: "#111", overflowWrap: "anywhere" }}>{p.name}</div>
                  <div style={{ fontSize: 10, color: "#6a6258", lineHeight: 1.5, overflowWrap: "anywhere" }}>{summarize(p)}</div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => { onApply(p); setListOpen(false); setNotice(`「${p.name}」を適用しました`); }}
                      style={{ ...tinyButton, border: "1px solid #9b8c5a", background: "#9b8c5a", color: "#fff", opacity: disabled ? 0.5 : 1 }}
                    >
                      適用
                    </button>
                    <button type="button" onClick={() => { setRenamingId(p.id); setRenameText(p.name); }} style={tinyButton}>名前変更</button>
                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm(`「${p.name}」を削除しますか？`)) void onDelete(p.id);
                      }}
                      style={tinyButton}
                    >
                      削除
                    </button>
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
