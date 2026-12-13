"use client";

import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import {
  EDIT_ASPECT_RATIOS,
  EDIT_ASPECT_RATIO_LABELS,
  aspectRatioParts,
  type EditAspectRatio,
} from "@/lib/edit-aspect-ratio";

/** 比率の形をした小さな枠のアイコン。「元画像に合わせる」は点線の枠＋写真マーク */
function RatioIcon({ ratio, size = 22 }: { ratio: EditAspectRatio; size?: number }) {
  const parts = aspectRatioParts(ratio);
  const box = size - 4;
  let w = box;
  let h = box;
  if (parts) {
    if (parts.w >= parts.h) h = Math.max(6, Math.round((box * parts.h) / parts.w));
    else w = Math.max(6, Math.round((box * parts.w) / parts.h));
  } else {
    w = box;
    h = Math.round(box * 0.78);
  }
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size, display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
    >
      <span
        style={{
          width: w,
          height: h,
          borderRadius: 3,
          border: parts ? "1.5px solid currentColor" : "1.5px dashed currentColor",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          opacity: 0.85,
        }}
      >
        {parts ? null : (
          <svg width={Math.max(8, w - 8)} height={Math.max(6, h - 8)} viewBox="0 0 16 12" fill="none" stroke="currentColor" strokeWidth="1.6">
            <circle cx="5" cy="4" r="1.4" />
            <path d="M1.5 10.5 6 6l3 3 2-2 3.5 3.5" />
          </svg>
        )}
      </span>
    </span>
  );
}

const triggerStyle: CSSProperties = {
  width: "100%",
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "8px 12px",
  minHeight: 40,
  borderRadius: 8,
  background: "rgba(0,0,0,0.06)",
  border: "1px solid #a89e8e",
  color: "#111",
  fontSize: 13,
  fontWeight: 500,
  fontFamily: "inherit",
  cursor: "pointer",
  textAlign: "left",
};

/**
 * 「サイズ（縦横比）」の選択欄。参考デザインのドロップダウンを lumiveil のベージュ／ゴールド調で再現。
 * キーボード操作（↑↓・Home/End・Enter/Space・Esc・Tab）とスクリーンリーダー向けの listbox に対応。
 */
