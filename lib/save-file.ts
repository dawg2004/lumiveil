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


// ---- 複数ファイルのまとめ保存（画像編集の「全て保存」）----

/** 保存・共有用に、画像 URL を File として取得する */
export async function fetchImageAsFile(url: string, fileName: string): Promise<File> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error("ファイルを取得できませんでした");
  }
  const blob = await response.blob();
  return new File([blob], fileName, { type: blob.type || "image/jpeg" });
}

export type SaveAllResult = "shared" | "folder" | "downloaded" | "cancelled";

/**
 * 複数のファイルをまとめて保存する。
 * - スマホ（タッチ端末）: 共有シートに全ファイルを一度に渡す（「○枚の画像を保存」で写真アプリにまとめて保存できる）
 * - PC（Chrome / Edge）: 保存先フォルダを 1 回選ぶだけで全ファイルを書き込む
 * - それ以外: 少しずつ間隔をあけて順番にダウンロードする
 * ※ files は事前に取得しておくこと（共有シートはタップ直後でないと開けないため、ここで通信しない）
 */
export async function saveFilesAll(files: File[]): Promise<SaveAllResult> {
  if (files.length === 0) return "cancelled";

  if (isTouchDevice()) {
    const nav = navigator as Navigator & {
      canShare?: (data: { files?: File[] }) => boolean;
      share?: (data: { files?: File[]; title?: string }) => Promise<void>;
    };
    if (typeof nav.share === "function" && typeof nav.canShare === "function" && nav.canShare({ files })) {
      try {
        await nav.share({ files });
        return "shared";
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
        // 共有に失敗したら下のダウンロードにフォールバック
      }
    }
  } else {
    const win = window as Window & {
      showDirectoryPicker?: (options?: { id?: string; mode?: "readwrite" }) => Promise<{
        getFileHandle: (name: string, options?: { create?: boolean }) => Promise<{
          createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }>;
        }>;
      }>;
    };
    if (win.showDirectoryPicker) {
      try {
        const directory = await win.showDirectoryPicker({ id: "lumiveil-image", mode: "readwrite" });
        for (const file of files) {
          const handle = await directory.getFileHandle(file.name, { create: true });
          const writable = await handle.createWritable();
          await writable.write(file);
          await writable.close();
        }
        return "folder";
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
        // フォルダに書き込めなかった場合は下のダウンロードにフォールバック
      }
    }
  }

  for (let i = 0; i < files.length; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, 450));
    const objectUrl = URL.createObjectURL(files[i]);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = files[i].name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }
  return "downloaded";
}
