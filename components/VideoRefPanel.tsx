"use client";

import { useEffect, useMemo, useRef, type CSSProperties } from "react";
import {
  MAX_REF_IMAGES,
  MAX_REF_VIDEOS,
  MAX_REF_IMAGE_BYTES,
  MAX_REF_VIDEO_BYTES,
  MIN_REF_VIDEO_SEC,
  MAX_REF_VIDEO_SEC,
  MAX_REF_VIDEO_TOTAL_SEC,
  MAX_REF_AUDIOS,
  MAX_REF_AUDIO_BYTES,
  MIN_REF_AUDIO_SEC,
  MAX_REF_AUDIO_SEC,
  MAX_REF_AUDIO_TOTAL_SEC,
  REF_DURATION_TOLERANCE_SEC,
  formatBytes,
  validateRefFile,
} from "@/lib/video-ref";
import { WAN_INPUT_VIDEO_BILLABLE_CAP_SEC } from "@/lib/generation-cost";

export type RefVideoItem = {
  id: string;
  file: File;
  /** <video> から読み取った長さ（秒） */
  duration: number;
  /** プレビュー用の blob URL（削除時に revoke する） */
  previewUrl: string;
};

export type RefAudioItem = {
  id: string;
  file: File;
  /** <audio> から読み取った長さ（秒）。読み取れなければ null */
  duration: number | null;
  /** 再生確認用の blob URL（削除時に revoke する） */
  previewUrl: string;
};

/** 音声ファイルの長さ（秒）をブラウザで読み取る。読み取れなければ null（音声は長さで止めないので、失敗しても追加はできる）。 */
export function readAudioDuration(file: File): Promise<{ duration: number | null; previewUrl: string }> {
  return new Promise(resolve => {
    const previewUrl = URL.createObjectURL(file);
    const audio = document.createElement("audio");
    audio.preload = "metadata";
    let done = false;
    const finish = (duration: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ duration, previewUrl });
    };
    const timer = setTimeout(() => finish(null), 10000);
    audio.onloadedmetadata = () => {
      const d = audio.duration;
      finish(Number.isFinite(d) && d > 0 ? d : null);
    };
    audio.onerror = () => finish(null);
    audio.src = previewUrl;
  });
}

/** 動画ファイルの長さ（秒）をブラウザで読み取る。読み取れなければ reject。 */
export function readVideoDuration(file: File): Promise<{ duration: number; previewUrl: string }> {
  return new Promise((resolve, reject) => {
    const previewUrl = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    const fail = () => {
      URL.revokeObjectURL(previewUrl);
      reject(new Error("「" + file.name + "」の長さを読み取れませんでした（動画として開けません）。"));
    };
    const timer = setTimeout(fail, 15000);
    video.onloadedmetadata = () => {
      clearTimeout(timer);
      const d = video.duration;
      if (!Number.isFinite(d) || d <= 0) return fail();
      resolve({ duration: d, previewUrl });
    };
    video.onerror = () => {
      clearTimeout(timer);
      fail();
    };
    video.src = previewUrl;
  });
}

type Props = {
  mainImage: File | null;
  extraImages: File[];
  refVideos: RefVideoItem[];
  disabled: boolean;
  message: string;
  onMessage: (m: string) => void;
  onExtraImagesChange: (files: File[]) => void;
  onRefVideosChange: (items: RefVideoItem[]) => void;
  refAudios: RefAudioItem[];
  onRefAudiosChange: (items: RefAudioItem[]) => void;
  /** 追加画像 i 番目をメイン（1 枚目）にする */
  onPromoteImage: (index: number) => void;
  /** 指定すると「参照画像を追加」で端末のファイル選択ではなく、この選択シート（端末／登録キャスト）を開く */
  onRequestAddImages?: () => void;
  /** 指定すると「参照動画を追加」の横に★お気に入り動画から選ぶボタンを出す */
  onRequestAddVideos?: () => void;
  /** 選択シートから渡された参照動画 */
  incomingVideos?: { files: File[]; nonce: number } | null;
  onIncomingVideosConsumed?: () => void;
};

