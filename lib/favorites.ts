/**
 * プロンプトお気に入り／動画設定お気に入り（サーバー・クライアント共通）
 *
 * 保存先は既存の Supabase テーブル prompt_favorites（id, user_id, prompt, created_at）のまま。
 * スキーマ変更なしで種類を持たせるため、種類は prompt 列の先頭タグで表す:
 *   - 画像お気に入り : タグなし（過去に保存された「画像編集: …」などのラベル付きも画像として扱う）
 *   - 動画お気に入り : 先頭に「【動画】」（過去に保存された「Wan-3.0動画: …」などのラベル付きも動画として扱う）
 *   - 動画設定       : 先頭に「【動画設定】」+ JSON
 * 種類の判定は読み出し時に毎回行うだけで、既存データは書き換えない（データ損失なし・何度実行しても同じ結果）。
 */

/** プロンプトお気に入りの最大保存件数（画像・動画それぞれ） */
export const MAX_FAVORITES = 100;
/** 動画設定お気に入りの最大保存件数 */
export const MAX_VIDEO_PRESETS = 50;

export type FavoriteKind = "image" | "video";

export const VIDEO_FAVORITE_TAG = "【動画】";
export const VIDEO_PRESET_TAG = "【動画設定】";

/** 履歴プロンプト先頭のモード名ラベル（画像・動画とも） */
const MODE_LABEL_RE = /^(?:画像編集|(?:Wan-3\.0(?:[ -]?Prime)?|Seedance|Grok v1\.5|Grok)動画)[:：] ?/i;
const VIDEO_LABEL_RE = /^(?:Wan-3\.0(?:[ -]?Prime)?|Seedance|Grok v1\.5|Grok)動画[:：] ?/i;

/** 先頭のモード名ラベルを取り除く（取り除くと空になる場合は元の文字列を返す） */
export function stripModeLabel(text: string): string {
  const stripped = text.replace(MODE_LABEL_RE, "");
  return stripped.trim() ? stripped : text;
}

/** 保存用の文字列を作る（動画はタグ付き、画像はタグなし） */
export function encodeFavorite(kind: FavoriteKind, text: string): string {
  const raw = stripModeLabel(text).trim();
  return kind === "video" ? VIDEO_FAVORITE_TAG + raw : raw;
}

export interface VideoPresetSettings {
  resolution: string;
  duration: number;
  audio: boolean;
  promptExpansion: boolean;
  seedFixed: boolean;
  /** シード固定のときの値（数字の文字列） */
  seed: string;
  imageMode: "reference" | "start";
}

export interface VideoPresetData {
  name: string;
  settings: VideoPresetSettings;
  /** 「プロンプトも保存」にしたときだけ入る */
  prompt?: string;
}

export interface VideoPreset extends VideoPresetData {
  id: string;
}

export type DecodedFavorite =
  | { type: "prompt"; kind: FavoriteKind; text: string }
  | { type: "preset"; preset: VideoPresetData };

/** 設定の値を安全な範囲に整える（壊れたデータでも落とさない） */
export function sanitizePresetData(input: unknown): VideoPresetData | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  const s = (o.settings ?? {}) as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name.trim().slice(0, 60) : "";
  if (!name) return null;
  const resolution = typeof s.resolution === "string" && ["480p", "720p", "1080p"].includes(s.resolution) ? s.resolution : "480p";
  const durationRaw = typeof s.duration === "number" ? Math.round(s.duration) : 5;
  const duration = Math.min(30, Math.max(2, Number.isFinite(durationRaw) ? durationRaw : 5));
  const seedText = typeof s.seed === "string" ? s.seed.replace(/[^0-9]/g, "").slice(0, 10) : "";
  const data: VideoPresetData = {
    name,
    settings: {
      resolution,
      duration,
      audio: typeof s.audio === "boolean" ? s.audio : true,
      promptExpansion: typeof s.promptExpansion === "boolean" ? s.promptExpansion : false,
      seedFixed: s.seedFixed === true && seedText !== "",
      seed: seedText,
      imageMode: s.imageMode === "start" ? "start" : "reference",
    },
  };
  if (typeof o.prompt === "string" && o.prompt.trim()) data.prompt = o.prompt.slice(0, 4000);
  return data;
}

/** prompt 列の保存内容から種類を判定する */
export function decodeFavorite(stored: string): DecodedFavorite | null {
  // 履歴アイテムの★お気に入り（__history_fav__:<履歴ID>）はプロンプトではないので除外する
  if (stored.startsWith("__history_fav__:")) return null;
  if (stored.startsWith(VIDEO_PRESET_TAG)) {
    try {
      const preset = sanitizePresetData(JSON.parse(stored.slice(VIDEO_PRESET_TAG.length)));
      return preset ? { type: "preset", preset } : null;
    } catch {
      return null;
    }
  }
  if (stored.startsWith(VIDEO_FAVORITE_TAG)) {
    return { type: "prompt", kind: "video", text: stored.slice(VIDEO_FAVORITE_TAG.length) };
  }
  const kind: FavoriteKind = VIDEO_LABEL_RE.test(stored) ? "video" : "image";
  return { type: "prompt", kind, text: stripModeLabel(stored) };
}

export function encodePreset(data: VideoPresetData): string {
  return VIDEO_PRESET_TAG + JSON.stringify(data);
}

/** 動画設定の初期名（例: 「720p・5秒・音声あり」） */
export function defaultPresetName(s: VideoPresetSettings): string {
  const parts = [s.resolution, `${s.duration}秒`, s.audio ? "音声あり" : "音声なし"];
  if (s.imageMode === "start") parts.push("スタートフレーム");
  if (s.promptExpansion) parts.push("自動拡張");
  if (s.seedFixed && s.seed) parts.push(`シード${s.seed}`);
  return parts.join("・");
}
