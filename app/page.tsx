"use client";

import { detectFaceRegions, type FacePoint, type FaceRegions } from "@/lib/faceDetector";
import { TOPUP_PACKS, type TopupPackId } from "@/lib/credit-packs";
import { createClient } from "@/lib/supabase";
import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GATED_TABS } from "@/lib/access-control";
import { fetchImageAsFile, saveFileAs, saveFilesAll } from "@/lib/save-file";
import {
  MAX_FAVORITES,
  MAX_VIDEO_PRESETS,
  stripModeLabel,
  type FavoriteKind,
  type VideoPreset,
  type VideoPresetSettings,
} from "@/lib/favorites";
import VideoPresetPanel from "@/components/VideoPresetPanel";
import FavoritesBackupButtons from "@/components/FavoritesBackupButtons";
import { creditsForGeneration, editTabCredits, faceswapModelCredits, textToImageCredits, videoTabCredits, type FaceswapModel } from "@/lib/pricing";
import {
  ANALYZE_MODELS,
  ANALYZE_MODES,
  DEFAULT_ANALYZE_MODEL_ID,
  SPICY_DEFAULT_ANALYZE_MODEL_ID,
  analyzeCreditsLabel,
  analyzeProviderLabel,
  getAnalyzeModel,
  isAnalyzeModelAvailable,
  type AnalyzeMode,
} from "@/lib/analyze-models";
import { MODEL_IDS } from "@/lib/generation-cost";
import {
  BACKGROUND_COMPOSITE_PROMPT,
  BACKGROUND_PRESET_LABELS,
  BACKGROUND_PROMPTS,
  type BackgroundPreset,
} from "@/lib/background-prompts";
import StepGenerationFlow from "@/components/StepGenerationFlow";
import AspectRatioSelect from "@/components/AspectRatioSelect";
import { VideoRefPanel, type RefVideoItem, type RefAudioItem } from "@/components/VideoRefPanel";
import { uploadRefFile } from "@/lib/video-ref-client";
import {
  RECOVERY_CHECKING_MESSAGE,
  RECOVERY_MISSING_MESSAGE,
  fetchHistorySnapshot,
  historyIdSet,
  isNetworkError,
  scrollIntoViewById,
  waitForRecoveredHistory,
} from "@/lib/generation-recovery";
import { VideoFrameModePanel, type VideoImageMode } from "@/components/VideoFrameModePanel";
import { CastPhotoPicker, type FavoritePickerItem } from "@/components/CastPhotoPicker";
import { prepareImageForUpload } from "@/lib/prepare-upload-image";
import { MAX_REF_IMAGES, MAX_REF_VIDEOS, MAX_REF_AUDIOS, validateRefFile, WAN_MIN_DURATION, WAN_MAX_DURATION, WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC, REF_DURATION_TOLERANCE_SEC } from "@/lib/video-ref";
import { formatVideoHistoryParams, type VideoHistoryParams } from "@/lib/video-history-settings";
import type { EditAspectRatio } from "@/lib/edit-aspect-ratio";
import { CopyPromptButton, ExpandableHistoryPrompt, stripHistoryModeLabel } from "@/components/ExpandableHistoryPrompt";

type TabId = "generate" | "avatar" | "mosaic" | "edit" | "faceswap" | "video" | "analyze" | "history" | "plan" | "mypage" | "step";
type MosaicBox = { x: number; y: number; width: number; height: number };
type ImageSize = { width: number; height: number };
type MosaicMode = "blur" | "gaussian" | "simple";
type MosaicPrecision = "standard" | "precise";
type MosaicTargetId = "genitals" | "nipples" | "buttocks" | "face";
type VideoModel = "grok" | "grok_v15" | "seedance" | "siray_wan30";

// 非同期 API 経由の動画モデル（Siray）。endpoint は API ルート。
const ASYNC_VIDEO_VARIANTS: Partial<Record<VideoModel, { variant: string; label: string; endpoint: string }>> = {
  siray_wan30: { variant: "wan30_ref2v", label: "Wan-3.0", endpoint: "/api/siray-video" },
};

const HEAD_SWAP_PROMPT =
  "Composite these two photos into a single photorealistic image. Keep the body, pose, clothing, and background from the FIRST image exactly as they are. Replace everything from the neck up — head, hairstyle, hair color, and facial features — with the head from the SECOND image. Match the skin tone, lighting direction, color grading, and camera angle so the new head attaches naturally and seamlessly to the first image's neck and body. Do not change the body, clothing, pose, or background from the first image, and do not include anything from the second image other than the head and hairstyle.";
// 顔ハメの追加プロンプト（任意）の上限。標準の頭部合成プロンプト（約 800 文字）と合わせても
// Venice Qwen Edit のプロンプト上限 1500 文字に収まるようにする。
const FACESWAP_CUSTOM_PROMPT_MAX = 600;
const FACESWAP_CUSTOM_PROMPT_PREFIX =
  "\n\nAdditional user instructions (keep the swapped identity and natural blending): ";
// 標準の頭部合成プロンプトに追加指示を付ける（空欄なら標準のまま）
function buildHeadSwapPrompt(customPrompt: string) {
  const custom = customPrompt.trim().slice(0, FACESWAP_CUSTOM_PROMPT_MAX);
  return custom ? HEAD_SWAP_PROMPT + FACESWAP_CUSTOM_PROMPT_PREFIX + custom : HEAD_SWAP_PROMPT;
}

type EditResolution = "1k" | "2k";
// 顔ハメタブのモデル（fal のモデルは使わない。すべて Siray / Venice）
const FACESWAP_MODELS: { id: FaceswapModel; label: string; desc: string }[] = [
  { id: "seedream55", label: "Seedream 5.5 Spicy", desc: "おすすめ・顔の維持と肌や照明の馴染みが自然（Siray）", },
  { id: "qwen3_spicy", label: "Qwen Image 3 Edit Spicy", desc: "輪郭や細かい表情を崩さず馴染ませるのが得意（Siray）", },
  { id: "qwen3_pro_spicy", label: "Qwen Image 3 Pro Edit Spicy", desc: "精細さ重視の上位モデル（Siray）", },
  { id: "venice_qwen_edit", label: "Venice Qwen Edit 無検閲", desc: "完全無検閲。他のモデルで弾かれる画像の逃げ道（Venice）", },
  { id: "grok", label: "Grok Imagine 2.0", desc: "Siray 経由の Grok Imagine 2.0", },
];
type EditModel = "grok" | "lumiveil_v1.0" | "qwen" | "seedream55" | "seedream" | "flux";
type RegisteredAvatar = {
  id: string;
  name: string;
  face_image_url: string | null;
  /** 登録写真（最大10枚）。古いレスポンスでは無いことがある */
  photo_urls?: string[] | null;
  created_at: string;
  status: string;
};

/** 登録キャスト1人あたりの写真の上限 */
const MAX_CAST_PHOTOS = 10;

/** キャストの登録写真一覧（photo_urls が無ければ face_image_url を1枚目として扱う） */
function castPhotosOf(avatar: RegisteredAvatar): string[] {
  const list = Array.isArray(avatar.photo_urls) ? avatar.photo_urls.filter(u => typeof u === "string" && u) : [];
  if (list.length > 0) return list;
  return avatar.face_image_url ? [avatar.face_image_url] : [];
}

type CastPickerTarget =
  | "edit" | "edit-ref" | "video" | "video-end" | "video-ref" | "video-ref-video"
  | "faceswap-face" | "faceswap-body"
  | "generate" | "generate-bg" | "analyze" | "mosaic"
  | "avatar" | "avatar-add"
  | "step-source" | "step-bg";
// 画像編集タブで元画像に追加できるリファレンス写真の最大枚数
const MAX_EDIT_REF_PHOTOS = 3;
type AnalyzeHistoryResult = {
  mode: "normal" | "spicy";
  model_id: string;
  model_label: string;
  provider?: string;
  prompt_en: string;
  prompt_ja: string;
  i2i_prompt_en: string;
  i2i_prompt_ja: string;
};

type HistoryMediaFilter = "all" | "favorite" | "image" | "video" | "analyze";

const HISTORY_MEDIA_FILTERS: Array<{ id: HistoryMediaFilter; label: string }> = [
  { id: "all", label: "すべて" },
  { id: "favorite", label: "★ お気に入り" },
  { id: "image", label: "画像" },
  { id: "video", label: "動画" },
  { id: "analyze", label: "AI解析" },
];

function historyItemKind(item: GenerationHistoryItem): "image" | "video" | "analyze" {
  if (item.media_type === "analyze") return "analyze";
  if (item.media_type === "video" || isVideoHistoryUrl(item.generated_image_url)) return "video";
  return "image";
}

type GenerationHistoryItem = {
  id: string;
  avatar_id: string | null;
  prompt: string | null;
  generated_image_url: string;
  media_type?: "image" | "video" | "analyze";
  /** この履歴アイテム自体が★お気に入りか */
  is_favorite?: boolean;
  credits_used: number | null;
  created_at: string;
  /** AI解析の結果（media_type === "analyze" のとき） */
  analyze_result?: AnalyzeHistoryResult | null;
  /** 動画生成（Wan-3.0）で使ったシード */
  seed?: number | null;
  /** 動画の生成設定（古い履歴は分かる範囲だけ） */
  video_params?: VideoHistoryParams | null;
};

const NAV_ITEMS: Array<{ id: TabId; label: string; mobileLabel: string; href?: string }> = [
  { id: "generate", label: "背景生成", mobileLabel: "背景生成" },
  { id: "avatar", label: "キャスト登録", mobileLabel: "キャスト" },
  { id: "mosaic", label: "モザイク", mobileLabel: "モザイク" },
  { id: "step", label: "ステップ生成", mobileLabel: "ステップ" },
  { id: "edit", label: "画像編集", mobileLabel: "編集" },
  { id: "faceswap", label: "顔ハメ", mobileLabel: "顔ハメ" },
  { id: "video", label: "動画生成", mobileLabel: "動画" },
  { id: "analyze", label: "AI変換", mobileLabel: "変換" },
  { id: "history", label: "履歴", mobileLabel: "履歴" },
  { id: "mypage", label: "マイページ", mobileLabel: "設定" },
];

// スマホ下タブに常に出す候補（権限のあるものだけ。足りなければ残りの機能で埋める）
const MOBILE_PRIMARY_TAB_IDS: TabId[] = ["step", "edit", "video", "mosaic"];

function MobileTabIcon({ id }: { id: TabId | "more" }) {
  const common = { width: 24, height: 24, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  switch (id) {
    case "step":
      return <svg {...common}><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" /><path d="M19 16.5l.6 1.7 1.7.6-1.7.6-.6 1.7-.6-1.7-1.7-.6 1.7-.6z" /></svg>;
    case "edit":
      return <svg {...common}><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M13.5 6.5l4 4" /></svg>;
    case "video":
      return <svg {...common}><rect x="3" y="6" width="13" height="12" rx="2.5" /><path d="M16 10l5-3v10l-5-3z" /></svg>;
    case "mosaic":
      return <svg {...common}><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" /></svg>;
    case "history":
      return <svg {...common}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>;
    case "avatar":
    case "mypage":
      return <svg {...common}><circle cx="12" cy="8" r="4" /><path d="M4 21c1-4 4-6 8-6s7 2 8 6" /></svg>;
    case "more":
      return <svg {...common}><circle cx="5" cy="12" r="1.3" /><circle cx="12" cy="12" r="1.3" /><circle cx="19" cy="12" r="1.3" /></svg>;
    default:
      return <svg {...common}><rect x="3" y="5" width="18" height="14" rx="2.5" /><circle cx="9" cy="10" r="1.8" /><path d="M21 16l-5-5-8 8" /></svg>;
  }
}

const TAB_STORAGE_KEY = "lumiveil:last-tab";
const VALID_TAB_IDS = new Set<TabId>([
  "generate", "avatar", "mosaic", "step", "edit", "faceswap", "video", "analyze", "history", "plan", "mypage",
]);

const AREAS = ["顔全体", "目元のみ", "口元のみ"] as const;
// 高精度（AI）モザイクの隠す対象。サーバー側 lib/mosaic-detect.ts の許可リストと一致させる。
const MOSAIC_TARGET_OPTIONS: { id: MosaicTargetId; label: string }[] = [
  { id: "genitals", label: "性器" },
  { id: "nipples", label: "乳首・乳輪" },
  { id: "buttocks", label: "お尻・肛門" },
  { id: "face", label: "顔" },
];
// 高精度モード 1 回のクレジット（実費 $0.05 ごとに 1 クレジット・最低 1。サーバー側 app/api/mosaic/route.ts と同じ関数で計算）
const MOSAIC_PRECISE_CREDITS = creditsForGeneration({ model_id: MODEL_IDS.mosaicAiDetect });
const STRENGTHS = ["弱", "中", "強", "最強"] as const;
const NUDGE_STEP = 2;
const RESIZE_STEP = 4;
const PHOTO_CREDITS_ESTIMATE = 1;
const VIDEO_CREDITS_ESTIMATE = 8;
const MAX_AVATARS = 200;
const TOPUP_PACK_LIST = Object.entries(TOPUP_PACKS).map(([id, pack]) => ({ id: id as TopupPackId, ...pack }));

function isVideoHistoryUrl(url: string) {
  const cleanUrl = url.split("?")[0].toLowerCase();
  return cleanUrl.endsWith(".mp4") || cleanUrl.endsWith(".webm") || cleanUrl.endsWith(".mov");
}

async function imageUrlToFile(url: string, name: string, authToken?: string | null) {
  let response: Response | null = null;
  try {
    response = await fetch(url);
  } catch {
    response = null;
  }
  if ((!response || !response.ok) && authToken) {
    // R2 / Supabase の画像を直接 fetch できない（CORS など）ときは、サーバー経由で取得する
    try {
      response = await fetch("/api/avatar/photo-file?url=" + encodeURIComponent(url), {
        headers: { Authorization: "Bearer " + authToken },
      });
    } catch {
      response = null;
    }
  }
  if ((!response || !response.ok) && authToken) {
    // 登録キャストの写真でなければ、自分の生成履歴のファイルとしてサーバー経由で取得する
    try {
      response = await fetch("/api/history/media-file?url=" + encodeURIComponent(url), {
        headers: { Authorization: "Bearer " + authToken },
      });
    } catch {
      response = null;
    }
  }
  if (!response || !response.ok) {
    throw new Error("画像を読み込めませんでした");
  }

  const blob = await response.blob();
  const type = blob.type || "";
  const extension =
    type.includes("png") ? "png" :
    type.includes("webp") ? "webp" :
    type.includes("gif") ? "gif" :
    type.includes("quicktime") ? "mov" :
    type.includes("webm") ? "webm" :
    type.startsWith("video/") ? "mp4" :
    "jpg";
  const fallbackType = extension === "mp4" ? "video/mp4" : extension === "mov" ? "video/quicktime" : extension === "webm" ? "video/webm" : "image/jpeg";
  return new File([blob], `${name || "cast"}.${extension}`, { type: type || fallbackType });
}

function findBlockedMatches(prompt: string, keywords: Array<{ keyword: string; reason: string | null }>) {
  const lower = prompt.toLowerCase();
  return keywords.filter(kw => lower.includes(kw.keyword.toLowerCase()));
}

const LUMIVEIL_HISTORY_PREFIX = "LUMIVEIL_HISTORY::";
/** 履歴の表示用プロンプト先頭の「Wan-3.0動画: 」などを取り除く */
function stripVideoPromptPrefix(text: string): string {
  return text.replace(/^(Wan-3\.0|Seedance|Grok v1\.5|Grok)動画: ?/, "");
}

/** 履歴アイテムの動画設定。video_params が無い古い項目でも seed があればそれだけ返す */
function videoParamsOfItem(item: GenerationHistoryItem): VideoHistoryParams | null {
  if (item.video_params) {
    const vp = { ...item.video_params };
    if (vp.seed === undefined && typeof item.seed === "number") vp.seed = item.seed;
    return vp;
  }
  if (typeof item.seed === "number") return { model: "siray_wan30", seed: item.seed };
  return null;
}

function extractDisplayPrompt(raw: string | null): string {
  if (!raw) return "";
  if (raw.startsWith(LUMIVEIL_HISTORY_PREFIX)) {
    try {
      const parsed = JSON.parse(raw.slice(LUMIVEIL_HISTORY_PREFIX.length)) as { prompt?: string };
      return parsed.prompt ?? "";
    } catch {
      return "";
    }
  }
  return raw;
}

function BlockedKeywordWarning({ prompt, keywords }: { prompt: string; keywords: Array<{ keyword: string; reason: string | null }> }) {
  const matches = findBlockedMatches(prompt, keywords);
  if (matches.length === 0) return null;
  return (
    <div style={{ marginTop: 8, padding: "8px 12px", borderRadius: 8, background: "#3d1a00", border: "1px solid #a04020", color: "#f4a460", fontSize: 12, lineHeight: 1.6 }}>
      <span style={{ fontWeight: 700 }}>⚠ 注意: </span>
      生成エラーやアダルトフィルターが発生しやすいキーワードが含まれています。
      {matches.map((kw, i) => (
        <span key={i}>
          {" "}
          <span style={{ background: "rgba(255,100,0,0.2)", borderRadius: 4, padding: "1px 5px", fontWeight: 700 }}>{kw.keyword}</span>
          {kw.reason ? <span style={{ color: "#c89060" }}>（{kw.reason}）</span> : null}
        </span>
      ))}
    </div>
  );
}

/** ファイル名用の日時（端末のローカル時間）。例: 20261213-205930 */
function localFileStamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

const SESSION_EXPIRED_MESSAGE = "ログインが切れています。もう一度ログインしてください。";
const SESSION_EXPIRED_EVENT = "lumiveil:session-expired";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function parseJsonResponse(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    if (res.status === 413) {
      return { error: "ファイルサイズが大きすぎます。画像や動画のサイズを小さくして再度お試しください。" };
    }
    // ログイン切れで /login に飛ばされた場合などに返るプレーンテキスト
    if (res.status === 401 || (res.status === 404 && /login|server action/i.test(res.url + " " + text))) {
      return { error: SESSION_EXPIRED_MESSAGE };
    }
    return { error: `サーバーエラーが発生しました (${res.status})` };
  }
}

