"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";

/** 履歴プロンプト先頭のモード名ラベル（「画像編集: 」「Wan-3.0動画: 」など）を取り除く */
export function stripHistoryModeLabel(text: string): string {
  const stripped = text.replace(
    /^(?:画像編集|(?:Wan-3\.0(?:[ -]?Prime)?|Seedance|Grok v1\.5|Grok)動画)[:：] ?/i,
    "",
  );
  return stripped.trim() ? stripped : text;
}

/** クリップボードへコピー（iPhone Safari などで Clipboard API が使えない場合は旧方式にフォールバック） */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // フォールバックへ
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.contentEditable = "true";
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "0";
    ta.style.width = "1px";
    ta.style.height = "1px";
    ta.style.opacity = "0";
    ta.style.fontSize = "16px";
    document.body.appendChild(ta);
    const range = document.createRange();
    range.selectNodeContents(ta);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    sel?.removeAllRanges();
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

type CopyState = "idle" | "done" | "failed";

/** コピーボタン共通：押すと全文をコピーし、少しの間「コピーしました」を表示する */
export function CopyPromptButton({ text, style }: { text: string; style?: CSSProperties }) {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <button
      type="button"
      onClick={async () => {
        const ok = await copyTextToClipboard(text);
        setState(ok ? "done" : "failed");
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setState("idle"), 1600);
      }}
      style={style}
    >
      {state === "done" ? "コピーしました" : state === "failed" ? "コピーできませんでした" : "コピー"}
    </button>
  );
}

const toggleStyle: CSSProperties = {
  marginTop: 2,
  padding: 0,
  border: "none",
  background: "transparent",
  color: "#7a6a40",
  fontSize: 10,
  fontWeight: 600,
  cursor: "pointer",
  textDecoration: "underline",
};

/**
 * 履歴カードのプロンプト表示。既定は2行で省略し、タップまたは「▼ 全文を表示」で全文を表示、「▲ 閉じる」で戻す。
 * 省略されていない短いプロンプトでは開閉ボタンを出さない。
 */
export function ExpandableHistoryPrompt({ text, emptyLabel = "プロンプトなし" }: { text: string; emptyLabel?: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const check = () => setOverflowing(el.scrollHeight > el.clientHeight + 1);
    check();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, expanded]);

  const canToggle = Boolean(text) && (overflowing || expanded);
  const base: CSSProperties = {
    minHeight: 42,
    color: "#171717",
    fontSize: 12,
    lineHeight: 1.6,
    overflowWrap: "anywhere",
    wordBreak: "break-word",
  };
  const clamp: CSSProperties = expanded
    ? { whiteSpace: "pre-wrap" }
    : { display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" };

  return (
    <div>
      <div
        ref={ref}
        onClick={canToggle ? () => setExpanded(v => !v) : undefined}
        style={{ ...base, ...clamp, cursor: canToggle ? "pointer" : undefined }}
      >
        {text || emptyLabel}
      </div>
      {canToggle && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
          style={toggleStyle}
        >
          {expanded ? "▲ 閉じる" : "▼ 全文を表示"}
        </button>
      )}
    </div>
  );
}
