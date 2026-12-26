"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";

export type CastPickerCast = {
  id: string;
  name: string;
  photos: string[];
};

/** 選択シートに出す★お気に入り履歴 */
export type FavoritePickerItem = {
  id: string;
  url: string;
  mediaType: "image" | "video" | "analyze";
  prompt: string | null;
  createdAt: string;
};

type Source = "device" | "cast" | "favorite";

type Props = {
  open: boolean;
  /** 見出し（例: 元画像を選ぶ） */
  title: string;
  casts: CastPickerCast[];
  /** 複数枚選べるか（動画の追加参照画像など） */
  multiple?: boolean;
  /** 複数選択のときの最大枚数 */
  maxPick?: number;
  /** 開いたときに最初に表示するキャスト */
  initialCastId?: string | null;
  /** 「端末から選択」を押したとき（onDeviceFiles が無いときのフォールバック） */
  onPickDevice: () => void;
  /**
   * 「端末から選ぶ」のファイル入力で選ばれたファイル。
   * 指定すると、タブ自体が本物の <input type="file"> になり、iOS Safari でもタップで直接ファイル選択が開く。
   */
  onDeviceFiles?: (files: File[]) => void;
  /** 端末から選ぶときの accept（既定は image/*） */
  deviceAccept?: string;
  /** キャスト写真・★お気に入り履歴を選んだとき。URL と表示名を渡す */
  onPickCastPhotos: (items: { url: string; castName: string }[]) => void;
  onClose: () => void;
  busy?: boolean;
  /** ★ お気に入り履歴（指定すると「★ お気に入り」タブを表示する） */
  favorites?: FavoritePickerItem[];
  favoritesLoading?: boolean;
  /** お気に入りタブに出す種類。video なら★お気に入り動画 */
  favoriteMedia?: "image" | "video";
  /** シートを開いたとき（お気に入りの読み込み直し用） */
  onOpen?: () => void;
};

/** iOS Safari でも確実にタップできるよう display:none ではなく透明にして重ねる */
const hiddenFileInputStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  opacity: 0,
  cursor: "pointer",
  fontSize: 16,
};

const chipBase: CSSProperties = {
  flex: "0 0 auto",
  minHeight: 36,
  padding: "6px 12px",
  borderRadius: 18,
  border: "1px solid #a89e8e",
  background: "rgba(0,0,0,0.04)",
  color: "#111",
  fontSize: 12,
  fontFamily: "inherit",
  cursor: "pointer",
  whiteSpace: "nowrap",
};

