// 画像・動画の保存ヘルパー（スマホでは共有シート、PC ではダウンロード）。
// app/page.tsx から移動したもので、挙動は同じです。

function buildIncrementedFileName(sourceName: string | null | undefined, fallbackName: string) {
  const rawName = (sourceName && sourceName.trim()) || fallbackName;
  const lastDot = rawName.lastIndexOf(".");
  const hasExt = lastDot > 0 && lastDot < rawName.length - 1;
  const base = hasExt ? rawName.slice(0, lastDot) : rawName;
  const ext = hasExt ? rawName.slice(lastDot) : (fallbackName.includes(".") ? fallbackName.slice(fallbackName.lastIndexOf(".")) : "");
  const key = `lumiveil_download_counter:${rawName}`;
  const current = Number(window.localStorage.getItem(key) || "0");
  const next = current + 1;
  window.localStorage.setItem(key, String(next));
  return `${base}_${next}${ext}`;
}

function isTouchDevice() {
  if (typeof window === "undefined") return false;
  return window.matchMedia?.("(pointer: coarse)").matches ?? false;
}

async function tryShareFile(blob: Blob, fileName: string): Promise<boolean> {
  if (!isTouchDevice()) return false;
  const nav = navigator as Navigator & {
    canShare?: (data: { files?: File[] }) => boolean;
    share?: (data: { files?: File[]; title?: string }) => Promise<void>;
  };
  if (typeof nav.share !== "function" || typeof nav.canShare !== "function") return false;
  const file = new File([blob], fileName, { type: blob.type || "application/octet-stream" });
  if (!nav.canShare({ files: [file] })) return false;
  try {
    await nav.share({ files: [file], title: fileName });
    return true;
  } catch (error) {
    // ユーザーが共有シートを閉じた場合は何もしない（ダウンロードもしない）
    if (error instanceof DOMException && error.name === "AbortError") return true;
    return false;
  }
}

export async function saveFileAs(url: string, sourceName: string | null | undefined, fallbackName: string) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error("ファイルを取得できませんでした");
  }

  const blob = await response.blob();
  const suggestedName = buildIncrementedFileName(sourceName, fallbackName);
  const ext = suggestedName.includes(".") ? `.${suggestedName.split(".").pop()}` : "";

  // スマホ（タッチ端末）では共有シート（写真に保存・LINE など）を優先し、使えなければ従来のダウンロードにフォールバック
  if (await tryShareFile(blob, suggestedName)) {
    return;
  }
  const win = window as Window & {
    showSaveFilePicker?: (options?: {
      id?: string;
      suggestedName?: string;
      types?: Array<{
        description?: string;
        accept: Record<string, string[]>;
      }>;
    }) => Promise<{
      createWritable: () => Promise<{
        write: (data: Blob) => Promise<void>;
        close: () => Promise<void>;
      }>;
    }>;
  };

  if (win.showSaveFilePicker) {
    const isVideo = blob.type.startsWith("video/") || ext === ".mp4" || ext === ".webm";
    const handle = await win.showSaveFilePicker({
      id: isVideo ? "lumiveil-video" : "lumiveil-image",
      suggestedName,
      types: [
        {
          description: "Download file",
          accept: {
            [blob.type || "application/octet-stream"]: ext ? [ext] : [".bin"],
          },
        },
      ],
    });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return;
  }

  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = suggestedName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objectUrl);
}
