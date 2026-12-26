/**
 * お気に入りの JSON バックアップ（書き出し／読み込み）の共通処理（サーバー・クライアント共通）
 *
 * 書き出し形式（version 1）:
 * {
 *   "app": "lumiveil",
 *   "type": "favorites-backup",
 *   "version": 1,
 *   "exportedAt": "2026-12-27T00:00:00.000Z",
 *   "favorites": [
 *     { "category": "image", "prompt": "..." },
 *     { "category": "video", "prompt": "..." },
 *     { "category": "video_preset", "name": "...", "settings": { ... }, "prompt": "..." }
 *   ]
 * }
 * favorites の並びは画面と同じ新しい順。
 */

import {
  MAX_FAVORITES,
  MAX_VIDEO_PRESETS,
  sanitizePresetData,
  type FavoriteKind,
  type VideoPresetData,
} from "@/lib/favorites";

export const FAVORITES_BACKUP_VERSION = 1;
export const FAVORITES_BACKUP_TYPE = "favorites-backup";
/** 読み込みファイルの上限サイズ（文字数） */
export const MAX_BACKUP_CHARS = 2_000_000;
/** 読み込みファイルに含められる最大件数 */
export const MAX_BACKUP_ITEMS = 2000;
/** プロンプト 1 件の最大文字数 */
export const MAX_BACKUP_PROMPT_CHARS = 20000;

export type BackupCategory = FavoriteKind | "video_preset";

export type BackupItem =
  | { category: FavoriteKind; prompt: string }
  | ({ category: "video_preset" } & VideoPresetData);

export interface FavoritesBackup {
  app: "lumiveil";
  type: typeof FAVORITES_BACKUP_TYPE;
  version: number;
  exportedAt: string;
  favorites: BackupItem[];
}

export const BACKUP_CATEGORY_LIMITS: Record<BackupCategory, number> = {
  image: MAX_FAVORITES,
  video: MAX_FAVORITES,
  video_preset: MAX_VIDEO_PRESETS,
};

export const BACKUP_CATEGORY_LABELS: Record<BackupCategory, string> = {
  image: "画像",
  video: "動画",
  video_preset: "動画設定",
};

export function buildFavoritesBackup(
  favorites: { prompt: string; kind: FavoriteKind }[],
  presets: ({ id?: string } & VideoPresetData)[],
  now: Date = new Date()
): FavoritesBackup {
  const items: BackupItem[] = [];
  for (const f of favorites) items.push({ category: f.kind === "video" ? "video" : "image", prompt: f.prompt });
  for (const p of presets) {
    const item: BackupItem = { category: "video_preset", name: p.name, settings: p.settings };
    if (p.prompt) item.prompt = p.prompt;
    items.push(item);
  }
  return {
    app: "lumiveil",
    type: FAVORITES_BACKUP_TYPE,
    version: FAVORITES_BACKUP_VERSION,
    exportedAt: now.toISOString(),
    favorites: items,
  };
}

/** ファイル名 lumiveil-favorites-YYYYMMDD.json（端末のローカル日付） */
export function favoritesBackupFilename(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `lumiveil-favorites-${y}${m}${d}.json`;
}

function presetKey(p: VideoPresetData): string {
  const s = p.settings;
  return JSON.stringify([
    p.name.trim(),
    s.resolution,
    s.duration,
    s.audio,
    s.promptExpansion,
    s.seedFixed,
    s.seedFixed ? s.seed : "",
    s.imageMode,
    (p.prompt ?? "").trim(),
  ]);
}

/** 同じ種類の中で「同じお気に入り」かどうかを判定するためのキー */
export function backupItemKey(item: BackupItem): string {
  if (item.category === "video_preset") return "video_preset:" + presetKey(item);
  return item.category + ":" + item.prompt.trim();
}

export type ParsedBackup =
  | { ok: true; items: BackupItem[]; invalid: number }
  | { ok: false; error: string };

function toCategory(v: unknown): BackupCategory | null {
  if (v === "image" || v === "video") return v;
  if (v === "video_preset" || v === "preset" || v === "video_settings") return "video_preset";
  return null;
}

/**
 * 読み込んだ JSON を検証して項目の配列にする。
 * - 形式: { version, favorites: [...] }（配列そのものも受け付ける）
 * - 各項目が壊れている場合はその項目だけ invalid として数える
 */
export function parseFavoritesBackup(input: unknown): ParsedBackup {
  let list: unknown;
  if (Array.isArray(input)) {
    list = input;
  } else if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    if (typeof o.version === "number" && o.version > FAVORITES_BACKUP_VERSION) {
      return { ok: false, error: "新しいバージョンの lumiveil で書き出されたファイルです。読み込めません。" };
    }
    if (o.type !== undefined && o.type !== FAVORITES_BACKUP_TYPE) {
      return { ok: false, error: "お気に入りのバックアップファイルではありません。" };
    }
    list = o.favorites;
    // GET /api/favorites の応答形式 { favorites, presets } も受け付ける
    if (Array.isArray(o.presets)) {
      const favs = Array.isArray(list) ? list : [];
      list = [
        ...favs,
        ...o.presets.map(p => (p && typeof p === "object" ? { ...(p as object), category: "video_preset" } : p)),
      ];
    }
  }
  if (!Array.isArray(list)) {
    return { ok: false, error: "お気に入りのバックアップファイルではありません（favorites が見つかりません）。" };
  }
  if (list.length > MAX_BACKUP_ITEMS) {
    return { ok: false, error: `ファイルの件数が多すぎます（最大${MAX_BACKUP_ITEMS}件）。` };
  }

  const items: BackupItem[] = [];
  let invalid = 0;
  for (const raw of list) {
    if (!raw || typeof raw !== "object") { invalid++; continue; }
    const o = raw as Record<string, unknown>;
    // category が無い場合: settings があれば動画設定、kind があればその種類、なければ画像
    const category = toCategory(o.category) ?? toCategory(o.kind) ?? (o.settings && typeof o.settings === "object" ? "video_preset" : "image");
    if (category === "video_preset") {
      const preset = sanitizePresetData(o);
      if (!preset) { invalid++; continue; }
      items.push({ category, ...preset });
      continue;
    }
    const prompt = typeof o.prompt === "string" ? o.prompt.trim() : "";
    if (!prompt || prompt.length > MAX_BACKUP_PROMPT_CHARS || prompt.startsWith("__history_fav__:")) { invalid++; continue; }
    items.push({ category, prompt });
  }
  return { ok: true, items, invalid };
}