export default function AspectRatioSelect({
  value,
  onChange,
  disabled = false,
  labelId,
}: {
  value: EditAspectRatio;
  onChange: (value: EditAspectRatio) => void;
  disabled?: boolean;
  labelId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  // 下に十分な余白が無い（スマホの固定ボタンに隠れる等）ときは上向きに開く
  const [dropUp, setDropUp] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const baseId = useId();
  const listId = baseId + "-list";
  const optionId = (i: number) => baseId + "-opt-" + i;
  const selectedIndex = Math.max(0, EDIT_ASPECT_RATIOS.indexOf(value));

  const openList = () => {
    if (disabled) return;
    let rect = triggerRef.current?.getBoundingClientRect();
    if (rect && window.matchMedia("(max-width: 680px)").matches) {
      // スマホでは一覧（約 420px）が下に収まる位置まで選択欄を上へスクロールする
      const overflow = rect.bottom + 6 + 430 + 150 - window.innerHeight;
      if (overflow > 0) {
        window.scrollBy({ top: Math.min(overflow, Math.max(0, rect.top - 64)), behavior: "instant" as ScrollBehavior });
        rect = triggerRef.current?.getBoundingClientRect() ?? rect;
      }
    }
    if (rect) {
      const mobile = window.matchMedia("(max-width: 680px)").matches;
      // スマホ下部の固定ボタン＋タブバー分を確保
      const reservedBottom = mobile ? 150 : 16;
      const below = window.innerHeight - rect.bottom - reservedBottom;
      const above = rect.top - 70;
      setDropUp(below < 400 && above > below);
    }
    setActiveIndex(selectedIndex);
    setOpen(true);
  };
  const closeList = (focusTrigger = true) => {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  };
  const choose = (i: number) => {
    onChange(EDIT_ASPECT_RATIOS[i]);
    closeList();
  };

  useEffect(() => {
    if (!open) return;
    listRef.current?.focus();
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>("#" + CSS.escape(optionId(activeIndex)));
    el?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeIndex]);

  const onTriggerKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openList();
    }
  };

  const onListKey = (e: React.KeyboardEvent) => {
    const last = EDIT_ASPECT_RATIOS.length - 1;
    if (e.key === "ArrowDown") { e.preventDefault(); setActiveIndex(i => Math.min(last, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActiveIndex(i => Math.max(0, i - 1)); }
    else if (e.key === "Home") { e.preventDefault(); setActiveIndex(0); }
    else if (e.key === "End") { e.preventDefault(); setActiveIndex(last); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choose(activeIndex); }
    else if (e.key === "Escape") { e.preventDefault(); closeList(); }
    else if (e.key === "Tab") { closeList(false); }
  };

  return (
    <div ref={rootRef} style={{ position: "relative" }}>
      <button
        ref={triggerRef}
        type="button"
        className="aspect-ratio-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-labelledby={labelId ? labelId + " " + baseId + "-value" : undefined}
        aria-label={labelId ? undefined : "サイズ（縦横比）"}
        disabled={disabled}
        onClick={() => (open ? closeList() : openList())}
        onKeyDown={onTriggerKey}
        style={{ ...triggerStyle, border: open ? "1px solid #c9a84c" : triggerStyle.border, opacity: disabled ? 0.6 : 1 }}
      >
        <RatioIcon ratio={value} />
        <span id={baseId + "-value"} style={{ flex: 1 }}>{EDIT_ASPECT_RATIO_LABELS[value]}</span>
        <svg
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform .15s" }}
        >
          <path d="M3.5 6 8 10.5 12.5 6" />
        </svg>
      </button>

      {open ? (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          tabIndex={-1}
          aria-labelledby={labelId}
          aria-activedescendant={optionId(activeIndex)}
          onKeyDown={onListKey}
          className="aspect-ratio-list"
          style={{
            position: "absolute",
            zIndex: 40,
            ...(dropUp ? { bottom: "calc(100% + 6px)" } : { top: "calc(100% + 6px)" }),
            left: 0,
            right: 0,
            margin: 0,
            padding: 6,
            listStyle: "none",
            background: "#e6e1d6",
            border: "1px solid #9f9686",
            borderRadius: 10,
            boxShadow: "0 10px 28px rgba(0,0,0,0.25)",
            maxHeight: 470,
            overflowY: "auto",
            outline: "none",
          }}
        >
          {EDIT_ASPECT_RATIOS.map((ratio, i) => {
            const selected = ratio === value;
            const active = i === activeIndex;
            return (
              <li
                key={ratio}
                id={optionId(i)}
                role="option"
                aria-selected={selected}
                onPointerEnter={() => setActiveIndex(i)}
                onClick={() => choose(i)}
                className="aspect-ratio-option"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "8px 10px",
                  minHeight: 38,
                  borderRadius: 7,
                  cursor: "pointer",
                  color: "#111",
                  fontSize: 13,
                  fontWeight: selected ? 600 : 500,
                  background: selected ? "rgba(201,168,76,0.3)" : active ? "rgba(0,0,0,0.07)" : "transparent",
                  borderTop: ratio === "1:1" ? "1px solid rgba(0,0,0,0.1)" : undefined,
                  marginTop: ratio === "1:1" ? 4 : undefined,
                  paddingTop: ratio === "1:1" ? 10 : 8,
                }}
              >
                <RatioIcon ratio={ratio} />
                <span style={{ flex: 1 }}>{EDIT_ASPECT_RATIO_LABELS[ratio]}</span>
                {selected ? (
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#7a6420" strokeWidth="2.2">
                    <path d="M3 8.5 6.5 12 13 4.5" />
                  </svg>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