export default function Home() {
  const [tab, setTab] = useState<TabId>("generate");
  const [mosaicSrc, setMosaicSrc] = useState<string | null>(null);
  const [mosaicImage, setMosaicImage] = useState<string | null>(null);
  const [mosaicImageSize, setMosaicImageSize] = useState<ImageSize | null>(null);
  const [mosaicRegions, setMosaicRegions] = useState<FaceRegions | null>(null);
  const [mosaicBox, setMosaicBox] = useState<MosaicBox | null>(null);
  const [mosaicArea, setMosaicArea] = useState<(typeof AREAS)[number]>("顔全体");
  const [mosaicStrength, setMosaicStrength] = useState<(typeof STRENGTHS)[number]>("中");
  const [mosaicStage, setMosaicStage] = useState("");
  const [mosaicLoading, setMosaicLoading] = useState(false);
  const [mosaicPrecision, setMosaicPrecision] = useState<MosaicPrecision>("standard");
  const [mosaicTargets, setMosaicTargets] = useState<MosaicTargetId[]>(["genitals", "nipples"]);

  const [avatarName, setAvatarName] = useState("");
  const [avatarFiles, setAvatarFiles] = useState<File[]>([]);
  const [avatarPreviews, setAvatarPreviews] = useState<string[]>([]);
  const [avatarLoading, setAvatarLoading] = useState(false);
  const [avatarStatus, setAvatarStatus] = useState("");
  const [avatars, setAvatars] = useState<RegisteredAvatar[]>([]);
  const [avatarListLoading, setAvatarListLoading] = useState(false);
  // 登録キャストの写真管理（追加・削除）
  const [castPhotoBusyId, setCastPhotoBusyId] = useState<string | null>(null);
  const [castPhotoMessages, setCastPhotoMessages] = useState<Record<string, string>>({});
  const [castPhotoViewer, setCastPhotoViewer] = useState<{ url: string; name: string } | null>(null);
  // 「画像を選択する」から開く選択シート（端末／登録キャスト）
  const [castPicker, setCastPicker] = useState<{ target: CastPickerTarget; castId: string | null } | null>(null);
  const [castPickerBusy, setCastPickerBusy] = useState(false);

  const [bgFile, setBgFile] = useState<File | null>(null);
  const [bgSrc, setBgSrc] = useState<string | null>(null);
  const [bgBackgroundFile, setBgBackgroundFile] = useState<File | null>(null);
  const [bgBackgroundSrc, setBgBackgroundSrc] = useState<string | null>(null);
  const [bgCompositeOpen, setBgCompositeOpen] = useState(false);
  const [bgLoading, setBgLoading] = useState(false);
  const [bgResult, setBgResult] = useState<string | null>(null);
  const [bgStatus, setBgStatus] = useState("");
  const [bgModel, setBgModel] = useState<"grok" | "qwen">("grok");

  const [editFile, setEditFile] = useState<File | null>(null);
  const [editSrc, setEditSrc] = useState<string | null>(null);
  // 画像編集タブの追加リファレンス写真（任意・最大 3 枚）。プレビューは object URL で、削除・リセット時に解放する。
  const [editRefFiles, setEditRefFiles] = useState<File[]>([]);
  const [editRefPreviews, setEditRefPreviews] = useState<string[]>([]);
  const [editPrompt, setEditPrompt] = useState("");
  const [editResolution, setEditResolution] = useState<EditResolution>("1k");
  // 画像編集タブの「サイズ（縦横比）」。auto = 元画像に合わせる（従来の挙動）
  const [editAspectRatio, setEditAspectRatio] = useState<EditAspectRatio>("auto");
  const [editModel, setEditModel] = useState<EditModel>("seedream55");
  const [editLoading, setEditLoading] = useState(false);
  const [editResult, setEditResult] = useState<string | null>(null);
  // 1 回の実行で出す枚数（1〜4）。2 枚以上のときの結果は editResults に入れ、グリッドで表示する（1 枚のときは従来の editResult 表示）
  const [editOutputCount, setEditOutputCount] = useState<1 | 2 | 3 | 4>(1);
  const [editResults, setEditResults] = useState<string[]>([]);
  const [editLightbox, setEditLightbox] = useState<string | null>(null);
  const [editSavingAll, setEditSavingAll] = useState(false);
  // 「全て保存」「保存」で共有シートをタップ直後に開けるよう、結果画像を先に File として取得しておく
  const editResultFilesRef = useRef<Map<string, File>>(new Map());
  const [editStatus, setEditStatus] = useState("");
  // ログイン切れ（API が 401 を返した）ときに全タブ共通で再ログインの案内を出す
  const [sessionExpired, setSessionExpired] = useState(false);
  // faceswap
  const [faceFile, setFaceFile] = useState<File | null>(null);
  const [faceSrc, setFaceSrc] = useState<string | null>(null);
  const [targetFile, setTargetFile] = useState<File | null>(null);
  const [targetSrc, setTargetSrc] = useState<string | null>(null);
  const [faceswapLoading, setFaceswapLoading] = useState(false);
  const [faceswapResult, setFaceswapResult] = useState<string | null>(null);
  const [faceswapStatus, setFaceswapStatus] = useState("");
  const [faceswapAiModel, setFaceswapAiModel] = useState<FaceswapModel>("seedream55");
  // 顔ハメの出力解像度（Seedream 5.5 Spicy / Qwen Image 3 系 / Grok で選択可。Venice は解像度指定なし）
  const [faceswapResolution, setFaceswapResolution] = useState<EditResolution>("1k");
  // 顔ハメの追加プロンプト（任意）。空欄なら標準の頭部合成のみ。
  const [faceswapCustomPrompt, setFaceswapCustomPrompt] = useState("");
  // 顔ハメの出力枚数（1〜4）。2 枚以上のときの結果は faceswapResults に入れ、グリッドで表示する（1 枚のときは従来の faceswapResult 表示）
  const [faceswapOutputCount, setFaceswapOutputCount] = useState<1 | 2 | 3 | 4>(1);
  const [faceswapResults, setFaceswapResults] = useState<string[]>([]);
  const [faceswapLightbox, setFaceswapLightbox] = useState<string | null>(null);
  const [faceswapSavingAll, setFaceswapSavingAll] = useState(false);
  // 「全て保存」で共有シートをタップ直後に開けるよう、結果画像を先に File として取得しておく
  const faceswapResultFilesRef = useRef<Map<string, File>>(new Map());
  // analyze
  const [analyzeFile, setAnalyzeFile] = useState<File | null>(null);
  const [analyzeSrc, setAnalyzeSrc] = useState<string | null>(null);
  const [analyzeLoading, setAnalyzeLoading] = useState(false);
  const [analyzePrompt, setAnalyzePrompt] = useState("");
  const [analyzePromptJa, setAnalyzePromptJa] = useState("");
  // i2i 向けプロンプト（人物特徴除外・登録キャスト向け）。Siray / Venice モデルの解析時に通常プロンプトと同時に返る。
  const [analyzeI2iPrompt, setAnalyzeI2iPrompt] = useState("");
  const [analyzeI2iPromptJa, setAnalyzeI2iPromptJa] = useState("");
  const [analyzeDone, setAnalyzeDone] = useState(false);
  const [analyzeGenLoading, setAnalyzeGenLoading] = useState(false);
  const [analyzeResult, setAnalyzeResult] = useState<string | null>(null);
  const [analyzeStatus, setAnalyzeStatus] = useState("");
  const [analyzeMode, setAnalyzeMode] = useState<AnalyzeMode>("normal");
  const [analyzeModelId, setAnalyzeModelId] = useState<string>(DEFAULT_ANALYZE_MODEL_ID);

  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoSrc, setVideoSrc] = useState<string | null>(null);
  const [videoModel, setVideoModel] = useState<VideoModel>("grok");
  const [videoPrompt, setVideoPrompt] = useState("");
  const [videoDuration, setVideoDuration] = useState(5);
  // Wan-3.0（siray_wan30）の参照画像（2枚目以降）と参照動画
  const [videoExtraImages, setVideoExtraImages] = useState<File[]>([]);
  const [videoRefVideos, setVideoRefVideos] = useState<RefVideoItem[]>([]);
  const [videoRefMessage, setVideoRefMessage] = useState("");
  // Wan-3.0（リファレンスのときだけ）の参照音声（MP3 / WAV・最大5つ）
  const [videoRefAudios, setVideoRefAudios] = useState<RefAudioItem[]>([]);
  // Wan-3.0 の元画像の使い方。reference（既定・ref2v）/ start（スタートフレーム・i2v）。start のときだけエンド画像を使える。
  const [videoImageMode, setVideoImageMode] = useState<VideoImageMode>("reference");
  const [videoEndImage, setVideoEndImage] = useState<File | null>(null);
  const [videoFrameMessage, setVideoFrameMessage] = useState("");
  // Wan-3.0 の音声あり（audio_enable）。既定はオン。
  const [videoAudioEnabled, setVideoAudioEnabled] = useState(true);
  // Wan-3.0 のプロンプト自動拡張（prompt_expansion_enable）。既定はオフ。
  const [videoPromptExpansion, setVideoPromptExpansion] = useState(false);
  const [videoResolution, setVideoResolution] = useState("480p");
  const [videoLoading, setVideoLoading] = useState(false);
  const [videoResult, setVideoResult] = useState<string | null>(null);
  // Wan-3.0 のシード固定（既定オフ）。オフのときはサーバーがランダムなシードを決める
  const [videoSeedFixed, setVideoSeedFixed] = useState(false);
  const [videoSeedText, setVideoSeedText] = useState("");
  // 直前に生成した動画で使われたシード
  const [videoResultSeed, setVideoResultSeed] = useState<number | null>(null);
  // 直前に生成した動画の設定（「同じ設定で再生成」用）
  const [videoResultParams, setVideoResultParams] = useState<VideoHistoryParams | null>(null);
  const [videoRequestId, setVideoRequestId] = useState<string | null>(null);
  const [videoRequestId2, setVideoRequestId2] = useState<string | null>(null);
  const [videoStatus, setVideoStatus] = useState("");
  const videoPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const videoPollRef2 = useRef<ReturnType<typeof setInterval> | null>(null);
  const videoPollErrorCountRef = useRef(0);
  const videoPollErrorCountRef2 = useRef(0);
  const lastSavedEditResultRef = useRef<string | null>(null);
  const lastSavedVideoResultRef = useRef<string | null>(null);
  const paypalCaptureStartedRef = useRef(false);
  // favorites (state only — callbacks declared after getAuthToken)
  const [promptFavorites, setPromptFavorites] = useState<{ id: string; prompt: string; kind: FavoriteKind }[]>([]);
  const [videoPresets, setVideoPresets] = useState<VideoPreset[]>([]);
  const [favoritesOpenFor, setFavoritesOpenFor] = useState<string | null>(null);
  // stitch mode (Grok v1.5 限定: 15秒×2本を連続生成して30秒として再生)
  const [videoStitchMode, setVideoStitchMode] = useState(false);
  const [videoStitchPart1, setVideoStitchPart1] = useState<string | null>(null);
  const [videoStitchPart2, setVideoStitchPart2] = useState<string | null>(null);
  const [videoStitchStatus, setVideoStitchStatus] = useState("");
  const [credits, setCredits] = useState<number | null>(null);
  const [allowedTabs, setAllowedTabs] = useState<string[] | null>(null);
  const [topupLoadingPack, setTopupLoadingPack] = useState<TopupPackId | null>(null);
  const [topupStatus, setTopupStatus] = useState("");
  const [trialInviteCode, setTrialInviteCode] = useState("");
  const [historyItems, setHistoryItems] = useState<GenerationHistoryItem[]>([]);
  const [selectedHistoryIds, setSelectedHistoryIds] = useState<string[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyDeleting, setHistoryDeleting] = useState(false);
  const [historyDownloadingId, setHistoryDownloadingId] = useState<string | null>(null);
  const [historyToVideoId, setHistoryToVideoId] = useState<string | null>(null);
  const [historyToEditId, setHistoryToEditId] = useState<string | null>(null);
  const [historyToAvatarId, setHistoryToAvatarId] = useState<string | null>(null);
  const [historyToStepId, setHistoryToStepId] = useState<string | null>(null);
  const [stepInitialFile, setStepInitialFile] = useState<File | null>(null);
  const [toAvatarLoading, setToAvatarLoading] = useState(false);
  const [historyStatus, setHistoryStatus] = useState("");
  const [historyPage, setHistoryPage] = useState(1);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyMediaFilter, setHistoryMediaFilter] = useState<HistoryMediaFilter>("all");
  // ★ お気に入りにした履歴（ページをまたいで全件）。選択シートと履歴の「★ お気に入り」絞り込みで使う
  const [favoriteHistoryItems, setFavoriteHistoryItems] = useState<GenerationHistoryItem[]>([]);
  const [favoriteHistoryLoading, setFavoriteHistoryLoading] = useState(false);
  const [historyFavoriteBusyId, setHistoryFavoriteBusyId] = useState<string | null>(null);
  // ステップ生成の入力欄へ、選択シートから渡す画像
  const [stepPicked, setStepPicked] = useState<{ slot: "source" | "background"; file: File; nonce: number } | null>(null);
  // 動画生成の参照動画へ、選択シートから渡す動画
  const [videoPickedRefVideos, setVideoPickedRefVideos] = useState<{ files: File[]; nonce: number } | null>(null);
  // キャスト一覧の「写真を追加」対象
  const [avatarAddTargetId, setAvatarAddTargetId] = useState<string | null>(null);
  const HISTORY_PAGE_SIZE = 500;
  const [userEmail, setUserEmail] = useState("");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [mypageEmail, setMypageEmail] = useState("");
  const [mypagePassword, setMypagePassword] = useState("");
  const [mypageStatus, setMypageStatus] = useState("");
  const [mypageLoading, setMypageLoading] = useState(false);

  const [blockedKeywords, setBlockedKeywords] = useState<Array<{ keyword: string; reason: string | null }>>([]);

  const buildRegionBox = useCallback((regions: FaceRegions, area: (typeof AREAS)[number]) => {
    if (area === "目元のみ") {
      return regions.eyesBox;
    }

    if (area === "口元のみ") {
      return regions.mouthBox;
    }

    return regions.faceBox;
  }, []);

  const clampMosaicRegion = useCallback(
    (region: MosaicBox) => {
      if (!mosaicImageSize) {
        return region;
      }

      const width = Math.max(1, Math.min(Math.round(region.width), mosaicImageSize.width));
      const height = Math.max(1, Math.min(Math.round(region.height), mosaicImageSize.height));

      return {
        x: Math.max(0, Math.min(Math.round(region.x), mosaicImageSize.width - width)),
        y: Math.max(0, Math.min(Math.round(region.y), mosaicImageSize.height - height)),
        width,
        height,
      };
    },
    [mosaicImageSize]
  );

  const resetMosaic = useCallback(() => {
    setMosaicSrc(null);
    setMosaicImage(null);
    setMosaicImageSize(null);
    setMosaicRegions(null);
    setMosaicBox(null);
    setMosaicStage("");
    setMosaicLoading(false);
  }, []);

  const handleMosaicUpload = useCallback(
    async (file: File) => {
      const objectUrl = URL.createObjectURL(file);
      setMosaicSrc(objectUrl);
      setMosaicImage(null);
      setMosaicRegions(null);
      setMosaicBox(null);

      const bitmap = await createImageBitmap(file);
      const imageSize = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
      setMosaicImageSize(imageSize);

      setMosaicStage("MediaPipe Face Landmarker で顔を検出中...");
      try {
        const regions = await detectFaceRegions(file);
        setMosaicRegions(regions);
        setMosaicBox(regions ? buildRegionBox(regions, mosaicArea) : null);
        setMosaicStage(regions ? "顔輪郭を検出しました。必要なら枠を微調整してください。" : "顔が見つかりませんでした。");
      } catch {
        setMosaicStage("顔検出に失敗しました。位置は手動で微調整できます。");
      }
    },
    [buildRegionBox, mosaicArea]
  );

  const redetectMosaicFace = useCallback(async () => {
    if (!mosaicSrc) return;

    setMosaicStage("MediaPipe Face Landmarker で再検出中...");
    try {
      const response = await fetch(mosaicSrc);
      const blob = await response.blob();
      const file = new File([blob], "mosaic-redetect.jpg", { type: blob.type || "image/jpeg" });
      const regions = await detectFaceRegions(file);
      setMosaicRegions(regions);
      setMosaicBox(regions ? buildRegionBox(regions, mosaicArea) : null);
      setMosaicStage(regions ? "再検出しました。必要なら枠を微調整してください。" : "顔が見つかりませんでした。");
    } catch {
      setMosaicStage("再検出に失敗しました。");
    }
  }, [buildRegionBox, mosaicArea, mosaicSrc]);

  const nudgeMosaicBox = useCallback(
    (dx: number, dy: number) => {
      setMosaicBox(current => {
        if (!current) return current;
        return clampMosaicRegion({
          ...current,
          x: current.x + dx,
          y: current.y + dy,
        });
      });
    },
    [clampMosaicRegion]
  );

  const resizeMosaicBox = useCallback(
    (delta: number) => {
      setMosaicBox(current => {
        if (!current) return current;
        const nextWidth = current.width + delta;
        const nextHeight = current.height + delta;
        const centerX = current.x + current.width / 2;
        const centerY = current.y + current.height / 2;

        return clampMosaicRegion({
          x: centerX - nextWidth / 2,
          y: centerY - nextHeight / 2,
          width: nextWidth,
          height: nextHeight,
        });
      });
    },
    [clampMosaicRegion]
  );

  const buildAdjustedPolygon = useCallback(
    (
      polygon: FacePoint[] | undefined,
      baseBox: MosaicBox,
      currentBox: MosaicBox
    ): FacePoint[] | null => {
      if (!polygon?.length) {
        return null;
      }

      return polygon.map(point => ({
        x: currentBox.x + ((point.x - baseBox.x) / baseBox.width) * currentBox.width,
        y: currentBox.y + ((point.y - baseBox.y) / baseBox.height) * currentBox.height,
      }));
    },
    []
  );

  const getAuthToken = useCallback(async () => {
    const supabase = createClient();
    const { data } = await supabase.auth.getSession();
    const now = Math.floor(Date.now() / 1000);
    const session = data.session;

    if (session?.access_token && (!session.expires_at || session.expires_at > now + 60)) {
      return session.access_token;
    }

    const { data: refreshed, error } = await supabase.auth.refreshSession();
    if (error) {
      return null;
    }

    return refreshed.session?.access_token ?? null;

  }, []);

  // 通信が途切れたとき用に、生成開始前の履歴 ID を控えておく
  const beginHistoryWatch = useCallback(async () => {
    const startedAt = Date.now();
    let token: string | null = null;
    try { token = await getAuthToken(); } catch { token = null; }
    const knownIds = historyIdSet(await fetchHistorySnapshot(token));
    return { startedAt, knownIds };
  }, [getAuthToken]);

  const runMosaic = useCallback(
    async (mode: MosaicMode) => {
      if (!mosaicSrc) return;
      const precise = mosaicPrecision === "precise";
      if (precise && mosaicTargets.length === 0) {
        setMosaicStage("隠す対象を1つ以上選んでください。");
        return;
      }
      if (!precise && !mosaicBox) return;

      setMosaicLoading(true);
      setMosaicStage(
        precise
          ? "AI が隠す部位を検出してモザイクをかけています（10〜20秒ほど）..."
          : mode === "blur"
          ? "ブラー加工中..."
          : mode === "gaussian"
            ? "ガウス加工中..."
            : "自動モザイク加工中..."
      );
      const watch = await beginHistoryWatch();

      try {
        const response = await fetch(mosaicSrc);
        const blob = await response.blob();
        const file = new File([blob], "mosaic.jpg", { type: blob.type || "image/jpeg" });

        const modeMap: Record<MosaicMode, string> = {
          blur: "ブラー",
          gaussian: "ガウス",
          simple: "自動モザイク",
        };

        const strengthMap: Record<(typeof STRENGTHS)[number], string> = {
          弱: "1",
          中: "3",
          強: "4",
          最強: "5",
        };

        const scope =
          mosaicArea === "顔全体" ? "face" : mosaicArea === "目元のみ" ? "eyes_only" : "mouth_only";

        const formData = new FormData();
        formData.append("file", file);
        formData.append("mode", modeMap[mode]);
        formData.append("precision", mosaicPrecision);
        formData.append("strength", strengthMap[mosaicStrength]);
        if (precise) {
          formData.append("targets", mosaicTargets.join(","));
        } else if (mosaicBox) {
          formData.append("boxMode", "region");
          formData.append("x", String(mosaicBox.x));
          formData.append("y", String(mosaicBox.y));
          formData.append("width", String(mosaicBox.width));
          formData.append("height", String(mosaicBox.height));
          formData.append("scope", scope);
        }

        if (!precise && mosaicBox && mosaicRegions) {
          const polygon =
            mosaicArea === "顔全体"
              ? buildAdjustedPolygon(mosaicRegions.facePolygon, mosaicRegions.faceBox, mosaicBox)
              : mosaicArea === "目元のみ"
                ? buildAdjustedPolygon(mosaicRegions.eyesPolygon, mosaicRegions.eyesBox, mosaicBox)
                : buildAdjustedPolygon(mosaicRegions.mouthPolygon, mosaicRegions.mouthBox, mosaicBox);

          if (polygon) {
            formData.append("regionPolygon", JSON.stringify(polygon));
          }
        }

        const token = await getAuthToken();
        const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
        const apiRes = await fetch("/api/mosaic", { method: "POST", headers, body: formData });
        if (!apiRes.ok) {
          const errData = await parseJsonResponse(apiRes);
          throw new Error(errData.error ?? "モザイク処理に失敗しました");
        }

        const remainingCredits = apiRes.headers.get("X-Credits-Remaining");
        if (remainingCredits != null) setCredits(Number(remainingCredits));

        const resultBlob = await apiRes.blob();
        setMosaicImage(URL.createObjectURL(resultBlob));
        setMosaicStage("加工が完了しました。");
      } catch (error) {
        let recovered = false;
        if (isNetworkError(error)) {
          setMosaicStage(RECOVERY_CHECKING_MESSAGE);
          const found = await waitForRecoveredHistory({
            getToken: getAuthToken,
            startedAt: watch.startedAt,
            knownIds: watch.knownIds,
            mediaType: "image",
            promptEquals: precise ? "モザイク加工（AI高精度）" : "モザイク加工",
            expectedCount: 1,
            timeoutMs: 2 * 60 * 1000,
          });
          if (found[0]) {
            setMosaicImage(found[0].generated_image_url);
            setMosaicStage("通信が途切れましたが、加工結果を履歴から取得しました。");
            void loadHistory();
            void loadCredits();
            scrollIntoViewById("mosaic-result-anchor");
            recovered = true;
          }
        }
        if (!recovered) {
          setMosaicStage(isNetworkError(error) ? RECOVERY_MISSING_MESSAGE : error instanceof Error ? error.message : "モザイク処理に失敗しました");
        }
      } finally {
        setMosaicLoading(false);
      }
    },
    [beginHistoryWatch, buildAdjustedPolygon, mosaicArea, mosaicBox, mosaicPrecision, mosaicRegions, mosaicSrc, mosaicStrength, mosaicTargets, getAuthToken]
  );

  const favoritesHeaders = useCallback(async (json = false) => {
    const token = await getAuthToken();
    const headers: Record<string, string> = { ...(json ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}) };
    return headers;
  }, [getAuthToken]);
  const loadFavorites = useCallback(async () => {
    try {
      const res = await fetch("/api/favorites", { headers: await favoritesHeaders() });
      if (!res.ok) return;
      const data = await parseJsonResponse(res);
      setPromptFavorites(
        (data.favorites ?? []).map((f: { id: string; prompt: string; kind?: FavoriteKind }) => ({ id: f.id, prompt: f.prompt, kind: f.kind === "video" ? "video" : "image" }))
      );
      setVideoPresets(data.presets ?? []);
    } catch { /* ignore */ }
  }, [favoritesHeaders]);
  // kind: 画像タブ・画像履歴は "image"、動画タブ・動画履歴は "video"。保存するのはモード名ラベルを除いた本文だけ。
  const addFavorite = useCallback(async (prompt: string, kind: FavoriteKind) => {
    const trimmed = stripModeLabel(prompt).trim();
    if (!trimmed) return;
    const label = kind === "video" ? "動画" : "画像";
    if (promptFavorites.some(f => f.kind === kind && f.prompt.trim() === trimmed)) return;
    // その種類が上限に達している場合は、いちばん古いお気に入りが削除されることを確認する
    const sameKind = promptFavorites.filter(f => f.kind === kind);
    if (sameKind.length >= MAX_FAVORITES) {
      const oldest = sameKind[sameKind.length - 1]?.prompt ?? "";
      const oldestChars = Array.from(oldest);
      const preview = oldestChars.length > 20 ? oldestChars.slice(0, 20).join("") + "…" : oldest;
      const ok = window.confirm(
        label + "のお気に入りは最大" + MAX_FAVORITES + "件です。いちばん古い" + label + "のお気に入り「" + preview + "」が削除されます。追加しますか？"
      );
      if (!ok) return;
    }
    const tempId = "tmp_" + Date.now();
    setPromptFavorites(prev => {
      if (prev.some(f => f.kind === kind && f.prompt.trim() === trimmed)) return prev;
      const same = prev.filter(f => f.kind === kind);
      const dropId = same.length >= MAX_FAVORITES ? same[same.length - 1]?.id : undefined;
      return [{ id: tempId, prompt: trimmed, kind }, ...prev.filter(f => f.id !== dropId)];
    });
    try {
      const res = await fetch("/api/favorites", { method: "POST", headers: await favoritesHeaders(true), body: JSON.stringify({ prompt: trimmed, kind }) });
      const data = await res.json();
      if (data.id) setPromptFavorites(p => p.map(f => f.id === tempId ? { ...f, id: data.id } : f));
      else void loadFavorites();
    } catch { /* ignore */ }
  }, [favoritesHeaders, loadFavorites, promptFavorites]);
  const removeFavorite = useCallback(async (id: string) => {
    setPromptFavorites(prev => prev.filter(f => f.id !== id));
    if (id.startsWith("tmp_")) return;
    try {
      await fetch("/api/favorites", { method: "DELETE", headers: await favoritesHeaders(true), body: JSON.stringify({ id }) });
    } catch { /* ignore */ }
  }, [favoritesHeaders]);
  // 画像⇄動画の振り分けを直す（過去に保存した分で種類が違っていたとき用）
  const moveFavorite = useCallback(async (id: string, kind: FavoriteKind) => {
    if (id.startsWith("tmp_")) return;
    try {
      const res = await fetch("/api/favorites", { method: "PATCH", headers: await favoritesHeaders(true), body: JSON.stringify({ id, kind }) });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        window.alert(data.error ?? "移動に失敗しました");
        return;
      }
    } catch { /* ignore */ }
    void loadFavorites();
  }, [favoritesHeaders, loadFavorites]);

  // 動画設定のお気に入り（Wan-3.0）
  const saveVideoPreset = useCallback(async (name: string, settings: VideoPresetSettings, prompt: string | undefined) => {
    const tempId = "tmp_" + Date.now();
    setVideoPresets(prev => [{ id: tempId, name, settings, ...(prompt ? { prompt } : {}) }, ...prev].slice(0, MAX_VIDEO_PRESETS));
    try {
      const res = await fetch("/api/favorites", { method: "POST", headers: await favoritesHeaders(true), body: JSON.stringify({ preset: { name, settings, ...(prompt ? { prompt } : {}) } }) });
      const data = await res.json();
      if (data.id) setVideoPresets(p => p.map(x => x.id === tempId ? { ...x, id: data.id } : x));
      else void loadFavorites();
    } catch { /* ignore */ }
  }, [favoritesHeaders, loadFavorites]);
  const renameVideoPreset = useCallback(async (id: string, name: string) => {
    setVideoPresets(prev => prev.map(x => x.id === id ? { ...x, name } : x));
    if (id.startsWith("tmp_")) return;
    try {
      const res = await fetch("/api/favorites", { method: "PATCH", headers: await favoritesHeaders(true), body: JSON.stringify({ id, name }) });
      const data = await res.json();
      if (data.id) setVideoPresets(p => p.map(x => x.id === id ? { ...x, id: data.id } : x));
      else void loadFavorites();
    } catch { /* ignore */ }
  }, [favoritesHeaders, loadFavorites]);
  const deleteVideoPreset = useCallback(async (id: string) => {
    setVideoPresets(prev => prev.filter(x => x.id !== id));
    if (id.startsWith("tmp_")) return;
    try {
      await fetch("/api/favorites", { method: "DELETE", headers: await favoritesHeaders(true), body: JSON.stringify({ id }) });
    } catch { /* ignore */ }
  }, [favoritesHeaders]);
  const applyVideoPreset = useCallback((preset: VideoPreset) => {
    const st = preset.settings;
    setVideoResolution(["480p", "720p", "1080p"].includes(st.resolution) ? st.resolution : "480p");
    setVideoDuration(Math.min(WAN_MAX_DURATION, Math.max(WAN_MIN_DURATION, Math.round(st.duration))));
    setVideoAudioEnabled(st.audio);
    setVideoPromptExpansion(st.promptExpansion);
    setVideoSeedFixed(st.seedFixed && st.seed !== "");
    if (st.seedFixed && st.seed !== "") setVideoSeedText(st.seed);
    setVideoImageMode(st.imageMode === "start" ? "start" : "reference");
    if (preset.prompt) setVideoPrompt(preset.prompt);
  }, []);

  const handleLogout = useCallback(async (message?: string) => {
    const supabase = createClient();
    await supabase.auth.signOut();
    window.location.href = message ? `/login?message=${encodeURIComponent(message)}` : "/login";
  }, []);

  const loadCredits = useCallback(async () => {
    try {
      const token = await getAuthToken();
      if (!token) return;

      const res = await fetch("/api/credits", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await parseJsonResponse(res);

      if (res.status === 401 && typeof data.error === "string" && data.error.includes("別の端末")) {
        void handleLogout(data.error);
        return;
      }

      if (!res.ok || data.error) {
        throw new Error(data.error ?? "クレジット残高を取得できませんでした");
      }

      setCredits(Number(data.credits ?? 0));
      setAllowedTabs(Array.isArray(data.allowedTabs) ? data.allowedTabs : []);
    } catch {
      setCredits(null);
    }
  }, [getAuthToken, handleLogout]);

  const loadHistory = useCallback(async (page = 1) => {
    setHistoryLoading(true);
    setHistoryStatus("");
    try {
      const token = await getAuthToken();
      if (!token) {
        setHistoryItems([]);
        setHistoryStatus("ログイン状態を確認できませんでした。");
        return;
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };

      const res = await fetch(`/api/history?page=${page}&pageSize=500`, { headers });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) {
        throw new Error(data.error ?? "履歴を取得できませんでした");
      }

      setHistoryItems(data.history ?? []);
      setHistoryTotal(data.total ?? 0);
      setHistoryPage(page);
      setSelectedHistoryIds([]);
    } catch (error) {
      setHistoryItems([]);
      setSelectedHistoryIds([]);
      setHistoryStatus(error instanceof Error ? error.message : "履歴を取得できませんでした");
    } finally {
      setHistoryLoading(false);
    }
  }, [getAuthToken]);

  const loadFavoriteHistory = useCallback(async () => {
    setFavoriteHistoryLoading(true);
    try {
      const token = await getAuthToken();
      if (!token) {
        setFavoriteHistoryItems([]);
        return;
      }
      const res = await fetch("/api/history?favorites=1", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) return;
      const items = (data.history ?? []) as GenerationHistoryItem[];
      setFavoriteHistoryItems(items.map(item => ({ ...item, is_favorite: true })));
      const favIds = new Set(items.map(item => item.id));
      setHistoryItems(current => current.map(item => ({ ...item, is_favorite: favIds.has(item.id) })));
    } catch {
      // お気に入りの読み込み失敗は画面を止めない
    } finally {
      setFavoriteHistoryLoading(false);
    }
  }, [getAuthToken]);

  useEffect(() => {
    void loadFavoriteHistory();
  }, [loadFavoriteHistory]);

  const toggleHistoryFavorite = useCallback(async (item: GenerationHistoryItem) => {
    if (historyFavoriteBusyId) return;
    const next = !item.is_favorite;
    setHistoryFavoriteBusyId(item.id);
    const apply = (value: boolean) => {
      setHistoryItems(current => current.map(h => h.id === item.id ? { ...h, is_favorite: value } : h));
      setFavoriteHistoryItems(current => {
        if (!value) return current.filter(h => h.id !== item.id);
        if (current.some(h => h.id === item.id)) return current;
        return [{ ...item, is_favorite: true }, ...current];
      });
    };
    apply(next);
    try {
      const token = await getAuthToken();
      if (!token) throw new Error("ログイン状態を確認できませんでした。");
      const res = await fetch("/api/history", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, favorite: next }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) throw new Error(data.error ?? "お気に入りを更新できませんでした");
      apply(Boolean(data.is_favorite));
    } catch (error) {
      apply(!next);
      setHistoryStatus(error instanceof Error ? error.message : "お気に入りを更新できませんでした");
    } finally {
      setHistoryFavoriteBusyId(null);
    }
  }, [getAuthToken, historyFavoriteBusyId]);

  const favoritePickerItems = useMemo<FavoritePickerItem[]>(() => favoriteHistoryItems.map(item => ({
    id: item.id,
    url: item.generated_image_url,
    mediaType: historyItemKind(item),
    prompt: item.media_type === "analyze" ? (item.analyze_result?.prompt_ja || item.analyze_result?.prompt_en || item.prompt) : item.prompt,
    createdAt: item.created_at,
  })), [favoriteHistoryItems]);

  const toggleHistorySelection = useCallback((id: string) => {
    setSelectedHistoryIds(current =>
      current.includes(id) ? current.filter(selectedId => selectedId !== id) : [...current, id]
    );
  }, []);

  const deleteSelectedHistory = useCallback(async () => {
    if (selectedHistoryIds.length === 0 || historyDeleting) return;
    if (!window.confirm(`選択した${selectedHistoryIds.length}件の履歴を削除します。よろしいですか？`)) return;

    setHistoryDeleting(true);
    setHistoryStatus("選択した履歴を削除中...");
    try {
      const token = await getAuthToken();
      if (!token) {
        throw new Error("ログイン状態を確認できませんでした。");
      }

      const res = await fetch("/api/history", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ids: selectedHistoryIds }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) {
        throw new Error(data.error ?? "履歴の削除に失敗しました");
      }

      const deletedIds = new Set<string>(data.deletedIds ?? selectedHistoryIds);
      setHistoryItems(current => current.filter(item => !deletedIds.has(item.id)));
      setFavoriteHistoryItems(current => current.filter(item => !deletedIds.has(item.id)));
      setSelectedHistoryIds([]);
      setHistoryStatus(`${deletedIds.size}件の履歴を削除しました。`);
    } catch (error) {
      setHistoryStatus(error instanceof Error ? error.message : "履歴の削除に失敗しました");
    } finally {
      setHistoryDeleting(false);
    }
  }, [getAuthToken, historyDeleting, selectedHistoryIds]);

  const loadCurrentUser = useCallback(async () => {
    const supabase = createClient();
    const { data } = await supabase.auth.getUser();
    setUserEmail(data.user?.email ?? "");
  }, []);

  const handleUpdateAccount = useCallback(async () => {
    setMypageLoading(true);
    setMypageStatus("アカウント情報を更新中...");
    try {
      const supabase = createClient();
      const updates: { email?: string; password?: string } = {};
      if (mypageEmail && mypageEmail !== userEmail) updates.email = mypageEmail;
      if (mypagePassword) updates.password = mypagePassword;

      if (Object.keys(updates).length === 0) {
        setMypageStatus("変更内容がありません。");
        setMypageLoading(false);
        return;
      }

      const { error } = await supabase.auth.updateUser(updates);
      if (error) throw error;

      setMypageStatus("アカウント情報を更新しました。メールアドレスを変更した場合は、確認メールのリンクをクリックしてください。");
      setMypagePassword("");
    } catch (error) {
      setMypageStatus(error instanceof Error ? error.message : "更新に失敗しました。");
    } finally {
      setMypageLoading(false);
    }
  }, [mypageEmail, mypagePassword, userEmail]);

  const startTopupCheckout = useCallback(async (packId: TopupPackId) => {
    setTopupLoadingPack(packId);
    const pack = TOPUP_PACKS[packId];
    setTopupStatus(pack.requiresInviteCode ? "招待コードを確認中..." : "PayPal決済ページを準備中...");
    try {
      const inviteCode = pack.requiresInviteCode ? trialInviteCode.trim() : undefined;
      if (pack.requiresInviteCode && !inviteCode) {
        throw new Error("お試しプランは招待コードを入力してください。");
      }

      const token = await getAuthToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;

      if (pack.requiresInviteCode) {
        const res = await fetch("/api/invite/redeem", {
          method: "POST",
          headers,
          body: JSON.stringify({ inviteCode }),
        });
        const data = await parseJsonResponse(res);
        if (!res.ok || data.error) {
          throw new Error(data.error ?? "招待コードを適用できませんでした");
        }

        setCredits(Number(data.credits ?? 0));
        setTopupStatus(data.alreadyRedeemed ? "この招待コードは適用済みです。" : "無料お試しクレジットを付与しました。");
        setTopupLoadingPack(null);
        return;
      }

      const res = await fetch("/api/paypal/create-order", {
        method: "POST",
        headers,
        body: JSON.stringify({ packId, inviteCode }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) {
        if (res.status === 401) {
          throw new Error("ログイン状態が切れています。もう一度ログインしてからチャージしてください。");
        }
        throw new Error(data.error ?? "PayPal決済ページを作成できませんでした");
      }

      window.location.href = data.url;
    } catch (error) {
      setTopupStatus(error instanceof Error ? error.message : "PayPal決済ページを作成できませんでした");
      setTopupLoadingPack(null);
    }
  }, [getAuthToken, trialInviteCode]);

  const loadAvatars = useCallback(async () => {
    setAvatarListLoading(true);
    try {
      const token = await getAuthToken();
      if (!token) {
        setAvatars([]);
        setAvatarStatus("ログインが必要です。");
        return;
      }

      const res = await fetch("/api/avatar", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) {
        throw new Error(data.error ?? "キャスト一覧を取得できませんでした");
      }

      setAvatars(data.avatars ?? []);
    } catch (error) {
      setAvatars([]);
      setAvatarStatus(error instanceof Error ? error.message : "キャスト一覧を取得できませんでした");
    } finally {
      setAvatarListLoading(false);
    }
  }, [getAuthToken]);

  const handleAvatarFiles = useCallback((files: FileList | null) => {
    const all = Array.from(files ?? []).filter(file => file.type.startsWith("image/"));
    const selected = all.slice(0, MAX_CAST_PHOTOS);
    setAvatarFiles(selected);
    setAvatarPreviews(current => {
      current.forEach(url => URL.revokeObjectURL(url));
      return selected.map(file => URL.createObjectURL(file));
    });
    setAvatarStatus(all.length > MAX_CAST_PHOTOS ? `写真は1人のキャストにつき${MAX_CAST_PHOTOS}枚までです。最初の${MAX_CAST_PHOTOS}枚だけ選びました。` : "");
  }, []);

  const submitAvatar = useCallback(async () => {
    if (!avatarName.trim() || avatarFiles.length === 0) return;
    if (avatars.length >= MAX_AVATARS) {
      setAvatarStatus(`登録済みキャストは${MAX_AVATARS}人までです。`);
      return;
    }

    setAvatarLoading(true);
    setAvatarStatus("キャストを登録中...");
    try {
      const token = await getAuthToken();
      if (!token) {
        throw new Error("ログインが必要です。");
      }

      const formData = new FormData();
      formData.append("castName", avatarName.trim());
      avatarFiles.forEach(file => formData.append("photos", file));

      const res = await fetch("/api/avatar", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) {
        throw new Error(data.error ?? "キャスト登録に失敗しました");
      }

      setAvatarName("");
      setAvatarFiles([]);
      setAvatarPreviews(current => {
        current.forEach(url => URL.revokeObjectURL(url));
        return [];
      });
      setAvatarStatus("キャストを登録しました。");
      await loadAvatars();
    } catch (error) {
      setAvatarStatus(error instanceof Error ? error.message : "キャスト登録に失敗しました");
    } finally {
      setAvatarLoading(false);
    }
  }, [avatarFiles, avatarName, avatars.length, getAuthToken, loadAvatars]);

  const resetAvatarForm = useCallback(() => {
    setAvatarName("");
    setAvatarFiles([]);
    setAvatarStatus("");
    setAvatarPreviews(current => {
      current.forEach(url => URL.revokeObjectURL(url));
      return [];
    });
  }, []);

  const setCastPhotoMessage = useCallback((avatarId: string, message: string) => {
    setCastPhotoMessages(current => ({ ...current, [avatarId]: message }));
  }, []);

  const applyAvatarPhotos = useCallback((avatarId: string, face: string | null, photos: string[]) => {
    setAvatars(current => current.map(a => (a.id === avatarId ? { ...a, face_image_url: face, photo_urls: photos } : a)));
  }, []);

  // 登録済みキャストに写真を追加する（無料）
  const addCastPhotos = useCallback(
    async (avatar: RegisteredAvatar, files: FileList | null) => {
      const picked = Array.from(files ?? []).filter(file => file.type.startsWith("image/"));
      if (picked.length === 0) return;
      const existing = castPhotosOf(avatar);
      const room = MAX_CAST_PHOTOS - existing.length;
      if (room <= 0) {
        setCastPhotoMessage(avatar.id, `このキャストの写真はすでに${MAX_CAST_PHOTOS}枚登録されています。`);
        return;
      }
      if (picked.length > room) {
        setCastPhotoMessage(avatar.id, `写真は1人のキャストにつき${MAX_CAST_PHOTOS}枚までです（あと${room}枚追加できます）。`);
        return;
      }
      setCastPhotoBusyId(avatar.id);
      setCastPhotoMessage(avatar.id, "写真を追加中...");
      try {
        const token = await getAuthToken();
        if (!token) throw new Error("ログインが必要です。");
        let added = 0;
        let failed = 0;
        let lastError = "";
        // 本文サイズ制限（Vercel は約4.5MB）を避けるため、1枚ずつ圧縮して送る
        for (const file of picked) {
          try {
            const prepared = await prepareImageForUpload(file);
            const formData = new FormData();
            formData.append("avatarId", avatar.id);
            formData.append("photos", prepared.file);
            const res = await fetch("/api/avatar/photos", {
              method: "POST",
              headers: { Authorization: `Bearer ${token}` },
              body: formData,
            });
            const data = await parseJsonResponse(res);
            if (!res.ok || data.error) throw new Error(data.error ?? "写真の追加に失敗しました");
            added += Number(data.added ?? 1);
            failed += Number(data.failed ?? 0);
            if (data.avatar) applyAvatarPhotos(avatar.id, data.avatar.face_image_url ?? null, data.avatar.photo_urls ?? []);
          } catch (error) {
            failed += 1;
            lastError = error instanceof Error ? error.message : "写真の追加に失敗しました";
          }
        }
        if (added > 0 && failed === 0) {
          setCastPhotoMessage(avatar.id, `${added}枚追加しました。`);
        } else if (added > 0) {
          setCastPhotoMessage(avatar.id, `${added}枚追加しました（${failed}枚は失敗）。${lastError}`);
        } else {
          setCastPhotoMessage(avatar.id, lastError || "写真の追加に失敗しました");
        }
      } finally {
        setCastPhotoBusyId(null);
      }
    },
    [applyAvatarPhotos, getAuthToken, setCastPhotoMessage]
  );

  // 登録済みキャストの写真を1枚削除する
  const deleteCastPhoto = useCallback(
    async (avatar: RegisteredAvatar, url: string) => {
      if (castPhotoBusyId) return;
      if (!window.confirm(`「${avatar.name}」のこの写真を削除しますか？`)) return;
      setCastPhotoBusyId(avatar.id);
      setCastPhotoMessage(avatar.id, "写真を削除中...");
      try {
        const token = await getAuthToken();
        if (!token) throw new Error("ログインが必要です。");
        const res = await fetch("/api/avatar/photos", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ avatarId: avatar.id, url }),
        });
        const data = await parseJsonResponse(res);
        if (!res.ok || data.error) throw new Error(data.error ?? "写真の削除に失敗しました");
        if (data.avatar) applyAvatarPhotos(avatar.id, data.avatar.face_image_url ?? null, data.avatar.photo_urls ?? []);
        setCastPhotoMessage(avatar.id, "写真を削除しました。");
      } catch (error) {
        setCastPhotoMessage(avatar.id, error instanceof Error ? error.message : "写真の削除に失敗しました");
      } finally {
        setCastPhotoBusyId(null);
      }
    },
    [applyAvatarPhotos, castPhotoBusyId, getAuthToken, setCastPhotoMessage]
  );

  const handleVideoUpload = useCallback((file: File) => {
    setVideoFile(file);
    setVideoSrc(URL.createObjectURL(file));
    setVideoResult(null);
    setVideoStatus("");
  }, []);

  // 「同じ設定で再生成」: 履歴の設定を動画タブに戻す（生成は始めない）。参照ファイルは生成後に削除されるので戻せない。
  const regenerateVideoWithSettings = useCallback((p: VideoHistoryParams) => {
    const model: VideoModel = p.model ?? "siray_wan30";
    setVideoModel(model);
    if (typeof p.prompt === "string") setVideoPrompt(p.prompt);
    if (typeof p.duration === "number" && p.duration > 0) {
      let d = Math.round(p.duration);
      if (model === "siray_wan30") d = Math.min(WAN_MAX_DURATION, Math.max(WAN_MIN_DURATION, d));
      else if (![5, 10, 15].includes(d)) d = 5;
      if (model === "grok" && d === 15) d = 10;
      setVideoDuration(d);
    }
    if (typeof p.resolution === "string") {
      const allowed = model === "siray_wan30" ? ["480p", "720p", "1080p"] : ["480p", "720p"];
      if (allowed.includes(p.resolution)) setVideoResolution(p.resolution);
    }
    if (model === "siray_wan30") {
      if (typeof p.audio_enable === "boolean") setVideoAudioEnabled(p.audio_enable);
      if (typeof p.prompt_expansion_enable === "boolean") setVideoPromptExpansion(p.prompt_expansion_enable);
      if (typeof p.seed === "number") {
        setVideoSeedFixed(true);
        setVideoSeedText(String(p.seed));
      } else {
        setVideoSeedFixed(false);
      }
    } else {
      setVideoSeedFixed(false);
    }
    if (model !== "grok_v15") setVideoStitchMode(false);
    // スタートフレーム／エンドの設定も戻す（画像そのものは生成後に削除されるので選び直し）
    const wasStart = model === "siray_wan30" && p.image_mode === "start";
    setVideoImageMode(wasStart ? "start" : "reference");
    setVideoEndImage(null);
    setVideoFrameMessage("");
    const usedRefs = (p.ref_image_count ?? 0) > 1 || (p.ref_video_count ?? 0) > 0 || (p.ref_audio_count ?? 0) > 0;
    const usedAudio = (p.ref_audio_count ?? 0) > 0;
    setTab("video");
    setVideoStatus(
      "設定を読み込みました。内容を確認して「動画を生成する」を押してください。" +
      (wasStart
        ? " スタートフレームの画像" + (p.has_end_frame ? "とエンド画像" : "") + "は選び直してね。"
        : model === "siray_wan30" && usedRefs ? " 参照画像・動画" + (usedAudio ? "・音声" : "") + "は再アップロードしてね。" : " 元画像は選び直してね。")
    );
  }, []);

  // 追加の参照画像 i 番目を 1 枚目（メイン）と入れ替える
  const promoteVideoExtraImage = useCallback((index: number) => {
    const picked = videoExtraImages[index];
    if (!picked) return;
    const next = videoExtraImages.filter((_, k) => k !== index);
    if (videoFile) next.splice(index, 0, videoFile);
    setVideoExtraImages(next);
    handleVideoUpload(picked);
  }, [videoExtraImages, videoFile, handleVideoUpload]);

  const useAvatarForMosaic = useCallback(
    async (avatar: RegisteredAvatar) => {
      if (!avatar.face_image_url) {
        setMosaicStage("このキャストには使用できる画像がありません。");
        return;
      }

      setMosaicStage(`${avatar.name} の画像を読み込み中...`);
      try {
        const file = await imageUrlToFile(avatar.face_image_url, avatar.name);
        await handleMosaicUpload(file);
      } catch (error) {
        setMosaicStage(error instanceof Error ? error.message : "キャスト画像を読み込めませんでした。");
      }
    },
    [handleMosaicUpload]
  );

  const useAvatarForVideo = useCallback(
    async (avatar: RegisteredAvatar) => {
      if (!avatar.face_image_url) {
        setVideoStatus("このキャストには使用できる画像がありません。");
        return;
      }

      setVideoStatus(`${avatar.name} の画像を読み込み中...`);
      try {
        const file = await imageUrlToFile(avatar.face_image_url, avatar.name);
        handleVideoUpload(file);
        setVideoStatus(`${avatar.name} を元画像に設定しました。`);
      } catch (error) {
        setVideoStatus(error instanceof Error ? error.message : "キャスト画像を読み込めませんでした。");
      }
    },
    [handleVideoUpload]
  );

  const handleBgUpload = useCallback((file: File) => {
    setBgFile(file);
    setBgSrc(URL.createObjectURL(file));
    setBgResult(null);
    setBgStatus("");
    setBgCompositeOpen(false);
    setBgBackgroundFile(null);
    setBgBackgroundSrc(null);
  }, []);

  const handleBgBackgroundUpload = useCallback((file: File) => {
    setBgBackgroundFile(file);
    setBgBackgroundSrc(URL.createObjectURL(file));
  }, []);

  const runBgRequest = useCallback(
    async (prompt: string, file2: File | null, label: string) => {
      if (!bgFile) return;

      setBgLoading(true);
      setBgStatus(label);
      const watch = await beginHistoryWatch();

      try {
        const formData = new FormData();
        formData.append("file", bgFile);
        formData.append("prompt", prompt);
        formData.append("resolution", "1k");
        if (bgModel === "qwen") formData.append("provider", "qwen");
        if (file2) formData.append("file2", file2);

        const token = await getAuthToken();
        const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
        const res = await fetch("/api/edit", { method: "POST", headers, body: formData });
        const data = await parseJsonResponse(res);
        if (!res.ok || data.error) throw new Error(data.error ?? "背景生成に失敗しました");

        setBgResult(data.url);
        if (data.credits != null) setCredits(data.credits);
        void loadHistory();
        setBgStatus("生成が完了しました。");
      } catch (error) {
        let recovered = false;
        if (isNetworkError(error)) {
          setBgStatus(RECOVERY_CHECKING_MESSAGE);
          const found = await waitForRecoveredHistory({
            getToken: getAuthToken,
            startedAt: watch.startedAt,
            knownIds: watch.knownIds,
            mediaType: "image",
            promptEquals: "画像編集: " + prompt,
            expectedCount: 1,
            timeoutMs: 5 * 60 * 1000,
          });
          if (found[0]) {
            setBgResult(found[0].generated_image_url);
            setBgStatus("通信が途切れましたが、生成結果を履歴から取得しました。");
            void loadHistory();
            void loadCredits();
            scrollIntoViewById("bg-result-anchor");
            recovered = true;
          }
        }
        if (!recovered) {
          setBgStatus(isNetworkError(error) ? RECOVERY_MISSING_MESSAGE : error instanceof Error ? error.message : "背景生成に失敗しました");
        }
      } finally {
        setBgLoading(false);
      }
    },
    [beginHistoryWatch, bgFile, bgModel, getAuthToken, loadCredits, loadHistory]
  );

  const runBgPreset = useCallback(
    (preset: BackgroundPreset) => {
      void runBgRequest(BACKGROUND_PROMPTS[preset], null, `${BACKGROUND_PRESET_LABELS[preset]}へ背景変更中...`);
    },
    [runBgRequest]
  );

  const runBgComposite = useCallback(() => {
    if (!bgBackgroundFile) return;
    void runBgRequest(BACKGROUND_COMPOSITE_PROMPT, bgBackgroundFile, "背景を合成中...");
  }, [runBgRequest, bgBackgroundFile]);

  const resetBg = useCallback(() => {
    setBgFile(null);
    setBgSrc(null);
    setBgBackgroundFile(null);
    setBgBackgroundSrc(null);
    setBgCompositeOpen(false);
    setBgResult(null);
    setBgStatus("");
  }, []);

  const useBgResultForFurtherEdit = useCallback(async () => {
    if (!bgResult) return;
    try {
      const resp = await fetch(bgResult);
      const blob = await resp.blob();
      const file = new File([blob], "background-result.jpg", { type: blob.type || "image/jpeg" });
      handleBgUpload(file);
      setBgStatus("生成結果を読み込みました。別の背景で再生成できます。");
    } catch {
      setBgStatus("画像の読み込みに失敗しました");
    }
  }, [bgResult, handleBgUpload]);

  const handleEditUpload = useCallback((file: File) => {
    setEditFile(file);
    setEditSrc(URL.createObjectURL(file));
    setEditResult(null);
    setEditResults([]);
    setEditLightbox(null);
    setEditStatus("");
  }, []);

  const addEditRefFiles = useCallback((incoming: File[]) => {
    const images = incoming.filter(file => !file.type || file.type.startsWith("image/"));
    if (images.length === 0) return;
    const room = MAX_EDIT_REF_PHOTOS - editRefFiles.length;
    if (room <= 0) {
      setEditStatus("リファレンス写真は最大" + MAX_EDIT_REF_PHOTOS + "枚までです。");
      return;
    }
    const accepted = images.slice(0, room);
    const previews = accepted.map(file => URL.createObjectURL(file));
    setEditRefFiles(prev => [...prev, ...accepted].slice(0, MAX_EDIT_REF_PHOTOS));
    setEditRefPreviews(prev => [...prev, ...previews].slice(0, MAX_EDIT_REF_PHOTOS));
    if (images.length > room) {
      setEditStatus("リファレンス写真は最大" + MAX_EDIT_REF_PHOTOS + "枚までです。" + room + "枚だけ追加しました。");
    }
  }, [editRefFiles.length]);

  const removeEditRefFile = useCallback((index: number) => {
    setEditRefPreviews(prev => {
      const url = prev[index];
      if (url) URL.revokeObjectURL(url);
      return prev.filter((_, i) => i !== index);
    });
    setEditRefFiles(prev => prev.filter((_, i) => i !== index));
  }, []);

  const clearEditRefFiles = useCallback(() => {
    setEditRefPreviews(prev => {
      prev.forEach(url => URL.revokeObjectURL(url));
      return [];
    });
    setEditRefFiles([]);
  }, []);

  // 選択シートの「端末から選択」：対象の hidden input を同じタップ操作の中で開く
  const openDevicePickerFor = useCallback((target: CastPickerTarget) => {
    const id =
      target === "edit" ? "edit-source-file" :
      target === "edit-ref" ? "edit-ref-file" :
      target === "video" ? "video-source-file" :
      target === "video-end" ? "video-end-file" :
      target === "faceswap-face" ? "faceswap-face-file" :
      target === "faceswap-body" ? "faceswap-body-file" :
      target === "video-ref-video" ? "video-ref-video-file" :
      target === "generate" ? "generate-source-file" :
      target === "generate-bg" ? "generate-bg-file" :
      target === "analyze" ? "analyze-source-file" :
      target === "mosaic" ? "mosaic-source-file" :
      target === "avatar" ? "avatar-source-file" :
      target === "avatar-add" ? "avatar-add-file-" + (avatarAddTargetId ?? "") :
      target === "step-source" ? "step-source-file" :
      target === "step-bg" ? "step-bg-file" :
      "video-ref-image-file";
    const input = document.getElementById(id) as HTMLInputElement | null;
    setCastPicker(null);
    input?.click();
  }, [avatarAddTargetId]);

  // 選択シートの「端末から選ぶ」で選ばれたファイルを、各メニューの端末アップロードと同じ処理に渡す
  const applyDevicePickerFiles = useCallback(
    async (target: CastPickerTarget, files: File[]) => {
      if (files.length === 0) return;
      setCastPicker(null);
      const first = files[0];
      const toFileList = (list: File[]) => {
        const dt = new DataTransfer();
        list.forEach(f => dt.items.add(f));
        return dt.files;
      };
      if (target === "edit") {
        handleEditUpload(first);
      } else if (target === "edit-ref") {
        addEditRefFiles(files);
      } else if (target === "video") {
        handleVideoUpload(first);
      } else if (target === "video-end") {
        const err = validateRefFile("image", first);
        if (err) {
          setVideoFrameMessage(err);
        } else {
          setVideoFrameMessage("");
          setVideoEndImage(first);
        }
      } else if (target === "faceswap-face") {
        setFaceFile(first);
        setFaceSrc(URL.createObjectURL(first));
        setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null);
        setFaceswapStatus("");
      } else if (target === "faceswap-body") {
        setTargetFile(first);
        setTargetSrc(URL.createObjectURL(first));
        setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null);
        setFaceswapStatus("");
      } else if (target === "generate") {
        handleBgUpload(first);
      } else if (target === "generate-bg") {
        handleBgBackgroundUpload(first);
      } else if (target === "analyze") {
        setAnalyzeFile(first);
        setAnalyzeSrc(URL.createObjectURL(first));
        setAnalyzePrompt("");
        setAnalyzePromptJa("");
        setAnalyzeI2iPrompt("");
        setAnalyzeI2iPromptJa("");
        setAnalyzeDone(false);
        setAnalyzeResult(null);
        setAnalyzeStatus("");
      } else if (target === "mosaic") {
        void handleMosaicUpload(first);
      } else if (target === "avatar") {
        handleAvatarFiles(toFileList(files));
      } else if (target === "avatar-add") {
        const avatar = avatars.find(a => a.id === avatarAddTargetId);
        if (avatar) await addCastPhotos(avatar, toFileList(files));
      } else if (target === "step-source" || target === "step-bg") {
        setStepPicked({ slot: target === "step-bg" ? "background" : "source", file: first, nonce: Date.now() });
      } else if (target === "video-ref-video") {
        setVideoPickedRefVideos({ files, nonce: Date.now() });
      } else if (target === "video-ref") {
        const maxExtra = MAX_REF_IMAGES - 1;
        const errors: string[] = [];
        const accepted: File[] = [];
        for (const f of files) {
          const err = validateRefFile("image", f);
          if (err) errors.push(err);
          else accepted.push(f);
        }
        const room = maxExtra - videoExtraImages.length;
        if (accepted.length > room) {
          errors.push("参照画像は元画像を含めて最大" + MAX_REF_IMAGES + "枚です。" + Math.max(0, room) + "枚だけ追加しました。");
        }
        if (accepted.length > 0 && room > 0) setVideoExtraImages([...videoExtraImages, ...accepted.slice(0, room)]);
        setVideoRefMessage(errors.join("\n"));
      }
    },
    [addCastPhotos, addEditRefFiles, avatarAddTargetId, avatars, handleAvatarFiles, handleBgBackgroundUpload, handleBgUpload, handleEditUpload, handleMosaicUpload, handleVideoUpload, videoExtraImages]
  );

  // 選択シートで登録キャストの写真を選んだとき：File に変換して、端末から選んだときと同じ処理に渡す
  const applyCastPickerPhotos = useCallback(
    async (items: { url: string; castName: string }[]) => {
      if (!castPicker || items.length === 0) return;
      const target = castPicker.target;
      setCastPickerBusy(true);
      try {
        const token = await getAuthToken();
        const files: File[] = [];
        for (const item of items) {
          files.push(await imageUrlToFile(item.url, item.castName, token));
        }
        const fromFavorite = items.every(item => item.castName === "★ お気に入り");
        const label = fromFavorite
          ? (items.length === 1 ? "★ お気に入り" : "★ お気に入り" + items.length + "件")
          : (items.length === 1 ? items[0].castName + " の写真" : "登録キャストの写真" + items.length + "枚");
        if (target === "edit") {
          handleEditUpload(files[0]);
          setEditStatus(label + "を元画像に設定しました。");
        } else if (target === "edit-ref") {
          addEditRefFiles(files);
        } else if (target === "video") {
          handleVideoUpload(files[0]);
          setVideoStatus(label + "を元画像に設定しました。");
        } else if (target === "video-end") {
          const err = validateRefFile("image", files[0]);
          if (err) {
            setVideoFrameMessage(err);
          } else {
            setVideoFrameMessage("");
            setVideoEndImage(files[0]);
          }
        } else if (target === "faceswap-face") {
          setFaceFile(files[0]);
          setFaceSrc(URL.createObjectURL(files[0]));
          setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null);
          setFaceswapStatus(label + "を顔画像に設定しました。");
        } else if (target === "faceswap-body") {
          setTargetFile(files[0]);
          setTargetSrc(URL.createObjectURL(files[0]));
          setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null);
          setFaceswapStatus(label + "を体画像に設定しました。");
        } else if (target === "generate") {
          handleBgUpload(files[0]);
          setBgStatus(label + "を元画像に設定しました。");
        } else if (target === "generate-bg") {
          handleBgBackgroundUpload(files[0]);
        } else if (target === "analyze") {
          setAnalyzeFile(files[0]);
          setAnalyzeSrc(URL.createObjectURL(files[0]));
          setAnalyzePrompt("");
          setAnalyzePromptJa("");
          setAnalyzeI2iPrompt("");
          setAnalyzeI2iPromptJa("");
          setAnalyzeDone(false);
          setAnalyzeResult(null);
          setAnalyzeStatus(label + "を解析する画像に設定しました。");
        } else if (target === "mosaic") {
          void handleMosaicUpload(files[0]);
        } else if (target === "avatar") {
          const dt = new DataTransfer();
          files.forEach(f => dt.items.add(f));
          handleAvatarFiles(dt.files);
          setAvatarStatus(label + "を写真に設定しました。");
        } else if (target === "avatar-add") {
          const avatar = avatars.find(a => a.id === avatarAddTargetId);
          if (avatar) {
            const dt = new DataTransfer();
            files.forEach(f => dt.items.add(f));
            await addCastPhotos(avatar, dt.files);
          }
        } else if (target === "step-source" || target === "step-bg") {
          setStepPicked({ slot: target === "step-bg" ? "background" : "source", file: files[0], nonce: Date.now() });
        } else if (target === "video-ref-video") {
          setVideoPickedRefVideos({ files, nonce: Date.now() });
        } else if (target === "video-ref") {
          const maxExtra = MAX_REF_IMAGES - 1;
          const errors: string[] = [];
          const accepted: File[] = [];
          for (const f of files) {
            const err = validateRefFile("image", f);
            if (err) errors.push(err);
            else accepted.push(f);
          }
          const room = maxExtra - videoExtraImages.length;
          if (accepted.length > room) {
            errors.push("参照画像は元画像を含めて最大" + MAX_REF_IMAGES + "枚です。" + Math.max(0, room) + "枚だけ追加しました。");
          }
          if (accepted.length > 0 && room > 0) setVideoExtraImages([...videoExtraImages, ...accepted.slice(0, room)]);
          setVideoRefMessage(errors.join("\n"));
        }
        setCastPicker(null);
      } catch (error) {
        const message = error instanceof Error ? error.message : "キャスト画像を読み込めませんでした。";
        if (target === "edit") setEditStatus(message);
        else if (target === "edit-ref") setEditStatus(message);
        else if (target === "generate" || target === "generate-bg") setBgStatus(message);
        else if (target === "analyze") setAnalyzeStatus(message);
        else if (target === "mosaic") setMosaicStage(message);
        else if (target === "avatar" || target === "avatar-add") setAvatarStatus(message);
        else if (target === "faceswap-face" || target === "faceswap-body") setFaceswapStatus(message);
        else if (target === "video-end") setVideoFrameMessage(message);
        else if (target === "video-ref") setVideoRefMessage(message);
        else setVideoStatus(message);
        setCastPicker(null);
      } finally {
        setCastPickerBusy(false);
      }
    },
    [addEditRefFiles, castPicker, getAuthToken, handleEditUpload, handleVideoUpload, videoExtraImages]
  );

  const submitEdit = useCallback(async () => {
    if (!editFile) return;

    setEditLoading(true);
    const watch = await beginHistoryWatch();

    try {
      const formData = new FormData();
      formData.append("file", editFile);
      formData.append("prompt", editPrompt);
      // 追加リファレンス写真（任意・最大 3 枚）。サーバー側は同じ名前 ref_files で受け取る。
      for (const refFile of editRefFiles.slice(0, MAX_EDIT_REF_PHOTOS)) formData.append("ref_files", refFile);

      setEditStatus(
        editModel === "qwen" ? "Qwen Image Edit 2.0 で編集中..." :
        editModel === "seedream55" ? "Seedream 5.5 Spicy で編集中..." :
        editModel === "seedream" ? "Seedream v5 Pro で編集中..." :
        editModel === "flux" ? "FLUX.1 Kontext で編集中..." :
        "Grok Imagine で編集中..."
      );
      if (editOutputCount > 1) {
        setEditStatus(prev => prev.replace("で編集中...", "で" + editOutputCount + "枚を同時に編集中..."));
      }
      formData.append("model", editModel);
      formData.append("resolution", editResolution);
      formData.append("aspect_ratio", editAspectRatio);
      if (editOutputCount > 1) formData.append("output_count", String(editOutputCount));
      if (editModel === "qwen" || editModel === "seedream55" || editModel === "seedream" || editModel === "flux") formData.append("provider", editModel);
      const res = await fetch("/api/edit", { method: "POST", body: formData });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) throw new Error(data.error ?? "編集に失敗しました");
      const urls: string[] = Array.isArray(data.urls) && data.urls.length > 0 ? data.urls : [data.url];
      if (urls.length > 1) {
        setEditResult(null);
        setEditResults(urls);
      } else {
        setEditResult(urls[0]);
        setEditResults([]);
      }
      lastSavedEditResultRef.current = urls[0];
      if (data.credits != null) setCredits(data.credits);
      void loadHistory();
      const failedCount = Number(data.failed ?? 0);
      if (failedCount > 0) {
        const reason = typeof data.failedMessage === "string" && data.failedMessage ? "（理由: " + data.failedMessage.slice(0, 120) + "）" : "";
        setEditStatus(editOutputCount + "枚中" + failedCount + "枚は失敗しました（クレジットは消費されていません）。" + reason);
      } else {
        setEditStatus("編集が完了しました。");
      }
    } catch (error) {
      let recovered = false;
      if (isNetworkError(error)) {
        // iOS などで応答待ち中に通信が切れた場合。サーバー側は生成を続けて履歴に保存しているので拾い直す
        setEditStatus(RECOVERY_CHECKING_MESSAGE);
        const found = await waitForRecoveredHistory({
          getToken: getAuthToken,
          startedAt: watch.startedAt,
          knownIds: watch.knownIds,
          mediaType: "image",
          promptEquals: "画像編集: " + editPrompt,
          expectedCount: editOutputCount,
          timeoutMs: 5 * 60 * 1000,
        });
        if (found.length > 0) {
          const urls = found.map(item => item.generated_image_url);
          if (urls.length > 1) {
            setEditResult(null);
            setEditResults(urls);
          } else {
            setEditResult(urls[0]);
            setEditResults([]);
          }
          lastSavedEditResultRef.current = urls[0];
          setEditStatus(
            urls.length < editOutputCount
              ? "通信が途切れましたが、生成結果 " + urls.length + "枚を履歴から取得しました（残りは履歴タブで確認してね）。"
              : "通信が途切れましたが、生成結果を履歴から取得しました。"
          );
          void loadHistory();
          void loadCredits();
          if (urls.length === 1) scrollIntoViewById("edit-result-anchor");
          recovered = true;
        }
      }
      if (!recovered) {
        setEditStatus(isNetworkError(error) ? RECOVERY_MISSING_MESSAGE : error instanceof Error ? error.message : "編集に失敗しました");
      }
    } finally {
      setEditLoading(false);
    }
  }, [beginHistoryWatch, editAspectRatio, editFile, editModel, editOutputCount, editPrompt, editRefFiles, editResolution, getAuthToken, loadCredits, loadHistory]);

  const resetEdit = useCallback(() => {
    setEditFile(null);
    setEditSrc(null);
    clearEditRefFiles();
    setEditResult(null);
    setEditResults([]);
    setEditLightbox(null);
    setEditStatus("");
  }, [clearEditRefFiles]);

  const recoverFaceswap = useCallback(async (
    error: unknown,
    watch: { startedAt: number; knownIds: Set<string> | null },
    historyPrompt: string,
    expectedCount: number
  ) => {
    if (!isNetworkError(error)) return false;
    setFaceswapStatus(RECOVERY_CHECKING_MESSAGE);
    const found = await waitForRecoveredHistory({
      getToken: getAuthToken,
      startedAt: watch.startedAt,
      knownIds: watch.knownIds,
      mediaType: "image",
      promptEquals: historyPrompt,
      expectedCount,
      timeoutMs: 5 * 60 * 1000,
    });
    if (!found[0]) return false;
    const urls = found.map(item => item.generated_image_url);
    if (urls.length > 1) {
      setFaceswapResult(null);
      setFaceswapResults(urls);
    } else {
      setFaceswapResult(urls[0]);
      setFaceswapResults([]);
    }
    setFaceswapStatus(
      urls.length < expectedCount
        ? "通信が途切れましたが、生成結果 " + urls.length + "枚を履歴から取得しました（残りは履歴タブで確認してね）。"
        : "通信が途切れましたが、生成結果を履歴から取得しました。"
    );
    void loadHistory();
    void loadCredits();
    if (urls.length === 1) scrollIntoViewById("faceswap-result-anchor");
    return true;
  }, [getAuthToken, loadCredits, loadHistory]);

  const runHeadSwapComposite = useCallback(async () => {
    if (!faceFile || !targetFile) return;
    setFaceswapLoading(true);
    const faceswapModelLabel = FACESWAP_MODELS.find(m => m.id === faceswapAiModel)?.label ?? "AI";
    setFaceswapStatus(faceswapOutputCount > 1
      ? faceswapModelLabel + " で" + faceswapOutputCount + "枚を同時に合成中..."
      : faceswapModelLabel + " で頭部を合成中...");
    setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null);
    const headSwapPrompt = buildHeadSwapPrompt(faceswapCustomPrompt);
    const watch = await beginHistoryWatch();
    try {
      const token = await getAuthToken();
      const formData = new FormData();
      formData.append("file", targetFile);
      formData.append("file2", faceFile);
      formData.append("prompt", headSwapPrompt);
      formData.append("resolution", faceswapAiModel === "venice_qwen_edit" ? "1k" : faceswapResolution);
      formData.append("provider", faceswapAiModel);
      formData.append("mode", "headswap");
      if (faceswapOutputCount > 1) formData.append("output_count", String(faceswapOutputCount));
      const headers: Record<string, string> = {};
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const res = await fetch("/api/edit", { method: "POST", headers, body: formData });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) throw new Error(data.error ?? "頭部合成に失敗しました");
      const urls: string[] = Array.isArray(data.urls) && data.urls.length > 0 ? data.urls : [data.url];
      if (urls.length > 1) {
        setFaceswapResult(null);
        setFaceswapResults(urls);
      } else {
        setFaceswapResult(urls[0]);
        setFaceswapResults([]);
      }
      const failedCount = Number(data.failed ?? 0);
      if (failedCount > 0) {
        const reason = typeof data.failedMessage === "string" && data.failedMessage ? "（理由: " + data.failedMessage.slice(0, 120) + "）" : "";
        setFaceswapStatus(faceswapOutputCount + "枚中" + urls.length + "枚生成できました（成功した" + urls.length + "枚分のみクレジット消費）。" + reason);
      } else {
        setFaceswapStatus("完成！");
      }
      if (data.credits != null) setCredits(data.credits);
      void loadHistory();
    } catch (error) {
      const recovered = await recoverFaceswap(error, watch, "画像編集: " + headSwapPrompt, faceswapOutputCount);
      if (!recovered) {
        setFaceswapStatus(isNetworkError(error) ? RECOVERY_MISSING_MESSAGE : error instanceof Error ? error.message : "エラーが発生しました");
      }
    } finally {
      setFaceswapLoading(false);
    }
  }, [beginHistoryWatch, faceFile, targetFile, faceswapAiModel, faceswapResolution, faceswapCustomPrompt, faceswapOutputCount, getAuthToken, loadHistory, recoverFaceswap]);

  const resetFaceswap = useCallback(() => {
    setFaceFile(null);
    setFaceSrc(null);
    setTargetFile(null);
    setTargetSrc(null);
    setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null);
    setFaceswapStatus("");
  }, []);

  const submitAnalyze = useCallback(async () => {
    if (!analyzeFile) return;
    setAnalyzeLoading(true);
    setAnalyzeStatus("画像を解析中...");
    setAnalyzePrompt("");
    setAnalyzePromptJa("");
    setAnalyzeI2iPrompt("");
    setAnalyzeI2iPromptJa("");
    setAnalyzeDone(false);
    setAnalyzeResult(null);
    try {
      const token = await getAuthToken();
      const formData = new FormData();
      formData.append("image_file", analyzeFile);
      formData.append("model", analyzeModelId);
      formData.append("mode", analyzeMode);
      const headers: Record<string, string> = {};
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const res = await fetch("/api/analyze-image", { method: "POST", headers, body: formData });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) throw new Error(data.error ?? "解析に失敗しました");
      setAnalyzePrompt(data.prompt);
      setAnalyzePromptJa(data.promptJa ?? "");
      setAnalyzeI2iPrompt(typeof data.i2iPrompt === "string" ? data.i2iPrompt : "");
      setAnalyzeI2iPromptJa(typeof data.i2iPromptJa === "string" ? data.i2iPromptJa : "");
      setAnalyzeDone(true);
      if (typeof data.remainingCredits === "number") {
        setCredits(data.remainingCredits);
      } else if (Number(data.creditsUsed ?? 0) > 0) {
        void loadCredits();
      }
      const used = Number(data.creditsUsed ?? 0);
      setAnalyzeStatus(
        used > 0
          ? `プロンプト生成完了！（${used}クレジット消費）内容を確認・編集して「画像生成」を押してください。`
          : "プロンプト生成完了！内容を確認・編集して「画像生成」を押してください。"
      );
      // 解析結果は生成履歴にも保存されるので、履歴を最新にしておく。
      void loadHistory();
    } catch (error) {
      setAnalyzeStatus(error instanceof Error ? error.message : "エラーが発生しました");
    } finally {
      setAnalyzeLoading(false);
    }
  }, [analyzeFile, analyzeModelId, analyzeMode, getAuthToken, loadCredits, loadHistory]);

  const submitTextToImage = useCallback(async () => {
    const effectivePrompt = analyzePromptJa.trim() || analyzePrompt.trim();
    if (!effectivePrompt || !analyzeFile) return;
    setAnalyzeGenLoading(true);
    setAnalyzeStatus("画像を編集中...");
    setAnalyzeResult(null);
    const watch = await beginHistoryWatch();
    try {
      const token = await getAuthToken();
      const formData = new FormData();
      formData.append("file", analyzeFile);
      formData.append("prompt", effectivePrompt);
      const headers: Record<string, string> = {};
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const res = await fetch("/api/edit", { method: "POST", headers, body: formData });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) throw new Error(data.error ?? "画像編集に失敗しました");
      setAnalyzeResult(data.url);
      setAnalyzeStatus("完成！");
      if (data.credits != null) setCredits(data.credits);
      void loadHistory();
    } catch (error) {
      let recovered = false;
      if (isNetworkError(error)) {
        setAnalyzeStatus(RECOVERY_CHECKING_MESSAGE);
        const found = await waitForRecoveredHistory({
          getToken: getAuthToken,
          startedAt: watch.startedAt,
          knownIds: watch.knownIds,
          mediaType: "image",
          promptEquals: "画像編集: " + effectivePrompt,
          expectedCount: 1,
          timeoutMs: 5 * 60 * 1000,
        });
        if (found[0]) {
          setAnalyzeResult(found[0].generated_image_url);
          setAnalyzeStatus("通信が途切れましたが、生成結果を履歴から取得しました。");
          void loadHistory();
          void loadCredits();
          scrollIntoViewById("analyze-result-anchor");
          recovered = true;
        }
      }
      if (!recovered) {
        setAnalyzeStatus(isNetworkError(error) ? RECOVERY_MISSING_MESSAGE : error instanceof Error ? error.message : "エラーが発生しました");
      }
    } finally {
      setAnalyzeGenLoading(false);
    }
  }, [analyzePromptJa, analyzePrompt, analyzeFile, beginHistoryWatch, getAuthToken, loadCredits, loadHistory]);

  const sendI2iPromptToEdit = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setEditPrompt(trimmed);
    setEditStatus("画像解析の i2i 向けプロンプトを読み込みました。登録キャストの写真を選んで編集してください。");
    setTab("edit");
  }, []);

  const useResultForFurtherEdit = useCallback(async () => {
    if (!analyzeResult) return;
    try {
      const resp = await fetch(analyzeResult);
      const blob = await resp.blob();
      const file = new File([blob], "edited-result.jpg", { type: blob.type || "image/jpeg" });
      setAnalyzeFile(file);
      setAnalyzeSrc(analyzeResult);
      setAnalyzeResult(null);
      setAnalyzeStatus("編集結果を読み込みました。プロンプトを変更して再編集できます。");
    } catch {
      setAnalyzeStatus("画像の読み込みに失敗しました");
    }
  }, [analyzeResult]);

  const sendResultToVideo = useCallback(async () => {
    if (!analyzeResult) return;
    try {
      const resp = await fetch(analyzeResult);
      const blob = await resp.blob();
      const file = new File([blob], "edited-result.jpg", { type: blob.type || "image/jpeg" });
      handleVideoUpload(file);
      setTab("video");
    } catch {
      setAnalyzeStatus("画像の読み込みに失敗しました");
    }
  }, [analyzeResult, handleVideoUpload]);

  const useEditResultForFurtherEdit = useCallback(async (url?: string | null) => {
    const target = url ?? editResult;
    if (!target) return;
    try {
      const resp = await fetch(target);
      const blob = await resp.blob();
      const file = new File([blob], "edit-result.jpg", { type: blob.type || "image/jpeg" });
      handleEditUpload(file);
      setEditStatus("編集結果を読み込みました。プロンプトを変えて再編集できます。");
    } catch {
      setEditStatus("画像の読み込みに失敗しました");
    }
  }, [editResult, handleEditUpload]);

  // 複数枚の結果を先に File として取得しておく（共有シートはタップ直後でないと開けないため）
  useEffect(() => {
    if (editResults.length < 2) return;
    let cancelled = false;
    const cache = editResultFilesRef.current;
    editResults.forEach((url, index) => {
      if (cache.has(url)) return;
      const stamp = localFileStamp();
      void fetchImageAsFile(url, "lumiveil-edit-" + stamp + "-" + (index + 1) + ".jpg")
        .then(file => { if (!cancelled) cache.set(url, file); })
        .catch(() => { /* 保存時に再取得する */ });
    });
    return () => { cancelled = true; };
  }, [editResults]);

  // 複数枚の結果が出たら、スマホでも結果が見える位置までスクロールする
  useEffect(() => {
    if (editResults.length < 2) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById("edit-results-anchor")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [editResults]);

  useEffect(() => {
    if (!editLightbox) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setEditLightbox(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editLightbox]);

  const saveAllEditResults = useCallback(async () => {
    if (editResults.length === 0 || editSavingAll) return;
    setEditSavingAll(true);
    try {
      const stamp = localFileStamp();
      const files: File[] = [];
      for (let i = 0; i < editResults.length; i++) {
        const url = editResults[i];
        const cached = editResultFilesRef.current.get(url);
        files.push(cached ?? await fetchImageAsFile(url, "lumiveil-edit-" + stamp + "-" + (i + 1) + ".jpg"));
      }
      const result = await saveFilesAll(files);
      if (result === "shared") setEditStatus("共有シートから「" + files.length + "枚の画像を保存」を選ぶと、写真にまとめて保存できます。");
      else if (result === "folder") setEditStatus(files.length + "枚を選んだフォルダに保存しました。");
      else if (result === "downloaded") setEditStatus(files.length + "枚のダウンロードを開始しました。");
    } catch (error) {
      setEditStatus(error instanceof Error ? "保存に失敗しました: " + error.message : "保存に失敗しました");
    } finally {
      setEditSavingAll(false);
    }
  }, [editResults, editSavingAll]);

  // 顔ハメの複数枚の結果を先に File として取得しておく（共有シートはタップ直後でないと開けないため）
  useEffect(() => {
    if (faceswapResults.length < 2) return;
    let cancelled = false;
    const cache = faceswapResultFilesRef.current;
    faceswapResults.forEach((url, index) => {
      if (cache.has(url)) return;
      const stamp = localFileStamp();
      void fetchImageAsFile(url, "lumiveil-faceswap-" + stamp + "-" + (index + 1) + ".jpg")
        .then(file => { if (!cancelled) cache.set(url, file); })
        .catch(() => { /* 保存時に再取得する */ });
    });
    return () => { cancelled = true; };
  }, [faceswapResults]);

  // 顔ハメの複数枚の結果が出たら、スマホでも結果が見える位置までスクロールする
  useEffect(() => {
    if (faceswapResults.length < 2) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById("faceswap-results-anchor")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [faceswapResults]);

  useEffect(() => {
    if (!faceswapLightbox) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setFaceswapLightbox(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [faceswapLightbox]);

  const saveAllFaceswapResults = useCallback(async () => {
    if (faceswapResults.length === 0 || faceswapSavingAll) return;
    setFaceswapSavingAll(true);
    try {
      const stamp = localFileStamp();
      const files: File[] = [];
      for (let i = 0; i < faceswapResults.length; i++) {
        const url = faceswapResults[i];
        const cached = faceswapResultFilesRef.current.get(url);
        files.push(cached ?? await fetchImageAsFile(url, "lumiveil-faceswap-" + stamp + "-" + (i + 1) + ".jpg"));
      }
      const result = await saveFilesAll(files);
      if (result === "shared") setFaceswapStatus("共有シートから「" + files.length + "枚の画像を保存」を選ぶと、写真にまとめて保存できます。");
      else if (result === "folder") setFaceswapStatus(files.length + "枚を選んだフォルダに保存しました。");
      else if (result === "downloaded") setFaceswapStatus(files.length + "枚のダウンロードを開始しました。");
    } catch (error) {
      setFaceswapStatus(error instanceof Error ? "保存に失敗しました: " + error.message : "保存に失敗しました");
    } finally {
      setFaceswapSavingAll(false);
    }
  }, [faceswapResults, faceswapSavingAll]);

  // 顔ハメの結果画像をキャスト登録タブへ送る（1 枚表示・複数枚表示のどちらからも使う）
  const sendFaceswapResultToAvatar = useCallback(async (url: string) => {
    if (toAvatarLoading) return;
    setToAvatarLoading(true);
    try {
      const filename = url.split("/").pop() ?? "faceswap.jpg";
      const file = await imageUrlToFile(url, filename);
      setAvatarFiles([file]);
      setAvatarPreviews([URL.createObjectURL(file)]);
      setAvatarName("");
      setTab("avatar");
    } catch { /* ignore */ } finally {
      setToAvatarLoading(false);
    }
  }, [toAvatarLoading]);

  const submitVideo = useCallback(async () => {
    if (!videoFile) return;
    if (videoModel === "siray_wan30" && videoSeedFixed) {
      const n = Number(videoSeedText.trim());
      if (videoSeedText.trim() === "" || !Number.isInteger(n) || n < 0 || n > 2147483647) {
        setVideoStatus("シードは 0〜2147483647 の整数で入力してください。");
        return;
      }
    }
    // Wan 3.0: 参照動画を入れたときは、参照動画の合計 + 出力秒数が 30 秒まで。勝手に尺は変えず、理由を表示して止める。
    if (videoModel === "siray_wan30" && videoImageMode !== "start" && videoRefVideos.length > 0) {
      const inSec = videoRefVideos.reduce((sum, v) => sum + v.duration, 0);
      if (inSec + videoDuration > WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC + REF_DURATION_TOLERANCE_SEC) {
        setVideoStatus(
          "参照動画を入れるときは、参照動画の合計と出力の長さを合わせて " + WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC +
          "秒までです（参照動画 " + inSec.toFixed(1) + "秒 + 出力 " + videoDuration + "秒）。出力の長さを " +
          Math.max(WAN_MIN_DURATION, Math.floor(WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC - inSec)) + "秒以下にするか、参照動画を短くしてね。"
        );
        return;
      }
    }
    setVideoLoading(true);
    setVideoStitchPart1(null);
    setVideoStitchPart2(null);
    setVideoStitchStatus("");
    videoPollErrorCountRef.current = 0;
    videoPollErrorCountRef2.current = 0;
    const watch = await beginHistoryWatch();

    const asyncVariant = ASYNC_VIDEO_VARIANTS[videoModel];
    if (asyncVariant) {
      const { variant, label, endpoint } = asyncVariant;
      setVideoStatus(`${label} で生成中... (最大5分かかる場合があります)`);
      try {
        const token = await getAuthToken();
        // 参照画像（1枚目 = メイン）と参照動画は、本文サイズ制限を避けてブラウザから直接ストレージへアップロードする
        // スタートフレーム（i2v）のときは元画像 1 枚 + 任意のエンド画像だけ。参照画像の追加・参照動画は送らない。
        const startFrame = videoModel === "siray_wan30" && videoImageMode === "start";
        const imageFiles = startFrame ? [videoFile] : [videoFile, ...videoExtraImages].slice(0, MAX_REF_IMAGES);
        const videoItems = startFrame ? [] : videoRefVideos.slice(0, MAX_REF_VIDEOS);
        const audioItems = startFrame ? [] : videoRefAudios.slice(0, MAX_REF_AUDIOS);
        const endFile = startFrame ? videoEndImage : null;
        const totalFiles = imageFiles.length + videoItems.length + audioItems.length + (endFile ? 1 : 0);
        let uploaded = 0;
        const track = async (file: File, kind: "image" | "video" | "audio") => {
          const u = await uploadRefFile(file, kind, token);
          uploaded += 1;
          setVideoStatus("参照ファイルをアップロード中... (" + uploaded + "/" + totalFiles + ")");
          return u;
        };
        setVideoStatus("参照ファイルをアップロード中... (0/" + totalFiles + ")");
        const imageUrls = await Promise.all(imageFiles.map(f => track(f, "image")));
        const videoUrls = await Promise.all(videoItems.map(v => track(v.file, "video")));
        const audioUrls = await Promise.all(audioItems.map(a => track(a.file, "audio")));
        const endImageUrl = endFile ? await track(endFile, "image") : null;
        setVideoStatus(label + " で生成中... (最大5分かかる場合があります)");
        const formData = new FormData();
        formData.append("prompt", videoPrompt);
        formData.append("duration", String(videoDuration));
        formData.append("resolution", videoResolution);
        formData.append("variant", variant);
        formData.append("audioEnable", videoAudioEnabled ? "true" : "false");
        formData.append("promptExpansion", videoPromptExpansion ? "true" : "false");
        if (videoSeedFixed && videoSeedText.trim() !== "") formData.append("seed", videoSeedText.trim());
        formData.append("imageUrls", JSON.stringify(imageUrls));
        formData.append("videoUrls", JSON.stringify(videoUrls));
        formData.append("videoDurations", JSON.stringify(videoItems.map(v => Math.round(v.duration * 100) / 100)));
        formData.append("audioDurations", JSON.stringify(audioItems.map(a => (a.duration === null ? null : Math.round(a.duration * 100) / 100))));
        formData.append("audioUrls", JSON.stringify(audioUrls));
        formData.append("imageMode", startFrame ? "start" : "reference");
        if (endImageUrl) formData.append("endImageUrl", endImageUrl);
        const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
        const res = await fetch(endpoint, { method: "POST", headers, body: formData });
        const data = await parseJsonResponse(res);
        if (!res.ok || data.error) throw new Error(data.error ?? `${label}動画生成に失敗しました`);
        setVideoResult(data.url);
        setVideoResultSeed(typeof data.seed === "number" ? data.seed : null);
        setVideoResultParams(data.video_params && typeof data.video_params === "object" ? data.video_params as VideoHistoryParams : null);
        lastSavedVideoResultRef.current = data.url;
        if (data.credits != null) setCredits(data.credits);
        void loadHistory();
        setVideoStatus("完成！");
      } catch (error) {
        let recovered = false;
        const rawMessage = error instanceof Error ? error.message : "";
        if (isNetworkError(error) && !rawMessage.includes("アップロード")) {
          setVideoStatus(RECOVERY_CHECKING_MESSAGE);
          const found = await waitForRecoveredHistory({
            getToken: getAuthToken,
            startedAt: watch.startedAt,
            knownIds: watch.knownIds,
            mediaType: "video",
            promptEquals: label + "動画: " + videoPrompt,
            expectedCount: 1,
            timeoutMs: 8 * 60 * 1000,
          });
          if (found[0]) {
            setVideoResult(found[0].generated_image_url);
            setVideoResultSeed(typeof found[0].seed === "number" ? found[0].seed : null);
            setVideoResultParams(found[0].video_params && typeof found[0].video_params === "object" ? found[0].video_params as VideoHistoryParams : null);
            lastSavedVideoResultRef.current = found[0].generated_image_url;
            setVideoStatus("通信が途切れましたが、生成結果を履歴から取得しました。");
            void loadHistory();
            void loadCredits();
            scrollIntoViewById("video-result-anchor");
            recovered = true;
          }
        }
        if (!recovered) {
          setVideoStatus(isNetworkError(error)
            ? (rawMessage.includes("アップロード") ? "通信が途切れました。参照ファイルのアップロードに失敗したので、もう一度お試しください。" : RECOVERY_MISSING_MESSAGE)
            : error instanceof Error ? error.message : "エラーが発生しました");
        }
      } finally {
        setVideoLoading(false);
      }
      return;
    }

    setVideoStatus("画像をアップロード中...");
    try {
      const videoToken = await getAuthToken();
      const videoHeaders: Record<string, string> = videoToken ? { Authorization: `Bearer ${videoToken}` } : {};
      const formData = new FormData();
      formData.append("file", videoFile);
      formData.append("model", videoModel);
      formData.append("prompt", videoPrompt);
      formData.append("duration", String(videoDuration));
      formData.append("resolution", videoResolution);
      const res = await fetch("/api/video", { method: "POST", headers: videoHeaders, body: formData });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.error) throw new Error(data.error ?? "提出に失敗しました");
      setVideoRequestId(data.requestId);
      if (videoStitchMode && videoModel === "grok_v15") {
        // 2本目も同時投入
        const formData2 = new FormData();
        formData2.append("file", videoFile);
        formData2.append("model", videoModel);
        formData2.append("prompt", videoPrompt);
        formData2.append("duration", String(videoDuration));
        formData2.append("resolution", videoResolution);
        const res2 = await fetch("/api/video", { method: "POST", headers: videoHeaders, body: formData2 });
        const data2 = await parseJsonResponse(res2);
        if (!res2.ok || data2.error) throw new Error(data2.error ?? "2本目の提出に失敗しました");
        setVideoRequestId2(data2.requestId);
        setVideoStatus("30秒動画を生成中（2本同時生成）...");
      } else {
        setVideoStatus("生成キューに追加しました。しばらくお待ちください...");
      }
    } catch (error) {
      // 投入自体は受理されていて応答だけ届かなかった場合、requestId が分からないので履歴から拾えるか確認する
      // （履歴は状態確認のときに保存されるため、見つからないこともある）
      if (isNetworkError(error)) {
        setVideoStatus(RECOVERY_CHECKING_MESSAGE);
        const expected = videoStitchMode && videoModel === "grok_v15" ? 2 : 1;
        const found = await waitForRecoveredHistory({
          getToken: getAuthToken,
          startedAt: watch.startedAt,
          knownIds: watch.knownIds,
          mediaType: "video",
          expectedCount: expected,
          timeoutMs: 3 * 60 * 1000,
        });
        if (found.length > 0) {
          if (expected === 2 && found.length >= 2) {
            setVideoStitchPart1(found[0].generated_image_url);
            setVideoStitchPart2(found[1].generated_image_url);
            setVideoStitchStatus("both_done");
          } else if (expected === 2) {
            setVideoStitchPart1(found[0].generated_image_url);
            setVideoStitchStatus("part1_done");
            setVideoStatus("通信が途切れました。1本は履歴から取得しました。もう1本は履歴タブで確認してね。");
          } else {
            setVideoResult(found[0].generated_image_url);
            lastSavedVideoResultRef.current = found[0].generated_image_url;
            setVideoStatus("通信が途切れましたが、生成結果を履歴から取得しました。");
          }
          void loadHistory();
          void loadCredits();
          scrollIntoViewById(expected === 2 ? "video-stitch-anchor" : "video-result-anchor");
          setVideoLoading(false);
          return;
        }
        setVideoStatus("通信が途切れました。動画の生成が続いている場合は、少し待ってから履歴タブを確認してね。");
        setVideoLoading(false);
        return;
      }
      setVideoStatus(error instanceof Error ? error.message : "エラーが発生しました");
      setVideoLoading(false);
    }
  }, [beginHistoryWatch, videoDuration, videoFile, videoExtraImages, videoRefVideos, videoRefAudios, videoImageMode, videoEndImage, videoAudioEnabled, videoPromptExpansion, videoSeedFixed, videoSeedText, videoModel, videoPrompt, videoResolution, videoStitchMode, getAuthToken, loadHistory]);

  useEffect(() => {
    const onExpired = () => setSessionExpired(true);
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    // どのタブの API 呼び出しでも 401 を拾えるよう、fetch の応答を確認する（本文は読まないので各処理に影響しない）
    const originalFetch = window.fetch;
    const wrappedFetch: typeof window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      try {
        const input = args[0];
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (response.status === 401 && new URL(url, window.location.href).pathname.startsWith("/api/")) {
          window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
        }
      } catch { /* ignore */ }
      return response;
    };
    window.fetch = wrappedFetch;
    return () => {
      window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
      if (window.fetch === wrappedFetch) window.fetch = originalFetch;
    };
  }, []);

  useEffect(() => {
    if (!videoRequestId) return;
    const pollVideoStatus = async () => {
      try {
        const params = new URLSearchParams({
          requestId: videoRequestId,
          model: videoModel,
          prompt: videoPrompt,
          duration: String(videoDuration),
          resolution: videoResolution,
        });
        const pollToken = await getAuthToken();
        const pollHeaders: Record<string, string> = pollToken ? { Authorization: `Bearer ${pollToken}` } : {};
        const res = await fetch(`/api/video?${params.toString()}`, { headers: pollHeaders });
        const data = await parseJsonResponse(res);
        if (!res.ok || data.error) {
          throw new Error(data.error ?? "動画生成の状態確認に失敗しました");
        }
        videoPollErrorCountRef.current = 0;
        if (data.status === "completed") {
          clearInterval(videoPollRef.current!);
          setVideoRequestId(null);
          if (data.credits != null) setCredits(data.credits);
          if (videoStitchMode && videoModel === "grok_v15") {
            setVideoStitchPart1(data.videoUrl);
            setVideoStitchStatus(prev => prev === "part2_done" ? "both_done" : "part1_done");
            setVideoStatus("1本目完成！2本目を待機中...");
          } else {
            setVideoResult(data.videoUrl);
            lastSavedVideoResultRef.current = data.videoUrl;
            void loadHistory();
            setVideoLoading(false);
            setVideoStatus("完成！");
          }
        } else if (data.status === "failed") {
          clearInterval(videoPollRef.current!);
          setVideoRequestId(null);
          setVideoLoading(false);
          setVideoStatus("生成に失敗しました");
        } else {
          const pos = (data as { queue_position?: number }).queue_position;
          const falStatus = (data as { falStatus?: string }).falStatus;
          setVideoStatus(
            pos != null
              ? `生成待ち... (キュー位置: ${pos})`
              : falStatus === "IN_PROGRESS"
                ? "生成処理中..."
                : "生成中..."
          );
        }
      } catch (error) {
        if (isNetworkError(error)) {
          // スマホで画面を閉じたりアプリを切り替えたりすると状態確認の通信だけ失敗することがある。
          // 生成はサーバー側で続いているので、あきらめずに確認を続ける
          setVideoStatus(RECOVERY_CHECKING_MESSAGE);
          return;
        }
        videoPollErrorCountRef.current += 1;
        if (videoPollErrorCountRef.current >= 6) {
          clearInterval(videoPollRef.current!);
          setVideoRequestId(null);
          setVideoLoading(false);
          setVideoStatus(error instanceof Error ? error.message : "動画生成の状態確認に失敗しました");
        }
      }
    };
    void pollVideoStatus();
    videoPollRef.current = setInterval(() => void pollVideoStatus(), 5000);
    // 画面に戻ったとき・通信が戻ったときは、すぐ状態を確認する
    const onResume = () => { if (document.visibilityState === "visible") void pollVideoStatus(); };
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("pageshow", onResume);
    window.addEventListener("online", onResume);
    return () => {
      if (videoPollRef.current) clearInterval(videoPollRef.current);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("pageshow", onResume);
      window.removeEventListener("online", onResume);
    };
  }, [videoDuration, videoModel, videoPrompt, videoRequestId, videoResolution, loadHistory, getAuthToken]);

  // stitch 2本目ポーリング
  useEffect(() => {
    if (!videoRequestId2) return;
    const modelId = videoModel;
    const pollVideo2 = async () => {
      try {
        const params = new URLSearchParams({
          requestId: videoRequestId2,
          model: modelId,
          prompt: videoPrompt,
          duration: String(videoDuration),
          resolution: videoResolution,
        });
        const pollToken2 = await getAuthToken();
        const pollHeaders2: Record<string, string> = pollToken2 ? { Authorization: `Bearer ${pollToken2}` } : {};
        const res = await fetch(`/api/video?${params.toString()}`, { headers: pollHeaders2 });
        const data = await parseJsonResponse(res);
        if (!res.ok || data.error) throw new Error(data.error ?? "2本目の状態確認に失敗しました");
        videoPollErrorCountRef2.current = 0;
        if (data.status === "completed") {
          clearInterval(videoPollRef2.current!);
          setVideoRequestId2(null);
          if (data.credits != null) setCredits(data.credits);
          setVideoStitchPart2(data.videoUrl);
          setVideoStitchStatus(prev => prev === "part1_done" ? "both_done" : "part2_done");
        } else {
          const pos = (data as { queue_position?: number }).queue_position;
          const falStatus = (data as { falStatus?: string }).falStatus;
          setVideoStatus(
            pos != null
              ? `30秒動画を生成中... 2本目 (キュー: ${pos})`
              : falStatus === "IN_PROGRESS"
                ? "30秒動画を生成中... 2本目処理中"
                : "30秒動画を生成中..."
          );
        }
      } catch (error) {
        if (isNetworkError(error)) {
          setVideoStatus(RECOVERY_CHECKING_MESSAGE);
          return;
        }
        videoPollErrorCountRef2.current += 1;
        if (videoPollErrorCountRef2.current >= 6) {
          clearInterval(videoPollRef2.current!);
          setVideoRequestId2(null);
          setVideoLoading(false);
          setVideoStatus(error instanceof Error ? error.message : "2本目の生成に失敗しました");
        }
      }
    };
    void pollVideo2();
    videoPollRef2.current = setInterval(() => void pollVideo2(), 5000);
    const onResume2 = () => { if (document.visibilityState === "visible") void pollVideo2(); };
    document.addEventListener("visibilitychange", onResume2);
    window.addEventListener("pageshow", onResume2);
    window.addEventListener("online", onResume2);
    return () => {
      if (videoPollRef2.current) clearInterval(videoPollRef2.current);
      document.removeEventListener("visibilitychange", onResume2);
      window.removeEventListener("pageshow", onResume2);
      window.removeEventListener("online", onResume2);
    };
  }, [videoDuration, videoModel, videoPrompt, videoRequestId2, videoResolution, getAuthToken]);

  // stitch: 両方完了したらloadingを解除
  useEffect(() => {
    if (videoStitchStatus === "both_done" || (videoStitchPart1 && videoStitchPart2 && !videoRequestId && !videoRequestId2)) {
      setVideoLoading(false);
      setVideoStatus("完成！（30秒 2本連続再生）");
      void loadHistory();
    }
  }, [videoStitchPart1, videoStitchPart2, videoRequestId, videoRequestId2, videoStitchStatus, loadHistory]);

  useEffect(() => {
    if (tab === "avatar" || tab === "mosaic" || tab === "video" || tab === "edit") {
      void loadAvatars();
    }
  }, [loadAvatars, tab]);

  useEffect(() => {
    if (tab === "history") {
      void loadHistory();
    }
  }, [loadHistory, tab]);

  useEffect(() => {
    void loadCredits();
  }, [loadCredits]);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(TAB_STORAGE_KEY);
      if (stored && VALID_TAB_IDS.has(stored as TabId)) {
        setTab(stored as TabId);
      }
    } catch {
      // localStorage unavailable (private mode, etc.) — keep default tab
    }
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(TAB_STORAGE_KEY, tab);
    } catch {
      // localStorage unavailable — ignore
    }
  }, [tab]);

  useEffect(() => {
    if (allowedTabs === null) return;
    const isGated = (GATED_TABS as readonly string[]).includes(tab);
    if (isGated && !allowedTabs.includes(tab)) {
      setTab("history");
    }
  }, [allowedTabs, tab]);

  useEffect(() => {
    void loadFavorites();
  }, [loadFavorites]);

  useEffect(() => {
    fetch("/api/blocked-keywords")
      .then(r => r.json())
      .then(data => { if (data.keywords) setBlockedKeywords(data.keywords); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    void loadCurrentUser();
  }, [loadCurrentUser]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const paypalStatus = params.get("paypal");
    const orderId = params.get("token");

    if (paypalStatus === "canceled") {
      setTab("plan");
      setTopupStatus("PayPal決済をキャンセルしました。");
      window.history.replaceState({}, "", window.location.pathname);
      return;
    }

    if (paypalStatus !== "success" || !orderId || paypalCaptureStartedRef.current) {
      return;
    }

    paypalCaptureStartedRef.current = true;
    setTab("plan");
    setTopupStatus("PayPal決済を確認中...");

    void (async () => {
      try {
        const token = await getAuthToken();
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (token) headers.Authorization = `Bearer ${token}`;

        const res = await fetch("/api/paypal/capture-order", {
          method: "POST",
          headers,
          body: JSON.stringify({ orderId }),
        });
        const data = await parseJsonResponse(res);
        if (!res.ok || data.error) {
          if (res.status === 401) {
            throw new Error("ログイン状態が切れています。もう一度ログインしてからPayPal決済を確定してください。");
          }
          throw new Error(data.error ?? "PayPal決済の確定に失敗しました");
        }

        setCredits(Number(data.credits ?? 0));
        setTopupStatus(data.alreadyProcessed ? "このPayPal決済は反映済みです。" : "PayPalチャージが完了しました。");
        window.history.replaceState({}, "", window.location.pathname);
      } catch (error) {
        setTopupStatus(error instanceof Error ? error.message : "PayPal決済の確定に失敗しました");
      }
    })();
  }, [getAuthToken]);

  const visibleNavItems = NAV_ITEMS.filter(item => {
    if (!(GATED_TABS as readonly string[]).includes(item.id)) return true;
    return (allowedTabs ?? []).includes(item.id);
  });

  // スマホ用：下タブ（最大4つ＋その他）
  const mobilePrimaryTabs = (() => {
    const visibleTools = visibleNavItems.filter(item => !item.href && item.id !== "mypage" && item.id !== "history");
    const picked = MOBILE_PRIMARY_TAB_IDS
      .map(id => visibleTools.find(item => item.id === id))
      .filter((item): item is (typeof NAV_ITEMS)[number] => Boolean(item));
    for (const item of visibleTools) {
      if (picked.length >= 4) break;
      if (!picked.includes(item)) picked.push(item);
    }
    if (picked.length < 4) {
      const historyItem = visibleNavItems.find(item => item.id === "history");
      if (historyItem) picked.push(historyItem);
    }
    return picked.slice(0, 4);
  })();
  const mobileMoreItems = visibleNavItems.filter(item => !mobilePrimaryTabs.includes(item));
  const isMoreTabActive = !mobilePrimaryTabs.some(item => item.id === tab);
  const currentTabLabel = tab === "plan" ? "プラン・チャージ" : NAV_ITEMS.find(item => item.id === tab)?.label ?? "";

  // 参照動画の合計秒数（課金は合計 5 秒までで、価格計算側で頭打ちにする）
  const videoRefVideoSec = videoRefVideos.reduce((sum, v) => sum + v.duration, 0);
  // Wan-3.0 で元画像をスタートフレームにしているか（i2v。参照動画・追加の参照画像は使わない）
  const videoStartFrame = videoModel === "siray_wan30" && videoImageMode === "start";

  // スマホ用：画面下に固定する実行ボタン（既存ボタンと同じ処理・同じ条件）
  // 顔ハメの 1 枚あたりのクレジット（体画像 + 顔画像の 2 枚入力。Venice は解像度指定なし）
  const faceswapUnitCredits = faceswapModelCredits(faceswapAiModel, faceswapAiModel === "venice_qwen_edit" ? "1k" : faceswapResolution, 2);

  const mobileCta: { label: string; credits: number | null; disabled: boolean; onClick: () => void } | null = (() => {
    switch (tab) {
      case "edit":
        return {
          label: editLoading ? "編集中..." : editOutputCount > 1 ? "画像編集する（" + editOutputCount + "枚）" : "画像編集する",
          credits: editTabCredits(editModel, editModel === "grok" || editModel === "seedream55" ? editResolution : "2k", 1 + editRefFiles.length) * editOutputCount,
          disabled: !editFile || !editPrompt.trim() || editLoading,
          onClick: () => void submitEdit(),
        };
      case "video":
        return {
          label: videoLoading ? "生成中..." : "動画を生成する",
          credits: videoTabCredits(videoModel, videoDuration, videoResolution, videoModel === "siray_wan30" && !videoStartFrame ? videoRefVideoSec : 0, videoStartFrame),
          disabled: !videoFile || videoLoading,
          onClick: () => void submitVideo(),
        };
      case "faceswap":
        return {
          label: faceswapLoading ? "処理中..." : faceswapOutputCount > 1 ? "頭部を合成する（" + faceswapOutputCount + "枚）" : "頭部を合成する",
          credits: faceswapUnitCredits * faceswapOutputCount,
          disabled: !faceFile || !targetFile || faceswapLoading,
          onClick: () => void runHeadSwapComposite(),
        };
      case "analyze":
        return {
          label: analyzeGenLoading ? "編集中..." : "② 画像を編集",
          credits: textToImageCredits(),
          disabled: !(analyzePromptJa.trim() || analyzePrompt.trim()) || !analyzeFile || analyzeGenLoading,
          onClick: () => void submitTextToImage(),
        };
      case "avatar":
        return {
          label: avatarLoading ? "登録中..." : avatars.length >= MAX_AVATARS ? "上限に達しました" : "キャストを登録する",
          credits: null,
          disabled: !avatarName.trim() || avatarFiles.length === 0 || avatarLoading || avatars.length >= MAX_AVATARS,
          onClick: () => void submitAvatar(),
        };
      default:
        return null;
    }
  })();

  return (
    <div className={`lumiveil-app${mobileCta ? " has-mobile-cta" : ""}`} style={{ minHeight: "100dvh", background: "#071e28", color: "#f0ece4", fontFamily: "var(--font-lumiveil-sans)" }}>
      <style>{`
        * { box-sizing: border-box; margin: 0; padding: 0; }
        .sidebar { display: flex; }
        .mobile-menu-button { display: none !important; }
        .mobile-email { display: block; }
        @media (max-width: 820px) {
          .layout-grid { grid-template-columns: 1fr !important; }
        .layout-grid > * { min-width: 0; }
        }
        .mobile-only { display: none !important; }
        @media (max-width: 680px) {
          .sidebar { display: none !important; }
          .mobile-menu-button { display: none !important; }
          .mobile-email { display: none !important; }
          .desktop-only { display: none !important; }
          .mobile-only { display: flex !important; }
          .app-header { padding-top: env(safe-area-inset-top) !important; height: calc(52px + env(safe-area-inset-top)) !important; }
          .main-content { padding: 14px 12px calc(84px + env(safe-area-inset-bottom)) !important; }
          .has-mobile-cta .main-content { padding-bottom: calc(160px + env(safe-area-inset-bottom)) !important; }
          /* iOS のフォーカス時ズームを防ぐ */
          .lumiveil-app input, .lumiveil-app textarea, .lumiveil-app select { font-size: 16px !important; }
          /* タップしやすい高さ（Apple 推奨 44px） */
          .lumiveil-app .main-content .aspect-ratio-option { min-height: 44px !important; font-size: 16px !important; }
          .lumiveil-app .main-content .aspect-ratio-trigger { font-size: 16px !important; min-height: 44px !important; }
          .lumiveil-app .main-content button, .lumiveil-app .main-content label[style*="cursor: pointer"], .lumiveil-app .main-content label[style*="cursor:pointer"] { min-height: 44px; }
          /* 小さすぎる文字を 13px 以上に */
          .lumiveil-app .main-content [style*="font-size: 9px"],
          .lumiveil-app .main-content [style*="font-size: 10px"],
          .lumiveil-app .main-content [style*="font-size: 11px"],
          .lumiveil-app .main-content [style*="font-size: 12px"],
          .lumiveil-app .main-content [style*="font-size:9px"],
          .lumiveil-app .main-content [style*="font-size:10px"],
          .lumiveil-app .main-content [style*="font-size:11px"],
          .lumiveil-app .main-content [style*="font-size:12px"],
          .lumiveil-app .main-content .text-xs { font-size: 13px !important; }
          /* 上の「13px 以上」ルールが入力欄（font-size: 12px 指定）にも当たり、iOS のフォーカス時ズーム防止の 16px を
             上書きして 13px になっていた。入力欄にフォーカスすると画面が拡大されたまま戻り、横幅が合わなくなるため、
             入力欄だけは 16px を優先する（詳細度を上げて後に書く） */
          .lumiveil-app.lumiveil-app .main-content input,
          .lumiveil-app.lumiveil-app .main-content textarea,
          .lumiveil-app.lumiveil-app .main-content select,
          .lumiveil-app.lumiveil-app input,
          .lumiveil-app.lumiveil-app textarea,
          .lumiveil-app.lumiveil-app select { font-size: 16px !important; }
        }
        /* 横はみ出し防止の共通ガード（PC 表示には影響しない） */
        .lumiveil-app { width: 100%; max-width: 100%; }
        .lumiveil-app .main-content { min-width: 0; max-width: 100%; }
        .lumiveil-app .layout-grid { min-width: 0; max-width: 100%; }
        .lumiveil-app .layout-grid > * { min-width: 0; max-width: 100%; }
        .lumiveil-app img, .lumiveil-app video, .lumiveil-app canvas { max-width: 100%; }
        .lumiveil-app textarea, .lumiveil-app input, .lumiveil-app select { max-width: 100%; }
        .mobile-tabbar button { -webkit-tap-highlight-color: transparent; }
        @keyframes lumiveil-sheet-up {
          from { transform: translateY(100%); }
          to { transform: translateY(0); }
        }
        @keyframes lumiveil-orbit {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
        @keyframes lumiveil-breathe {
          0%, 100% { opacity: 0.45; transform: scale(0.88); }
          50% { opacity: 1; transform: scale(1); }
        }
        @keyframes lumiveil-shimmer {
          0% { transform: translateX(-120%); }
          100% { transform: translateX(120%); }
        }
        .lumiveil-loader-orbit {
          animation: lumiveil-orbit 1.15s linear infinite;
        }
        .lumiveil-loader-dot {
          animation: lumiveil-breathe 1.2s ease-in-out infinite;
        }
        .lumiveil-loader-dot:nth-child(2) {
          animation-delay: 0.18s;
        }
        .lumiveil-loader-dot:nth-child(3) {
          animation-delay: 0.36s;
        }
        .lumiveil-loader-shimmer {
          animation: lumiveil-shimmer 1.45s ease-in-out infinite;
        }
      `}</style>

      <div className="app-header" style={{ background: "#071e28", borderBottom: "1px solid #163645", padding: "0 16px", height: 48, display: "flex", alignItems: "center", justifyContent: "space-between", position: "sticky", top: 0, zIndex: 50 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <button
            className="mobile-menu-button"
            aria-label="メニューを開く"
            aria-expanded={mobileMenuOpen}
            onClick={() => setMobileMenuOpen(current => !current)}
            style={{
              width: 32,
              height: 32,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
              border: "1px solid rgba(201,168,76,0.28)",
              background: "rgba(255,255,255,0.04)",
              color: "#f0ece4",
              cursor: "pointer",
              flexDirection: "column",
              gap: 4,
            }}
          >
            <span style={{ width: 15, height: 1, background: "currentColor", display: "block" }} />
            <span style={{ width: 15, height: 1, background: "currentColor", display: "block" }} />
            <span style={{ width: 15, height: 1, background: "currentColor", display: "block" }} />
          </button>
          <div style={{ width: 24, height: 24, background: "#c9a84c", borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 500, color: "#071e28" }}>L</div>
          <span className="desktop-only" style={{ fontSize: 14, fontWeight: 500, letterSpacing: "0.08em" }}>LUMIVEIL</span>
          <span className="mobile-only" style={{ fontSize: 17, fontWeight: 600, letterSpacing: "0.02em", color: "#f0ece4" }}>{currentTabLabel || "LUMIVEIL"}</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <div className="credit-chip" style={{ background: "rgba(201,168,76,0.1)", border: "1px solid rgba(201,168,76,0.25)", borderRadius: 999, padding: "3px 10px", fontSize: 11, color: "#c9a84c", whiteSpace: "nowrap" }}>
            ◆ {credits == null ? "--" : credits.toLocaleString("ja-JP")}<span className="desktop-only"> クレジット</span>
          </div>
          <button
            className="desktop-only"
            onClick={() => { window.location.href = "/account"; }}
            style={{
              padding: "5px 10px",
              borderRadius: 999,
              border: "1px solid rgba(201,168,76,0.25)",
              background: "rgba(201,168,76,0.08)",
              color: "#c9a84c",
              fontSize: 11,
              fontWeight: 500,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            マイページ
          </button>
          {userEmail ? (
            <div
              className="mobile-email"
              title={userEmail}
              style={{
                maxWidth: 220,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                color: "#b8c0c4",
                fontSize: 11,
              }}
            >
              {userEmail}
            </div>
          ) : null}
          <button
            className="desktop-only"
            onClick={() => void handleLogout()}
            style={{
              padding: "5px 10px",
              borderRadius: 999,
              border: "1px solid rgba(255,255,255,0.18)",
              background: "rgba(255,255,255,0.04)",
              color: "#b8c0c4",
              fontSize: 11,
              fontWeight: 500,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            ログアウト
          </button>
        </div>
      </div>

      {mobileMenuOpen ? (
        <div
          className="mobile-more-sheet"
          onClick={() => setMobileMenuOpen(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", zIndex: 90, display: "flex", alignItems: "flex-end" }}
        >
          <nav
            aria-label="その他のメニュー"
            onClick={event => event.stopPropagation()}
            style={{
              width: "100%",
              maxHeight: "80dvh",
              overflowY: "auto",
              background: "#0c2a37",
              borderTop: "1px solid #1d4456",
              borderTopLeftRadius: 22,
              borderTopRightRadius: 22,
              padding: "10px 14px calc(18px + env(safe-area-inset-bottom))",
              boxShadow: "0 -18px 42px rgba(0,0,0,0.35)",
              animation: "lumiveil-sheet-up 0.22s ease-out",
            }}
          >
            <div style={{ width: 40, height: 5, borderRadius: 3, background: "#2c5568", margin: "0 auto 14px" }} />
            {userEmail ? (
              <div style={{ fontSize: 13, color: "#9ba8ae", padding: "0 6px 10px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{userEmail}</div>
            ) : null}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              {mobileMoreItems.map(item => (
                <button
                  key={item.id}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    if (item.href) {
                      window.location.href = item.href;
                      return;
                    }
                    setTab(item.id);
                  }}
                  style={{
                    minHeight: 56,
                    borderRadius: 14,
                    border: tab === item.id ? "1px solid #c9a84c" : "1px solid #1d4456",
                    background: tab === item.id ? "rgba(201,168,76,0.14)" : "rgba(255,255,255,0.04)",
                    color: tab === item.id ? "#c9a84c" : "#e6e1d8",
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    padding: "0 14px",
                    fontSize: 15,
                    fontWeight: 500,
                    textAlign: "left",
                    fontFamily: "inherit",
                    cursor: "pointer",
                  }}
                >
                  <MobileTabIcon id={item.id} />
                  {item.label}
                </button>
              ))}
            </div>
            <div style={{ display: "grid", gap: 10, marginTop: 14 }}>
              <button
                onClick={() => { setMobileMenuOpen(false); window.location.href = "/account"; }}
                style={{ minHeight: 50, borderRadius: 14, border: "1px solid rgba(201,168,76,0.35)", background: "rgba(201,168,76,0.08)", color: "#c9a84c", fontSize: 15, fontWeight: 500, fontFamily: "inherit", cursor: "pointer" }}
              >
                アカウント・プラン
              </button>
              <button
                onClick={() => { setMobileMenuOpen(false); void handleLogout(); }}
                style={{ minHeight: 50, borderRadius: 14, border: "1px solid rgba(255,255,255,0.16)", background: "transparent", color: "#b8c0c4", fontSize: 15, fontWeight: 500, fontFamily: "inherit", cursor: "pointer" }}
              >
                ログアウト
              </button>
            </div>
          </nav>
        </div>
      ) : null}

      <div style={{ display: "flex", minHeight: "calc(100dvh - 48px)" }}>
        <div className="sidebar" style={{ width: 168, background: "#071e28", borderRight: "1px solid #163645", flexDirection: "column", padding: "12px 0", flexShrink: 0 }}>
          {visibleNavItems.map(item => (
            <button
              key={item.id}
              onClick={() => {
                if (item.href) {
                  window.location.href = item.href;
                  return;
                }
                setTab(item.id);
              }}
              style={{
                width: "100%",
                padding: "10px 14px",
                border: "none",
                background: tab === item.id ? "rgba(201,168,76,0.08)" : "transparent",
                borderLeft: tab === item.id ? "2px solid #c9a84c" : "2px solid transparent",
                color: tab === item.id ? "#c9a84c" : "#9ba8ae",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
                textAlign: "left",
              }}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="main-content" style={{ flex: 1, padding: 16, overflowY: "auto" }}>
          {sessionExpired ? (
            <div
              role="alert"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap",
                marginBottom: 14,
                padding: "10px 14px",
                borderRadius: 8,
                background: "rgba(224,96,96,0.14)",
                border: "1px solid #e06060",
                color: "#f5dede",
                fontSize: 13,
              }}
            >
              <span>{SESSION_EXPIRED_MESSAGE}</span>
              <a
                href={"/login?message=" + encodeURIComponent(SESSION_EXPIRED_MESSAGE)}
                style={{ padding: "8px 14px", borderRadius: 8, background: "#c9a84c", color: "#111", fontWeight: 600, textDecoration: "none", whiteSpace: "nowrap" }}
              >
                ログイン画面へ
              </a>
            </div>
          ) : null}
          {tab === "generate" ? (
            <div className="layout-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 0.85fr)", gap: 20 }}>
              <DropZone onFile={file => handleBgUpload(file)} style={panelStyle}>
                <div style={sectionLabelStyle}>元画像</div>
                <label style={uploadButtonStyle}>
                  画像を選択する
                  <input
                    id="generate-source-file"
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={event => {
                      const file = event.target.files?.[0];
                      if (file) {
                        handleBgUpload(file);
                      }
                    }}
                  />
                </label>
                <button type="button" style={{ ...smallButtonStyle, width: "100%", marginTop: 8, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "generate", castId: null })}>
                  👤 登録キャスト / ★ お気に入りから選ぶ
                </button>

                {bgSrc ? (
                  <div style={{ marginTop: 14, borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)", position: "relative" }}>
                    <img src={bgSrc} alt="生成前" style={{ width: "100%", maxHeight: 360, objectFit: "contain", display: "block" }} />
                    {bgLoading ? (
                      <LoadingExperience label={bgStatus || "背景を生成中"} detail="質感と光の向きを整えています。" overlay />
                    ) : null}
                  </div>
                ) : (
                  <div
                    style={{
                      marginTop: 14,
                      minHeight: 280,
                      borderRadius: 12,
                      border: "1px dashed #9b927f",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: "#5f5648",
                      background: "rgba(0,0,0,0.03)",
                      fontSize: 13,
                    }}
                  >
                    画像をドラッグまたはアップロードすると、ここにプレビューが表示されます。
                  </div>
                )}

                {bgResult ? (
                  <div id="bg-result-anchor" style={{ marginTop: 20, scrollMarginTop: 64 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 10 }}>生成後</div>
                    <div style={{ borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)" }}>
                      <img src={bgResult} alt="生成後" style={{ width: "100%", maxHeight: 460, objectFit: "contain", display: "block" }} />
                    </div>
                    <div style={{ display: "flex", gap: 10, marginTop: 10, flexWrap: "wrap" }}>
                      <button
                        onClick={() => void useBgResultForFurtherEdit()}
                        style={{ ...actionButtonStyle, flex: 1, minWidth: 100 }}
                      >
                        追加編集
                      </button>
                      <button
                        onClick={() => void saveFileAs(bgResult, bgFile?.name, "background.jpg")}
                        style={{ ...actionButtonStyle, textDecoration: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", flex: 1, minWidth: 100 }}
                      >
                        ダウンロード
                      </button>
                      <button
                        disabled={toAvatarLoading}
                        onClick={async () => {
                          if (toAvatarLoading) return;
                          setToAvatarLoading(true);
                          try {
                            const filename = bgResult.split("/").pop() ?? "background.jpg";
                            const file = await imageUrlToFile(bgResult, filename);
                            setAvatarFiles([file]);
                            setAvatarPreviews([URL.createObjectURL(file)]);
                            setAvatarName("");
                            setTab("avatar");
                          } catch { /* ignore */ } finally {
                            setToAvatarLoading(false);
                          }
                        }}
                        style={{ ...actionButtonStyle, flex: 1, minWidth: 100, background: toAvatarLoading ? "#555" : "#283a30", color: "#f5f0e8", cursor: toAvatarLoading ? "not-allowed" : "pointer" }}
                      >
                        {toAvatarLoading ? "読み込み中..." : "👤 キャスト登録"}
                      </button>
                      <button
                        onClick={async () => {
                          try {
                            const filename = bgResult.split("/").pop() ?? "background.jpg";
                            const file = await imageUrlToFile(bgResult, filename);
                            handleVideoUpload(file);
                            setTab("video");
                          } catch {
                            // ignore
                          }
                        }}
                        style={{ ...actionButtonStyle, flex: 1, minWidth: 100 }}
                      >
                        動画生成へ
                      </button>
                      <button onClick={() => setBgResult(null)} style={{ ...smallButtonStyle, flex: 1, minWidth: 100 }}>
                        結果をクリア
                      </button>
                    </div>
                  </div>
                ) : null}
              </DropZone>

              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>モデル</div>
                  <div style={buttonRowStyle}>
                    {([
                      { id: "grok", label: "Grok Imagine 2.0", desc: "高品質・高速" },
                      { id: "qwen", label: "Qwen Image Edit 2.0", desc: "顔保持が得意" },
                    ] as { id: "grok" | "qwen"; label: string; desc: string }[]).map(m => (
                      <button
                        key={m.id}
                        onClick={() => setBgModel(m.id)}
                        style={{ ...choiceButtonStyle(bgModel === m.id), display: "flex", flexDirection: "column", alignItems: "center", gap: 2, padding: "8px 14px" }}
                      >
                        <span style={{ fontWeight: 600, fontSize: 12 }}>{m.label}</span>
                        <span style={{ fontSize: 10, opacity: 0.75 }}>{m.desc}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>背景スタイル</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {(Object.keys(BACKGROUND_PRESET_LABELS) as BackgroundPreset[]).map(preset => (
                      <button
                        key={preset}
                        onClick={() => runBgPreset(preset)}
                        disabled={!bgFile || bgLoading}
                        style={{
                          ...actionButtonStyle,
                          width: "100%",
                          opacity: !bgFile || bgLoading ? 0.5 : 1,
                          cursor: !bgFile || bgLoading ? "not-allowed" : "pointer",
                        }}
                      >
                        {BACKGROUND_PRESET_LABELS[preset]}
                      </button>
                    ))}
                  </div>
                  <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>
                    接続先: {bgModel === "qwen" ? "fal.ai / fal-ai/qwen-image-2/edit" : "Siray / x-ai/grok-imagine-image-2-i2i"}・料金目安: {editTabCredits(bgModel, "1k")}クレジット
                  </div>
                </div>

                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>背景の合成</div>
                  {!bgCompositeOpen ? (
                    <button
                      onClick={() => setBgCompositeOpen(true)}
                      disabled={!bgFile || bgLoading}
                      style={{
                        ...smallButtonStyle,
                        width: "100%",
                        opacity: !bgFile || bgLoading ? 0.5 : 1,
                        cursor: !bgFile || bgLoading ? "not-allowed" : "pointer",
                      }}
                    >
                      背景写真をアップロードして合成する
                    </button>
                  ) : (
                    <>
                      <label style={uploadButtonStyle}>
                        背景にしたい写真を選択する
                        <input
                          id="generate-bg-file"
                          type="file"
                          accept="image/*"
                          style={{ display: "none" }}
                          onChange={event => {
                            const file = event.target.files?.[0];
                            if (file) handleBgBackgroundUpload(file);
                          }}
                        />
                      </label>
                        <button type="button" style={{ ...smallButtonStyle, width: "100%", marginTop: 8, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "generate-bg", castId: null })}>
                          👤 登録キャスト / ★ お気に入りから選ぶ
                        </button>
                      {bgBackgroundSrc ? (
                        <div style={{ marginTop: 12, borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)" }}>
                          <img src={bgBackgroundSrc} alt="背景" style={{ width: "100%", maxHeight: 200, objectFit: "contain", display: "block" }} />
                        </div>
                      ) : null}
                      <div style={{ marginTop: 10, fontSize: 11, color: "#6a6258", lineHeight: 1.6 }}>
                        人物を自然に切り抜き、アップロードした背景に遠近感・光・色味を合わせて合成します。
                      </div>
                      <button
                        onClick={runBgComposite}
                        disabled={!bgBackgroundFile || bgLoading}
                        style={{
                          ...actionButtonStyle,
                          width: "100%",
                          marginTop: 10,
                          opacity: !bgBackgroundFile || bgLoading ? 0.5 : 1,
                          cursor: !bgBackgroundFile || bgLoading ? "not-allowed" : "pointer",
                        }}
                      >
                        背景を合成する
                      </button>
                    </>
                  )}
                </div>

                <div style={panelStyle}>
                  {bgStatus ? (
                    <div
                      style={{
                        marginBottom: 12,
                        fontSize: 12,
                        color: bgStatus.includes("失敗") || bgStatus.includes("Error") || bgStatus.includes("できません") ? "#e06060" : "#4a8a6a",
                        background: "rgba(0,0,0,0.06)",
                        borderRadius: 8,
                        padding: "8px 12px",
                      }}
                    >
                      {bgLoading ? <LoadingExperience label={bgStatus} detail="少し時間がかかる場合があります。" compact /> : bgStatus}
                    </div>
                  ) : null}
                  <button onClick={resetBg} style={{ ...smallButtonStyle, width: "100%" }}>
                    リセット
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {tab === "analyze" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {/* 画像アップロード */}
              <DropZone onFile={file => { setAnalyzeFile(file); setAnalyzeSrc(URL.createObjectURL(file)); setAnalyzePrompt(""); setAnalyzePromptJa(""); setAnalyzeI2iPrompt(""); setAnalyzeI2iPromptJa(""); setAnalyzeDone(false); setAnalyzeResult(null); setAnalyzeStatus(""); }} style={panelStyle}>
                <div style={sectionLabelStyle}>解析する画像</div>
                <label style={uploadButtonStyle}>
                  画像を選択する
                  <input
                    id="analyze-source-file"
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={e => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      setAnalyzeFile(file);
                      setAnalyzeSrc(URL.createObjectURL(file));
                      setAnalyzePrompt("");
                      setAnalyzePromptJa("");
                      setAnalyzeI2iPrompt("");
                      setAnalyzeI2iPromptJa("");
                      setAnalyzeDone(false);
                      setAnalyzeResult(null);
                      setAnalyzeStatus("");
                    }}
                  />
                </label>
                <button type="button" style={{ ...smallButtonStyle, width: "100%", marginTop: 8, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "analyze", castId: null })}>
                  👤 登録キャスト / ★ お気に入りから選ぶ
                </button>
                {analyzeSrc && (
                  <div style={{ marginTop: 12, borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)" }}>
                    <img src={analyzeSrc} alt="解析画像" style={{ width: "100%", maxHeight: 320, objectFit: "contain", display: "block" }} />
                  </div>
                )}
                {/* 解析モード */}
                <div style={{ marginTop: 14 }}>
                  <div style={sectionLabelStyle}>解析モード</div>
                  <div style={{ ...buttonRowStyle, flexWrap: "nowrap" }}>
                    {ANALYZE_MODES.map(mode => (
                      <button
                        key={mode.id}
                        type="button"
                        onClick={() => {
                          setAnalyzeMode(mode.id);
                          const current = getAnalyzeModel(analyzeModelId);
                          if (mode.id === "spicy" && (!current || !isAnalyzeModelAvailable(current, "spicy"))) {
                            setAnalyzeModelId(SPICY_DEFAULT_ANALYZE_MODEL_ID);
                          }
                        }}
                        style={{ ...choiceButtonStyle(analyzeMode === mode.id), minWidth: 0 }}
                      >
                        {mode.label}
                      </button>
                    ))}
                  </div>
                  {analyzeMode === "spicy" && (
                    <div style={{ fontSize: 11, color: "#5a5248", marginTop: 6, lineHeight: 1.5 }}>
                      ランジェリー・衣装・ボディライン・表情・肌の質感・ライティングまで忠実にプロンプト化します（Seedream 5.5 Spicy / Wan 3.0 Spicy 向け）。
                    </div>
                  )}
                </div>

                {/* 解析モデル */}
                <div style={{ marginTop: 12 }}>
                  <label htmlFor="analyze-model-select" style={{ ...sectionLabelStyle, display: "block" }}>解析モデル</label>
                  <select
                    id="analyze-model-select"
                    value={analyzeModelId}
                    onChange={e => setAnalyzeModelId(e.target.value)}
                    style={{
                      width: "100%",
                      maxWidth: "100%",
                      boxSizing: "border-box",
                      padding: "10px 12px",
                      borderRadius: 8,
                      background: "#e4ded2",
                      border: "1px solid #a89e8e",
                      color: "#111",
                      fontSize: 16,
                    }}
                  >
                    {/* Spicy 解析では Spicy 対応の 3 モデル（Venice の無検閲 3 モデル）のみ表示する */}
                    {ANALYZE_MODELS.filter(model => isAnalyzeModelAvailable(model, analyzeMode)).map(model => (
                      <option key={model.id} value={model.id}>
                        {model.label}・{analyzeCreditsLabel(model.credits)}
                      </option>
                    ))}
                  </select>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6, fontSize: 11, color: "#5a5248" }}>
                    <span style={{ padding: "2px 8px", borderRadius: 999, background: "rgba(0,0,0,0.08)" }}>
                      {analyzeProviderLabel(getAnalyzeModel(analyzeModelId)?.provider)}
                    </span>
                    <span style={{ padding: "2px 8px", borderRadius: 999, background: "rgba(201,168,76,0.25)" }}>
                      消費: {analyzeCreditsLabel(getAnalyzeModel(analyzeModelId)?.credits ?? 0)}
                    </span>
                    {analyzeMode === "spicy" && <span style={{ alignSelf: "center" }}>Spicy解析に対応したモデルのみ表示しています</span>}
                  </div>
                </div>
                <button
                  onClick={() => void submitAnalyze()}
                  disabled={!analyzeFile || analyzeLoading}
                  style={{ ...actionButtonStyle, width: "100%", marginTop: 12, opacity: !analyzeFile || analyzeLoading ? 0.5 : 1, cursor: !analyzeFile || analyzeLoading ? "not-allowed" : "pointer" }}
                >
                  {analyzeLoading
                    ? "解析中..."
                    : `① プロンプトを生成（${analyzeCreditsLabel(getAnalyzeModel(analyzeModelId)?.credits ?? 0)}）`}
                </button>
              </DropZone>

              {/* 生成プロンプト */}
              <div style={panelStyle}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                  <div style={sectionLabelStyle}>生成プロンプト（編集可）</div>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontSize: 11, color: "#9b8c5a", padding: "4px 10px", borderRadius: 6, border: "1px solid rgba(155,140,90,0.4)", background: "rgba(155,140,90,0.08)" }}>
                    {analyzeSrc
                      ? <img src={analyzeSrc} alt="" style={{ width: 28, height: 28, objectFit: "cover", borderRadius: 4 }} />
                      : <span style={{ fontSize: 16 }}>＋</span>}
                    画像を選択
                    <input
                      type="file"
                      accept="image/*"
                      style={{ display: "none" }}
                      onChange={e => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        setAnalyzeFile(file);
                        setAnalyzeSrc(URL.createObjectURL(file));
                        setAnalyzeResult(null);
                        setAnalyzeStatus("");
                      }}
                    />
                  </label>
                  <button type="button" style={{ ...smallButtonStyle, fontSize: 11, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "analyze", castId: null })}>
                    ★ お気に入り / キャスト
                  </button>
                </div>
                <div style={{ fontSize: 11, color: "#8a7e6a", marginBottom: 4, marginTop: 8 }}>英語プロンプト</div>
                <textarea
                  value={analyzePrompt}
                  onChange={e => setAnalyzePrompt(e.target.value)}
                  placeholder="① でプロンプトが生成されます。手動で入力することもできます。"
                  rows={4}
                  style={{
                    width: "100%",
                    background: "rgba(0,0,0,0.15)",
                    border: "1px solid rgba(255,255,255,0.12)",
                    borderRadius: 8,
                    color: "#f5f0e8",
                    fontSize: 12,
                    padding: "10px 12px",
                    resize: "vertical",
                    fontFamily: "inherit",
                    lineHeight: 1.6,
                    boxSizing: "border-box",
                  }}
                />
                <div style={{ fontSize: 11, color: "#8a7e6a", marginBottom: 4, marginTop: 10 }}>日本語プロンプト（編集可）</div>
                <textarea
                  value={analyzePromptJa}
                  onChange={e => setAnalyzePromptJa(e.target.value)}
                  placeholder="① でプロンプトが生成されます。"
                  rows={4}
                  style={{
                    width: "100%",
                    background: "rgba(0,0,0,0.15)",
                    border: "1px solid rgba(255,255,255,0.12)",
                    borderRadius: 8,
                    color: "#f5f0e8",
                    fontSize: 12,
                    padding: "10px 12px",
                    resize: "vertical",
                    fontFamily: "inherit",
                    lineHeight: 1.6,
                    boxSizing: "border-box",
                  }}
                />
                <FavoritesPanel
                  currentPrompt={analyzePromptJa || analyzePrompt}
                  panelId="analyze"
                  kind="image"
                  favorites={promptFavorites}
                  openFor={favoritesOpenFor}
                  onToggle={id => setFavoritesOpenFor(prev => prev === id ? null : id)}
                  onClose={() => setFavoritesOpenFor(null)}
                  onAdd={addFavorite}
                  onRemove={removeFavorite}
                  onMove={moveFavorite}
                  onImported={loadFavorites}
                  onSelect={p => setAnalyzePromptJa(p)}
                />
                {analyzeStatus && (
                  <div style={{
                    marginTop: 10,
                    fontSize: 12,
                    color: analyzeStatus.includes("エラー") || analyzeStatus.includes("失敗") ? "#e06060" : analyzeStatus === "完成！" ? "#4a8a6a" : "#6a6258",
                    background: "rgba(0,0,0,0.06)",
                    borderRadius: 8,
                    padding: "8px 12px",
                  }}>
                    {analyzeStatus}
                  </div>
                )}
                <button
                  onClick={() => void submitTextToImage()}
                  disabled={!(analyzePromptJa.trim() || analyzePrompt.trim()) || !analyzeFile || analyzeGenLoading}
                  style={{ ...actionButtonStyle, width: "100%", marginTop: 12, opacity: !(analyzePromptJa.trim() || analyzePrompt.trim()) || !analyzeFile || analyzeGenLoading ? 0.5 : 1, cursor: !(analyzePromptJa.trim() || analyzePrompt.trim()) || !analyzeFile || analyzeGenLoading ? "not-allowed" : "pointer" }}
                >
                  {analyzeGenLoading ? "編集中..." : `② 画像を編集（${textToImageCredits()}クレジット）`}
                </button>
              </div>


              {/* i2i 向けプロンプト（人物特徴除外・登録キャスト向け） */}
              {(analyzeDone || analyzeI2iPrompt.trim() || analyzeI2iPromptJa.trim()) && (
                <div style={panelStyle}>
                  <div style={{ ...sectionLabelStyle, marginBottom: 6 }}>i2i 向けプロンプト（人物特徴除外・登録キャスト向け）</div>
                  {analyzeI2iPrompt.trim() || analyzeI2iPromptJa.trim() ? (
                    <>
                      <div style={{ fontSize: 11, color: "#6a6258", lineHeight: 1.6, marginBottom: 8 }}>
                        登録キャストの写真に画像編集（i2i）で適用するためのプロンプトです。解析した画像の人物の顔立ち・髪型・髪色・肌・体型などの特徴は除外し、ポーズ・表情・服装・背景・照明・構図などを残しています。
                      </div>
                      {([
                        { label: "英語（i2i 向け）", value: analyzeI2iPrompt, set: setAnalyzeI2iPrompt },
                        { label: "日本語（i2i 向け・編集可）", value: analyzeI2iPromptJa, set: setAnalyzeI2iPromptJa },
                      ] as const).map(item => (
                        <div key={item.label}>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4, marginTop: 8 }}>
                            <div style={{ fontSize: 11, color: "#8a7e6a" }}>{item.label}</div>
                            <div style={{ display: "flex", gap: 4 }}>
                              <CopyPromptButton
                                text={item.value}
                                style={{ ...smallButtonStyle, fontSize: 10, padding: "2px 8px", opacity: item.value.trim() ? 1 : 0.5 }}
                              />
                              <button
                                type="button"
                                disabled={!item.value.trim()}
                                onClick={() => sendI2iPromptToEdit(item.value)}
                                style={{ ...smallButtonStyle, fontSize: 10, padding: "2px 8px", background: "#4a3a28", color: "#f5f0e8", opacity: item.value.trim() ? 1 : 0.5, cursor: item.value.trim() ? "pointer" : "not-allowed" }}
                              >
                                ✏ 画像編集へ送る
                              </button>
                            </div>
                          </div>
                          <textarea
                            value={item.value}
                            onChange={e => item.set(e.target.value)}
                            placeholder="i2i 向けプロンプト"
                            rows={4}
                            style={{
                              width: "100%",
                              background: "rgba(0,0,0,0.15)",
                              border: "1px solid rgba(255,255,255,0.12)",
                              borderRadius: 8,
                              color: "#f5f0e8",
                              fontSize: 12,
                              padding: "10px 12px",
                              resize: "vertical",
                              fontFamily: "inherit",
                              lineHeight: 1.6,
                              boxSizing: "border-box",
                            }}
                          />
                        </div>
                      ))}
                      <FavoritesPanel
                        currentPrompt={analyzeI2iPromptJa || analyzeI2iPrompt}
                        panelId="analyze-i2i"
                        kind="image"
                        favorites={promptFavorites}
                        openFor={favoritesOpenFor}
                        onToggle={id => setFavoritesOpenFor(prev => prev === id ? null : id)}
                        onClose={() => setFavoritesOpenFor(null)}
                        onAdd={addFavorite}
                        onRemove={removeFavorite}
                        onMove={moveFavorite}
                        onImported={loadFavorites}
                        onSelect={p => setAnalyzeI2iPromptJa(p)}
                      />
                      <button
                        type="button"
                        onClick={() => sendI2iPromptToEdit(analyzeI2iPromptJa.trim() || analyzeI2iPrompt)}
                        disabled={!(analyzeI2iPromptJa.trim() || analyzeI2iPrompt.trim())}
                        style={{ ...actionButtonStyle, width: "100%", marginTop: 12 }}
                      >
                        ✏ 画像編集（i2i）で使う（登録キャストの写真に適用）
                      </button>
                    </>
                  ) : (
                    <div style={{ fontSize: 11, color: "#8a7e6a", lineHeight: 1.6 }}>
                      i2i 向けプロンプトは Siray / Venice モデルで自動生成されます
                    </div>
                  )}
                </div>
              )}

              {/* 編集結果 */}
              {analyzeResult && (
                <div id="analyze-result-anchor" style={{ ...panelStyle, scrollMarginTop: 64 }}>
                  <div style={{ ...sectionLabelStyle, marginBottom: 10 }}>編集結果</div>
                  <div style={{ borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)" }}>
                    <img src={analyzeResult} alt="編集結果" style={{ width: "100%", objectFit: "contain", display: "block" }} />
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                    <button
                      onClick={() => void useResultForFurtherEdit()}
                      style={{ ...actionButtonStyle, flex: 1, minWidth: 100 }}
                    >
                      追加編集
                    </button>
                    <button
                      onClick={() => void sendResultToVideo()}
                      style={{ ...actionButtonStyle, flex: 1, minWidth: 100 }}
                    >
                      動画生成へ
                    </button>
                    <button
                      onClick={() => void saveFileAs(analyzeResult, undefined, "ai-generated.jpg")}
                      style={{ ...actionButtonStyle, flex: 1, minWidth: 100 }}
                    >
                      ダウンロード
                    </button>
                    <button
                      disabled={toAvatarLoading}
                      onClick={async () => {
                        if (toAvatarLoading) return;
                        setToAvatarLoading(true);
                        try {
                          const filename = analyzeResult.split("/").pop() ?? "image.jpg";
                          const file = await imageUrlToFile(analyzeResult, filename);
                          setAvatarFiles([file]);
                          setAvatarPreviews([URL.createObjectURL(file)]);
                          setAvatarName("");
                          setTab("avatar");
                        } catch { /* ignore */ } finally {
                          setToAvatarLoading(false);
                        }
                      }}
                      style={{ ...actionButtonStyle, flex: 1, minWidth: 100, background: toAvatarLoading ? "#555" : "#283a30", color: "#f5f0e8", cursor: toAvatarLoading ? "not-allowed" : "pointer" }}
                    >
                      {toAvatarLoading ? "読み込み中..." : "👤 キャスト登録"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : null}

          {tab === "history" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={panelStyle}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                  <div>
                    <div style={sectionLabelStyle}>生成履歴</div>
                    <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", marginBottom: 6 }}>
                      <div style={{ fontSize: 20, fontWeight: 500, color: "#171717" }}>生成した画像・動画</div>
                      <div style={{ fontSize: 11, color: "#9b8c5a" }}>※ 動画は約1時間で失効します</div>
                    </div>
                    <div style={{ fontSize: 12, color: "#4e4a43", lineHeight: 1.7 }}>
                      アカウントに紐づいた画像・動画生成の結果を新しい順に500件ずつ表示します。{historyTotal > 0 ? `（全${historyTotal}件）` : ""}
                    </div>
                    <div style={{ marginTop: 6, fontSize: 11, color: "#9b8c5a", lineHeight: 1.6 }}>
                      ※ 過去に生成したファイルは約1時間で失効します。現在は生成時にサーバーへ自動保存されるため、以降の生成物は永続的に保持されます。
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
                    <button onClick={() => void loadHistory()} disabled={historyLoading || historyDeleting} style={smallButtonStyle}>
                      {historyLoading ? "更新中..." : "更新"}
                    </button>
                    <button
                      onClick={() => void deleteSelectedHistory()}
                      disabled={selectedHistoryIds.length === 0 || historyDeleting}
                      style={{
                        ...smallButtonStyle,
                        borderColor: selectedHistoryIds.length > 0 ? "#b84242" : "#a89e8e",
                        color: selectedHistoryIds.length > 0 ? "#b84242" : "#5f5648",
                        opacity: selectedHistoryIds.length === 0 || historyDeleting ? 0.5 : 1,
                        cursor: selectedHistoryIds.length === 0 || historyDeleting ? "not-allowed" : "pointer",
                      }}
                    >
                      {historyDeleting ? "削除中..." : selectedHistoryIds.length > 0 ? `${selectedHistoryIds.length}件削除` : "選択削除"}
                    </button>
                  </div>
                </div>
              </div>

              {historyStatus ? (
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: 8,
                    background: "rgba(201,168,76,0.14)",
                    border: "1px solid rgba(201,168,76,0.35)",
                    color: historyStatus.includes("ログイン") || historyStatus.includes("取得できません") ? "#b84242" : "#6f5310",
                    fontSize: 12,
                    fontWeight: 500,
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                  }}
                >
                  <span style={{ flex: 1 }}>{historyStatus}</span>
                  {historyStatus.includes("ログイン状態を確認できませんでした") && (
                    <a
                      href="/login"
                      style={{
                        padding: "4px 10px",
                        borderRadius: 6,
                        border: "1px solid #b84242",
                        background: "rgba(184,66,66,0.12)",
                        color: "#b84242",
                        fontSize: 11,
                        fontWeight: 600,
                        textDecoration: "none",
                        whiteSpace: "nowrap",
                      }}
                    >
                      再ログイン
                    </a>
                  )}
                </div>
              ) : null}

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {HISTORY_MEDIA_FILTERS.map(f => {
                  const active = historyMediaFilter === f.id;
                  const count =
                    f.id === "all" ? historyItems.length :
                    f.id === "favorite" ? favoriteHistoryItems.length :
                    historyItems.filter(item => historyItemKind(item) === f.id).length;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setHistoryMediaFilter(f.id)}
                      aria-pressed={active}
                      style={{
                        ...smallButtonStyle,
                        padding: "5px 12px",
                        borderRadius: 999,
                        background: active ? "#4a3a28" : "rgba(155,140,90,0.08)",
                        color: active ? "#f5f0e8" : "#5f5648",
                        border: active ? "1px solid #4a3a28" : "1px solid rgba(155,140,90,0.5)",
                      }}
                    >
                      {f.label}（{count}）
                    </button>
                  );
                })}
              </div>

              {historyLoading ? (
                <div style={panelStyle}>
                  <div style={{ minHeight: 220, display: "flex", alignItems: "center", justifyContent: "center", color: "#5f5648", fontSize: 13 }}>
                    履歴を読み込み中...
                  </div>
                </div>
              ) : historyMediaFilter === "favorite" && favoriteHistoryItems.length === 0 ? (
                <div style={panelStyle}>
                  <div style={{ minHeight: 160, display: "flex", alignItems: "center", justifyContent: "center", color: "#5f5648", fontSize: 13, textAlign: "center", padding: 20 }}>
                    {favoriteHistoryLoading ? "★ お気に入りを読み込み中..." : "★ お気に入りの履歴はまだありません。各カードの「☆ お気に入り」を押すと、ここに集まり、各メニューの画像選択からも選べるようになります。"}
                  </div>
                </div>
              ) : historyMediaFilter !== "favorite" && historyItems.length > 0 && historyMediaFilter !== "all" && !historyItems.some(item => historyItemKind(item) === historyMediaFilter) ? (
                <div style={panelStyle}>
                  <div style={{ minHeight: 160, display: "flex", alignItems: "center", justifyContent: "center", color: "#5f5648", fontSize: 13, textAlign: "center", padding: 20 }}>
                    {historyMediaFilter === "analyze" ? "このページには AI解析 の履歴がありません。" : "このページには該当する履歴がありません。"}
                  </div>
                </div>
              ) : historyMediaFilter === "favorite" || historyItems.length > 0 ? (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 14 }}>
                  {(historyMediaFilter === "favorite"
                    ? favoriteHistoryItems
                    : historyItems.filter(item => historyMediaFilter === "all" || historyItemKind(item) === historyMediaFilter)
                  ).map(item => {
                    const hasMedia = Boolean(item.generated_image_url);
                    const isVideo = item.media_type === "video" || isVideoHistoryUrl(item.generated_image_url);
                    const selected = selectedHistoryIds.includes(item.id);
                    const displayPrompt = extractDisplayPrompt(item.prompt);

                    if (item.media_type === "analyze") {
                      const ar = item.analyze_result ?? null;
                      const isSpicy = ar?.mode === "spicy";
                      const promptEn = ar?.prompt_en || displayPrompt;
                      const promptJa = ar?.prompt_ja ?? "";
                      const i2iEn = ar?.i2i_prompt_en ?? "";
                      const i2iJa = ar?.i2i_prompt_ja ?? "";
                      const hasI2i = Boolean(i2iEn.trim() || i2iJa.trim());
                      const badgeBase: CSSProperties = { fontSize: 10, fontWeight: 600, padding: "2px 8px", borderRadius: 999, lineHeight: 1.6 };
                      const miniBtn: CSSProperties = { ...smallButtonStyle, fontSize: 10, padding: "2px 8px" };
                      const labelStyle: CSSProperties = { fontSize: 10, color: "#8a7e6a", fontWeight: 600 };
                      const promptRows: Array<{ label: string; value: string }> = [
                        { label: "通常プロンプト（英語）", value: promptEn },
                        { label: "通常プロンプト（日本語）", value: promptJa },
                      ];
                      const i2iRows: Array<{ label: string; value: string }> = [
                        { label: "i2i 向け（英語）", value: i2iEn },
                        { label: "i2i 向け（日本語）", value: i2iJa },
                      ];
                      return (
                        <div key={item.id} style={{ ...panelStyle, padding: 0, overflow: "hidden", borderColor: selected ? "#b84242" : "#a89e8e", position: "relative" }}>
                          <label
                            style={{
                              position: "absolute", top: 8, left: 8, zIndex: 2, display: "inline-flex", alignItems: "center", gap: 6,
                              padding: "6px 8px", borderRadius: 999, background: selected ? "rgba(184,66,66,0.92)" : "rgba(0,0,0,0.62)",
                              color: "#fff", fontSize: 11, fontWeight: 500, cursor: "pointer", userSelect: "none",
                            }}
                          >
                            <input type="checkbox" checked={selected} onChange={() => toggleHistorySelection(item.id)} style={{ width: 13, height: 13, accentColor: "#b84242" }} />
                            選択
                          </label>
                      <button
                        type="button"
                        aria-pressed={Boolean(item.is_favorite)}
                        aria-label={item.is_favorite ? "この履歴のお気に入りを外す" : "この履歴をお気に入りにする"}
                        disabled={historyFavoriteBusyId === item.id}
                        onClick={() => void toggleHistoryFavorite(item)}
                        style={{
                          position: "absolute", top: 8, right: 8, zIndex: 2,
                          display: "inline-flex", alignItems: "center", gap: 4,
                          padding: "6px 9px", borderRadius: 999,
                          background: item.is_favorite ? "rgba(201,168,76,0.95)" : "rgba(0,0,0,0.62)",
                          color: item.is_favorite ? "#2a2110" : "#fff",
                          border: item.is_favorite ? "1px solid #f0d27a" : "1px solid rgba(255,255,255,0.35)",
                          fontSize: 11, fontWeight: 650, cursor: "pointer", fontFamily: "inherit",
                        }}
                      >
                        {item.is_favorite ? "★ お気に入り済み" : "☆ お気に入り"}
                      </button>
                          <div style={{ display: "block", aspectRatio: "3 / 4", background: "#111", overflow: "hidden" }}>
                            {hasMedia ? (
                              <a href={item.generated_image_url} target="_blank" rel="noreferrer" style={{ display: "block", width: "100%", height: "100%" }}>
                                <img src={item.generated_image_url} alt="解析した画像" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                              </a>
                            ) : (
                              <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "#aaa", fontSize: 12, padding: 16, textAlign: "center" }}>
                                解析画像のサムネイルなし
                              </div>
                            )}
                          </div>
                          {/* 写真のすぐ下に置く、分かりやすい★お気に入りボタン（各メニューの「★ お気に入り」から選べるようになる） */}
                          <button
                            type="button"
                            aria-pressed={Boolean(item.is_favorite)}
                            aria-label={item.is_favorite ? "この履歴のお気に入りを外す" : "この履歴をお気に入りにする"}
                            disabled={historyFavoriteBusyId === item.id}
                            onClick={() => void toggleHistoryFavorite(item)}
                            style={{
                              display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
                              width: "calc(100% - 20px)", margin: "10px 10px 0", minHeight: 40,
                              borderRadius: 8, fontSize: 13, fontWeight: 700, fontFamily: "inherit",
                              cursor: historyFavoriteBusyId === item.id ? "wait" : "pointer",
                              background: item.is_favorite ? "#c9a84c" : "rgba(201,168,76,0.12)",
                              color: item.is_favorite ? "#2a2110" : "#6b5316",
                              border: item.is_favorite ? "1px solid #a8862f" : "1px solid #c9a84c",
                            }}
                          >
                            {historyFavoriteBusyId === item.id ? "更新中..." : item.is_favorite ? "★ お気に入り済み（タップで解除）" : "☆ この" + (isVideo ? "動画" : "写真") + "をお気に入りにする"}
                          </button>
                          <div style={{ padding: 12 }}>
                            <div style={{ fontSize: 11, color: "#6a6258", marginBottom: 6 }}>
                              {new Date(item.created_at).toLocaleString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                            </div>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 8 }}>
                              <span style={{ ...badgeBase, background: "#3a4a6f", color: "#fff" }}>AI解析</span>
                              <span style={{ ...badgeBase, background: isSpicy ? "#8a2d5a" : "#6f5310", color: "#fff" }}>{isSpicy ? "Spicy" : "通常"}</span>
                              {ar?.model_label ? (
                                <span style={{ ...badgeBase, background: "rgba(155,140,90,0.18)", color: "#4e4a43", border: "1px solid rgba(155,140,90,0.5)", overflowWrap: "anywhere" }}>{ar.model_label}</span>
                              ) : null}
                            </div>
                            {promptRows.filter(row => row.value.trim()).map(row => (
                              <div key={row.label} style={{ marginTop: 6 }}>
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginBottom: 2 }}>
                                  <span style={labelStyle}>{row.label}</span>
                                  <CopyPromptButton text={row.value} style={miniBtn} />
                                </div>
                                <ExpandableHistoryPrompt text={row.value} />
                              </div>
                            ))}
                            {!promptEn.trim() && !promptJa.trim() && <ExpandableHistoryPrompt text="" />}
                            {hasI2i && (
                              <div style={{ marginTop: 10, paddingTop: 8, borderTop: "1px dashed rgba(155,140,90,0.5)" }}>
                                <div style={{ ...labelStyle, color: "#4a3a28", marginBottom: 2 }}>i2i 向けプロンプト（人物特徴除外）</div>
                                {i2iRows.filter(row => row.value.trim()).map(row => (
                                  <div key={row.label} style={{ marginTop: 6 }}>
                                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap", marginBottom: 2 }}>
                                      <span style={labelStyle}>{row.label}</span>
                                      <div style={{ display: "flex", gap: 4 }}>
                                        <CopyPromptButton text={row.value} style={miniBtn} />
                                        <button
                                          type="button"
                                          onClick={() => sendI2iPromptToEdit(row.value)}
                                          style={{ ...miniBtn, background: "#4a3a28", color: "#f5f0e8" }}
                                        >
                                          ✏ 画像編集へ送る
                                        </button>
                                      </div>
                                    </div>
                                    <ExpandableHistoryPrompt text={row.value} />
                                  </div>
                                ))}
                              </div>
                            )}
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 10 }}>
                              <span style={{ fontSize: 11, color: "#6a6258" }}>{item.credits_used ?? 0} credit</span>
                              {hasMedia && (
                                <button
                                  disabled={historyDownloadingId === item.id}
                                  onClick={async () => {
                                    if (historyDownloadingId) return;
                                    setHistoryDownloadingId(item.id);
                                    try {
                                      await saveFileAs(item.generated_image_url, null, "analyze.jpg");
                                    } catch {
                                      // ignore user cancel
                                    } finally {
                                      setHistoryDownloadingId(null);
                                    }
                                  }}
                                  style={smallButtonStyle}
                                >
                                  {historyDownloadingId === item.id ? "保存中..." : "保存"}
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    }

                    return (
                    <div key={item.id} style={{ ...panelStyle, padding: 0, overflow: "hidden", borderColor: selected ? "#b84242" : "#a89e8e", position: "relative" }}>
                      <label
                        style={{
                          position: "absolute",
                          top: 8,
                          left: 8,
                          zIndex: 2,
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          padding: "6px 8px",
                          borderRadius: 999,
                          background: selected ? "rgba(184,66,66,0.92)" : "rgba(0,0,0,0.62)",
                          color: "#fff",
                          fontSize: 11,
                          fontWeight: 500,
                          cursor: "pointer",
                          userSelect: "none",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() => toggleHistorySelection(item.id)}
                          style={{ width: 13, height: 13, accentColor: "#b84242" }}
                        />
                        選択
                      </label>
                      <button
                        type="button"
                        aria-pressed={Boolean(item.is_favorite)}
                        aria-label={item.is_favorite ? "この履歴のお気に入りを外す" : "この履歴をお気に入りにする"}
                        disabled={historyFavoriteBusyId === item.id}
                        onClick={() => void toggleHistoryFavorite(item)}
                        style={{
                          position: "absolute", top: 8, right: 8, zIndex: 2,
                          display: "inline-flex", alignItems: "center", gap: 4,
                          padding: "6px 9px", borderRadius: 999,
                          background: item.is_favorite ? "rgba(201,168,76,0.95)" : "rgba(0,0,0,0.62)",
                          color: item.is_favorite ? "#2a2110" : "#fff",
                          border: item.is_favorite ? "1px solid #f0d27a" : "1px solid rgba(255,255,255,0.35)",
                          fontSize: 11, fontWeight: 650, cursor: "pointer", fontFamily: "inherit",
                        }}
                      >
                        {item.is_favorite ? "★ お気に入り済み" : "☆ お気に入り"}
                      </button>
                      <div style={{ display: "block", aspectRatio: "3 / 4", background: "#111", overflow: "hidden" }}>
                        {!hasMedia ? (
                          <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "#aaa", fontSize: 12, padding: 16, textAlign: "center" }}>
                            メディアURL未保存
                          </div>
                        ) : isVideo ? (
                          <video
                            src={item.generated_image_url}
                            controls
                            muted
                            playsInline
                            style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
                          />
                        ) : (
                          <a href={item.generated_image_url} target="_blank" rel="noreferrer" style={{ display: "block", width: "100%", height: "100%" }}>
                            <img
                              src={item.generated_image_url}
                              alt={item.prompt ?? "生成画像"}
                              style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
                            />
                          </a>
                        )}
                      </div>
                      {/* 写真のすぐ下に置く、分かりやすい★お気に入りボタン（各メニューの「★ お気に入り」から選べるようになる） */}
                      <button
                        type="button"
                        aria-pressed={Boolean(item.is_favorite)}
                        aria-label={item.is_favorite ? "この履歴のお気に入りを外す" : "この履歴をお気に入りにする"}
                        disabled={historyFavoriteBusyId === item.id}
                        onClick={() => void toggleHistoryFavorite(item)}
                        style={{
                          display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
                          width: "calc(100% - 20px)", margin: "10px 10px 0", minHeight: 40,
                          borderRadius: 8, fontSize: 13, fontWeight: 700, fontFamily: "inherit",
                          cursor: historyFavoriteBusyId === item.id ? "wait" : "pointer",
                          background: item.is_favorite ? "#c9a84c" : "rgba(201,168,76,0.12)",
                          color: item.is_favorite ? "#2a2110" : "#6b5316",
                          border: item.is_favorite ? "1px solid #a8862f" : "1px solid #c9a84c",
                        }}
                      >
                        {historyFavoriteBusyId === item.id ? "更新中..." : item.is_favorite ? "★ お気に入り済み（タップで解除）" : "☆ この" + (isVideo ? "動画" : "写真") + "をお気に入りにする"}
                      </button>
                      <div style={{ padding: 12 }}>
                        <div style={{ fontSize: 11, color: "#6a6258", marginBottom: 8 }}>
                          {new Date(item.created_at).toLocaleString("ja-JP", {
                            year: "numeric",
                            month: "2-digit",
                            day: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </div>
                        <ExpandableHistoryPrompt text={displayPrompt} />
                        {displayPrompt && (
                          <div style={{ display: "flex", gap: 4, marginTop: 6 }}>
                            <CopyPromptButton
                              text={stripHistoryModeLabel(displayPrompt)}
                              style={{ ...smallButtonStyle, fontSize: 10, padding: "2px 8px" }}
                            />
                            {(() => {
                              const promptText = stripHistoryModeLabel(displayPrompt).trim();
                              const saved = promptFavorites.some(f => f.kind === (isVideo ? "video" : "image") && f.prompt.trim() === promptText);
                              return (
                                <button
                                  type="button"
                                  disabled={saved}
                                  onClick={() => void addFavorite(promptText, isVideo ? "video" : "image")}
                                  title={saved ? "このプロンプトはお気に入りに保存済みです" : "このプロンプトをお気に入り一覧に保存します"}
                                  style={{
                                    ...smallButtonStyle,
                                    fontSize: 10,
                                    padding: "2px 8px",
                                    background: saved ? "rgba(40,58,48,0.12)" : "#9b8c5a",
                                    color: saved ? "#283a30" : "#fff",
                                    border: saved ? "1px solid #283a30" : "1px solid #9b8c5a",
                                    cursor: saved ? "default" : "pointer",
                                  }}
                                >
                                  {saved ? "✓ プロンプト保存済み" : "☆ プロンプト保存"}
                                </button>
                              );
                            })()}
                          </div>
                        )}
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 10 }}>
                          <span style={{ fontSize: 11, color: "#6a6258" }}>
                            {item.credits_used ?? 1} credit
                          </span>
                          <button
                            disabled={!hasMedia || historyDownloadingId === item.id}
                            onClick={async () => {
                              if (!hasMedia || historyDownloadingId) return;
                              setHistoryDownloadingId(item.id);
                              const fallback = isVideo ? "video.mp4" : "image.jpg";
                              try {
                                await saveFileAs(item.generated_image_url, null, fallback);
                              } catch {
                                // ignore user cancel
                              } finally {
                                setHistoryDownloadingId(null);
                              }
                            }}
                            style={{ ...smallButtonStyle, opacity: hasMedia ? 1 : 0.5, cursor: hasMedia ? "pointer" : "not-allowed" }}
                          >
                            {historyDownloadingId === item.id ? "保存中..." : "保存"}
                          </button>
                        </div>
                        {isVideo && (() => {
                          const vp = videoParamsOfItem(item);
                          const summary = vp ? formatVideoHistoryParams(vp) : "";
                          return (
                            <>
                              {summary && (
                                <div style={{ marginTop: 6, fontSize: 11, color: "#4a4238", lineHeight: 1.6, overflowWrap: "anywhere", wordBreak: "break-word" }}>
                                  {summary}
                                </div>
                              )}
                              {vp && (vp.model || vp.duration !== undefined || vp.seed !== undefined) && (
                                <button
                                  type="button"
                                  onClick={() => regenerateVideoWithSettings(vp.prompt === undefined ? { ...vp, prompt: stripVideoPromptPrefix(displayPrompt) } : vp)}
                                  style={{ ...smallButtonStyle, width: "100%", marginTop: 8 }}
                                >
                                  同じ設定で再生成
                                </button>
                              )}
                            </>
                          );
                        })()}
                        {!isVideo && hasMedia && (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                            <button
                              disabled={historyToEditId === item.id}
                              onClick={async () => {
                                if (historyToEditId) return;
                                setHistoryToEditId(item.id);
                                try {
                                  const filename = item.generated_image_url.split("/").pop() ?? "image.jpg";
                                  const file = await imageUrlToFile(item.generated_image_url, filename);
                                  handleEditUpload(file);
                                  setTab("edit");
                                } catch {
                                  // ignore
                                } finally {
                                  setHistoryToEditId(null);
                                }
                              }}
                              style={{
                                ...smallButtonStyle,
                                flex: "1 1 45%",
                                background: historyToEditId === item.id ? "#555" : "#4a3a28",
                                color: "#f5f0e8",
                                cursor: historyToEditId === item.id ? "not-allowed" : "pointer",
                              }}
                            >
                              {historyToEditId === item.id ? "読み込み中..." : "✏ 画像編集"}
                            </button>
                            <button
                              disabled={historyToVideoId === item.id}
                              onClick={async () => {
                                if (historyToVideoId) return;
                                setHistoryToVideoId(item.id);
                                try {
                                  const filename = item.generated_image_url.split("/").pop() ?? "image.jpg";
                                  const file = await imageUrlToFile(item.generated_image_url, filename);
                                  handleVideoUpload(file);
                                  setTab("video");
                                } catch {
                                  // ignore
                                } finally {
                                  setHistoryToVideoId(null);
                                }
                              }}
                              style={{
                                ...smallButtonStyle,
                                flex: "1 1 45%",
                                background: historyToVideoId === item.id ? "#555" : "#3a3028",
                                color: "#f5f0e8",
                                cursor: historyToVideoId === item.id ? "not-allowed" : "pointer",
                              }}
                            >
                              {historyToVideoId === item.id ? "読み込み中..." : "▶ 動画生成"}
                            </button>
                            {!isVideo && (
                              <button
                                disabled={historyToAvatarId === item.id}
                                onClick={async () => {
                                  if (historyToAvatarId) return;
                                  setHistoryToAvatarId(item.id);
                                  try {
                                    const filename = item.generated_image_url.split("/").pop() ?? "image.jpg";
                                    const file = await imageUrlToFile(item.generated_image_url, filename);
                                    setAvatarFiles([file]);
                                    setAvatarPreviews([URL.createObjectURL(file)]);
                                    setAvatarName("");
                                    setTab("avatar");
                                  } catch {
                                    // ignore
                                  } finally {
                                    setHistoryToAvatarId(null);
                                  }
                                }}
                                style={{
                                  ...smallButtonStyle,
                                  flex: "1 1 45%",
                                  background: historyToAvatarId === item.id ? "#555" : "#283a30",
                                  color: "#f5f0e8",
                                  cursor: historyToAvatarId === item.id ? "not-allowed" : "pointer",
                                }}
                              >
                                {historyToAvatarId === item.id ? "読み込み中..." : "👤 キャスト登録"}
                              </button>
                            )}
                            {!isVideo && (
                              <button
                                disabled={historyToStepId === item.id}
                                onClick={async () => {
                                  if (historyToStepId) return;
                                  setHistoryToStepId(item.id);
                                  try {
                                    const filename = item.generated_image_url.split("/").pop() ?? "image.jpg";
                                    const file = await imageUrlToFile(item.generated_image_url, filename);
                                    setStepInitialFile(file);
                                    setTab("step");
                                  } catch {
                                    // ignore
                                  } finally {
                                    setHistoryToStepId(null);
                                  }
                                }}
                                style={{
                                  ...smallButtonStyle,
                                  flex: "1 1 45%",
                                  background: historyToStepId === item.id ? "#555" : "#6f5310",
                                  color: "#f5f0e8",
                                  cursor: historyToStepId === item.id ? "not-allowed" : "pointer",
                                }}
                              >
                                {historyToStepId === item.id ? "読み込み中..." : "🪄 ステップ生成"}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                    );
                  })}
                </div>
              ) : (
                <div style={panelStyle}>
                  <div
                    style={{
                      minHeight: 260,
                      borderRadius: 12,
                      border: "1px dashed #9b927f",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: "#5f5648",
                      background: "rgba(0,0,0,0.03)",
                      fontSize: 13,
                      textAlign: "center",
                      padding: 20,
                    }}
                  >
                    まだ生成履歴はありません。
                  </div>
                </div>
              )}

              {/* ページネーション */}
              {historyTotal > HISTORY_PAGE_SIZE && (() => {
                const totalPages = Math.ceil(historyTotal / HISTORY_PAGE_SIZE);
                const btnStyle: CSSProperties = {
                  fontSize: 12, padding: "5px 12px", borderRadius: 6, cursor: "pointer",
                  border: "1px solid rgba(155,140,90,0.5)", background: "rgba(155,140,90,0.08)",
                  color: "#7a6a40", fontFamily: "inherit",
                };
                const disabledStyle: CSSProperties = { ...btnStyle, opacity: 0.35, cursor: "not-allowed" };
                return (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, padding: "12px 0", flexWrap: "wrap" }}>
                    <button style={historyPage === 1 ? disabledStyle : btnStyle} disabled={historyPage === 1 || historyLoading} onClick={() => void loadHistory(1)}>最初</button>
                    <button style={historyPage === 1 ? disabledStyle : btnStyle} disabled={historyPage === 1 || historyLoading} onClick={() => void loadHistory(historyPage - 1)}>← 前</button>
                    <span style={{ fontSize: 12, color: "#5f5648", padding: "0 4px" }}>{historyPage} / {totalPages} ページ（全{historyTotal}件）</span>
                    <button style={historyPage === totalPages ? disabledStyle : btnStyle} disabled={historyPage === totalPages || historyLoading} onClick={() => void loadHistory(historyPage + 1)}>次 →</button>
                    <button style={historyPage === totalPages ? disabledStyle : btnStyle} disabled={historyPage === totalPages || historyLoading} onClick={() => void loadHistory(totalPages)}>最後</button>
                  </div>
                );
              })()}
            </div>
          ) : null}

          {tab === "plan" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={panelStyle}>
                <div style={sectionLabelStyle}>クレジット</div>
                <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 14, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ fontSize: 22, fontWeight: 500, color: "#171717", marginBottom: 6 }}>クレジットチャージ</div>
                    <div style={{ fontSize: 12, color: "#4e4a43", lineHeight: 1.7 }}>
                      画像生成、画像編集、動画生成、キャスト登録に使うクレジットを追加できます。
                      目安は写真1枚あたり約{PHOTO_CREDITS_ESTIMATE}クレジット、動画1本あたり約{VIDEO_CREDITS_ESTIMATE}クレジットです。
                    </div>
                  </div>
                  <div style={{ minWidth: 140, padding: "10px 12px", borderRadius: 8, background: "rgba(0,0,0,0.07)", border: "1px solid #a89e8e" }}>
                    <div style={{ fontSize: 10, color: "#6a6258", fontWeight: 500, marginBottom: 4 }}>現在の残高</div>
                    <div style={{ fontSize: 20, color: "#111", fontWeight: 500 }}>
                      {credits == null ? "--" : credits.toLocaleString("ja-JP")}
                    </div>
                  </div>
                </div>
              </div>

              {topupStatus ? (
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: 8,
                    background: "rgba(201,168,76,0.14)",
                    border: "1px solid rgba(201,168,76,0.35)",
                    color: topupStatus.includes("必要") || topupStatus.includes("できません") || topupStatus.includes("正しく") ? "#b84242" : "#6f5310",
                    fontSize: 12,
                    fontWeight: 500,
                  }}
                >
                  {topupStatus}
                </div>
              ) : null}

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 14 }}>
                {TOPUP_PACK_LIST.map(pack => (
                  <div key={pack.id} style={panelStyle}>
                    <div style={{ display: "flex", flexDirection: "column", minHeight: 168 }}>
                      <div style={sectionLabelStyle}>{pack.caption}</div>
                      <div style={{ fontSize: 18, fontWeight: 500, color: "#171717", marginBottom: 8 }}>{pack.name}</div>
                      <div style={{ fontSize: 28, fontWeight: 500, color: "#111", lineHeight: 1 }}>
                        {pack.credits.toLocaleString("ja-JP")}
                      </div>
                      <div style={{ fontSize: 11, color: "#6a6258", marginTop: 4 }}>クレジット</div>
                      <div style={{ marginTop: 12, padding: "10px 12px", borderRadius: 8, background: "rgba(0,0,0,0.06)", border: "1px solid rgba(0,0,0,0.08)" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 12, color: "#171717", marginBottom: 6 }}>
                          <span>写真</span>
                          <strong style={{ fontWeight: 500 }}>
                            約{(pack.freeImageGenerations ?? Math.floor(pack.credits / PHOTO_CREDITS_ESTIMATE)).toLocaleString("ja-JP")}枚
                          </strong>
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 12, color: "#171717" }}>
                          <span>動画</span>
                          <strong style={{ fontWeight: 500 }}>
                            約{(pack.freeVideoGenerations ?? Math.floor(pack.credits / VIDEO_CREDITS_ESTIMATE)).toLocaleString("ja-JP")}本
                          </strong>
                        </div>
                        <div style={{ marginTop: 6, fontSize: 10, color: "#6a6258", lineHeight: 1.5 }}>
                          画質・動画サイズ・動画の長さによって異なります。
                        </div>
                      </div>
                      {pack.requiresInviteCode ? (
                        <label style={{ display: "flex", flexDirection: "column", gap: 7, marginTop: 12 }}>
                          <span style={sectionLabelStyle}>招待コード</span>
                          <input
                            value={trialInviteCode}
                            onChange={event => setTrialInviteCode(event.target.value)}
                            placeholder="招待コードを入力"
                            style={{
                              width: "100%",
                              padding: "9px 10px",
                              borderRadius: 8,
                              border: "1px solid #a89e8e",
                              background: "rgba(0,0,0,0.06)",
                              color: "#111",
                              fontSize: 12,
                              fontFamily: "inherit",
                              outline: "none",
                            }}
                          />
                        </label>
                      ) : null}
                      <div style={{ marginTop: "auto", paddingTop: 18 }}>
                        <div style={{ marginBottom: 10 }}>
                          <div style={{ fontSize: 16, fontWeight: 500, color: "#111" }}>
                            {pack.amount === 0 ? "無料" : `¥${pack.amount.toLocaleString("ja-JP")}`}
                          </div>
                        </div>
                        <button
                          onClick={() => void startTopupCheckout(pack.id)}
                          disabled={topupLoadingPack != null}
                          style={{
                            ...actionButtonStyle,
                            width: "100%",
                            opacity: topupLoadingPack != null ? 0.55 : 1,
                            cursor: topupLoadingPack != null ? "not-allowed" : "pointer",
                          }}
                        >
                          {topupLoadingPack === pack.id ? "準備中..." : pack.requiresInviteCode ? "無料クレジットを受け取る" : "PayPalでチャージ"}
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {tab === "mypage" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={panelStyle}>
                <div style={sectionLabelStyle}>アカウント設定</div>
                <div style={{ fontSize: 22, fontWeight: 500, color: "#171717", marginBottom: 6 }}>マイページ</div>
                <div style={{ fontSize: 12, color: "#4e4a43", lineHeight: 1.7, marginBottom: 16 }}>
                  登録しているメールアドレスやパスワードを変更できます。
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 14, maxWidth: 400 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span style={sectionLabelStyle}>新しいメールアドレス</span>
                    <input
                      type="email"
                      value={mypageEmail}
                      onChange={e => setMypageEmail(e.target.value)}
                      placeholder={userEmail || "mail@example.com"}
                      style={{
                        width: "100%",
                        padding: "11px 12px",
                        borderRadius: 8,
                        border: "1px solid #a89e8e",
                        background: "rgba(0,0,0,0.06)",
                        color: "#111",
                        fontSize: 13,
                        fontFamily: "inherit",
                        outline: "none",
                      }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span style={sectionLabelStyle}>新しいパスワード</span>
                    <input
                      type="password"
                      value={mypagePassword}
                      onChange={e => setMypagePassword(e.target.value)}
                      placeholder="変更する場合のみ入力"
                      style={{
                        width: "100%",
                        padding: "11px 12px",
                        borderRadius: 8,
                        border: "1px solid #a89e8e",
                        background: "rgba(0,0,0,0.06)",
                        color: "#111",
                        fontSize: 13,
                        fontFamily: "inherit",
                        outline: "none",
                      }}
                    />
                  </label>

                  {mypageStatus ? (
                    <div
                      style={{
                        padding: "10px 12px",
                        borderRadius: 8,
                        background: "rgba(0,0,0,0.06)",
                        color: mypageStatus.includes("失敗") || mypageStatus.includes("エラー") ? "#b84242" : "#4a7c50",
                        fontSize: 12,
                        fontWeight: 500,
                      }}
                    >
                      {mypageStatus}
                    </div>
                  ) : null}

                  <button
                    onClick={() => void handleUpdateAccount()}
                    disabled={mypageLoading}
                    style={{
                      ...actionButtonStyle,
                      opacity: mypageLoading ? 0.5 : 1,
                      cursor: mypageLoading ? "not-allowed" : "pointer",
                      marginTop: 8,
                    }}
                  >
                    {mypageLoading ? "更新中..." : "アカウント情報を更新する"}
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {tab === "avatar" ? (
            <div className="layout-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 20 }}>
              <div style={panelStyle}>
                <div style={sectionLabelStyle}>キャスト情報</div>
                <div style={{ fontSize: 18, fontWeight: 650, color: "#171717", marginBottom: 14 }}>キャスト登録</div>

                <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span style={sectionLabelStyle}>キャスト名</span>
                    <input
                      value={avatarName}
                      onChange={event => setAvatarName(event.target.value)}
                      placeholder="例: LUXE WAVE"
                      style={{
                        width: "100%",
                        padding: "11px 12px",
                        borderRadius: 8,
                        border: "1px solid #a89e8e",
                        background: "rgba(0,0,0,0.06)",
                        color: "#111",
                        fontSize: 13,
                        fontFamily: "inherit",
                        outline: "none",
                      }}
                    />
                  </label>

                  <div>
                    <div style={sectionLabelStyle}>写真</div>
                    <label style={uploadButtonStyle}>
                      写真を選択する
                      <input
                        id="avatar-source-file"
                        type="file"
                        accept="image/*"
                        multiple
                        style={{ display: "none" }}
                        onChange={event => handleAvatarFiles(event.target.files)}
                      />
                    </label>
                    <button type="button" style={{ ...smallButtonStyle, width: "100%", marginTop: 8, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "avatar", castId: null })}>
                      👤 登録キャスト / ★ お気に入りから選ぶ
                    </button>
                    <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>
                      正面が分かる写真を1枚以上（最大{MAX_CAST_PHOTOS}枚）アップロードしてください{avatarFiles.length > 0 ? "（" + avatarFiles.length + " / " + MAX_CAST_PHOTOS + "枚）" : ""}。登録には50クレジット使用します。登録後もキャスト一覧から写真を追加できます（追加は無料）。キャスト履歴は最大{MAX_AVATARS}人まで残せます。
                    </div>
                  </div>

                  {avatarPreviews.length > 0 ? (
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(92px, 1fr))", gap: 10 }}>
                      {avatarPreviews.map((src, index) => (
                        <div key={src} style={{ borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(0,0,0,0.16)", aspectRatio: "1 / 1" }}>
                          <img src={src} alt={`登録写真 ${index + 1}`} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div
                      style={{
                        minHeight: 180,
                        borderRadius: 12,
                        border: "1px dashed #9b927f",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "#5f5648",
                        background: "rgba(0,0,0,0.03)",
                        fontSize: 13,
                      }}
                    >
                      選択した写真のプレビューが表示されます。
                    </div>
                  )}

                  {avatarStatus ? (
                    <div
                      style={{
                        padding: "10px 12px",
                        borderRadius: 8,
                        background: "rgba(0,0,0,0.06)",
                        color: avatarStatus.includes("失敗") || avatarStatus.includes("不足") || avatarStatus.includes("必要") ? "#b84242" : "#4a7c50",
                        fontSize: 12,
                        fontWeight: 500,
                      }}
                    >
                      {avatarStatus}
                    </div>
                  ) : null}

                  <div style={{ display: "flex", gap: 10 }}>
                    <button
                      onClick={() => void submitAvatar()}
                      disabled={!avatarName.trim() || avatarFiles.length === 0 || avatarLoading || avatars.length >= MAX_AVATARS}
                      style={{
                        ...actionButtonStyle,
                        opacity: !avatarName.trim() || avatarFiles.length === 0 || avatarLoading || avatars.length >= MAX_AVATARS ? 0.5 : 1,
                        cursor: !avatarName.trim() || avatarFiles.length === 0 || avatarLoading || avatars.length >= MAX_AVATARS ? "not-allowed" : "pointer",
                      }}
                    >
                      {avatarLoading ? "登録中..." : avatars.length >= MAX_AVATARS ? "上限に達しました" : "登録する"}
                    </button>
                    <button onClick={resetAvatarForm} style={{ ...smallButtonStyle, flex: 1 }}>
                      リセット
                    </button>
                  </div>
                </div>
              </div>

              <div style={panelStyle}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 14 }}>
                  <div>
                    <div style={sectionLabelStyle}>登録済み</div>
                    <div style={{ fontSize: 18, fontWeight: 650, color: "#171717" }}>キャスト一覧</div>
                    <div style={{ marginTop: 4, fontSize: 11, color: "#6a6258" }}>
                      {avatars.length}/{MAX_AVATARS} 人
                    </div>
                  </div>
                  <button onClick={() => void loadAvatars()} style={smallButtonStyle} disabled={avatarListLoading}>
                    更新
                  </button>
                </div>

                {avatarListLoading ? (
                  <div style={{ fontSize: 13, color: "#5f5648" }}>読み込み中...</div>
                ) : avatars.length > 0 ? (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: 12 }}>
                    {avatars.map(avatar => {
                      const photos = castPhotosOf(avatar);
                      const busy = castPhotoBusyId === avatar.id;
                      const msg = castPhotoMessages[avatar.id] ?? "";
                      const msgError = /失敗|できません|まで|必要|ログイン|見つかりません|エラー/.test(msg);
                      return (
                      <div key={avatar.id} style={{ borderRadius: 10, overflow: "hidden", background: "rgba(0,0,0,0.06)", border: "1px solid #a89e8e" }}>
                        <button
                          type="button"
                          onClick={() => photos[0] && setCastPhotoViewer({ url: photos[0], name: avatar.name })}
                          aria-label={avatar.name + " のメイン写真を拡大"}
                          style={{ display: "block", width: "100%", padding: 0, border: "none", aspectRatio: "1 / 1", background: "#111", cursor: photos[0] ? "zoom-in" : "default", position: "relative" }}
                        >
                          {photos[0] ? (
                            <img src={photos[0]} alt={avatar.name} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                          ) : null}
                        </button>
                        <div style={{ padding: 10 }}>
                          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 6, marginBottom: 4 }}>
                            <div style={{ fontSize: 13, fontWeight: 650, color: "#111", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{avatar.name}</div>
                            <div style={{ fontSize: 11, fontWeight: 650, color: photos.length >= MAX_CAST_PHOTOS ? "#b84242" : "#4a5a40", whiteSpace: "nowrap" }}>
                              {photos.length} / {MAX_CAST_PHOTOS}枚
                            </div>
                          </div>
                          <div style={{ fontSize: 10, color: "#6a6258", marginBottom: 8 }}>
                            {avatar.status} / {new Date(avatar.created_at).toLocaleDateString("ja-JP")}
                          </div>

                          {photos.length > 0 && (
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(5, minmax(0, 1fr))", gap: 4, marginBottom: 8 }}>
                              {photos.map((url, i) => (
                                <div key={url} style={{ position: "relative", aspectRatio: "1 / 1", borderRadius: 6, overflow: "hidden", background: "#111", border: i === 0 ? "2px solid #b84242" : "1px solid rgba(0,0,0,0.2)" }}>
                                  <button
                                    type="button"
                                    onClick={() => setCastPhotoViewer({ url, name: avatar.name + " " + (i + 1) })}
                                    aria-label={avatar.name + " の写真 " + (i + 1) + " を拡大"}
                                    style={{ display: "block", width: "100%", height: "100%", padding: 0, border: "none", background: "transparent", cursor: "zoom-in" }}
                                  >
                                    <img src={url} alt={avatar.name + " " + (i + 1)} loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                                  </button>
                                  <button
                                    type="button"
                                    aria-label="この写真を削除"
                                    title="この写真を削除"
                                    disabled={busy}
                                    onClick={() => void deleteCastPhoto(avatar, url)}
                                    style={{ position: "absolute", top: 1, right: 1, width: 18, height: 18, borderRadius: 9, border: "none", background: "rgba(0,0,0,0.7)", color: "#fff", fontSize: 11, lineHeight: "18px", padding: 0, cursor: busy ? "not-allowed" : "pointer" }}
                                  >
                                    ×
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}

                          <label
                            style={{
                              ...smallButtonStyle,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              width: "100%",
                              boxSizing: "border-box",
                              fontSize: 11,
                              opacity: busy || photos.length >= MAX_CAST_PHOTOS ? 0.5 : 1,
                              cursor: busy || photos.length >= MAX_CAST_PHOTOS ? "not-allowed" : "pointer",
                              pointerEvents: busy || photos.length >= MAX_CAST_PHOTOS ? "none" : "auto",
                            }}
                          >
                            {busy ? "処理中..." : photos.length >= MAX_CAST_PHOTOS ? "写真は上限の" + MAX_CAST_PHOTOS + "枚です" : "＋ 写真を追加（無料・あと" + (MAX_CAST_PHOTOS - photos.length) + "枚）"}
                            <input
                              id={"avatar-add-file-" + avatar.id}
                              type="file"
                              accept="image/*"
                              multiple
                              disabled={busy || photos.length >= MAX_CAST_PHOTOS}
                              style={{ display: "none" }}
                              onChange={event => {
                                void addCastPhotos(avatar, event.target.files);
                                event.target.value = "";
                              }}
                            />
                          </label>
                          <button
                            type="button"
                            disabled={busy || photos.length >= MAX_CAST_PHOTOS}
                            onClick={() => { setAvatarAddTargetId(avatar.id); setCastPicker({ target: "avatar-add", castId: null }); }}
                            style={{ ...smallButtonStyle, width: "100%", marginTop: 6, fontSize: 11, fontFamily: "inherit", opacity: busy || photos.length >= MAX_CAST_PHOTOS ? 0.5 : 1 }}
                          >
                            ★ お気に入り / キャストから追加
                          </button>
                          {msg ? (
                            <div style={{ marginTop: 6, fontSize: 11, lineHeight: 1.5, color: msgError ? "#b84242" : "#4a7c50" }}>{msg}</div>
                          ) : null}
                        </div>
                      </div>
                      );
                    })}
                  </div>
                ) : (
                  <div
                    style={{
                      minHeight: 220,
                      borderRadius: 12,
                      border: "1px dashed #9b927f",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: "#5f5648",
                      background: "rgba(0,0,0,0.03)",
                      fontSize: 13,
                      textAlign: "center",
                      padding: 20,
                    }}
                  >
                    まだ登録済みキャストはありません。
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {tab === "mosaic" ? (
            <div className="layout-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 0.85fr)", gap: 20 }}>
              <DropZone onFile={file => void handleMosaicUpload(file)} style={panelStyle}>
                <div style={sectionLabelStyle}>プレビュー</div>

                <label style={uploadButtonStyle}>
                  画像を選択する
                  <input
                    id="mosaic-source-file"
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={event => {
                      const file = event.target.files?.[0];
                      if (file) {
                        void handleMosaicUpload(file);
                      }
                    }}
                  />
                </label>
                <button type="button" style={{ ...smallButtonStyle, width: "100%", marginTop: 8, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "mosaic", castId: null })}>
                  👤 登録キャスト / ★ お気に入りから選ぶ
                </button>

                {avatars.length > 0 ? (
                  <div style={{ marginTop: 14 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 8 }}>登録済みキャストから選択</div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(118px, 1fr))", gap: 10 }}>
                      {avatars.map(avatar => (
                        <button
                          key={`mosaic-${avatar.id}`}
                          onClick={() => void useAvatarForMosaic(avatar)}
                          disabled={!avatar.face_image_url || mosaicLoading}
                          style={{
                            padding: 0,
                            overflow: "hidden",
                            borderRadius: 10,
                            border: "1px solid #a89e8e",
                            background: "rgba(0,0,0,0.06)",
                            cursor: !avatar.face_image_url || mosaicLoading ? "not-allowed" : "pointer",
                            opacity: !avatar.face_image_url || mosaicLoading ? 0.5 : 1,
                            textAlign: "left",
                            fontFamily: "inherit",
                          }}
                        >
                          <div style={{ aspectRatio: "1 / 1", background: "#111" }}>
                            {avatar.face_image_url ? (
                              <img src={avatar.face_image_url} alt={avatar.name} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                            ) : null}
                          </div>
                          <div style={{ padding: "8px 9px", color: "#111", fontSize: 11, fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {avatar.name}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div style={{ marginTop: 10, fontSize: 11, color: "#6a6258" }}>
                    キャスト登録すると、ここから画像を選べます。
                  </div>
                )}

                {mosaicSrc ? (
                  <div style={{ marginTop: 14, position: "relative", background: "#000", borderRadius: 12, overflow: "hidden" }}>
                    <img src={mosaicSrc} alt="preview" style={{ width: "100%", maxHeight: 480, objectFit: "contain", display: "block" }} />
                    {mosaicPrecision === "standard" && mosaicBox && mosaicImageSize ? (
                      <div
                        style={{
                          position: "absolute",
                          left: `${(mosaicBox.x / mosaicImageSize.width) * 100}%`,
                          top: `${(mosaicBox.y / mosaicImageSize.height) * 100}%`,
                          width: `${(mosaicBox.width / mosaicImageSize.width) * 100}%`,
                          height: `${(mosaicBox.height / mosaicImageSize.height) * 100}%`,
                          border: "2px solid #f0c85a",
                          borderRadius: mosaicArea === "顔全体" ? "999px" : 12,
                          boxShadow: "0 0 0 9999px rgba(0,0,0,0.18)",
                          pointerEvents: "none",
                        }}
                        />
                    ) : null}
                    {mosaicLoading ? (
                      <LoadingExperience label="モザイク加工中" detail={mosaicStage || "画像を仕上げています。"} overlay />
                    ) : null}
                  </div>
                ) : (
                  <div
                    style={{
                      marginTop: 14,
                      minHeight: 280,
                      borderRadius: 12,
                      border: "1px dashed #9b927f",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: "#5f5648",
                      background: "rgba(0,0,0,0.03)",
                      fontSize: 13,
                    }}
                  >
                    画像をドラッグまたはアップロードすると、ここに検出枠が表示されます。
                  </div>
                )}

                {mosaicStage ? (
                  <div
                    style={{
                      marginTop: 14,
                      padding: "12px 14px",
                      borderRadius: 10,
                      background: "rgba(201,168,76,0.16)",
                      border: "1px solid rgba(201,168,76,0.35)",
                      color: "#6f5310",
                      fontSize: 12,
                      fontWeight: 500,
                    }}
                  >
                    {mosaicStage}
                  </div>
                ) : null}
              </DropZone>

              <div style={{ ...panelStyle, display: "flex", flexDirection: "column", gap: 16 }}>
                <div>
                  <div style={sectionLabelStyle}>モード</div>
                  <div style={buttonRowStyle}>
                    <button
                      onClick={() => {
                        setMosaicPrecision("standard");
                        setMosaicImage(null);
                      }}
                      style={choiceButtonStyle(mosaicPrecision === "standard")}
                    >
                      無料（標準）
                    </button>
                    <button
                      onClick={() => {
                        setMosaicPrecision("precise");
                        setMosaicImage(null);
                      }}
                      style={choiceButtonStyle(mosaicPrecision === "precise")}
                    >
                      高精度（AI）· {MOSAIC_PRECISE_CREDITS}クレジット
                    </button>
                  </div>
                  <div style={{ marginTop: 6, fontSize: 11, color: "#6a6258" }}>
                    {mosaicPrecision === "standard"
                      ? "0クレジット。顔の検出枠に合わせてモザイク・ブラーをかけます。"
                      : "AI が画像から隠す部位を自動で検出してピクセルモザイクをかけます。検出できなかった場合はクレジットを消費しません。"}
                  </div>
                </div>

                {mosaicPrecision === "precise" ? (
                  <div>
                    <div style={sectionLabelStyle}>隠す対象</div>
                    <div style={buttonRowStyle}>
                      {MOSAIC_TARGET_OPTIONS.map(option => {
                        const active = mosaicTargets.includes(option.id);
                        return (
                          <button
                            key={option.id}
                            onClick={() => {
                              setMosaicTargets(current =>
                                current.includes(option.id) ? current.filter(id => id !== option.id) : [...current, option.id]
                              );
                              setMosaicImage(null);
                            }}
                            style={choiceButtonStyle(active)}
                          >
                            {active ? "✓ " : ""}
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {mosaicPrecision === "standard" ? (
                <div>
                  <div style={sectionLabelStyle}>加工範囲</div>
                  <div style={buttonRowStyle}>
                    {AREAS.map(area => (
                      <button
                        key={area}
                        onClick={() => {
                          setMosaicArea(area);
                          setMosaicImage(null);
                          setMosaicBox(mosaicRegions ? buildRegionBox(mosaicRegions, area) : null);
                        }}
                        style={choiceButtonStyle(mosaicArea === area)}
                      >
                        {area}
                      </button>
                    ))}
                  </div>
                </div>
                ) : null}

                <div>
                  <div style={sectionLabelStyle}>強度</div>
                  <div style={buttonRowStyle}>
                    {STRENGTHS.map(level => (
                      <button key={level} onClick={() => setMosaicStrength(level)} style={choiceButtonStyle(mosaicStrength === level)}>
                        {level}
                      </button>
                    ))}
                  </div>
                </div>

                {mosaicPrecision === "standard" ? (
                <div style={{ padding: 12, borderRadius: 10, background: "rgba(0,0,0,0.04)", border: "1px solid #a89e8e" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 10 }}>
                    <div>
                      <div style={sectionLabelStyle}>検出枠の調整</div>
                      <div style={{ fontSize: 11, color: "#6a6258" }}>移動 2px / サイズ 4px ずつ</div>
                    </div>
                    <button onClick={() => void redetectMosaicFace()} style={smallButtonStyle}>
                      顔を再検出
                    </button>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8, maxWidth: 220 }}>
                    <div />
                    <button onClick={() => nudgeMosaicBox(0, -NUDGE_STEP)} style={smallButtonStyle}>
                      上
                    </button>
                    <div />
                    <button onClick={() => nudgeMosaicBox(-NUDGE_STEP, 0)} style={smallButtonStyle}>
                      左
                    </button>
                    <button onClick={() => nudgeMosaicBox(0, NUDGE_STEP)} style={smallButtonStyle}>
                      下
                    </button>
                    <button onClick={() => nudgeMosaicBox(NUDGE_STEP, 0)} style={smallButtonStyle}>
                      右
                    </button>
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                    <button onClick={() => resizeMosaicBox(-RESIZE_STEP)} style={smallButtonStyle}>
                      縮小
                    </button>
                    <button onClick={() => resizeMosaicBox(RESIZE_STEP)} style={smallButtonStyle}>
                      拡大
                    </button>
                  </div>
                </div>
                ) : null}

                {mosaicPrecision === "precise" ? (
                  <div>
                    <div style={sectionLabelStyle}>実行</div>
                    <button
                      onClick={() => void runMosaic("simple")}
                      style={{ ...actionButtonStyle, width: "100%" }}
                      disabled={!mosaicSrc || mosaicTargets.length === 0 || mosaicLoading}
                    >
                      AI でモザイクをかける
                    </button>
                    <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>
                      推定コスト: {MOSAIC_PRECISE_CREDITS}クレジット（検出できなかった場合は消費しません）
                    </div>
                  </div>
                ) : (
                <div>
                  <div style={sectionLabelStyle}>エフェクト</div>
                  <div style={{ fontSize: 11, color: "#6a6258", marginBottom: 8 }}>自動モザイクは顔の輪郭に沿って広めに隠します。</div>
                  <div style={{ display: "flex", gap: 10 }}>
                    <button onClick={() => void runMosaic("blur")} style={actionButtonStyle} disabled={!mosaicSrc || !mosaicBox || mosaicLoading}>
                      ブラー
                    </button>
                    <button onClick={() => void runMosaic("gaussian")} style={actionButtonStyle} disabled={!mosaicSrc || !mosaicBox || mosaicLoading}>
                      ガウス
                    </button>
                    <button onClick={() => void runMosaic("simple")} style={actionButtonStyle} disabled={!mosaicSrc || !mosaicBox || mosaicLoading}>
                      自動モザイク
                    </button>
                  </div>
                  <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>推定コスト: 無料（0クレジット）</div>
                </div>
                )}

                <button onClick={resetMosaic} style={{ ...smallButtonStyle, width: "100%" }}>
                  リセット
                </button>
              </div>
            </div>
          ) : null}

          {tab === "step" ? (
            <StepGenerationFlow
              embedded
              initialFile={stepInitialFile}
              onInitialFileConsumed={() => setStepInitialFile(null)}
              pickedFile={stepPicked}
              onPickedFileConsumed={() => setStepPicked(null)}
              onRequestPickSource={() => setCastPicker({ target: "step-source", castId: null })}
              onRequestPickBackground={() => setCastPicker({ target: "step-bg", castId: null })}
            />
          ) : null}

          {tab === "edit" ? (
            <div className="layout-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 0.85fr)", gap: 20 }}>
              <DropZone onFile={file => handleEditUpload(file)} style={panelStyle}>
                <div style={sectionLabelStyle}>元画像</div>
                <button type="button" style={{ ...uploadButtonStyle, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "edit", castId: null })}>
                  画像を選択する（端末 / キャスト / ★お気に入り）
                </button>
                <input
                    id="edit-source-file"
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={event => {
                      const file = event.target.files?.[0];
                      if (file) {
                        handleEditUpload(file);
                      }
                    }}
                  />

                {editSrc ? (
                  <div style={{ marginTop: 14, borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)", position: "relative" }}>
                    <img src={editSrc} alt="編集前" style={{ width: "100%", maxHeight: 360, objectFit: "contain", display: "block" }} />
                    {editLoading ? (
                      <LoadingExperience label="画像を編集中" detail="質感と雰囲気を整えています。" overlay />
                    ) : null}
                  </div>
                ) : (
                  <div
                    style={{
                      marginTop: 14,
                      minHeight: 280,
                      borderRadius: 12,
                      border: "1px dashed #9b927f",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: "#5f5648",
                      background: "rgba(0,0,0,0.03)",
                      fontSize: 13,
                    }}
                  >
                    画像をドラッグまたはアップロードすると、ここにプレビューが表示されます。
                  </div>
                )}

                <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid rgba(0,0,0,0.08)" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 0 }}>リファレンス写真（任意・最大3枚）</div>
                    <span style={{ fontSize: 11, color: "#6a6258", whiteSpace: "nowrap" }}>{editRefFiles.length} / {MAX_EDIT_REF_PHOTOS} 枚</span>
                  </div>
                  <div style={{ marginTop: 6, fontSize: 11, color: "#6a6258" }}>
                    服装・背景・ポーズなどの参考画像を最大3枚まで追加できます。
                  </div>
                  {editRefPreviews.length > 0 ? (
                    <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                      {editRefPreviews.map((src, index) => (
                        <div key={src} style={{ position: "relative", width: 72, height: 72, borderRadius: 8, overflow: "hidden", border: "1px solid rgba(0,0,0,0.12)", background: "#000" }}>
                          <img src={src} alt={"リファレンス写真 " + (index + 1)} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                          <button
                            type="button"
                            aria-label={"リファレンス写真" + (index + 1) + "を削除"}
                            onClick={() => removeEditRefFile(index)}
                            style={{ position: "absolute", top: 3, right: 3, width: 22, height: 22, borderRadius: 11, border: "none", background: "rgba(0,0,0,0.72)", color: "#fff", cursor: "pointer", fontSize: 14, lineHeight: "22px", padding: 0 }}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {editRefFiles.length < MAX_EDIT_REF_PHOTOS ? (
                    <button
                      type="button"
                      style={{ ...uploadButtonStyle, fontFamily: "inherit", marginTop: 10 }}
                      onClick={() => setCastPicker({ target: "edit-ref", castId: null })}
                    >
                      リファレンス写真を追加（端末 / キャスト / ★お気に入り）
                    </button>
                  ) : null}
                  <input
                    id="edit-ref-file"
                    type="file"
                    accept="image/*"
                    multiple
                    style={{ display: "none" }}
                    onChange={event => {
                      const files = Array.from(event.target.files ?? []);
                      if (files.length > 0) addEditRefFiles(files);
                      event.target.value = "";
                    }}
                  />
                </div>

                {editResult ? (
                  <div id="edit-result-anchor" style={{ marginTop: 20, scrollMarginTop: 64 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 10 }}>編集後</div>
                    <div style={{ borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)" }}>
                      <img src={editResult} alt="編集後" style={{ width: "100%", maxHeight: 460, objectFit: "contain", display: "block" }} />
                    </div>
                    <div style={{ display: "flex", gap: 10, marginTop: 10, flexWrap: "wrap" }}>
                      <button
                        onClick={() => void useEditResultForFurtherEdit()}
                        style={{ ...actionButtonStyle, flex: 1, minWidth: 100 }}
                      >
                        追加編集
                      </button>
                      <button
                        onClick={() => void saveFileAs(editResult, editFile?.name, "grok-edit.jpg")}
                        style={{ ...actionButtonStyle, textDecoration: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", flex: 1, minWidth: 100 }}
                      >
                        ダウンロード
                      </button>
                      <button
                        disabled={toAvatarLoading}
                        onClick={async () => {
                          if (toAvatarLoading) return;
                          setToAvatarLoading(true);
                          try {
                            const filename = editResult.split("/").pop() ?? "edit.jpg";
                            const file = await imageUrlToFile(editResult, filename);
                            setAvatarFiles([file]);
                            setAvatarPreviews([URL.createObjectURL(file)]);
                            setAvatarName("");
                            setTab("avatar");
                          } catch { /* ignore */ } finally {
                            setToAvatarLoading(false);
                          }
                        }}
                        style={{ ...actionButtonStyle, flex: 1, minWidth: 100, background: toAvatarLoading ? "#555" : "#283a30", color: "#f5f0e8", cursor: toAvatarLoading ? "not-allowed" : "pointer" }}
                      >
                        {toAvatarLoading ? "読み込み中..." : "👤 キャスト登録"}
                      </button>
                      <button
                        onClick={async () => {
                          try {
                            const filename = editResult.split("/").pop() ?? "edit.jpg";
                            const file = await imageUrlToFile(editResult, filename);
                            handleVideoUpload(file);
                            setTab("video");
                          } catch {
                            // ignore
                          }
                        }}
                        style={{ ...actionButtonStyle, flex: 1, minWidth: 100 }}
                      >
                        動画生成へ
                      </button>
                      <button onClick={() => setEditResult(null)} style={{ ...smallButtonStyle, flex: 1, minWidth: 100 }}>
                        結果をクリア
                      </button>
                    </div>
                  </div>
                ) : null}

                {editResults.length > 1 ? (
                  <div id="edit-results-anchor" style={{ marginTop: 20, scrollMarginTop: 64 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 10 }}>編集後（{editResults.length}枚）</div>
                    <div className="edit-result-grid" style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                      {editResults.map((url, index) => (
                        <div key={url} style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
                          <button
                            type="button"
                            onClick={() => setEditLightbox(url)}
                            aria-label={(index + 1) + "枚目を大きく表示"}
                            style={{ padding: 0, border: "1px solid rgba(255,255,255,0.08)", borderRadius: 10, overflow: "hidden", background: "#000", cursor: "zoom-in", display: "block", width: "100%" }}
                          >
                            <img src={url} alt={"編集後 " + (index + 1)} style={{ width: "100%", maxHeight: 320, objectFit: "contain", display: "block" }} />
                          </button>
                          <div style={{ display: "flex", gap: 6 }}>
                            <button
                              onClick={() => void saveFileAs(url, editFile?.name, "edit-" + (index + 1) + ".jpg")}
                              style={{ ...actionButtonStyle, minWidth: 0 }}
                            >
                              保存
                            </button>
                            <button
                              onClick={() => void useEditResultForFurtherEdit(url)}
                              style={{ ...smallButtonStyle, flex: 1, minWidth: 0 }}
                            >
                              続けて加工
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                    <div style={{ display: "flex", gap: 10, marginTop: 12, flexWrap: "wrap" }}>
                      <button
                        onClick={() => void saveAllEditResults()}
                        disabled={editSavingAll}
                        style={{ ...actionButtonStyle, flex: 2, minWidth: 140, opacity: editSavingAll ? 0.6 : 1, cursor: editSavingAll ? "wait" : "pointer" }}
                      >
                        {editSavingAll ? "保存の準備中..." : "全て保存（" + editResults.length + "枚）"}
                      </button>
                      <button onClick={() => { setEditResults([]); setEditLightbox(null); }} style={{ ...smallButtonStyle, flex: 1, minWidth: 100 }}>
                        結果をクリア
                      </button>
                    </div>
                  </div>
                ) : null}

                {editLightbox ? (
                  <div
                    role="dialog"
                    aria-modal="true"
                    aria-label="編集後の画像"
                    onClick={() => setEditLightbox(null)}
                    style={{ position: "fixed", inset: 0, zIndex: 200, background: "rgba(0,0,0,0.88)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: "16px 12px calc(16px + env(safe-area-inset-bottom))" }}
                  >
                    <img
                      src={editLightbox}
                      alt="編集後（拡大）"
                      onClick={event => event.stopPropagation()}
                      style={{ maxWidth: "100%", maxHeight: "calc(100dvh - 130px)", objectFit: "contain", borderRadius: 8 }}
                    />
                    <div onClick={event => event.stopPropagation()} style={{ display: "flex", gap: 8, width: "100%", maxWidth: 460 }}>
                      <button onClick={() => void saveFileAs(editLightbox, editFile?.name, "edit.jpg")} style={{ ...actionButtonStyle, minWidth: 0 }}>保存</button>
                      <button
                        onClick={() => { const target = editLightbox; setEditLightbox(null); void useEditResultForFurtherEdit(target); }}
                        style={{ ...smallButtonStyle, flex: 1, minWidth: 0 }}
                      >
                        続けて加工
                      </button>
                      <button onClick={() => setEditLightbox(null)} style={{ ...smallButtonStyle, flex: 1, minWidth: 0 }}>閉じる</button>
                    </div>
                  </div>
                ) : null}
              </DropZone>

              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>モデル</div>
                  <div style={buttonRowStyle}>
                    {([
                      { id: "seedream55", label: "Seedream 5.5 Spicy", desc: "おすすめ・顔維持が得意" },
                      { id: "grok", label: "Grok Imagine 2.0", desc: "高品質・高速" },
                      { id: "qwen", label: "Qwen Image Edit 2.0", desc: "顔保持が得意" },
                      { id: "seedream", label: "Seedream v5 Pro", desc: "顔維持・高精度編集" },
                      { id: "flux", label: "FLUX.1 Kontext", desc: "顔・体型維持に強い" },
                    ] as { id: EditModel; label: string; desc: string }[]).map(m => (
                      <button
                        key={m.id}
                        onClick={() => setEditModel(m.id)}
                        style={{ ...choiceButtonStyle(editModel === m.id), display: "flex", flexDirection: "column", alignItems: "center", gap: 2, padding: "8px 14px" }}
                      >
                        <span style={{ fontWeight: 600, fontSize: 12 }}>{m.label}</span>
                        <span style={{ fontSize: 10, opacity: 0.75 }}>{m.desc}</span>
                      </button>
                    ))}
                  </div>
                  <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>
                    {editModel === "seedream55"
                        ? "接続先: Siray / bytedance/seedream-5.5-i2i-spicy"
                        : editModel === "qwen"
                        ? "接続先: fal.ai / fal-ai/qwen-image-2/edit"
                        : editModel === "seedream"
                          ? "接続先: fal.ai / bytedance/seedream/v5/pro/edit"
                          : editModel === "flux"
                            ? "接続先: fal.ai / fal-ai/flux-pro/kontext/multi"
                            : "接続先: Siray / x-ai/grok-imagine-image-2-i2i"}
                    ・料金目安: {editTabCredits(editModel, editModel === "grok" || editModel === "seedream55" ? editResolution : "2k", 1 + editRefFiles.length)}クレジット{editOutputCount > 1 ? "/枚" : ""}
                  </div>
                </div>

                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>プロンプト</div>
                  <textarea
                    value={editPrompt}
                    onChange={event => setEditPrompt(event.target.value)}
                    rows={5}
                    style={{
                      width: "100%",
                      padding: "10px 12px",
                      borderRadius: 8,
                      background: "rgba(0,0,0,0.08)",
                      border: "1px solid #a89e8e",
                      color: "#111",
                      fontSize: 12,
                      fontFamily: "inherit",
                      resize: "vertical",
                    }}
                  />
                  <FavoritesPanel
                    currentPrompt={editPrompt}
                    panelId="edit"
                    kind="image"
                    favorites={promptFavorites}
                    openFor={favoritesOpenFor}
                    onToggle={id => setFavoritesOpenFor(prev => prev === id ? null : id)}
                  onClose={() => setFavoritesOpenFor(null)}
                    onAdd={addFavorite}
                    onRemove={removeFavorite}
                    onMove={moveFavorite}
                  onImported={loadFavorites}
                    onSelect={p => setEditPrompt(p)}
                  />
                  <BlockedKeywordWarning prompt={editPrompt} keywords={blockedKeywords} />
                </div>

                <div style={panelStyle}>
                  <div id="edit-aspect-ratio-label" style={sectionLabelStyle}>サイズ（縦横比）</div>
                  <AspectRatioSelect value={editAspectRatio} onChange={setEditAspectRatio} labelId="edit-aspect-ratio-label" />
                  <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>
                    {editAspectRatio === "auto"
                      ? "元画像の縦横比に合わせて出力します。"
                      : "出力を " + editAspectRatio + " の比率にします。元画像と比率が違う場合は、はみ出す部分が描き足し・切り取りになることがあります。"}
                    {editModel === "grok" && editAspectRatio === "21:9" ? (
                      <div style={{ marginTop: 4 }}>※Grok Imagine 2.0 は 21:9 に対応していないため、一番近い 20:9 で出力します。</div>
                    ) : null}
                  </div>
                </div>

                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>解像度</div>
                  <div style={buttonRowStyle}>
                    {(["1k", "2k"] as EditResolution[]).map(resolution => (
                      <button
                        key={resolution}
                        onClick={() => setEditResolution(resolution)}
                        style={choiceButtonStyle(editResolution === resolution)}
                      >
                        {resolution}
                      </button>
                    ))}
                  </div>
                  <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>
                    料金目安: {editOutputCount > 1
                      ? "1枚" + editTabCredits(editModel, editModel === "grok" || editModel === "seedream55" ? editResolution : "2k", 1 + editRefFiles.length) + "クレジット × " + editOutputCount + "枚 = " + editTabCredits(editModel, editModel === "grok" || editModel === "seedream55" ? editResolution : "2k", 1 + editRefFiles.length) * editOutputCount + "クレジット"
                      : editTabCredits(editModel, editModel === "grok" || editModel === "seedream55" ? editResolution : "2k", 1 + editRefFiles.length) + "クレジット"}。{editModel === "seedream55" || editModel === "seedream" || editModel === "qwen"
                      ? "顔を保ったまま編集するのが得意です（まれに顔が変わることがあります）。"
                      : "顔をできるだけ保つ指定を入れています（まれに顔が変わることがあります）。"}
                    {/* fal.ai 経由のモデルのときだけ表示（Seedream 5.5 Spicy と Grok Imagine 2.0 は Siray 経由） */}
                    {editModel !== "seedream55" && editModel !== "grok" ? (
                      <div style={{ marginTop: 4, fontSize: 10, color: "#8a8072" }}>
                        ※露出の多い編集は fal.ai 側のフィルターで弾かれることがあります。
                      </div>
                    ) : null}
                  </div>
                </div>
                <div style={panelStyle}>
                  <div id="edit-output-count-label" style={sectionLabelStyle}>出力枚数</div>
                  <div role="group" aria-labelledby="edit-output-count-label" style={buttonRowStyle}>
                    {([1, 2, 3, 4] as const).map(count => (
                      <button
                        key={count}
                        onClick={() => setEditOutputCount(count)}
                        aria-pressed={editOutputCount === count}
                        style={{ ...choiceButtonStyle(editOutputCount === count), minWidth: 56 }}
                      >
                        {count}枚
                      </button>
                    ))}
                  </div>
                  <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>
                    {editOutputCount > 1
                      ? editOutputCount + "枚を同時に生成します。料金は成功した枚数ぶんだけかかります（失敗した分は消費されません）。"
                      : "1回で最大4枚まで同時に生成できます。"}
                  </div>
                </div>

                <div style={panelStyle}>
                  {editStatus ? (
                    <div
                      style={{
                        marginBottom: 12,
                        fontSize: 12,
                        color: editStatus.includes("失敗") || editStatus.includes("Error") || editStatus.includes("できません") ? "#e06060" : "#4a8a6a",
                        background: "rgba(0,0,0,0.06)",
                        borderRadius: 8,
                        padding: "8px 12px",
                      }}
                    >
                      {editLoading ? <LoadingExperience label={editStatus} detail="少し時間がかかる場合があります。" compact /> : editStatus}
                    </div>
                  ) : null}
                  <button
                    onClick={() => void submitEdit()}
                    disabled={!editFile || !editPrompt.trim() || editLoading}
                    style={{
                      ...actionButtonStyle,
                      width: "100%",
                      opacity: !editFile || !editPrompt.trim() || editLoading ? 0.5 : 1,
                      cursor: !editFile || !editPrompt.trim() || editLoading ? "not-allowed" : "pointer",
                    }}
                  >
                    {editLoading ? "編集中..." : editOutputCount > 1
                      ? "画像編集する（" + editOutputCount + "枚・" + editTabCredits(editModel, editModel === "grok" || editModel === "seedream55" ? editResolution : "2k", 1 + editRefFiles.length) * editOutputCount + "クレジット）"
                      : "画像編集する"}
                  </button>
                  <button onClick={resetEdit} style={{ ...smallButtonStyle, width: "100%", marginTop: 10 }}>
                    リセット
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {tab === "faceswap" ? (
            <div className="layout-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 0.85fr)", gap: 20 }}>
              {/* 左カラム：画像アップロード */}
              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                {/* 顔画像 */}
                <DropZone onFile={file => { setFaceFile(file); setFaceSrc(URL.createObjectURL(file)); setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null); setFaceswapStatus(""); }} style={panelStyle}>
                  <div style={sectionLabelStyle}>顔画像（元の顔）</div>
                  <button type="button" disabled={faceswapLoading} style={{ ...uploadButtonStyle, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "faceswap-face", castId: null })}>
                    顔画像を選択する（端末 / キャスト / ★お気に入り）
                  </button>
                  <input
                    id="faceswap-face-file"
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={e => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      setFaceFile(file);
                      setFaceSrc(URL.createObjectURL(file));
                      setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null);
                      setFaceswapStatus("");
                      e.target.value = "";
                    }}
                  />
                  {faceSrc && (
                    <div style={{ marginTop: 12, borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)" }}>
                      <img src={faceSrc} alt="顔画像" style={{ width: "100%", maxHeight: 280, objectFit: "contain", display: "block" }} />
                    </div>
                  )}
                </DropZone>

                {/* 体画像 */}
                <DropZone onFile={file => { setTargetFile(file); setTargetSrc(URL.createObjectURL(file)); setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null); setFaceswapStatus(""); }} style={panelStyle}>
                  <div style={sectionLabelStyle}>体画像（合成先）</div>
                  <button type="button" disabled={faceswapLoading} style={{ ...uploadButtonStyle, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "faceswap-body", castId: null })}>
                    体画像を選択する（端末 / キャスト / ★お気に入り）
                  </button>
                  <input
                    id="faceswap-body-file"
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={e => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      setTargetFile(file);
                      setTargetSrc(URL.createObjectURL(file));
                      setFaceswapResult(null); setFaceswapResults([]); setFaceswapLightbox(null);
                      setFaceswapStatus("");
                      e.target.value = "";
                    }}
                  />
                  {targetSrc && (
                    <div style={{ marginTop: 12, borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)", position: "relative" }}>
                      <img src={targetSrc} alt="体画像" style={{ width: "100%", maxHeight: 280, objectFit: "contain", display: "block" }} />
                      {faceswapLoading && (
                        <LoadingExperience label="顔ハメ処理中" detail={faceswapStatus || "合成しています。"} overlay />
                      )}
                    </div>
                  )}
                </DropZone>

                {/* 結果 */}
                {faceswapResult && (
                  <div id="faceswap-result-anchor" style={{ ...panelStyle, scrollMarginTop: 64 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 10 }}>合成結果</div>
                    <div style={{ borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)" }}>
                      <img src={faceswapResult} alt="合成結果" style={{ width: "100%", objectFit: "contain", display: "block" }} />
                    </div>
                    <div style={{ display: "flex", gap: 10, marginTop: 10 }}>
                      <button
                        onClick={() => void saveFileAs(faceswapResult, undefined, "faceswap.jpg")}
                        style={{ ...actionButtonStyle, textDecoration: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", flex: 1 }}
                      >
                        ダウンロード
                      </button>
                      <button
                        disabled={toAvatarLoading}
                        onClick={() => void sendFaceswapResultToAvatar(faceswapResult)}
                        style={{ ...actionButtonStyle, flex: 1, background: toAvatarLoading ? "#555" : "#283a30", color: "#f5f0e8", cursor: toAvatarLoading ? "not-allowed" : "pointer" }}
                      >
                        {toAvatarLoading ? "読み込み中..." : "👤 キャスト登録"}
                      </button>
                      <button
                        onClick={() => { handleVideoUpload(targetFile!); setTab("video"); }}
                        disabled={!targetFile}
                        style={{ ...smallButtonStyle, flex: 1, background: "#3a3028", color: "#f5f0e8" }}
                      >
                        ▶ 動画生成
                      </button>
                    </div>
                    <button onClick={() => setFaceswapResult(null)} style={{ ...smallButtonStyle, width: "100%", marginTop: 8 }}>
                      結果をクリア
                    </button>
                  </div>
                )}

                {faceswapResults.length > 1 && (
                  <div id="faceswap-results-anchor" style={{ ...panelStyle, scrollMarginTop: 64 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 10 }}>合成結果（{faceswapResults.length}枚）</div>
                    <div className="edit-result-grid" style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                      {faceswapResults.map((url, index) => (
                        <div key={url + "-" + index} style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
                          <button
                            type="button"
                            onClick={() => setFaceswapLightbox(url)}
                            aria-label={(index + 1) + "枚目を大きく表示"}
                            style={{ padding: 0, border: "1px solid rgba(255,255,255,0.08)", borderRadius: 10, overflow: "hidden", background: "#000", cursor: "zoom-in", display: "block", width: "100%" }}
                          >
                            <img src={url} alt={"合成結果 " + (index + 1)} style={{ width: "100%", maxHeight: 320, objectFit: "contain", display: "block" }} />
                          </button>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            <button
                              onClick={() => void saveFileAs(url, undefined, "faceswap-" + (index + 1) + ".jpg")}
                              style={{ ...actionButtonStyle, minWidth: 0 }}
                            >
                              ダウンロード
                            </button>
                            <button
                              disabled={toAvatarLoading}
                              onClick={() => void sendFaceswapResultToAvatar(url)}
                              style={{ ...actionButtonStyle, flex: 1, minWidth: 0, background: toAvatarLoading ? "#555" : "#283a30", color: "#f5f0e8", cursor: toAvatarLoading ? "not-allowed" : "pointer" }}
                            >
                              {toAvatarLoading ? "読み込み中..." : "👤 キャスト登録"}
                            </button>
                            <button
                              onClick={() => { handleVideoUpload(targetFile!); setTab("video"); }}
                              disabled={!targetFile}
                              style={{ ...smallButtonStyle, flex: 1, minWidth: 0, background: "#3a3028", color: "#f5f0e8" }}
                            >
                              ▶ 動画生成
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                    <div style={{ display: "flex", gap: 10, marginTop: 12, flexWrap: "wrap" }}>
                      <button
                        onClick={() => void saveAllFaceswapResults()}
                        disabled={faceswapSavingAll}
                        style={{ ...actionButtonStyle, flex: 2, minWidth: 140, opacity: faceswapSavingAll ? 0.6 : 1, cursor: faceswapSavingAll ? "wait" : "pointer" }}
                      >
                        {faceswapSavingAll ? "保存の準備中..." : "全て保存（" + faceswapResults.length + "枚）"}
                      </button>
                      <button onClick={() => { setFaceswapResults([]); setFaceswapLightbox(null); }} style={{ ...smallButtonStyle, flex: 1, minWidth: 100 }}>
                        結果をクリア
                      </button>
                    </div>
                  </div>
                )}

                {faceswapLightbox ? (
                  <div
                    role="dialog"
                    aria-modal="true"
                    aria-label="合成結果の画像"
                    onClick={() => setFaceswapLightbox(null)}
                    style={{ position: "fixed", inset: 0, zIndex: 200, background: "rgba(0,0,0,0.88)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: "16px 12px calc(16px + env(safe-area-inset-bottom))" }}
                  >
                    <img
                      src={faceswapLightbox}
                      alt="合成結果（拡大）"
                      onClick={event => event.stopPropagation()}
                      style={{ maxWidth: "100%", maxHeight: "calc(100dvh - 130px)", objectFit: "contain", borderRadius: 8 }}
                    />
                    <div onClick={event => event.stopPropagation()} style={{ display: "flex", gap: 8, width: "100%", maxWidth: 460, flexWrap: "wrap" }}>
                      <button onClick={() => void saveFileAs(faceswapLightbox, undefined, "faceswap.jpg")} style={{ ...actionButtonStyle, minWidth: 0 }}>ダウンロード</button>
                      <button
                        disabled={toAvatarLoading}
                        onClick={() => { const target = faceswapLightbox; setFaceswapLightbox(null); void sendFaceswapResultToAvatar(target); }}
                        style={{ ...actionButtonStyle, flex: 1, minWidth: 0, background: toAvatarLoading ? "#555" : "#283a30", color: "#f5f0e8" }}
                      >
                        {toAvatarLoading ? "読み込み中..." : "👤 キャスト登録"}
                      </button>
                      <button
                        onClick={() => { setFaceswapLightbox(null); handleVideoUpload(targetFile!); setTab("video"); }}
                        disabled={!targetFile}
                        style={{ ...smallButtonStyle, flex: 1, minWidth: 0, background: "#3a3028", color: "#f5f0e8" }}
                      >
                        ▶ 動画生成
                      </button>
                      <button onClick={() => setFaceswapLightbox(null)} style={{ ...smallButtonStyle, flex: 1, minWidth: 0 }}>閉じる</button>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* 右カラム：設定 */}
              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                <div style={panelStyle}>
                  {faceswapStatus && (
                    <div
                      style={{
                        marginBottom: 12,
                        fontSize: 12,
                        color: faceswapStatus.includes("失敗") || faceswapStatus.includes("エラー") || faceswapStatus.includes("不足") || faceswapStatus.includes("できませんでした") || faceswapStatus.includes("タイムアウト") ? "#e06060" : faceswapStatus === "完成！" ? "#4a8a6a" : "#6a6258",
                        background: "rgba(0,0,0,0.06)",
                        borderRadius: 8,
                        padding: "8px 12px",
                        overflowWrap: "anywhere",
                        wordBreak: "break-word",
                      }}
                    >
                      {faceswapStatus}
                    </div>
                  )}

                  <div style={{ ...sectionLabelStyle, marginBottom: 8 }}>モデル</div>
                  <div style={buttonRowStyle}>
                    {FACESWAP_MODELS.map(m => (
                      <button
                        key={m.id}
                        onClick={() => setFaceswapAiModel(m.id)}
                        disabled={faceswapLoading}
                        style={{ ...choiceButtonStyle(faceswapAiModel === m.id), fontSize: 12 }}
                      >
                        {m.label}{m.id === "seedream55" ? "（おすすめ）" : ""}
                      </button>
                    ))}
                  </div>
                  <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258", lineHeight: 1.6 }}>
                    {FACESWAP_MODELS.find(m => m.id === faceswapAiModel)?.desc}
                  </div>

                  {faceswapAiModel !== "venice_qwen_edit" && (
                    <div style={{ marginTop: 14 }}>
                      <div style={{ ...sectionLabelStyle, marginBottom: 8 }}>解像度</div>
                      <div style={buttonRowStyle}>
                        {(["1k", "2k"] as EditResolution[]).map(r => (
                          <button
                            key={r}
                            onClick={() => setFaceswapResolution(r)}
                            disabled={faceswapLoading}
                            style={{ ...choiceButtonStyle(faceswapResolution === r), fontSize: 12 }}
                          >
                            {r.toUpperCase()}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div style={{ marginTop: 14 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 8 }}>
                      <div style={sectionLabelStyle}>追加プロンプト（任意）</div>
                      {faceswapCustomPrompt && (
                        <button
                          type="button"
                          onClick={() => setFaceswapCustomPrompt("")}
                          disabled={faceswapLoading}
                          style={{ ...smallButtonStyle, padding: "3px 8px", fontSize: 10 }}
                        >
                          クリア
                        </button>
                      )}
                    </div>
                    <textarea
                      value={faceswapCustomPrompt}
                      onChange={event => setFaceswapCustomPrompt(event.target.value)}
                      disabled={faceswapLoading}
                      maxLength={FACESWAP_CUSTOM_PROMPT_MAX}
                      rows={3}
                      placeholder="例: 笑顔にして、髪型は体画像のまま、目線をカメラに向けて、明るめの照明で（空欄なら標準の頭部合成のみ）"
                      style={{
                        width: "100%",
                        padding: "10px 12px",
                        borderRadius: 8,
                        background: "rgba(0,0,0,0.08)",
                        border: "1px solid #a89e8e",
                        color: "#111",
                        fontSize: 12,
                        fontFamily: "inherit",
                        resize: "vertical",
                        boxSizing: "border-box",
                      }}
                    />
                    <div style={{ marginTop: 6, fontSize: 11, color: "#6a6258", lineHeight: 1.6, display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <span>空欄のままなら標準の頭部合成のみ実行します（日本語・英語どちらもOK／追加クレジットなし）。</span>
                      <span style={{ flexShrink: 0 }}>{faceswapCustomPrompt.length}/{FACESWAP_CUSTOM_PROMPT_MAX}</span>
                    </div>
                  </div>

                  <div style={{ marginTop: 14 }}>
                    <div id="faceswap-output-count-label" style={{ ...sectionLabelStyle, marginBottom: 8 }}>出力枚数</div>
                    <div role="group" aria-labelledby="faceswap-output-count-label" style={buttonRowStyle}>
                      {([1, 2, 3, 4] as const).map(count => (
                        <button
                          key={count}
                          onClick={() => setFaceswapOutputCount(count)}
                          disabled={faceswapLoading}
                          aria-pressed={faceswapOutputCount === count}
                          style={{ ...choiceButtonStyle(faceswapOutputCount === count), minWidth: 56 }}
                        >
                          {count}枚
                        </button>
                      ))}
                    </div>
                    <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>
                      {faceswapOutputCount > 1
                        ? faceswapOutputCount + "枚を同時に生成します。料金は成功した枚数ぶんだけかかります（失敗した分は消費されません）。"
                        : "1回で最大4枚まで同時に生成できます。"}
                    </div>
                  </div>

                  <div style={{ marginTop: 12, fontSize: 11, color: "#6a6258", lineHeight: 1.7 }}>
                    料金目安: {faceswapOutputCount > 1
                      ? "1枚あたり " + faceswapUnitCredits + "クレジット × " + faceswapOutputCount + "枚 = " + faceswapUnitCredits * faceswapOutputCount + "クレジット（成功した枚数分のみ消費）"
                      : faceswapUnitCredits + "クレジット（失敗した場合は消費されません）"}
                  </div>

                  <button
                    onClick={() => void runHeadSwapComposite()}
                    disabled={!faceFile || !targetFile || faceswapLoading}
                    style={{
                      ...actionButtonStyle,
                      width: "100%",
                      marginTop: 10,
                      opacity: !faceFile || !targetFile || faceswapLoading ? 0.5 : 1,
                      cursor: !faceFile || !targetFile || faceswapLoading ? "not-allowed" : "pointer",
                    }}
                  >
                    {faceswapLoading ? "処理中..." : faceswapOutputCount > 1
                      ? "頭部を合成する（" + faceswapOutputCount + "枚・" + faceswapUnitCredits * faceswapOutputCount + "クレジット）"
                      : "頭部を合成する"}
                  </button>
                  <div style={{ marginTop: 6, fontSize: 11, color: "#6a6258" }}>
                    体画像の体・ポーズ・服装・背景はそのままに、首から上（顔・髪型・髪色）を顔画像の頭部に置き換えて自然に合成します
                  </div>

                  <button onClick={resetFaceswap} style={{ ...smallButtonStyle, width: "100%", marginTop: 16 }}>
                    リセット
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {tab === "video" ? (
            <div className="layout-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 0.85fr)", gap: 20 }}>
              <DropZone onFile={file => handleVideoUpload(file)} style={panelStyle}>
                <div style={sectionLabelStyle}>元画像</div>
                <button type="button" style={{ ...uploadButtonStyle, fontFamily: "inherit" }} onClick={() => setCastPicker({ target: "video", castId: null })}>
                  画像を選択する（端末 / キャスト / ★お気に入り）
                </button>
                <input
                  id="video-source-file"
                  type="file"
                  accept="image/*"
                  style={{ display: "none" }}
                  onChange={e => {
                    if (e.target.files?.[0]) handleVideoUpload(e.target.files[0]);
                    e.target.value = "";
                  }}
                />

                {avatars.length > 0 ? (
                  <div style={{ marginTop: 14 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 8 }}>登録済みキャストから選択</div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(118px, 1fr))", gap: 10 }}>
                      {avatars.map(avatar => (
                        <button
                          key={`video-${avatar.id}`}
                          onClick={() => setCastPicker({ target: "video", castId: avatar.id })}
                          disabled={!avatar.face_image_url || videoLoading}
                          style={{
                            padding: 0,
                            overflow: "hidden",
                            borderRadius: 10,
                            border: "1px solid #a89e8e",
                            background: "rgba(0,0,0,0.06)",
                            cursor: !avatar.face_image_url || videoLoading ? "not-allowed" : "pointer",
                            opacity: !avatar.face_image_url || videoLoading ? 0.5 : 1,
                            textAlign: "left",
                            fontFamily: "inherit",
                          }}
                        >
                          <div style={{ aspectRatio: "1 / 1", background: "#111" }}>
                            {avatar.face_image_url ? (
                              <img src={avatar.face_image_url} alt={avatar.name} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                            ) : null}
                          </div>
                          <div style={{ padding: "8px 9px", color: "#111", fontSize: 11, fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {avatar.name}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div style={{ marginTop: 10, fontSize: 11, color: "#6a6258" }}>
                    キャスト登録すると、ここから画像を選べます。
                  </div>
                )}

                {videoSrc && (
                  <div style={{ marginTop: 14, borderRadius: 10, overflow: "hidden", background: "#000", border: "1px solid rgba(255,255,255,0.08)", position: "relative" }}>
                    <img src={videoSrc} alt="元画像" style={{ width: "100%", maxHeight: 360, objectFit: "contain", display: "block" }} />
                    {videoLoading ? (
                      <LoadingExperience label="動画を生成中" detail={videoStatus || "動きを作っています。"} overlay />
                    ) : null}
                  </div>
                )}

                {videoModel === "siray_wan30" && (
                  <VideoFrameModePanel
                    mode={videoImageMode}
                    onModeChange={setVideoImageMode}
                    endImage={videoEndImage}
                    onEndImageChange={setVideoEndImage}
                    message={videoFrameMessage}
                    onMessage={setVideoFrameMessage}
                    disabled={videoLoading}
                    onRequestEndImage={() => setCastPicker({ target: "video-end", castId: null })}
                  />
                )}

                {videoModel === "siray_wan30" && !videoStartFrame && (
                  <VideoRefPanel
                    mainImage={videoFile}
                    extraImages={videoExtraImages}
                    refVideos={videoRefVideos}
                    disabled={videoLoading}
                    message={videoRefMessage}
                    onMessage={setVideoRefMessage}
                    onExtraImagesChange={setVideoExtraImages}
                    onRefVideosChange={setVideoRefVideos}
                    refAudios={videoRefAudios}
                    onRefAudiosChange={setVideoRefAudios}
                    onPromoteImage={promoteVideoExtraImage}
                    onRequestAddImages={() => setCastPicker({ target: "video-ref", castId: null })}
                    onRequestAddVideos={() => setCastPicker({ target: "video-ref-video", castId: null })}
                    incomingVideos={videoPickedRefVideos}
                    onIncomingVideosConsumed={() => setVideoPickedRefVideos(null)}
                  />
                )}

                {videoResult && (
                  <div id="video-result-anchor" style={{ marginTop: 20, scrollMarginTop: 64 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 10 }}>生成された動画</div>
                    <video
                      src={videoResult}
                      controls
                      autoPlay
                      loop
                      style={{ width: "100%", borderRadius: 10, background: "#000" }}
                    />
                    <div style={{ display: "flex", gap: 10, marginTop: 10 }}>
                      <button
                        onClick={() => void saveFileAs(videoResult, undefined, "video.mp4")}
                        style={{ ...actionButtonStyle, textDecoration: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", flex: 1 }}
                      >
                        ダウンロード
                      </button>
                      <button
                        onClick={() => { setVideoResult(null); setVideoResultSeed(null); setVideoResultParams(null); setVideoStatus(""); }}
                        style={{ ...smallButtonStyle, flex: 1 }}
                      >
                        クリア
                      </button>
                    </div>
                    {videoModel === "siray_wan30" && videoResultSeed != null && (
                      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 10, fontSize: 12, color: "#111" }}>
                        <span>シード: <b>{videoResultSeed}</b></span>
                        <button
                          type="button"
                          onClick={() => void navigator.clipboard?.writeText(String(videoResultSeed)).catch(() => undefined)}
                          style={smallButtonStyle}
                        >
                          コピー
                        </button>
                        <button
                          type="button"
                          disabled={videoLoading}
                          onClick={() => regenerateVideoWithSettings(videoResultParams ?? { model: "siray_wan30", seed: videoResultSeed })}
                          style={{ ...smallButtonStyle, background: "#3a3028", color: "#f5f0e8" }}
                        >
                          同じ設定で再生成
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* stitch 30秒プレーヤー */}
                {(videoStitchPart1 || videoStitchPart2) && (
                  <div id="video-stitch-anchor" style={{ marginTop: 20, scrollMarginTop: 64 }}>
                    <div style={{ ...sectionLabelStyle, marginBottom: 10 }}>
                      30秒動画（{videoStitchPart1 && videoStitchPart2 ? "2本完成" : videoStitchPart1 ? "1本目完成・2本目生成中" : "2本目完成・1本目生成中"}）
                    </div>
                    {videoStitchPart1 && (
                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 11, color: "#6a6258", marginBottom: 4 }}>1本目（0〜15秒）</div>
                        <video src={videoStitchPart1} controls style={{ width: "100%", borderRadius: 10, background: "#000" }} />
                        <button
                          onClick={() => void saveFileAs(videoStitchPart1, undefined, "video_part1.mp4")}
                          style={{ ...smallButtonStyle, width: "100%", marginTop: 6 }}
                        >
                          1本目を保存
                        </button>
                      </div>
                    )}
                    {videoStitchPart2 && (
                      <div>
                        <div style={{ fontSize: 11, color: "#6a6258", marginBottom: 4 }}>2本目（15〜30秒）</div>
                        <video src={videoStitchPart2} controls style={{ width: "100%", borderRadius: 10, background: "#000" }} />
                        <button
                          onClick={() => void saveFileAs(videoStitchPart2, undefined, "video_part2.mp4")}
                          style={{ ...smallButtonStyle, width: "100%", marginTop: 6 }}
                        >
                          2本目を保存
                        </button>
                      </div>
                    )}
                    <button
                      onClick={() => { setVideoStitchPart1(null); setVideoStitchPart2(null); setVideoStitchStatus(""); setVideoStatus(""); }}
                      style={{ ...smallButtonStyle, width: "100%", marginTop: 10 }}
                    >
                      クリア
                    </button>
                  </div>
                )}
              </DropZone>

              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>モデル</div>
                  <div style={buttonRowStyle}>
                    {(["grok", "grok_v15", "seedance", "siray_wan30"] as VideoModel[]).map(id => (
                      <button
                        key={id}
                        onClick={() => {
                          setVideoModel(id);
                          // Grokは最大10秒なので15秒選択中なら10秒に戻す
                          if (id === "grok" && videoDuration === 15) setVideoDuration(10);
                          // 5/10/15 以外の秒数（Wan-3.0 の細かい指定）は他モデルでは使えないので 5 秒に戻す
                          if (id !== "siray_wan30" && ![5, 10, 15].includes(videoDuration)) setVideoDuration(5);
                          // Wan-3.0 以外は 1080p 非対応なので選択中なら 720p に戻す
                          if (id !== "siray_wan30" && videoResolution === "1080p") setVideoResolution("720p");
                          // Grok以外に切り替えたらstitchモードをリセット
                          if (id !== "grok_v15") setVideoStitchMode(false);
                        }}
                        style={choiceButtonStyle(videoModel === id)}
                      >
                        {id === "grok" ? "Grok" : id === "grok_v15" ? "Grok v1.5" : id === "seedance" ? "Seedance 2" : "Wan-3.0"}
                      </button>
                    ))}
                  </div>
                  <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258" }}>
                    {videoModel === "grok"
                      ? "xAI Grok Imagine — 高速生成"
                      : videoModel === "grok_v15"
                        ? "xAI Grok Imagine v1.5 — 高品質・30秒ステッチ対応"
                        : videoModel === "seedance"
                          ? "ByteDance Seedance 2.0 Fast — 音声付き生成"
                          : videoStartFrame
                            ? "Siray Wan-3.0 i2v — 元画像をスタートフレームにして動画生成（エンド画像は任意） · 2〜30秒 · 480p/720p/1080p対応"
                            : "Siray Wan-3.0 ref2v — 参照画像（最大10枚）・参照動画（最大5本）から動画生成 · 2〜30秒 · 480p/720p/1080p対応"}
                  </div>
                </div>

                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>プロンプト</div>
                  <textarea
                    value={videoPrompt}
                    onChange={e => setVideoPrompt(e.target.value)}
                    rows={3}
                    style={{
                      width: "100%",
                      padding: "10px 12px",
                      borderRadius: 8,
                      background: "rgba(0,0,0,0.08)",
                      border: "1px solid #a89e8e",
                      color: "#111",
                      fontSize: 12,
                      fontFamily: "inherit",
                      resize: "vertical",
                    }}
                  />
                  <FavoritesPanel
                    currentPrompt={videoPrompt}
                    panelId="video"
                    kind="video"
                    favorites={promptFavorites}
                    openFor={favoritesOpenFor}
                    onToggle={id => setFavoritesOpenFor(prev => prev === id ? null : id)}
                  onClose={() => setFavoritesOpenFor(null)}
                    onAdd={addFavorite}
                    onRemove={removeFavorite}
                    onMove={moveFavorite}
                  onImported={loadFavorites}
                    onSelect={p => setVideoPrompt(p)}
                  />
                  <BlockedKeywordWarning prompt={videoPrompt} keywords={blockedKeywords} />
                </div>

                {videoModel === "siray_wan30" && (
                  <div style={panelStyle}>
                    <div style={sectionLabelStyle}>動画設定のお気に入り</div>
                    <VideoPresetPanel
                      presets={videoPresets}
                      currentSettings={{
                        resolution: videoResolution,
                        duration: videoDuration,
                        audio: videoAudioEnabled,
                        promptExpansion: videoPromptExpansion,
                        seedFixed: videoSeedFixed && videoSeedText.trim() !== "",
                        seed: videoSeedFixed ? videoSeedText.trim() : "",
                        imageMode: videoImageMode,
                      }}
                      currentPrompt={videoPrompt}
                      disabled={videoLoading}
                      onSave={saveVideoPreset}
                      onApply={applyVideoPreset}
                      onRename={renameVideoPreset}
                      onDelete={deleteVideoPreset}
                    />
                  </div>
                )}

                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>尺{videoModel === "siray_wan30" ? "（" + WAN_MIN_DURATION + "〜" + WAN_MAX_DURATION + "秒・1秒刻み）" : ""}</div>
                  {videoModel === "siray_wan30" ? (
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <button
                          type="button"
                          aria-label="1秒短くする"
                          disabled={videoDuration <= WAN_MIN_DURATION}
                          onClick={() => setVideoDuration(d => Math.max(WAN_MIN_DURATION, d - 1))}
                          style={{ ...smallButtonStyle, minWidth: 44, minHeight: 44, fontSize: 18, opacity: videoDuration <= WAN_MIN_DURATION ? 0.4 : 1 }}
                        >
                          −
                        </button>
                        <div style={{ flex: 1, textAlign: "center", fontSize: 22, fontWeight: 600, color: "#111" }}>
                          {videoDuration}<span style={{ fontSize: 13, fontWeight: 500 }}> 秒</span>
                        </div>
                        <button
                          type="button"
                          aria-label="1秒長くする"
                          disabled={videoDuration >= WAN_MAX_DURATION}
                          onClick={() => setVideoDuration(d => Math.min(WAN_MAX_DURATION, d + 1))}
                          style={{ ...smallButtonStyle, minWidth: 44, minHeight: 44, fontSize: 18, opacity: videoDuration >= WAN_MAX_DURATION ? 0.4 : 1 }}
                        >
                          ＋
                        </button>
                      </div>
                      <input
                        type="range"
                        min={WAN_MIN_DURATION}
                        max={WAN_MAX_DURATION}
                        step={1}
                        value={videoDuration}
                        onChange={e => setVideoDuration(Number(e.target.value))}
                        aria-label="動画の長さ（秒）"
                        style={{ width: "100%", marginTop: 8, accentColor: "#c9a84c", height: 32 }}
                      />
                      <div style={{ ...buttonRowStyle, marginTop: 6 }}>
                        {[3, 5, 10, 15, 20, 30].map(d => (
                          <button
                            key={d}
                            type="button"
                            onClick={() => setVideoDuration(d)}
                            style={{ ...choiceButtonStyle(videoDuration === d), minWidth: 48, padding: "6px 0", fontSize: 11 }}
                          >
                            {d}秒
                          </button>
                        ))}
                      </div>
                      {videoModel === "siray_wan30" && !videoStartFrame && videoRefVideos.length > 0 &&
                        videoRefVideoSec + videoDuration > WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC + REF_DURATION_TOLERANCE_SEC && (
                        <div style={{ marginTop: 8, fontSize: 11, color: "#b03a3a", lineHeight: 1.6 }}>
                          参照動画を入れるときは、参照動画の合計と出力の長さを合わせて {WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC}秒までです
                          （参照動画 {videoRefVideoSec.toFixed(1)}秒 + 出力 {videoDuration}秒）。
                          出力の長さを {Math.max(WAN_MIN_DURATION, Math.floor(WAN_INPUT_VIDEO_PLUS_OUTPUT_MAX_SEC - videoRefVideoSec))}秒以下にするか、参照動画を短くしてね。
                        </div>
                      )}
                    </div>
                  ) : (
                  <div style={buttonRowStyle}>
                    {[5, 10, 15].map(d => {
                      const disabled = videoModel === "grok" && d === 15;
                      return (
                        <button
                          key={d}
                          disabled={disabled}
                          onClick={() => !disabled && setVideoDuration(d)}
                          style={{
                            ...choiceButtonStyle(videoDuration === d),
                            opacity: disabled ? 0.35 : 1,
                            cursor: disabled ? "not-allowed" : "pointer",
                          }}
                        >
                          {d}秒{disabled ? " ✕" : ""}
                        </button>
                      );
                    })}
                  </div>
                  )}
                  {videoModel === "grok" && (
                    <div style={{ marginTop: 6, fontSize: 11, color: "#9b8060" }}>Grokは最大10秒まで</div>
                  )}
                  {videoModel === "grok_v15" && videoDuration === 15 && (
                    <div style={{ marginTop: 10 }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 12, color: "#4a3a28" }}>
                        <input
                          type="checkbox"
                          checked={videoStitchMode}
                          onChange={e => setVideoStitchMode(e.target.checked)}
                          style={{ width: 14, height: 14, accentColor: "#b84242" }}
                        />
                        <span>30秒モード（15秒×2本を連続生成）</span>
                      </label>
                      {videoStitchMode && (
                        <div style={{ marginTop: 4, fontSize: 11, color: "#6a6258" }}>
                          同じ画像・プロンプトで2本生成してシームレスに再生します。推定コスト×2。
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {videoModel === "siray_wan30" && (
                  <div style={panelStyle}>
                    <div style={sectionLabelStyle}>音声</div>
                    <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: videoLoading ? "not-allowed" : "pointer", fontSize: 13, color: "#111", minHeight: 32 }}>
                      <input
                        type="checkbox"
                        checked={videoAudioEnabled}
                        disabled={videoLoading}
                        onChange={e => setVideoAudioEnabled(e.target.checked)}
                        style={{ width: 18, height: 18, accentColor: "#b84242" }}
                      />
                      <span>音声あり{videoAudioEnabled ? "（オン）" : "（オフ・無音）"}</span>
                    </label>
                    <div style={{ marginTop: 6, fontSize: 11, color: "#6a6258", lineHeight: 1.6 }}>
                      オンにすると、効果音・環境音・セリフなどを映像に合わせて生成します。参照動画の音（咀嚼音など）を参考にしてほしいときは、プロンプトに「音は動画1を参考にする」と書いてください。音声をオンにしても料金は変わりません。
                    </div>
                    <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid rgba(0,0,0,0.1)" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: videoLoading ? "not-allowed" : "pointer", fontSize: 13, color: "#111", minHeight: 32 }}>
                        <input
                          type="checkbox"
                          checked={videoPromptExpansion}
                          disabled={videoLoading}
                          onChange={e => setVideoPromptExpansion(e.target.checked)}
                          style={{ width: 18, height: 18, accentColor: "#b84242" }}
                        />
                        <span>プロンプト自動拡張{videoPromptExpansion ? "（オン）" : "（オフ）"}</span>
                      </label>
                      <div style={{ marginTop: 6, fontSize: 11, color: "#6a6258", lineHeight: 1.6 }}>
                        オンにすると、AI がプロンプトをより詳しく書き直してから生成します。オフにすると書いたプロンプトをそのまま使うので、「顔は画像1のまま」のような指示がより忠実に反映されます。料金は変わりません。
                      </div>
                    </div>
                    <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid rgba(0,0,0,0.1)" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: videoLoading ? "not-allowed" : "pointer", fontSize: 13, color: "#111", minHeight: 32 }}>
                        <input
                          type="checkbox"
                          checked={videoSeedFixed}
                          disabled={videoLoading}
                          onChange={e => {
                            setVideoSeedFixed(e.target.checked);
                            if (e.target.checked && videoSeedText.trim() === "") setVideoSeedText(String(Math.floor(Math.random() * 2147483648)));
                          }}
                          style={{ width: 18, height: 18, accentColor: "#b84242" }}
                        />
                        <span>シード固定{videoSeedFixed ? "（オン）" : "（オフ・毎回ランダム）"}</span>
                      </label>
                      {videoSeedFixed && (
                        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            value={videoSeedText}
                            disabled={videoLoading}
                            onChange={e => setVideoSeedText(e.target.value.replace(/[^0-9]/g, "").slice(0, 10))}
                            placeholder="0〜2147483647"
                            aria-label="シードの値"
                            style={{ flex: 1, minWidth: 0, padding: "10px 12px", borderRadius: 8, background: "rgba(0,0,0,0.08)", border: "1px solid #a89e8e", color: "#111", fontSize: 14, fontFamily: "inherit" }}
                          />
                          <button
                            type="button"
                            disabled={videoLoading}
                            onClick={() => setVideoSeedText(String(Math.floor(Math.random() * 2147483648)))}
                            aria-label="シードをランダムに決める"
                            style={{ ...smallButtonStyle, minWidth: 48, minHeight: 42, fontSize: 18 }}
                          >
                            🎲
                          </button>
                        </div>
                      )}
                      <div style={{ marginTop: 6, fontSize: 11, color: "#6a6258", lineHeight: 1.6 }}>
                        同じシード＋同じ設定なら似た結果になります。プロンプトを少し変えて微調整したいときに便利です。オフのときも、使われたシードは生成後と履歴に表示されます。
                      </div>
                    </div>
                  </div>
                )}

                <div style={panelStyle}>
                  <div style={sectionLabelStyle}>解像度</div>
                  <div style={buttonRowStyle}>
                    {(videoModel === "siray_wan30"
                      ? ["480p", "720p", "1080p"]
                      : ["480p", "720p"]
                    ).map(r => (
                      <button key={r} onClick={() => setVideoResolution(r)} style={choiceButtonStyle(videoResolution === r)}>
                        {r}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={panelStyle}>
                  {videoStatus ? (
                    <div
                      style={{
                        marginBottom: 12,
                        fontSize: 12,
                        color: videoStatus.includes("失敗") || videoStatus.includes("エラー") ? "#e06060" : "#4a8a6a",
                        background: "rgba(0,0,0,0.06)",
                        borderRadius: 8,
                        padding: "8px 12px",
                      }}
                    >
                      {videoLoading ? <LoadingExperience label={videoStatus} detail="完成までこのままお待ちください。" compact /> : videoStatus}
                    </div>
                  ) : null}
                  <button
                    onClick={() => void submitVideo()}
                    disabled={!videoFile || videoLoading}
                    style={{
                      ...actionButtonStyle,
                      width: "100%",
                      opacity: !videoFile || videoLoading ? 0.5 : 1,
                      cursor: !videoFile || videoLoading ? "not-allowed" : "pointer",
                    }}
                  >
                    {videoLoading ? "生成中..." : "動画を生成する"}
                  </button>
                  <div style={{ marginTop: 8, fontSize: 11, color: "#6a6258", textAlign: "center" }}>
                    推定コスト: {videoTabCredits(videoModel, videoDuration, videoResolution, videoModel === "siray_wan30" && !videoStartFrame ? videoRefVideoSec : 0, videoStartFrame)}クレジット{videoModel === "siray_wan30" && !videoStartFrame && videoRefVideos.length > 0 ? "（参照動画の秒数を含む）" : ""}
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {mosaicImage && mosaicSrc ? (
        <div
          onClick={() => setMosaicImage(null)}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.85)", zIndex: 100, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}
        >
          <div
            onClick={event => event.stopPropagation()}
            style={{ width: "min(980px, 92vw)", background: "#102733", border: "1px solid rgba(255,255,255,0.12)", borderRadius: 14, padding: 18 }}
          >
            <div style={{ fontSize: 14, fontWeight: 500, color: "#f0ece4", marginBottom: 14 }}>比較表示</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 14 }}>
              <PreviewCard label="加工前" src={mosaicSrc} />
              <PreviewCard label="加工後" src={mosaicImage} />
            </div>
            <div style={{ display: "flex", gap: 12, justifyContent: "center", marginTop: 16 }}>
              <button
                onClick={() => mosaicImage && void saveFileAs(mosaicImage, undefined, "mosaic.png")}
                style={{ ...actionButtonStyle, textDecoration: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 120 }}
              >
                保存
              </button>
              <button
                onClick={async () => {
                  if (!mosaicImage) return;
                  try {
                    const filename = mosaicImage.startsWith("blob:") ? "mosaic.png" : (mosaicImage.split("/").pop() ?? "mosaic.png");
                    const file = await imageUrlToFile(mosaicImage, filename);
                    handleVideoUpload(file);
                    setMosaicImage(null);
                    setTab("video");
                  } catch {
                    // ignore
                  }
                }}
                style={{ ...smallButtonStyle, minWidth: 120, background: "#3a3028", color: "#f5f0e8" }}
              >
                ▶ 動画生成
              </button>
              <button onClick={() => setMosaicImage(null)} style={{ ...smallButtonStyle, minWidth: 120 }}>
                閉じる
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {mobileCta ? (
        <div
          className="mobile-only mobile-cta"
          style={{
            position: "fixed",
            left: 0,
            right: 0,
            bottom: "calc(60px + env(safe-area-inset-bottom))",
            padding: "14px 14px 10px",
            background: "linear-gradient(0deg, #071e28 65%, rgba(7,30,40,0))",
            zIndex: 60,
          }}
        >
          <button
            onClick={mobileCta.onClick}
            disabled={mobileCta.disabled}
            style={{
              width: "100%",
              minHeight: 54,
              borderRadius: 16,
              border: "none",
              background: mobileCta.disabled ? "#3a4a4f" : "linear-gradient(180deg, #d6b65a, #c9a84c)",
              color: mobileCta.disabled ? "#9ba8ae" : "#071e28",
              fontSize: 17,
              fontWeight: 700,
              fontFamily: "inherit",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              cursor: mobileCta.disabled ? "not-allowed" : "pointer",
              boxShadow: mobileCta.disabled ? "none" : "0 10px 26px -10px rgba(201,168,76,0.7)",
            }}
          >
            {mobileCta.label}
            {mobileCta.credits != null ? (
              <span style={{ fontSize: 13, fontWeight: 600, padding: "3px 10px", borderRadius: 999, background: mobileCta.disabled ? "rgba(255,255,255,0.08)" : "rgba(7,30,40,0.16)" }}>
                {mobileCta.credits}クレジット
              </span>
            ) : null}
          </button>
        </div>
      ) : null}

      <nav
        className="mobile-only mobile-tabbar"
        aria-label="メインメニュー"
        style={{
          position: "fixed",
          left: 0,
          right: 0,
          bottom: 0,
          height: "calc(60px + env(safe-area-inset-bottom))",
          paddingBottom: "env(safe-area-inset-bottom)",
          background: "rgba(7,30,40,0.96)",
          backdropFilter: "blur(14px)",
          WebkitBackdropFilter: "blur(14px)",
          borderTop: "1px solid #163645",
          zIndex: 70,
        }}
      >
        {[...mobilePrimaryTabs.map(item => ({ id: item.id as TabId | "more", label: item.mobileLabel, active: tab === item.id })), { id: "more" as const, label: "その他", active: isMoreTabActive || mobileMenuOpen }].map(entry => (
          <button
            key={entry.id}
            onClick={() => {
              if (entry.id === "more") {
                setMobileMenuOpen(current => !current);
                return;
              }
              setMobileMenuOpen(false);
              setTab(entry.id);
              window.scrollTo({ top: 0 });
            }}
            aria-current={entry.active && entry.id !== "more" ? "page" : undefined}
            style={{
              flex: 1,
              minHeight: 60,
              border: "none",
              background: "transparent",
              color: entry.active ? "#c9a84c" : "#9ba8ae",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 3,
              fontSize: 11,
              fontWeight: entry.active ? 600 : 500,
              fontFamily: "inherit",
              cursor: "pointer",
            }}
          >
            <MobileTabIcon id={entry.id} />
            {entry.label}
          </button>
        ))}
      </nav>

      <CastPhotoPicker
        open={castPicker !== null}
        title={
          castPicker?.target === "edit" ? "元画像を選ぶ（画像編集）" :
          castPicker?.target === "edit-ref" ? "リファレンス写真を追加（画像編集）" :
          castPicker?.target === "video-end" ? "エンド画像を選ぶ" :
          castPicker?.target === "video-ref" ? "参照画像を追加" :
          castPicker?.target === "faceswap-face" ? "顔画像を選ぶ（顔ハメ）" :
          castPicker?.target === "faceswap-body" ? "体画像を選ぶ（顔ハメ）" :
          castPicker?.target === "video-ref-video" ? "参照動画を選ぶ（★ お気に入り動画）" :
          castPicker?.target === "generate" ? "元画像を選ぶ（背景生成）" :
          castPicker?.target === "generate-bg" ? "背景にしたい写真を選ぶ" :
          castPicker?.target === "analyze" ? "解析する画像を選ぶ" :
          castPicker?.target === "mosaic" ? "モザイクする画像を選ぶ" :
          castPicker?.target === "avatar" ? "キャスト登録の写真を選ぶ" :
          castPicker?.target === "avatar-add" ? "キャストに追加する写真を選ぶ" :
          castPicker?.target === "step-source" ? "写真を選ぶ（ステップ生成）" :
          castPicker?.target === "step-bg" ? "背景写真を選ぶ（ステップ生成）" :
          "元画像を選ぶ（動画生成）"
        }
        casts={avatars.map(a => ({ id: a.id, name: a.name, photos: castPhotosOf(a) }))}
        multiple={castPicker?.target === "video-ref" || castPicker?.target === "edit-ref" || castPicker?.target === "video-ref-video" || castPicker?.target === "avatar" || castPicker?.target === "avatar-add"}
        maxPick={
          castPicker?.target === "video-ref" ? Math.max(1, MAX_REF_IMAGES - 1 - videoExtraImages.length) :
          castPicker?.target === "edit-ref" ? Math.max(1, MAX_EDIT_REF_PHOTOS - editRefFiles.length) :
          castPicker?.target === "video-ref-video" ? Math.max(1, MAX_REF_VIDEOS - videoRefVideos.length) :
          castPicker?.target === "avatar" ? MAX_CAST_PHOTOS :
          castPicker?.target === "avatar-add" ? Math.max(1, MAX_CAST_PHOTOS - (avatars.find(a => a.id === avatarAddTargetId) ? castPhotosOf(avatars.find(a => a.id === avatarAddTargetId)!).length : 0)) :
          1
        }
        initialCastId={castPicker?.castId ?? null}
        busy={castPickerBusy}
        onPickDevice={() => castPicker && openDevicePickerFor(castPicker.target)}
        onDeviceFiles={files => { if (castPicker) void applyDevicePickerFiles(castPicker.target, files); }}
        deviceAccept={castPicker?.target === "video-ref-video" ? "video/mp4,video/quicktime,.mp4,.mov" : "image/*"}
        onPickCastPhotos={items => void applyCastPickerPhotos(items)}
        onClose={() => { if (!castPickerBusy) setCastPicker(null); }}
        favorites={favoritePickerItems}
        favoritesLoading={favoriteHistoryLoading}
        favoriteMedia={castPicker?.target === "video-ref-video" ? "video" : "image"}
        onOpen={() => { void loadFavoriteHistory(); }}
      />

      {castPhotoViewer && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="写真の拡大表示"
          onClick={() => setCastPhotoViewer(null)}
          style={{ position: "fixed", inset: 0, zIndex: 1100, background: "rgba(0,0,0,0.85)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 16 }}
        >
          <img src={castPhotoViewer.url} alt={castPhotoViewer.name} style={{ maxWidth: "100%", maxHeight: "82vh", objectFit: "contain", borderRadius: 8 }} />
          <div style={{ marginTop: 10, color: "#fff", fontSize: 13 }}>{castPhotoViewer.name}（タップで閉じる）</div>
        </div>
      )}
    </div>
  );
}

function PreviewCard({ label, src }: { label: string; src: string }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ fontSize: 12, fontWeight: 500, color: "#c9a84c" }}>{label}</div>
      <div
        style={{
          height: 320,
          borderRadius: 12,
          overflow: "hidden",
          background: "#000",
          border: "1px solid rgba(255,255,255,0.08)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <img src={src} alt={label} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
      </div>
    </div>
  );
}

function LoadingExperience({
  label,
  detail,
  overlay = false,
  compact = false,
}: {
  label: string;
  detail?: string;
  overlay?: boolean;
  compact?: boolean;
}) {
  const content = (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: compact ? "flex-start" : "center",
        gap: compact ? 10 : 14,
        width: "100%",
        color: overlay ? "#f0ece4" : "#171717",
      }}
    >
      <div
        className="lumiveil-loader-orbit"
        style={{
          width: compact ? 30 : 46,
          height: compact ? 30 : 46,
          borderRadius: "50%",
          border: compact ? "2px solid rgba(201,168,76,0.22)" : "3px solid rgba(201,168,76,0.22)",
          borderTopColor: "#c9a84c",
          borderRightColor: "rgba(240,236,228,0.75)",
          flexShrink: 0,
        }}
      />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: compact ? 12 : 15, fontWeight: 500, marginBottom: compact ? 4 : 6 }}>
          {label}
        </div>
        {detail ? (
          <div style={{ fontSize: compact ? 11 : 12, lineHeight: 1.6, opacity: 0.82 }}>
            {detail}
          </div>
        ) : null}
        <div style={{ display: "flex", gap: 5, marginTop: compact ? 6 : 10 }}>
          {[0, 1, 2].map(index => (
            <span
              key={index}
              className="lumiveil-loader-dot"
              style={{
                width: compact ? 5 : 7,
                height: compact ? 5 : 7,
                borderRadius: "50%",
                background: "#c9a84c",
                display: "block",
              }}
            />
          ))}
        </div>
      </div>
    </div>
  );

  if (overlay) {
    return (
      <div
        style={{
          position: "absolute",
          inset: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 18,
          background: "linear-gradient(180deg, rgba(7,30,40,0.72), rgba(7,30,40,0.88))",
          backdropFilter: "blur(2px)",
        }}
      >
        <div
          style={{
            width: "min(360px, 92%)",
            padding: compact ? 12 : 16,
            borderRadius: 10,
            border: "1px solid rgba(201,168,76,0.32)",
            background: "rgba(7,30,40,0.72)",
            boxShadow: "0 18px 40px rgba(0,0,0,0.28)",
          }}
        >
          {content}
          <div
            className="lumiveil-loader-bar"
            style={{
              position: "relative",
              overflow: "hidden",
              height: 3,
              marginTop: 14,
              borderRadius: 999,
              background: "rgba(240,236,228,0.18)",
            }}
          >
            <span
              className="lumiveil-loader-shimmer"
              style={{
                position: "absolute",
                inset: 0,
                background: "linear-gradient(90deg, transparent, rgba(201,168,76,0.9), transparent)",
              }}
            />
          </div>
        </div>
      </div>
    );
  }

  return content;
}

function DropZone({ onFile, children, style }: { onFile: (f: File) => void; children: ReactNode; style?: CSSProperties }) {
  const [dragging, setDragging] = useState(false);
  return (
    <div
      style={{ position: "relative", ...style }}
      onDragOver={e => { e.preventDefault(); setDragging(true); }}
      onDragEnter={e => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={e => {
        e.preventDefault();
        setDragging(false);
        const file = e.dataTransfer.files?.[0];
        if (file && file.type.startsWith("image/")) onFile(file);
      }}
    >
      {dragging && (
        <div style={{
          position: "absolute",
          inset: 0,
          zIndex: 50,
          borderRadius: 12,
          border: "2px dashed #c9a84c",
          background: "rgba(201,168,76,0.12)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          pointerEvents: "none",
        }}>
          <span style={{ color: "#c9a84c", fontSize: 16, fontWeight: 600 }}>ここにドロップ</span>
        </div>
      )}
      {children}
    </div>
  );
}

/** お気に入り一覧のプロンプト。既定は1行で省略し、タップで全文を折り返し表示する */
function FavoritePromptText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <span
      title={expanded ? undefined : text}
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      onClick={() => setExpanded(v => !v)}
      onKeyDown={e => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          setExpanded(v => !v);
        }
      }}
      style={{
        flex: 1, minWidth: 0, fontSize: 11, color: "#444", cursor: "pointer",
        ...(expanded
          ? { whiteSpace: "pre-wrap" as const, overflowWrap: "anywhere" as const, wordBreak: "break-word" as const }
          : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }),
      }}
    >
      {text}
      {expanded && <span style={{ marginLeft: 6, fontSize: 10, color: "#7a6a40", textDecoration: "underline" }}>▲ 閉じる</span>}
    </span>
  );
}

function FavoritesPanel({
  currentPrompt, panelId, kind, favorites: allFavorites, openFor, onToggle, onClose, onAdd, onRemove, onMove, onSelect, onImported,
}: {
  currentPrompt: string;
  panelId: string;
  /** このタブで扱うお気に入りの種類（画像タブ=image、動画タブ=video） */
  kind: FavoriteKind;
  favorites: { id: string; prompt: string; kind: FavoriteKind }[];
  openFor: string | null;
  onToggle: (id: string) => void;
  onClose: () => void;
  onAdd: (p: string, kind: FavoriteKind) => void | Promise<void>;
  onRemove: (id: string) => void | Promise<void>;
  onMove: (id: string, kind: FavoriteKind) => void | Promise<void>;
  onSelect: (p: string) => void;
  /** JSON 読み込み後に一覧を再取得する */
  onImported: () => void | Promise<void>;
}) {
  const isOpen = openFor === panelId;
  const favorites = allFavorites.filter(f => f.kind === kind);
  const kindLabel = kind === "video" ? "動画" : "画像";
  const otherKind: FavoriteKind = kind === "video" ? "image" : "video";
  return (
    <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 6, minWidth: 0, maxWidth: "100%" }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button
          type="button"
          onClick={() => void onAdd(currentPrompt, kind)}
          disabled={!currentPrompt.trim()}
          style={{
            fontSize: 11, padding: "3px 10px", borderRadius: 6, cursor: currentPrompt.trim() ? "pointer" : "not-allowed",
            border: "1px solid rgba(155,140,90,0.5)", background: "rgba(155,140,90,0.1)", color: "#7a6a40",
            opacity: currentPrompt.trim() ? 1 : 0.5,
          }}
        >
          ★ {kindLabel}お気に入りに追加
        </button>
        {favorites.length > 0 && (
          <button
            type="button"
            onClick={() => onToggle(panelId)}
            style={{
              fontSize: 11, padding: "3px 10px", borderRadius: 6, cursor: "pointer",
              border: "1px solid rgba(155,140,90,0.5)", background: isOpen ? "rgba(155,140,90,0.2)" : "rgba(155,140,90,0.08)", color: "#7a6a40",
            }}
          >
            {kindLabel}お気に入り {isOpen ? "▲" : "▼"} ({favorites.length}/{MAX_FAVORITES})
          </button>
        )}
      </div>
      <FavoritesBackupButtons onImported={onImported} />
      {isOpen && (
        <div style={{
          maxHeight: 200, overflowY: "auto", overflowX: "hidden", minWidth: 0, maxWidth: "100%", border: "1px solid rgba(155,140,90,0.3)",
          borderRadius: 8, background: "rgba(0,0,0,0.04)",
        }}>
          {favorites.map((fav, i) => (
            <div key={fav.id} style={{
              display: "flex", alignItems: "center", gap: 6, padding: "6px 10px", minWidth: 0, maxWidth: "100%",
              borderBottom: i < favorites.length - 1 ? "1px solid rgba(155,140,90,0.15)" : "none",
            }}>
              <button
                type="button"
                onClick={() => { onSelect(fav.prompt); onClose(); }}
                style={{ fontSize: 10, padding: "2px 8px", borderRadius: 4, cursor: "pointer", border: "1px solid #9b8c5a", background: "#9b8c5a", color: "#fff", flexShrink: 0 }}
              >
                適用
              </button>
              <button
                type="button"
                onClick={() => void onRemove(fav.id)}
                style={{ fontSize: 10, padding: "2px 6px", borderRadius: 4, cursor: "pointer", border: "1px solid #ccc", background: "transparent", color: "#888", flexShrink: 0 }}
              >
                ×
              </button>
              <button
                type="button"
                onClick={() => void onMove(fav.id, otherKind)}
                title={(otherKind === "video" ? "動画" : "画像") + "のお気に入りへ移動"}
                style={{ fontSize: 10, padding: "2px 6px", borderRadius: 4, cursor: "pointer", border: "1px solid #ccc", background: "transparent", color: "#888", flexShrink: 0 }}
              >
                →{otherKind === "video" ? "動画" : "画像"}
              </button>
              <FavoritePromptText text={fav.prompt} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const panelStyle: CSSProperties = {
  background: "#d0cabd",
  borderRadius: 8,
  padding: 14,
  border: "1px solid #9f9686",
};

const sectionLabelStyle: CSSProperties = {
  fontSize: 10,
  color: "#444",
  marginBottom: 7,
  letterSpacing: "0.05em",
  fontWeight: 500,
};

const uploadButtonStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 8,
  width: "100%",
  padding: "10px 0",
  borderRadius: 8,
  background: "#b0a898",
  border: "1px solid #a89e8e",
  color: "#111",
  fontWeight: 500,
  fontSize: 12,
  cursor: "pointer",
};

const buttonRowStyle: CSSProperties = {
  display: "flex",
  gap: 8,
  flexWrap: "wrap",
};

const choiceButtonStyle = (active: boolean): CSSProperties => ({
  flex: 1,
  minWidth: 88,
  padding: "8px 0",
  borderRadius: 8,
  background: active ? "rgba(201,168,76,0.3)" : "rgba(0,0,0,0.06)",
  border: active ? "1px solid #c9a84c" : "1px solid #a89e8e",
  color: "#111",
  fontWeight: 500,
  fontSize: 12,
  cursor: "pointer",
});

const actionButtonStyle: CSSProperties = {
  flex: 1,
  padding: "10px 0",
  borderRadius: 8,
  background: "#c9a84c",
  border: "none",
  color: "#071e28",
  fontWeight: 500,
  fontSize: 12,
  cursor: "pointer",
};

const smallButtonStyle: CSSProperties = {
  padding: "8px 10px",
  borderRadius: 8,
  background: "#b0a898",
  border: "1px solid #a89e8e",
  color: "#111",
  fontWeight: 500,
  fontSize: 11,
  cursor: "pointer",
};
// cache bust 2026年 5月11日 月曜日 12時02分45秒 JST