const thumbBox: CSSProperties = {
  position: "relative",
  borderRadius: 8,
  overflow: "hidden",
  background: "#111",
  border: "1px solid #a89e8e",
  aspectRatio: "1 / 1",
};

const removeBtn: CSSProperties = {
  position: "absolute",
  top: 4,
  right: 4,
  width: 26,
  height: 26,
  borderRadius: 13,
  border: "none",
  background: "rgba(0,0,0,0.7)",
  color: "#fff",
  fontSize: 14,
  lineHeight: "26px",
  padding: 0,
  cursor: "pointer",
};

const addBtn: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  width: "100%",
  minHeight: 44,
  padding: "10px 0",
  borderRadius: 8,
  background: "#b0a898",
  border: "1px solid #a89e8e",
  color: "#111",
  fontWeight: 500,
  fontSize: 12,
  cursor: "pointer",
};

export function VideoRefPanel({
  mainImage, extraImages, refVideos, disabled, message, onMessage,
  onExtraImagesChange, onRefVideosChange, onPromoteImage,
  refAudios, onRefAudiosChange, onRequestAddImages,
  onRequestAddVideos, incomingVideos, onIncomingVideosConsumed,
}: Props) {
  const imageInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const audioInput = useRef<HTMLInputElement>(null);

  const extraUrls = useMemo(() => extraImages.map(f => URL.createObjectURL(f)), [extraImages]);
  useEffect(() => () => extraUrls.forEach(u => URL.revokeObjectURL(u)), [extraUrls]);

  const maxExtra = MAX_REF_IMAGES - 1; // 1 枚目はメインの元画像
  const totalImages = (mainImage ? 1 : 0) + extraImages.length;
  const totalVideoSec = refVideos.reduce((s, v) => s + v.duration, 0);

  const addImages = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const incoming = Array.from(list);
    const errors: string[] = [];
    const accepted: File[] = [];
    for (const f of incoming) {
      const err = validateRefFile("image", f);
      if (err) errors.push(err);
      else accepted.push(f);
    }
    const room = maxExtra - extraImages.length;
    if (accepted.length > room) {
      errors.push("参照画像は元画像を含めて最大" + MAX_REF_IMAGES + "枚です。" + Math.max(0, room) + "枚だけ追加しました。");
    }
    if (accepted.length > 0 && room > 0) onExtraImagesChange([...extraImages, ...accepted.slice(0, room)]);
    onMessage(errors.join("\n"));
  };

  const addVideos = async (list: FileList | File[] | null) => {
    if (!list || list.length === 0) return;
    const incoming = Array.from(list);
    const errors: string[] = [];
    const items: RefVideoItem[] = [];
    let room = MAX_REF_VIDEOS - refVideos.length;
    let total = refVideos.reduce((s, v) => s + v.duration, 0);
    for (const f of incoming) {
      if (room <= 0) {
        errors.push("参照動画は最大" + MAX_REF_VIDEOS + "本までです。");
        break;
      }
      const err = validateRefFile("video", f);
      if (err) { errors.push(err); continue; }
      try {
        const { duration, previewUrl } = await readVideoDuration(f);
        if (duration < MIN_REF_VIDEO_SEC - REF_DURATION_TOLERANCE_SEC || duration > MAX_REF_VIDEO_SEC + REF_DURATION_TOLERANCE_SEC) {
          URL.revokeObjectURL(previewUrl);
          errors.push("「" + f.name + "」は" + duration.toFixed(1) + "秒です。参照動画は1本 " + MIN_REF_VIDEO_SEC + "〜" + MAX_REF_VIDEO_SEC + "秒にしてください。" + MAX_REF_VIDEO_SEC + "秒以内に切ってから入れてね。");
          continue;
        }
        if (total + duration > MAX_REF_VIDEO_TOTAL_SEC + REF_DURATION_TOLERANCE_SEC) {
          URL.revokeObjectURL(previewUrl);
          errors.push("参照動画は合計" + MAX_REF_VIDEO_TOTAL_SEC + "秒まで（今" + total.toFixed(1) + "秒＋「" + f.name + "」" + duration.toFixed(1) + "秒）。");
          continue;
        }
        total += duration;
        items.push({ id: crypto.randomUUID(), file: f, duration, previewUrl });
        room -= 1;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : "動画を読み込めませんでした。");
      }
    }
    if (items.length > 0) onRefVideosChange([...refVideos, ...items]);
    onMessage(errors.join("\n"));
  };

  const addAudios = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const incoming = Array.from(list);
    const errors: string[] = [];
    const warnings: string[] = [];
    const items: RefAudioItem[] = [];
    let room = MAX_REF_AUDIOS - refAudios.length;
    // 長さが読めなかった音声（null）は合計に含めない
    let total = refAudios.reduce((s, a) => s + (a.duration ?? 0), 0);
    for (const f of incoming) {
      if (room <= 0) {
        errors.push("参照音声は最大" + MAX_REF_AUDIOS + "つまでです。");
        break;
      }
      const err = validateRefFile("audio", f);
      if (err) { errors.push(err); continue; }
      const { duration, previewUrl } = await readAudioDuration(f);
      if (duration === null) {
        warnings.push("「" + f.name + "」の長さを読み取れませんでした。参照音声は1つ" + MIN_REF_AUDIO_SEC + "〜" + MAX_REF_AUDIO_SEC + "秒・合計" + MAX_REF_AUDIO_TOTAL_SEC + "秒までなので、長さを確認してね。");
      } else {
        if (duration < MIN_REF_AUDIO_SEC - REF_DURATION_TOLERANCE_SEC || duration > MAX_REF_AUDIO_SEC + REF_DURATION_TOLERANCE_SEC) {
          URL.revokeObjectURL(previewUrl);
          errors.push(
            duration > MAX_REF_AUDIO_SEC
              ? "音声は1つ" + MAX_REF_AUDIO_SEC + "秒まで（この音声は" + duration.toFixed(1) + "秒）。" + MAX_REF_AUDIO_SEC + "秒以内に切ってから入れてね"
              : "音声は1つ" + MIN_REF_AUDIO_SEC + "秒以上にしてね（この音声は" + duration.toFixed(1) + "秒）"
          );
          continue;
        }
        if (total + duration > MAX_REF_AUDIO_TOTAL_SEC + REF_DURATION_TOLERANCE_SEC) {
          URL.revokeObjectURL(previewUrl);
          errors.push("参照音声は合計" + MAX_REF_AUDIO_TOTAL_SEC + "秒まで（今" + total.toFixed(1) + "秒＋「" + f.name + "」" + duration.toFixed(1) + "秒）。");
          continue;
        }
        total += duration;
      }
      items.push({ id: crypto.randomUUID(), file: f, duration, previewUrl });
      room -= 1;
    }
    if (items.length > 0) onRefAudiosChange([...refAudios, ...items]);
    onMessage([...errors, ...warnings].join("\n"));
  };

  const removeAudio = (id: string) => {
    const target = refAudios.find(a => a.id === id);
    if (target) URL.revokeObjectURL(target.previewUrl);
    onRefAudiosChange(refAudios.filter(a => a.id !== id));
  };

  const removeVideo = (id: string) => {
    const target = refVideos.find(v => v.id === id);
    if (target) URL.revokeObjectURL(target.previewUrl);
    onRefVideosChange(refVideos.filter(v => v.id !== id));
  };

  useEffect(() => {
    if (!incomingVideos || incomingVideos.files.length === 0) return;
    void addVideos(incomingVideos.files);
    onIncomingVideosConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingVideos?.nonce]);

  return (
    <div style={{ marginTop: 18, paddingTop: 14, borderTop: "1px solid rgba(0,0,0,0.12)" }}>
      <div style={{ fontSize: 10, color: "#444", marginBottom: 7, letterSpacing: "0.05em", fontWeight: 500 }}>
        参照画像（追加）{totalImages > 0 ? " " + totalImages + " / " + MAX_REF_IMAGES + "枚" : ""}
      </div>
      <div style={{ fontSize: 11, color: "#6a6258", marginBottom: 8, lineHeight: 1.6 }}>
        上の「元画像」が1枚目（メイン）です。人物・服装・背景などを追加で最大{maxExtra}枚まで足せます（合計{MAX_REF_IMAGES}枚）。
        JPEG / PNG / WebP・1枚 {formatBytes(MAX_REF_IMAGE_BYTES)} まで。
      </div>
      {extraImages.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(88px, 1fr))", gap: 8, marginBottom: 10 }}>
          {extraImages.map((f, i) => (
            <div key={f.name + i + f.size} style={thumbBox}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={extraUrls[i]} alt={"参照画像" + (i + 2)} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
              <div style={{ position: "absolute", left: 4, top: 4, fontSize: 10, background: "rgba(0,0,0,0.7)", color: "#fff", borderRadius: 4, padding: "1px 5px" }}>
                {i + 2}
              </div>
              <button
                type="button"
                aria-label="この参照画像を削除"
                disabled={disabled}
                onClick={() => onExtraImagesChange(extraImages.filter((_, k) => k !== i))}
                style={removeBtn}
              >
                ×
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onPromoteImage(i)}
                style={{ position: "absolute", left: 0, right: 0, bottom: 0, border: "none", background: "rgba(0,0,0,0.65)", color: "#fff", fontSize: 10, padding: "5px 0", cursor: "pointer" }}
              >
                メインにする
              </button>
            </div>
          ))}
        </div>
      )}
      <input
        ref={imageInput}
        type="file"
        id="video-ref-image-file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        style={{ display: "none" }}
        onChange={e => { addImages(e.target.files); e.target.value = ""; }}
      />
      <button
        type="button"
        disabled={disabled || extraImages.length >= maxExtra}
        onClick={() => (onRequestAddImages ? onRequestAddImages() : imageInput.current?.click())}
        style={{ ...addBtn, opacity: disabled || extraImages.length >= maxExtra ? 0.5 : 1 }}
      >
        ＋ 参照画像を追加（あと{Math.max(0, maxExtra - extraImages.length)}枚）
      </button>

      <div style={{ fontSize: 10, color: "#444", margin: "18px 0 7px", letterSpacing: "0.05em", fontWeight: 500 }}>
        参照動画{refVideos.length > 0 ? " " + refVideos.length + " / " + MAX_REF_VIDEOS + "本" : "（最大" + MAX_REF_VIDEOS + "本）"}
      </div>
      <div style={{ fontSize: 11, color: "#6a6258", marginBottom: 8, lineHeight: 1.6 }}>
        動きや雰囲気の手本にする動画です。MP4 / MOV・1本 {MIN_REF_VIDEO_SEC}〜{MAX_REF_VIDEO_SEC}秒・合計{MAX_REF_VIDEO_TOTAL_SEC}秒まで・{formatBytes(MAX_REF_VIDEO_BYTES)}まで。
        参照動画も秒数ぶん課金されます（合計{WAN_INPUT_VIDEO_BILLABLE_CAP_SEC}秒まで）。
      </div>
      {refVideos.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: 8, marginBottom: 10 }}>
          {refVideos.map((v, i) => (
            <div key={v.id} style={{ ...thumbBox, aspectRatio: "16 / 11" }}>
              <video src={v.previewUrl} muted playsInline preload="metadata" controls style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
              <div style={{ position: "absolute", left: 4, top: 4, fontSize: 10, background: "rgba(0,0,0,0.7)", color: "#fff", borderRadius: 4, padding: "1px 5px", pointerEvents: "none" }}>
                動画{i + 1} · {v.duration.toFixed(1)}秒 · {formatBytes(v.file.size)}
              </div>
              <button type="button" aria-label="この参照動画を削除" disabled={disabled} onClick={() => removeVideo(v.id)} style={removeBtn}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      <input
        ref={videoInput}
        id="video-ref-video-file"
        type="file"
        accept="video/mp4,video/quicktime,.mp4,.mov"
        multiple
        style={{ display: "none" }}
        onChange={e => { void addVideos(e.target.files); e.target.value = ""; }}
      />
      <button
        type="button"
        disabled={disabled || refVideos.length >= MAX_REF_VIDEOS}
        onClick={() => videoInput.current?.click()}
        style={{ ...addBtn, opacity: disabled || refVideos.length >= MAX_REF_VIDEOS ? 0.5 : 1 }}
      >
        ＋ 参照動画を追加（あと{MAX_REF_VIDEOS - refVideos.length}本）
      </button>
      {onRequestAddVideos && (
        <button
          type="button"
          disabled={disabled || refVideos.length >= MAX_REF_VIDEOS}
          onClick={onRequestAddVideos}
          style={{ ...addBtn, marginTop: 6, opacity: disabled || refVideos.length >= MAX_REF_VIDEOS ? 0.5 : 1 }}
        >
          ★ お気に入り動画から選ぶ
        </button>
      )}
      {refVideos.length > 0 && (
        <div style={{ marginTop: 6, fontSize: 11, color: "#6a6258" }}>
          参照動画の合計 {totalVideoSec.toFixed(1)} / {MAX_REF_VIDEO_TOTAL_SEC}秒 → 課金対象は {Math.min(WAN_INPUT_VIDEO_BILLABLE_CAP_SEC, Math.ceil(totalVideoSec))}秒
        </div>
      )}

      <div style={{ fontSize: 10, color: "#444", margin: "18px 0 7px", letterSpacing: "0.05em", fontWeight: 500 }}>
        参照音声（MP3／WAV・最大{MAX_REF_AUDIOS}つ）{refAudios.length > 0 ? " " + refAudios.length + " / " + MAX_REF_AUDIOS : ""}
      </div>
      <div style={{ fontSize: 11, color: "#6a6258", marginBottom: 8, lineHeight: 1.6 }}>
        声や雰囲気のお手本に使われます。1人の声だけがおすすめ。1つ{MIN_REF_AUDIO_SEC}〜{MAX_REF_AUDIO_SEC}秒・合計{MAX_REF_AUDIO_TOTAL_SEC}秒まで・1つ {formatBytes(MAX_REF_AUDIO_BYTES)}まで。
      </div>
      {refAudios.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
          {refAudios.map((a, i) => {
            const warn = a.duration === null;
            return (
              <div key={a.id} style={{ position: "relative", borderRadius: 8, background: "#f4efe6", border: "1px solid #a89e8e", padding: "8px 40px 8px 10px" }}>
                <div style={{ fontSize: 12, color: "#222", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={a.file.name}>
                  音声{i + 1}：{a.file.name}
                </div>
                <div style={{ fontSize: 10, color: warn ? "#b06a00" : "#6a6258", marginTop: 2 }}>
                  {a.duration !== null ? a.duration.toFixed(1) + "秒" : "長さ不明"} · {formatBytes(a.file.size)}{warn ? "（長さを確認してね）" : ""}
                </div>
                <audio src={a.previewUrl} controls preload="metadata" style={{ width: "100%", height: 32, marginTop: 6 }} />
                <button type="button" aria-label="この参照音声を削除" disabled={disabled} onClick={() => removeAudio(a.id)} style={removeBtn}>
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}
      <input
        ref={audioInput}
        type="file"
        accept="audio/mpeg,audio/mp3,audio/wav,audio/x-wav,audio/wave,.mp3,.wav"
        multiple
        style={{ display: "none" }}
        onChange={e => { void addAudios(e.target.files); e.target.value = ""; }}
      />
      {refAudios.length > 0 && (
        <div style={{ marginBottom: 6, fontSize: 11, color: "#6a6258" }}>
          参照音声の合計 {refAudios.reduce((s, a) => s + (a.duration ?? 0), 0).toFixed(1)} / {MAX_REF_AUDIO_TOTAL_SEC}秒
        </div>
      )}
      <button
        type="button"
        disabled={disabled || refAudios.length >= MAX_REF_AUDIOS}
        onClick={() => audioInput.current?.click()}
        style={{ ...addBtn, opacity: disabled || refAudios.length >= MAX_REF_AUDIOS ? 0.5 : 1 }}
      >
        ＋ 参照音声を追加（あと{MAX_REF_AUDIOS - refAudios.length}つ）
      </button>
      {message && (
        <div style={{ marginTop: 8, fontSize: 11, color: "#b03a3a", whiteSpace: "pre-line", lineHeight: 1.6 }}>{message}</div>
      )}
    </div>
  );
}
