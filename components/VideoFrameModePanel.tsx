"use client";

import { useEffect, useMemo, useRef, type CSSProperties } from "react";
import { MAX_REF_IMAGE_BYTES, formatBytes, validateRefFile } from "@/lib/video-ref";

export type VideoImageMode = "reference" | "start";

type Props = {
  mode: VideoImageMode;
  onModeChange: (mode: VideoImageMode) => void;
  /** エンドフレーム画像（スタートフレームのときだけ使える・任意） */
  endImage: File | null;
  onEndImageChange: (file: File | null) => void;
  message: string;
  onMessage: (m: string) => void;
  disabled: boolean;
  /** 指定すると「エンド画像を追加」で端末のファイル選択ではなく、この選択シート（端末／登録キャスト）を開く */
  onRequestEndImage?: () => void;
};

const selectStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  minHeight: 44,
  padding: "0 10px",
  borderRadius: 8,
  background: "rgba(0,0,0,0.08)",
  border: "1px solid #a89e8e",
  color: "#111",
  fontSize: 14,
  fontFamily: "inherit",
};

const labelStyle: CSSProperties = { fontSize: 10, color: "#444", letterSpacing: "0.05em", fontWeight: 500 };
const noteStyle: CSSProperties = { marginTop: 6, fontSize: 11, color: "#6a6258", lineHeight: 1.6 };

/**
 * Wan-3.0 動画タブの「元画像の使い方」。
 * リファレンス（既定・ref2v）: 参照画像・参照動画と一緒に使う。
 * スタートフレーム（i2v）: 元画像を動画の 1 コマ目にする。エンドフレーム（任意）で最後のコマも指定できる。
 */
export function VideoFrameModePanel({ mode, onModeChange, endImage, onEndImageChange, message, onMessage, disabled, onRequestEndImage }: Props) {
  const endInput = useRef<HTMLInputElement>(null);
  const endUrl = useMemo(() => (endImage ? URL.createObjectURL(endImage) : null), [endImage]);
  useEffect(() => () => { if (endUrl) URL.revokeObjectURL(endUrl); }, [endUrl]);

  const pickEnd = (list: FileList | null) => {
    const f = list?.[0];
    if (!f) return;
    const err = validateRefFile("image", f);
    if (err) {
      onMessage(err);
      return;
    }
    onMessage("");
    onEndImageChange(f);
  };

  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <label htmlFor="video-image-mode" style={{ ...labelStyle, fontSize: 12 }}>この画像の使い方</label>
        <select
          id="video-image-mode"
          value={mode}
          disabled={disabled}
          onChange={e => {
            const next = e.target.value === "start" ? "start" : "reference";
            onModeChange(next);
            if (next === "reference") onEndImageChange(null);
            onMessage("");
          }}
          style={selectStyle}
        >
          <option value="reference">リファレンス</option>
          <option value="start">スタートフレーム</option>
        </select>
      </div>
      <div style={noteStyle}>
        {mode === "start"
          ? "この画像が動画の1コマ目になり、そこから動き出します（Wan-3.0 i2v）。参照画像の追加・参照動画・参照音声は使えません。"
          : "この画像を人物・服装・背景などの参考にして、新しい動画を作ります（Wan-3.0 ref2v）。"}
      </div>

      {mode === "start" && (
        <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid rgba(0,0,0,0.12)" }}>
          <div style={labelStyle}>エンド（最後のコマ・任意）</div>
          <div style={noteStyle}>
            指定すると、動画の最後がこの画像になるように生成します。JPEG / PNG / WebP・{formatBytes(MAX_REF_IMAGE_BYTES)}まで。
          </div>
          <input
            ref={endInput}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            style={{ display: "none" }}
            id="video-end-file"
            onChange={e => { pickEnd(e.target.files); e.target.value = ""; }}
          />
          {endImage && endUrl ? (
            <div style={{ position: "relative", marginTop: 8, borderRadius: 8, overflow: "hidden", background: "#111", border: "1px solid #a89e8e" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={endUrl} alt="エンドフレーム" style={{ width: "100%", maxHeight: 220, objectFit: "contain", display: "block" }} />
              <div style={{ position: "absolute", left: 4, top: 4, fontSize: 10, background: "rgba(0,0,0,0.7)", color: "#fff", borderRadius: 4, padding: "1px 5px" }}>
                エンド
              </div>
              <button
                type="button"
                aria-label="エンドフレームを外す"
                disabled={disabled}
                onClick={() => onEndImageChange(null)}
                style={{ position: "absolute", top: 4, right: 4, width: 32, height: 32, borderRadius: 16, border: "none", background: "rgba(0,0,0,0.7)", color: "#fff", fontSize: 16, cursor: "pointer" }}
              >
                ×
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={disabled}
              onClick={() => (onRequestEndImage ? onRequestEndImage() : endInput.current?.click())}
              style={{ marginTop: 8, display: "flex", alignItems: "center", justifyContent: "center", width: "100%", minHeight: 44, borderRadius: 8, background: "#b0a898", border: "1px solid #a89e8e", color: "#111", fontWeight: 500, fontSize: 12, cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1 }}
            >
              ＋ エンド画像を追加
            </button>
          )}
        </div>
      )}
      {message && (
        <div style={{ marginTop: 8, fontSize: 11, color: "#b03a3a", whiteSpace: "pre-line", lineHeight: 1.6 }}>{message}</div>
      )}
    </div>
  );
}
