// Every exported / downloaded video is a real MP4 (H.264 + AAC).
//
// Recording prefers an MP4 MediaRecorder (see recorderMime in
// CanvasTools / Stage3D), so on Safari and newer Chrome the file is
// MP4 from birth. Where the recorder can only produce WebM/MOV —
// and for older WebM episodes already stored — the bytes are
// streamed to the server in ≤450KB slices and transcoded there
// with ffmpeg (startVideoTranscode / finishVideoTranscode). The
// phone never transcodes and never holds the whole film: uploads
// slice the File, stored-video conversion reads the fetch body
// chunk by chunk, and the finished MP4 downloads by URL.

import { bytesToBase64, fileToBase64 } from "@hatch/space-sdk/client";
import { api } from "./api";

export const MAX_MP4_BYTES = 48 * 1024 * 1024;
const CHUNK_BYTES = 450 * 1024;
const CACHE_KEY = "wu-xian-hua-bu-mp4-cache-v1";

export interface Mp4Result {
  blobKey: string;
  url: string;
}

type Progress = (label: string) => void;

export function isMp4Key(key: string | null | undefined): boolean {
  return !!key && /\.mp4$/i.test(key);
}

function extOfMime(mime: string): "mp4" | "webm" | "mov" | null {
  const base = mime.split(";")[0]?.trim() ?? "";
  if (base === "video/mp4") return "mp4";
  if (base === "video/webm") return "webm";
  if (base === "video/quicktime") return "mov";
  return null;
}

function newUploadId(): string {
  return `job-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException("已停止", "AbortError");
  }
}

async function uploadChunk(
  uploadId: string,
  ext: "mp4" | "webm" | "mov",
  dataBase64: string,
  append: boolean,
) {
  await api.uploadVideoChunk({
    uploadId,
    ext,
    dataBase64,
    append,
    maxBytes: MAX_MP4_BYTES,
  });
}

/** Poll the background transcode until the MP4 blob lands. */
async function awaitTranscode(
  uploadId: string,
  ext: "webm" | "mov" | "mp4",
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<Mp4Result> {
  throwIfAborted(signal);
  onProgress?.("正在转 MP4…");
  const { transcodeId } = await api.startVideoTranscode({ uploadId, ext });
  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    throwIfAborted(signal);
    const res = await api.finishVideoTranscode({ transcodeId });
    if (res.status === "done" && res.blobKey && res.url) {
      return { blobKey: res.blobKey, url: res.url };
    }
    if (res.status === "failed") {
      throw new Error(res.error ?? "转 MP4 失败，再试一次");
    }
    if (Date.now() > deadline) {
      throw new Error("转 MP4 超时，稍后重新下载再试");
    }
    onProgress?.("正在转 MP4，服务端处理中…");
    await new Promise((r) => window.setTimeout(r, 2500));
  }
}

/**
 * Store a recorded/exported video File as MP4 and return its blob.
 * MP4 input is chunk-uploaded as-is; WebM/MOV is chunk-uploaded and
 * transcoded on the server. Slicing keeps phone memory bounded by
 * one 450KB chunk regardless of film length.
 */
export async function uploadVideoAsMp4(
  file: Blob,
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<Mp4Result> {
  const ext = extOfMime(file.type) ?? "webm";
  if (file.size === 0) throw new Error("视频文件是空的");
  if (file.size > MAX_MP4_BYTES) {
    throw new Error("视频超过 48MB，没能转 MP4，请分段导出");
  }
  const uploadId = newUploadId();
  const total = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));
  for (let i = 0; i < total; i++) {
    throwIfAborted(signal);
    if (i % 4 === 0 || i === total - 1) {
      onProgress?.(
        ext === "mp4"
          ? `存入 MP4 ${i + 1}/${total}…`
          : `上传转 MP4 ${i + 1}/${total}…`,
      );
    }
    const slice = file.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
    const { dataBase64 } = await fileToBase64(
      new File([slice], "chunk", { type: file.type || "video/webm" }),
    );
    await uploadChunk(uploadId, ext, dataBase64, i > 0);
  }
  throwIfAborted(signal);
  if (ext === "mp4") {
    return api.finishVideoUpload({ uploadId, mimeType: "video/mp4" });
  }
  return awaitTranscode(uploadId, ext, onProgress, signal);
}

function readCache(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeCache(sourceKey: string, mp4Key: string) {
  try {
    const cache = readCache();
    cache[sourceKey] = mp4Key;
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Cache is an optimization; conversion still worked.
  }
}


/**
 * Ensure a stored video is MP4: already-MP4 keys return as-is, a
 * previously converted copy is reused from the local cache, and a
 * WebM/MOV original is streamed (fetch body, chunk by chunk — the
 * whole film never sits in JS memory) to the server transcode.
 */
export async function convertStoredVideoToMp4(
  source: { blobKey: string | null; url: string },
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<Mp4Result> {
  if (source.blobKey && isMp4Key(source.blobKey)) {
    return { blobKey: source.blobKey, url: source.url };
  }
  if (source.blobKey) {
    const cachedKey = readCache()[source.blobKey];
    if (cachedKey) {
      try {
        const { url } = await api.getVideoBlobUrl({ blobKey: cachedKey });
        return { blobKey: cachedKey, url };
      } catch {
        // Cached copy is gone; convert again below.
      }
    }
  }
  const ext = source.blobKey?.match(/\.(webm|mov)$/i)?.[1]?.toLowerCase();
  const srcExt = (ext === "mov" ? "mov" : "webm") as "webm" | "mov";
  onProgress?.("正在转 MP4…");
  const resp = await fetch(source.url);
  if (!resp.ok || !resp.body) {
    throw new Error("读不到原视频，转 MP4 失败，稍后重试");
  }
  const uploadId = newUploadId();
  const reader = resp.body.getReader();
  let pending = new Uint8Array(0);
  let sent = 0;
  let append = false;
  let totalSent = 0;
  const flush = async (bytes: Uint8Array) => {
    throwIfAborted(signal);
    await uploadChunk(uploadId, srcExt, bytesToBase64(bytes), append);
    append = true;
    sent += 1;
    totalSent += bytes.length;
    if (totalSent > MAX_MP4_BYTES) {
      throw new Error("视频超过 48MB，没能转 MP4，请分段导出");
    }
    if (sent % 4 === 0) onProgress?.("正在转 MP4，上传中…");
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      const merged = new Uint8Array(pending.length + value.length);
      merged.set(pending);
      merged.set(value, pending.length);
      pending = merged;
      while (pending.length >= CHUNK_BYTES) {
        await flush(pending.subarray(0, CHUNK_BYTES));
        pending = pending.slice(CHUNK_BYTES);
      }
    }
    if (pending.length) await flush(pending);
  } finally {
    reader.releaseLock();
  }
  if (!append) throw new Error("原视频是空的，转 MP4 失败");
  const result = await awaitTranscode(uploadId, srcExt, onProgress, signal);
  if (source.blobKey) writeCache(source.blobKey, result.blobKey);
  return result;
}

/** Anchor-download a URL under an exact file name (browser streams
 * it to disk; no whole-file fetch into JS memory). Only the unified
 * download manager (download-manager.tsx) calls this, so every save
 * carries status feedback and a persistent record. */
export function anchorDownload(url: string, fileName: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}