function formatDate(value: string) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("ja-JP", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/**
 * 「画像を選択する」を押したときに開く選択シート。
 * 「端末から選択」「登録キャストの写真」「★ お気に入り履歴」を同じ場所から選べる。
 */
export function CastPhotoPicker({
  open,
  title,
  casts,
  multiple = false,
  maxPick = 1,
  initialCastId = null,
  onPickDevice,
  onDeviceFiles,
  deviceAccept = "image/*",
  onPickCastPhotos,
  onClose,
  busy = false,
  favorites,
  favoritesLoading = false,
  favoriteMedia = "image",
  onOpen,
}: Props) {
  const [mounted, setMounted] = useState(false);
  const [castId, setCastId] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ url: string; castName: string }[]>([]);
  const [source, setSource] = useState<Source>("cast");
  const hasFavoritesTab = favorites !== undefined;

  useEffect(() => setMounted(true), []);

  // casts / onOpen は親の再描画ごとに新しい参照になるため、依存配列に入れると
  // 開いている最中にタブが「登録キャスト」へ戻ってしまう。最新値は ref で参照する。
  const castsRef = useRef(casts);
  castsRef.current = casts;
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  useEffect(() => {
    if (!open) return;
    const withPhotos = castsRef.current.filter(c => c.photos.length > 0);
    const initial = initialCastId && withPhotos.some(c => c.id === initialCastId) ? initialCastId : withPhotos[0]?.id ?? null;
    setCastId(initial);
    setSelected([]);
    setSource(favoriteMedia === "video" ? "favorite" : "cast");
    onOpenRef.current?.();
  }, [open, initialCastId, favoriteMedia]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  const visibleCasts = useMemo(() => casts.filter(c => c.photos.length > 0), [casts]);
  const activeCast = visibleCasts.find(c => c.id === castId) ?? null;
  const limit = multiple ? Math.max(1, maxPick) : 1;
  const favoriteItems = useMemo(() => {
    const list = favorites ?? [];
    if (favoriteMedia === "video") return list.filter(f => f.mediaType === "video" && f.url);
    return list.filter(f => f.mediaType !== "video" && f.url);
  }, [favorites, favoriteMedia]);

  if (!open || !mounted) return null;

  const favLabel = favoriteMedia === "video" ? "★ お気に入り動画" : "★ お気に入り";

  const toggle = (url: string, castName: string) => {
    if (busy) return;
    if (!multiple) {
      onPickCastPhotos([{ url, castName }]);
      return;
    }
    setSelected(cur => {
      if (cur.some(s => s.url === url)) return cur.filter(s => s.url !== url);
      if (cur.length >= limit) return cur;
      return [...cur, { url, castName }];
    });
  };

  const tabStyle = (active: boolean): CSSProperties => ({
    flex: "1 1 0",
    minHeight: 40,
    padding: "6px 8px",
    borderRadius: 8,
    border: active ? "1px solid #3a3028" : "1px solid #a89e8e",
    background: active ? "#3a3028" : "rgba(0,0,0,0.04)",
    color: active ? "#f5f0e8" : "#111",
    fontSize: 12,
    fontWeight: active ? 650 : 500,
    cursor: "pointer",
    fontFamily: "inherit",
    whiteSpace: "nowrap",
  });

  const confirmBar = multiple ? (
    <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 12 }}>
      <div style={{ flex: 1, fontSize: 12, color: "#5f5648" }}>
        {selected.length} / {limit}{favoriteMedia === "video" && source === "favorite" ? "本" : "枚"}選択中（タップで選択・解除）
      </div>
      <button
        type="button"
        disabled={busy || selected.length === 0}
        onClick={() => onPickCastPhotos(selected)}
        style={{
          minHeight: 44,
          padding: "0 18px",
          borderRadius: 8,
          border: "none",
          background: busy || selected.length === 0 ? "#8a8378" : "#283a30",
          color: "#f5f0e8",
          fontWeight: 600,
          fontSize: 13,
          cursor: busy || selected.length === 0 ? "not-allowed" : "pointer",
          fontFamily: "inherit",
        }}
      >
        {busy ? "読み込み中..." : source === "favorite" ? "選んだお気に入りを追加" : "選んだ写真を追加"}
      </button>
    </div>
  ) : null;

  return createPortal(
    <div
      className="cast-picker-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        background: "rgba(0,0,0,0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <style>{`
        @media (max-width: 680px) {
          .cast-picker-backdrop { align-items: flex-end !important; padding: 0 !important; }
          .cast-picker-sheet { width: 100% !important; max-width: 100% !important; border-radius: 16px 16px 0 0 !important; max-height: 88vh !important; padding-bottom: calc(14px + env(safe-area-inset-bottom)) !important; animation: lumiveil-sheet-up 0.22s ease-out; }
          .cast-picker-sheet button { min-height: 40px; }
        }
      `}</style>
      <div
        className="cast-picker-sheet"
        onClick={e => e.stopPropagation()}
        style={{
          width: "min(560px, 100%)",
          maxHeight: "86vh",
          overflowY: "auto",
          background: "#f3eee4",
          color: "#111",
          borderRadius: 14,
          border: "1px solid #a89e8e",
          padding: 16,
          boxShadow: "0 20px 60px rgba(0,0,0,0.35)",
          fontFamily: "inherit",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 12 }}>
          <div style={{ fontSize: 16, fontWeight: 650 }}>{title}</div>
          <button
            type="button"
            aria-label="閉じる"
            onClick={onClose}
            style={{ width: 36, height: 36, borderRadius: 18, border: "1px solid #a89e8e", background: "rgba(0,0,0,0.05)", fontSize: 18, cursor: "pointer", color: "#111" }}
          >
            ×
          </button>
        </div>

        {hasFavoritesTab && (
          <div role="tablist" aria-label="画像の選び方" style={{ display: "flex", gap: 6, marginBottom: 12 }}>
            {onDeviceFiles ? (

              <label

                role="tab"

                aria-selected={source === "device"}

                style={{ ...tabStyle(source === "device"), position: "relative", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden", cursor: busy ? "not-allowed" : "pointer", WebkitTapHighlightColor: "transparent" }}

              >

                📁 端末から選ぶ

                <input
              type="file"
              accept={deviceAccept}
              multiple={multiple}
              disabled={busy}
              aria-label="端末からファイルを選ぶ"
              onChange={e => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                if (files.length > 0) onDeviceFiles(files);
              }}
              style={hiddenFileInputStyle}
            />
              </label>

            ) : (

              <button type="button" role="tab" aria-selected={source === "device"} onClick={() => setSource("device")} style={tabStyle(source === "device")}>

                📁 端末から選ぶ

              </button>

            )}
            {favoriteMedia !== "video" && (
              <button type="button" role="tab" aria-selected={source === "cast"} onClick={() => setSource("cast")} style={tabStyle(source === "cast")}>
                👤 登録キャスト
              </button>
            )}
            <button type="button" role="tab" aria-selected={source === "favorite"} onClick={() => setSource("favorite")} style={tabStyle(source === "favorite")}>
              {favLabel}（{favoriteItems.length}）
            </button>
          </div>
        )}

              {(!hasFavoritesTab || source === "device") && onDeviceFiles && (
        <label
          style={{
            position: "relative",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            width: "100%",
            minHeight: 48,
            borderRadius: 10,
            background: "#b0a898",
            border: "1px solid #a89e8e",
            color: "#111",
            fontWeight: 600,
            fontSize: 14,
            cursor: busy ? "not-allowed" : "pointer",
            fontFamily: "inherit",
            overflow: "hidden",
          }}
        >
          📁 端末から選択
          <input
              type="file"
              accept={deviceAccept}
              multiple={multiple}
              disabled={busy}
              aria-label="端末からファイルを選ぶ"
              onChange={e => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                if (files.length > 0) onDeviceFiles(files);
              }}
              style={hiddenFileInputStyle}
            />        </label>
      )}
      {(!hasFavoritesTab || source === "device") && !onDeviceFiles && (
          <button
            type="button"
            disabled={busy}
            onClick={onPickDevice}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              width: "100%",
              minHeight: 48,
              borderRadius: 10,
              background: "#b0a898",
              border: "1px solid #a89e8e",
              color: "#111",
              fontWeight: 600,
              fontSize: 14,
              cursor: busy ? "not-allowed" : "pointer",
              fontFamily: "inherit",
            }}
          >
            📁 端末から選択
          </button>
        )}

        {(!hasFavoritesTab || source === "cast") && (
          <>
            {!hasFavoritesTab && (
              <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "14px 0 10px" }}>
                <div style={{ flex: 1, height: 1, background: "rgba(0,0,0,0.15)" }} />
                <div style={{ fontSize: 12, color: "#5f5648", fontWeight: 600 }}>👤 登録キャストから選ぶ</div>
                <div style={{ flex: 1, height: 1, background: "rgba(0,0,0,0.15)" }} />
              </div>
            )}

            {visibleCasts.length === 0 ? (
              <div style={{ padding: "18px 12px", borderRadius: 10, border: "1px dashed #9b927f", textAlign: "center", fontSize: 13, color: "#5f5648" }}>
                写真のある登録キャストはまだありません。「キャスト登録」タブで登録すると、ここから選べます。
              </div>
            ) : (
              <>
                <div style={{ display: "flex", gap: 8, overflowX: "auto", paddingBottom: 6, WebkitOverflowScrolling: "touch" }}>
                  {visibleCasts.map(c => {
                    const active = c.id === castId;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setCastId(c.id)}
                        style={{
                          ...chipBase,
                          background: active ? "#3a3028" : chipBase.background,
                          color: active ? "#f5f0e8" : "#111",
                          borderColor: active ? "#3a3028" : "#a89e8e",
                          fontWeight: active ? 650 : 500,
                        }}
                      >
                        {c.name || "（名前なし）"}（{c.photos.length}）
                      </button>
                    );
                  })}
                </div>

                {activeCast && (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))", gap: 8, marginTop: 8 }}>
                    {activeCast.photos.map((url, i) => {
                      const order = selected.findIndex(s => s.url === url);
                      const isSel = order >= 0;
                      return (
                        <button
                          key={url}
                          type="button"
                          disabled={busy}
                          onClick={() => toggle(url, activeCast.name)}
                          aria-label={`${activeCast.name} の写真 ${i + 1} を選ぶ`}
                          style={{
                            position: "relative",
                            padding: 0,
                            aspectRatio: "1 / 1",
                            borderRadius: 10,
                            overflow: "hidden",
                            background: "#111",
                            border: isSel ? "3px solid #b84242" : "1px solid #a89e8e",
                            cursor: busy ? "wait" : "pointer",
                          }}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={url} alt={`${activeCast.name} ${i + 1}`} loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                          {i === 0 && (
                            <span style={{ position: "absolute", left: 4, top: 4, fontSize: 10, background: "rgba(0,0,0,0.65)", color: "#fff", borderRadius: 4, padding: "1px 5px" }}>
                              メイン
                            </span>
                          )}
                          {isSel && (
                            <span style={{ position: "absolute", right: 4, top: 4, minWidth: 22, height: 22, borderRadius: 11, background: "#b84242", color: "#fff", fontSize: 12, lineHeight: "22px", textAlign: "center", padding: "0 4px" }}>
                              {order + 1}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                {confirmBar}
                {busy && !multiple && (
                  <div style={{ marginTop: 10, fontSize: 12, color: "#5f5648", textAlign: "center" }}>写真を読み込み中...</div>
                )}
              </>
            )}
          </>
        )}

        {hasFavoritesTab && source === "favorite" && (
          <>
            {favoritesLoading && favoriteItems.length === 0 ? (
              <div style={{ padding: "24px 12px", textAlign: "center", fontSize: 13, color: "#5f5648" }}>★ お気に入りを読み込み中...</div>
            ) : favoriteItems.length === 0 ? (
              <div style={{ padding: "18px 12px", borderRadius: 10, border: "1px dashed #9b927f", textAlign: "center", fontSize: 13, color: "#5f5648", lineHeight: 1.7 }}>
                {favoriteMedia === "video"
                  ? "履歴タブで動画に★お気に入りを付けると、ここからすぐ選べます"
                  : "履歴タブで画像に★お気に入りを付けると、ここからすぐ選べます"}
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(104px, 1fr))", gap: 8 }}>
                {favoriteItems.map((f, i) => {
                  const order = selected.findIndex(s => s.url === f.url);
                  const isSel = order >= 0;
                  const label = "★ お気に入り";
                  return (
                    <button
                      key={f.id}
                      type="button"
                      disabled={busy}
                      onClick={() => toggle(f.url, label)}
                      aria-label={`★ お気に入り ${i + 1} を選ぶ`}
                      style={{
                        position: "relative",
                        padding: 0,
                        borderRadius: 10,
                        overflow: "hidden",
                        background: "#111",
                        border: isSel ? "3px solid #c9a84c" : "1px solid #a89e8e",
                        cursor: busy ? "wait" : "pointer",
                        textAlign: "left",
                        fontFamily: "inherit",
                      }}
                    >
                      <span style={{ display: "block", aspectRatio: "1 / 1", background: "#111" }}>
                        {f.mediaType === "video" ? (
                          <video src={f.url} muted playsInline preload="metadata" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                        ) : (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={f.url} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                        )}
                      </span>
                      <span style={{ display: "block", padding: "4px 6px 5px", background: "#f3eee4", color: "#3a3028" }}>
                        <span style={{ display: "block", fontSize: 10, color: "#6a6258" }}>
                          {formatDate(f.createdAt)}{f.mediaType === "analyze" ? " · AI解析" : f.mediaType === "video" ? " · 動画" : ""}
                        </span>
                        <span style={{ display: "block", fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {(f.prompt ?? "").replace(/\s+/g, " ").trim() || "（プロンプトなし）"}
                        </span>
                      </span>
                      <span style={{ position: "absolute", left: 4, top: 4, fontSize: 11, background: "rgba(0,0,0,0.65)", color: "#f0c95a", borderRadius: 4, padding: "0 5px" }}>★</span>
                      {isSel && (
                        <span style={{ position: "absolute", right: 4, top: 4, minWidth: 22, height: 22, borderRadius: 11, background: "#b84242", color: "#fff", fontSize: 12, lineHeight: "22px", textAlign: "center", padding: "0 4px" }}>
                          {order + 1}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            {confirmBar}
            {busy && !multiple && (
              <div style={{ marginTop: 10, fontSize: 12, color: "#5f5648", textAlign: "center" }}>読み込み中...</div>
            )}
          </>
        )}
      </div>
    </div>,
    document.body
  );
}
