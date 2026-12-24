// 统一下载状态管理（2026-12-17 用户反馈：点了下载没反馈——不弹保存
// 路径、不知道下完没、甚至不知道有没有开始）。
//
// Every download entry in the space （画布节点 / 仓库 / 素材库 / 短剧
// 片段与成片 / 生成台结果 / 合成导出后的节点） goes through
// startDownload here, so they all behave the same:
//   准备中 -> （转码中，单独显示，还没开始下载）-> 下载中（百分比+字节）
//   -> 完成 / 已交给系统下载 / 失败（原因+重试）/ 已取消 / 上次未下完
//
// Saving: where showSaveFilePicker exists it is called synchronously
// inside the click (user activation) so the user picks path+name up
// front, then the file is streamed chunk by chunk into that handle —
// true progress, true completion, whole file never in JS memory.
// But an embedded shell may expose the picker yet auto-abort it
// instantly (verified 2026-12-18); an AbortError within a second of
// the click is the environment refusing, not the user cancelling,
// so it falls back to the system path and the picker is not offered
// again that session. Where no picker works (the phone WebView),
// files up to 48MiB are streamed with progress into a rolling Blob,
// byte-verified, and handed to the system via an object-URL anchor;
// only larger files go straight to a direct anchor. The handoff
// cannot observe the system's own save, so it is honestly labeled
// 已交给系统下载，通常在下载文件夹 — never a made-up path, never
// claimed as 已保存 — and every handed-off record carries 打开文件
// (manual save) plus 分享保存 where file sharing is supported.
//
// Records persist in localStorage (source blobKey included), so the
// 下载中心 survives a crash/reload: a record still in-flight at load
// is shown as 上次未下完 with a 重新下载 button, and finished ones
// keep file name / size / finish time and can be re-downloaded.

import { useState, useSyncExternalStore } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RotateCcw,
  Share2,
  Trash2,
  X,
} from "lucide-react";
import { api } from "./api";
import { anchorDownload, convertStoredVideoToMp4, isMp4Key } from "./mp4";

export type DownloadKind = "video" | "image" | "audio" | "file";
export type DownloadStatus =
  | "preparing"
  | "transcoding"
  | "downloading"
  | "done"
  | "handed-off"
  | "failed"
  | "interrupted"
  | "cancelled";

export interface DownloadRecord {
  id: string;
  fileName: string;
  kind: DownloadKind;
  blobKey: string | null;
  url: string | null;
  convertToMp4: boolean;
  status: DownloadStatus;
  /** Human phase detail: 等待选择保存位置 / 转码进度 / 保存方式说明. */
  phaseLabel: string;
  receivedBytes: number;
  totalBytes: number | null;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
  savedVia: "picker" | "system" | null;
  /** User chose 改用系统下载 after the save dialog kept cancelling. */
  forceSystem?: boolean;
}

export interface DownloadRequest {
  fileName: string;
  kind: DownloadKind;
  blobKey?: string | null;
  url?: string | null;
  /** Stored WebM/MOV video: transcode to MP4 first (shown as its
   * own phase), then download `<fileName>` which must end .mp4. */
  convertToMp4?: boolean;
  /** Skip the save-file picker and hand straight to the system. */
  forceSystemDownload?: boolean;
  /** Fired on every record update (drama buttons mirror the label). */
  onUpdate?: (record: DownloadRecord) => void;
  /** Fired once the MP4 copy exists, even if the save later fails,
   * so callers can patch their session to the converted blob. */
  onConverted?: (mp4: { blobKey: string; url: string }) => void;
}

export interface DownloadResult {
  status: "done" | "handed-off";
  fileName: string;
  sizeBytes: number | null;
  blobKey: string | null;
  url: string | null;
}

const STORAGE_KEY = "wu-xian-hua-bu-downloads-v1";
const MAX_RECORDS = 50;
/** Above this, a no-picker download goes direct-anchor (browser
 * streams to disk) instead of collecting a Blob in page memory.
 * 48MiB matches the space's own MP4 cap (MAX_MP4_BYTES in mp4.ts),
 * so every video this space produces takes the collect path: real
 * progress, received bytes verified against the stored size, then
 * an object-URL handoff. The old 8MiB cap pushed a 10.7MB 30s
 * video onto the direct-anchor path (2026-12-18 user report:
 * 保存不了） — that handoff is unverifiable, and a shell WebView
 * that ignores the anchor saves nothing while the record claims
 * 已交给系统下载. streamCollect merges chunks into a rolling Blob
 * so JS-held bytes stay bounded regardless of file size. */
const BLOB_COLLECT_LIMIT = 48 * 1024 * 1024;

const ACTIVE: DownloadStatus[] = ["preparing", "transcoding", "downloading"];

function isActive(r: DownloadRecord): boolean {
  return ACTIVE.indexOf(r.status) >= 0;
}

function loadRecords(): DownloadRecord[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw) as DownloadRecord[];
    if (!Array.isArray(list)) return [];
    // Anything still in-flight when the page died never finished:
    // say so plainly instead of leaving a forever-下载中 ghost.
    return list.slice(0, MAX_RECORDS).map((r) =>
      isActive(r)
        ? {
            ...r,
            status: "interrupted" as DownloadStatus,
            phaseLabel: "上次下载被页面关闭/闪退中断，没有下完",
            finishedAt: r.finishedAt ?? r.startedAt,
          }
        : r,
    );
  } catch {
    return [];
  }
}

interface StoreState {
  records: DownloadRecord[];
  centerOpen: boolean;
  dismissedToasts: string[];
}

let state: StoreState = {
  records: typeof window === "undefined" ? [] : loadRecords(),
  centerOpen: false,
  dismissedToasts: [],
};
const listeners = new Set<() => void>();
const controllers = new Map<string, AbortController>();
const updateCallbacks = new Map<
  string,
  ((record: DownloadRecord) => void) | undefined
>();
let lastPersistAt = 0;

function persist() {
  lastPersistAt = Date.now();
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(state.records.slice(0, MAX_RECORDS)),
    );
  } catch {
    // Storage full/blocked: the in-memory center still works.
  }
}

function emit(persistNow = true) {
  if (persistNow) persist();
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function getSnapshot(): StoreState {
  return state;
}

function useDownloads(): StoreState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function patchRecord(
  id: string,
  patch: Partial<DownloadRecord>,
  opts?: { throttlePersist?: boolean },
): DownloadRecord | null {
  let updated: DownloadRecord | null = null;
  const records = state.records.map((r) => {
    if (r.id !== id) return r;
    updated = { ...r, ...patch };
    return updated;
  });
  if (!updated) return null;
  state = { ...state, records };
  const throttle = opts?.throttlePersist && Date.now() - lastPersistAt < 1000;
  emit(!throttle);
  const cb = updateCallbacks.get(id);
  if (cb && updated) cb(updated);
  return updated;
}

export function openDownloadCenter() {
  state = { ...state, centerOpen: true };
  emit(false);
}

function closeDownloadCenter() {
  state = { ...state, centerOpen: false };
  emit(false);
}

function dismissToast(id: string) {
  state = {
    ...state,
    dismissedToasts: [...state.dismissedToasts, id],
  };
  emit(false);
}

function removeRecord(id: string) {
  state = { ...state, records: state.records.filter((r) => r.id !== id) };
  emit();
}

function clearFinished() {
  state = { ...state, records: state.records.filter(isActive) };
  emit();
}

export function cancelDownload(id: string) {
  controllers.get(id)?.abort();
}

// ---- save-file picker (File System Access, desktop Chrome/Edge) ----

interface WritableLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
interface FileHandleLike {
  name: string;
  createWritable(): Promise<WritableLike>;
}
type ShowSaveFilePicker = (opts: {
  suggestedName: string;
  types?: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileHandleLike>;

/** The picker exists but the shell/iframe auto-aborts it (verified
 * in the audit browser 2026-12-18: clicking download rejected
 * instantly with AbortError, no dialog ever shown). Once that
 * happens, stop offering the picker for the rest of the session
 * instead of dead-ending every download as a fake user cancel. */
let pickerBlockedThisSession = false;

function savePicker(): ShowSaveFilePicker | null {
  if (pickerBlockedThisSession) return null;
  const w = window as unknown as {
    showSaveFilePicker?: ShowSaveFilePicker;
  };
  return typeof w.showSaveFilePicker === "function"
    ? w.showSaveFilePicker.bind(window)
    : null;
}

export function pickerSupported(): boolean {
  return savePicker() !== null;
}

function pickerTypes(fileName: string) {
  const ext = fileName.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  const mime: Record<string, string> = {
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
  };
  if (!ext || !mime[ext]) return undefined;
  return [{ description: ext.toUpperCase(), accept: { [mime[ext]]: [`.${ext}`] } }];
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof DOMException && err.name === "AbortError"
  ) || (err instanceof Error && /abort|已停止|已取消/i.test(err.message));
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

// ---- the download itself ----

/**
 * Start a download with full status feedback. MUST be called
 * directly from the click handler (not after an await) so the
 * save-file picker keeps the user activation it requires.
 */
export function startDownload(req: DownloadRequest): Promise<DownloadResult> {
  const id = `dl-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  return beginDownload(id, req, true);
}

function retryDownload(record: DownloadRecord): Promise<DownloadResult> {
  return beginDownload(
    record.id,
    {
      fileName: record.fileName,
      kind: record.kind,
      blobKey: record.blobKey,
      url: record.url,
      convertToMp4: record.convertToMp4,
      forceSystemDownload: record.forceSystem,
    },
    false,
  );
}

function beginDownload(
  id: string,
  req: DownloadRequest,
  isNew: boolean,
): Promise<DownloadResult> {
  const picker = req.forceSystemDownload ? null : savePicker();
  const record: DownloadRecord = {
    id,
    fileName: req.fileName,
    kind: req.kind,
    blobKey: req.blobKey ?? null,
    url: req.url ?? null,
    convertToMp4: !!req.convertToMp4,
    status: "preparing",
    phaseLabel: picker
      ? "准备中，等你选择保存位置…"
      : req.forceSystemDownload
        ? "准备中，改用系统下载…"
        : "准备中，正在确认文件…",
    receivedBytes: 0,
    totalBytes: null,
    startedAt: Date.now(),
    finishedAt: null,
    error: null,
    savedVia: null,
    forceSystem: !!req.forceSystemDownload,
  };
  state = {
    ...state,
    records: isNew
      ? [record, ...state.records].slice(0, MAX_RECORDS)
      : state.records.map((r) => (r.id === id ? record : r)),
    dismissedToasts: state.dismissedToasts.filter((d) => d !== id),
  };
  emit();
  updateCallbacks.set(id, req.onUpdate);
  req.onUpdate?.(record);

  // Open the save dialog NOW, synchronously inside the click —
  // after any await the browser refuses it for lack of activation.
  let pickerPromise: Promise<FileHandleLike> | null = null;
  let pickerOpenedAt = 0;
  if (picker) {
    pickerOpenedAt = Date.now();
    try {
      pickerPromise = picker({
        suggestedName: req.fileName,
        types: pickerTypes(req.fileName),
      });
    } catch (err) {
      pickerPromise = Promise.reject(
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }
  return runDownload(id, req, pickerPromise, pickerOpenedAt);
}

async function runDownload(
  id: string,
  req: DownloadRequest,
  pickerPromise: Promise<FileHandleLike> | null,
  pickerOpenedAt: number,
): Promise<DownloadResult> {
  const controller = new AbortController();
  controllers.set(id, controller);
  const signal = controller.signal;
  let handle: FileHandleLike | null = null;
  let blobKey = req.blobKey ?? null;
  let url = req.url ?? null;
  let totalBytes: number | null = null;
  try {
    // 1. Where to save (picker environments). A cancel here means
    //    nothing was downloaded — say exactly that.
    if (pickerPromise) {
      try {
        handle = await pickerPromise;
        patchRecord(id, {
          fileName: handle.name || req.fileName,
          phaseLabel: "已选好保存位置，正在准备文件…",
        });
      } catch (err) {
        // An AbortError within a second of the click is not the
        // user cancelling — no human sees a dialog and dismisses
        // it that fast. It is the shell/iframe refusing the picker
        // outright (the 2026-12-18 保存不了 report: every download
        // dead-ended as a fake 已取消）. Fall back to the system
        // path automatically and stop offering the picker.
        const instantAbort =
          isAbortError(err) && Date.now() - pickerOpenedAt < 1000;
        if (isAbortError(err) && !instantAbort) {
          patchRecord(id, {
            status: "cancelled",
            phaseLabel: "已取消保存，没有下载",
            finishedAt: Date.now(),
          });
          throw new Error("已取消保存，没有下载");
        }
        // Picker exists but the shell/iframe forbids it: fall back
        // to the system download path and say so on the record.
        pickerBlockedThisSession = true;
        handle = null;
        patchRecord(id, {
          phaseLabel: "这个环境弹不出保存对话框，已自动改用系统下载…",
        });
      }
    }
    if (signal.aborted) throw new DOMException("已取消", "AbortError");

    // 2. Resolve a fresh URL + exact size from the blob key, so the
    //    record (and a post-crash re-download) never depends on a
    //    stale display URL.
    if (blobKey) {
      try {
        const resolved = await api.getDownloadBlobUrl({ blobKey });
        url = resolved.url;
        totalBytes = resolved.sizeBytes;
        patchRecord(id, { url, totalBytes });
      } catch {
        if (!url) throw new Error("找不到这个文件，可能已被删除");
      }
    }
    if (!url) throw new Error("这个文件还没准备好，稍后再试");

    // 3. Transcode phase, shown separately from downloading so a
    //    long server conversion never reads as a stuck download.
    if (req.convertToMp4 && !isMp4Key(blobKey)) {
      patchRecord(id, {
        status: "transcoding",
        phaseLabel: "转码中（还没开始下载）：正在转 MP4…",
        receivedBytes: 0,
        totalBytes: null,
      });
      const mp4 = await convertStoredVideoToMp4(
        { blobKey, url },
        (label) =>
          patchRecord(id, {
            status: "transcoding",
            phaseLabel: `转码中（还没开始下载）：${label}`,
          }),
        signal,
      );
      blobKey = mp4.blobKey;
      url = mp4.url;
      req.onConverted?.(mp4);
      try {
        const resolved = await api.getDownloadBlobUrl({ blobKey });
        url = resolved.url;
        totalBytes = resolved.sizeBytes;
      } catch {
        totalBytes = null;
      }
      patchRecord(id, { blobKey, url, totalBytes });
    }
    if (signal.aborted) throw new DOMException("已取消", "AbortError");

    const fileName =
      state.records.find((r) => r.id === id)?.fileName ?? req.fileName;

    // 4a. Picker path: stream straight into the chosen file.
    if (handle) {
      const size = await streamToHandle(id, url, handle, totalBytes, signal);
      const done = patchRecord(id, {
        status: "done",
        phaseLabel: "已保存到你选择的位置（浏览器不提供完整路径）",
        receivedBytes: size,
        totalBytes: size,
        finishedAt: Date.now(),
        savedVia: "picker",
      });
      return {
        status: "done",
        fileName: done?.fileName ?? fileName,
        sizeBytes: size,
        blobKey,
        url,
      };
    }

    // 4b. No picker. Large files: verify reachability, then let the
    //     browser stream it to disk via a direct anchor — the page
    //     never holds the file, and the record honestly says the
    //     system owns the save from here.
    if (totalBytes !== null && totalBytes > BLOB_COLLECT_LIMIT) {
      patchRecord(id, {
        status: "downloading",
        phaseLabel: "文件较大，正在交给系统流式下载…",
        totalBytes,
      });
      await verifyReachable(url, signal);
      anchorDownload(url, fileName);
      patchRecord(id, {
        status: "handed-off",
        phaseLabel:
          "已交给系统下载，通常在下载文件夹；没找到文件就点「打开文件」手动保存",
        finishedAt: Date.now(),
        savedVia: "system",
      });
      return { status: "handed-off", fileName, sizeBytes: totalBytes, blobKey, url };
    }

    // 4c. No picker, bounded size: stream with real progress into a
    //     Blob, then hand that to the system under the exact name
    //     (the object-URL anchor is what makes the name stick in
    //     the WebView instead of opening a viewer).
    const collected = await streamCollect(id, url, totalBytes, signal);
    if (collected === "too-large") {
      anchorDownload(url, fileName);
      patchRecord(id, {
        status: "handed-off",
        phaseLabel:
          "已交给系统下载，通常在下载文件夹；没找到文件就点「打开文件」手动保存",
        finishedAt: Date.now(),
        savedVia: "system",
      });
      return { status: "handed-off", fileName, sizeBytes: totalBytes, blobKey, url };
    }
    const objectUrl = URL.createObjectURL(collected.blob);
    anchorDownload(objectUrl, fileName);
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    patchRecord(id, {
      status: "handed-off",
      phaseLabel:
        "文件已完整取回并交给系统保存，通常在下载文件夹；没找到就点「打开文件」手动保存",
      receivedBytes: collected.size,
      totalBytes: collected.size,
      finishedAt: Date.now(),
      savedVia: "system",
    });
    return {
      status: "handed-off",
      fileName,
      sizeBytes: collected.size,
      blobKey,
      url,
    };
  } catch (err) {
    const current = state.records.find((r) => r.id === id);
    if (current && current.status !== "cancelled") {
      if (isAbortError(err)) {
        patchRecord(id, {
          status: "cancelled",
          phaseLabel: "已取消，没有下载完",
          finishedAt: Date.now(),
        });
      } else {
        patchRecord(id, {
          status: "failed",
          phaseLabel: "下载失败",
          error: errorMessage(err, "下载失败，再试一次"),
          finishedAt: Date.now(),
        });
      }
    }
    throw err instanceof Error ? err : new Error(errorMessage(err, "下载失败"));
  } finally {
    controllers.delete(id);
    updateCallbacks.delete(id);
  }
}

async function verifyReachable(url: string, signal: AbortSignal) {
  const resp = await fetch(url, {
    headers: { Range: "bytes=0-0" },
    signal,
  });
  try {
    await resp.body?.cancel();
  } catch {
    // Body already closed; reachability is what mattered.
  }
  if (!resp.ok && resp.status !== 206) {
    throw new Error(`文件读取失败（HTTP ${resp.status}），再试一次`);
  }
}

function progressPatch(
  id: string,
  received: number,
  total: number | null,
) {
  patchRecord(
    id,
    {
      status: "downloading",
      phaseLabel: "下载中",
      receivedBytes: received,
      totalBytes: total,
    },
    { throttlePersist: true },
  );
}

async function streamToHandle(
  id: string,
  url: string,
  handle: FileHandleLike,
  knownTotal: number | null,
  signal: AbortSignal,
): Promise<number> {
  const resp = await fetch(url, { signal });
  if (!resp.ok || !resp.body) {
    throw new Error(`文件读取失败（HTTP ${resp.status}），再试一次`);
  }
  const total =
    knownTotal ??
    (Number(resp.headers.get("content-length")) > 0
      ? Number(resp.headers.get("content-length"))
      : null);
  const writable = await handle.createWritable();
  const reader = resp.body.getReader();
  let received = 0;
  let lastUiAt = 0;
  progressPatch(id, 0, total);
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException("已取消", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      await writable.write(value);
      received += value.length;
      if (Date.now() - lastUiAt > 150) {
        lastUiAt = Date.now();
        progressPatch(id, received, total);
      }
    }
    await writable.close();
  } catch (err) {
    try {
      await writable.abort();
    } catch {
      // Already closed/aborted.
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
  if (received === 0) throw new Error("文件是空的，没有下载");
  return received;
}

async function streamCollect(
  id: string,
  url: string,
  knownTotal: number | null,
  signal: AbortSignal,
): Promise<{ blob: Blob; size: number } | "too-large"> {
  const resp = await fetch(url, { signal });
  if (!resp.ok || !resp.body) {
    throw new Error(`文件读取失败（HTTP ${resp.status}），再试一次`);
  }
  const headerTotal = Number(resp.headers.get("content-length"));
  const total = knownTotal ?? (headerTotal > 0 ? headerTotal : null);
  if (total !== null && total > BLOB_COLLECT_LIMIT) {
    try {
      await resp.body.cancel();
    } catch {
      // Fall through to the direct-anchor path regardless.
    }
    return "too-large";
  }
  const reader = resp.body.getReader();
  const type = resp.headers.get("content-type") ?? "application/octet-stream";
  // Rolling Blob: merge every ~8MiB of chunks into the Blob and
  // drop the chunk references, so JS-held bytes stay bounded even
  // for a 48MiB film (Blob backing may be disk-backed; the chunk
  // arrays are not).
  let blob: Blob | null = null;
  let chunks: Uint8Array[] = [];
  let chunkBytes = 0;
  const flushChunks = () => {
    if (chunks.length === 0) return;
    blob = new Blob(
      blob ? [blob, ...(chunks as BlobPart[])] : (chunks as BlobPart[]),
      { type },
    );
    chunks = [];
    chunkBytes = 0;
  };
  let received = 0;
  let lastUiAt = 0;
  progressPatch(id, 0, total);
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException("已取消", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      received += value.length;
      if (received > BLOB_COLLECT_LIMIT) {
        try {
          await reader.cancel();
        } catch {
          // Direct-anchor fallback still applies.
        }
        return "too-large";
      }
      chunks.push(value);
      chunkBytes += value.length;
      if (chunkBytes >= 8 * 1024 * 1024) flushChunks();
      if (Date.now() - lastUiAt > 150) {
        lastUiAt = Date.now();
        progressPatch(id, received, total);
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (received === 0) throw new Error("文件是空的，没有下载");
  // The stored size from getDownloadBlobUrl is exact; fewer bytes
  // than that means a truncated transfer — fail with retry
  // instead of handing the system a corrupt file. (More bytes is
  // fine: a gateway may gzip, and fetch already decompressed.)
  if (knownTotal !== null && received < knownTotal) {
    throw new Error(
      `文件没取完整（${formatBytes(received)} / ${formatBytes(knownTotal)}），再试一次`,
    );
  }
  flushChunks();
  if (!blob) throw new Error("文件是空的，没有下载");
  return { blob, size: received };
}

// ---- formatting ----

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "大小未知";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return sameDay
    ? clock
    : `${d.getMonth() + 1}月${d.getDate()}日 ${clock}`;
}

function statusTitle(r: DownloadRecord): string {
  switch (r.status) {
    case "preparing":
      return "准备中";
    case "transcoding":
      return "转码中（还没开始下载）";
    case "downloading": {
      if (r.totalBytes && r.totalBytes > 0) {
        const pct = Math.min(
          100,
          Math.round((r.receivedBytes / r.totalBytes) * 100),
        );
        return `下载中 ${pct}%`;
      }
      return "下载中";
    }
    case "done":
      return "下载完成，已保存";
    case "handed-off":
      return "已交给系统下载";
    case "failed":
      return "下载失败";
    case "interrupted":
      return "上次未下完";
    case "cancelled":
      return "已取消";
  }
}

function detailLine(r: DownloadRecord): string {
  if (r.status === "failed" && r.error) return r.error;
  if (r.status === "downloading") {
    return r.totalBytes
      ? `${formatBytes(r.receivedBytes)} / ${formatBytes(r.totalBytes)}`
      : `已接收 ${formatBytes(r.receivedBytes)}`;
  }
  if ((r.status === "done" || r.status === "handed-off") && r.finishedAt) {
    return `${formatBytes(r.totalBytes)} · ${formatTime(r.finishedAt)} 完成 · ${r.phaseLabel}`;
  }
  return r.phaseLabel;
}

// ---- UI: entry button, live toasts, download center ----

export function DownloadCenterButton({
  variant = "glass",
}: {
  variant?: "glass" | "home";
}) {
  const { records } = useDownloads();
  const activeCount = records.filter(isActive).length;
  const needsAttention = records.some(
    (r) => r.status === "failed" || r.status === "interrupted",
  );
  const label =
    activeCount > 0
      ? `打开下载中心，${activeCount} 个下载进行中`
      : "打开下载中心";
  if (variant === "home") {
    return (
      <button
        type="button"
        aria-label={label}
        onClick={openDownloadCenter}
        className="relative flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[#040713]/50 px-3.5 text-sm font-medium ring-1 ring-white/10 hover:bg-[#040713]/70"
      >
        <Download size={15} /> 下载
        {activeCount > 0 && (
          <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[11px] font-bold text-[var(--on-accent)]">
            {activeCount}
          </span>
        )}
        {activeCount === 0 && needsAttention && (
          <span className="h-2 w-2 rounded-full bg-[#ff5c5c]" aria-hidden />
        )}
      </button>
    );
  }
  return (
    <button
      type="button"
      aria-label={label}
      onClick={openDownloadCenter}
      className="glass relative flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-medium text-[var(--text)]"
    >
      <span className="flex h-8 items-center gap-1.5">
        <Download size={17} /> 下载
        {activeCount > 0 && (
          <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[11px] font-bold text-[var(--on-accent)]">
            {activeCount}
          </span>
        )}
        {activeCount === 0 && needsAttention && (
          <span className="h-2 w-2 rounded-full bg-[var(--danger)]" aria-hidden />
        )}
      </span>
    </button>
  );
}

/** Resolve a record's freshest URL (blobKey wins over a stale
 * stored display URL). */
async function resolveRecordUrl(record: DownloadRecord): Promise<string> {
  if (record.blobKey) {
    try {
      const resolved = await api.getDownloadBlobUrl({
        blobKey: record.blobKey,
      });
      return resolved.url;
    } catch {
      // Fall through to the stored URL.
    }
  }
  if (record.url) return record.url;
  throw new Error("找不到这个文件，可能已被删除");
}

/** Manual-save fallback: open the file itself in a new tab/window
 * so the system's own save / long-press menu can take it when the
 * anchor handoff was ignored by the shell. The blank window opens
 * synchronously inside the click so popup blockers allow it. */
function openRecordFile(record: DownloadRecord) {
  const win = window.open("about:blank", "_blank");
  void resolveRecordUrl(record)
    .then((url) => {
      if (win) win.location.href = url;
      else anchorDownload(url, record.fileName);
    })
    .catch(() => {
      win?.close();
    });
}

/** Web Share with files （分享保存：存相册/存文件） — only offered
 * where the environment actually supports sharing files. */
function shareFilesSupported(): boolean {
  try {
    const nav = navigator as Navigator & {
      canShare?: (data: { files: File[] }) => boolean;
    };
    if (typeof nav.share !== "function" || typeof nav.canShare !== "function")
      return false;
    return nav.canShare({
      files: [new File([], "probe.mp4", { type: "video/mp4" })],
    });
  } catch {
    return false;
  }
}

async function shareRecordFile(record: DownloadRecord): Promise<void> {
  const url = await resolveRecordUrl(record);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`文件读取失败（HTTP ${resp.status}）`);
  const blob = await resp.blob();
  const type =
    blob.type ||
    (record.kind === "video"
      ? "video/mp4"
      : record.kind === "image"
        ? "image/jpeg"
        : record.kind === "audio"
          ? "audio/mpeg"
          : "application/octet-stream");
  const file = new File([blob], record.fileName, { type });
  await navigator.share({ files: [file], title: record.fileName });
}

function RecordRow({
  record,
  inCenter,
}: {
  record: DownloadRecord;
  inCenter?: boolean;
}) {
  const [sharing, setSharing] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const active = isActive(record);
  const pct =
    record.totalBytes && record.totalBytes > 0
      ? Math.min(100, (record.receivedBytes / record.totalBytes) * 100)
      : null;
  const retryable =
    record.status === "failed" ||
    record.status === "interrupted" ||
    record.status === "cancelled" ||
    record.status === "done" ||
    record.status === "handed-off";
  return (
    <div className="min-w-0">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0">
          {active ? (
            <Loader2 size={16} className="animate-spin text-[var(--accent)]" />
          ) : record.status === "done" || record.status === "handed-off" ? (
            <CheckCircle2 size={16} className="text-[var(--accent)]" />
          ) : (
            <AlertCircle size={16} className="text-[var(--danger)]" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-[var(--text)]">
            {statusTitle(record)} · {record.fileName}
          </p>
          <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--dim)]">
            {detailLine(record)}
          </p>
          {shareError && (
            <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--danger)]">
              {shareError}
            </p>
          )}
          {inCenter && (
            <p className="mt-0.5 text-xs text-[var(--dim)]">
              {formatBytes(record.totalBytes)} · 开始于{" "}
              {formatTime(record.startedAt)}
              {record.finishedAt && !active
                ? ` · 结束于 ${formatTime(record.finishedAt)}`
                : ""}
            </p>
          )}
          {active && (
            <div
              className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--glass-fill)]"
              role="progressbar"
              aria-label={`${record.fileName} 下载进度`}
              aria-valuenow={pct === null ? undefined : Math.round(pct)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={`h-full rounded-full bg-[var(--accent)] transition-[width] duration-200 ${
                  pct === null ? "w-2/5 animate-pulse" : ""
                }`}
                style={pct === null ? undefined : { width: `${pct}%` }}
              />
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {active && (
            <button
              type="button"
              aria-label={`取消下载 ${record.fileName}`}
              onClick={() => cancelDownload(record.id)}
              className="flex h-8 items-center rounded-lg bg-[var(--glass-fill)] px-2 text-xs font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
            >
              取消
            </button>
          )}
          {record.status === "cancelled" && (
            <button
              type="button"
              aria-label={`改用系统下载 ${record.fileName}`}
              onClick={() => {
                void beginDownload(
                  record.id,
                  {
                    fileName: record.fileName,
                    kind: record.kind,
                    blobKey: record.blobKey,
                    url: record.url,
                    convertToMp4: record.convertToMp4,
                    forceSystemDownload: true,
                  },
                  false,
                ).catch(() => {});
              }}
              className="flex h-8 items-center rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-semibold text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
            >
              系统下载
            </button>
          )}
          {(record.status === "handed-off" || record.status === "failed") &&
            (record.blobKey || record.url) && (
              <button
                type="button"
                aria-label={`打开文件 ${record.fileName} 手动保存`}
                onClick={() => openRecordFile(record)}
                className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-semibold text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
              >
                <ExternalLink size={13} />
                打开文件
              </button>
            )}
          {(record.status === "handed-off" ||
            record.status === "failed" ||
            record.status === "done") &&
            (record.blobKey || record.url) &&
            shareFilesSupported() && (
              <button
                type="button"
                aria-label={`分享保存 ${record.fileName}`}
                disabled={sharing}
                onClick={() => {
                  setSharing(true);
                  setShareError(null);
                  void shareRecordFile(record)
                    .catch((err: unknown) => {
                      // Dismissing the share sheet is not a failure.
                      if (!isAbortError(err)) {
                        setShareError(
                          errorMessage(err, "分享保存失败，再试一次"),
                        );
                      }
                    })
                    .finally(() => setSharing(false));
                }}
                className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-semibold text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-50"
              >
                <Share2 size={13} />
                {sharing ? "准备中…" : "分享保存"}
              </button>
            )}
          {retryable && (
            <button
              type="button"
              aria-label={`重新下载 ${record.fileName}`}
              onClick={() => {
                void retryDownload(record).catch(() => {
                  // The record itself carries the failure + retry.
                });
              }}
              className="flex h-8 items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 text-xs font-semibold text-[var(--on-accent)]"
            >
              <RotateCcw size={13} />
              {record.status === "done" || record.status === "handed-off"
                ? "重新下载"
                : "重试"}
            </button>
          )}
          {inCenter && !active && (
            <button
              type="button"
              aria-label={`删除下载记录 ${record.fileName}`}
              onClick={() => removeRecord(record.id)}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
            >
              <Trash2 size={14} />
            </button>
          )}
          {!inCenter && !active && (
            <button
              type="button"
              aria-label={`关闭下载提示 ${record.fileName}`}
              onClick={() => dismissToast(record.id)}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Mount once at the app root: live download toasts (visible over
 * home / canvas / drama) plus the 下载中心 panel. Clicking a toast
 * area's 查看全部 opens the center.
 */
export function DownloadOverlay() {
  const { records, centerOpen, dismissedToasts } = useDownloads();
  const toasts = records
    .filter(
      (r) =>
        isActive(r) ||
        (dismissedToasts.indexOf(r.id) < 0 &&
          r.finishedAt !== null &&
          Date.now() - r.finishedAt < 10 * 60_000),
    )
    .slice(0, 3);
  return (
    <>
      {toasts.length > 0 && !centerOpen && (
        <div
          className="fixed inset-x-0 z-[90] flex justify-center px-3"
          style={{ top: "calc(max(12px, env(safe-area-inset-top)) + 8px)" }}
          role="status"
          aria-live="polite"
        >
          <div className="toast-in w-full max-w-md rounded-2xl border border-[var(--glass-border)] bg-[var(--surface)] px-3.5 py-3 shadow-2xl">
            <div className="flex flex-col gap-3">
              {toasts.map((r) => (
                <RecordRow key={r.id} record={r} />
              ))}
            </div>
            <button
              type="button"
              aria-label="打开下载中心查看全部下载"
              onClick={openDownloadCenter}
              className="mt-2 text-xs font-semibold text-[var(--accent)]"
            >
              查看全部下载记录 →
            </button>
          </div>
        </div>
      )}

      {centerOpen && (
        <div
          className="fixed inset-0 z-[95] flex items-end justify-center bg-black/55 sm:items-center sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="下载中心"
          onClick={closeDownloadCenter}
        >
          <div
            className="pop-in flex max-h-[86dvh] w-full max-w-lg flex-col rounded-t-3xl border border-[var(--glass-border)] bg-[var(--surface)] shadow-2xl sm:rounded-3xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 pb-2 pt-4">
              <h2 className="flex items-center gap-2 text-base font-bold text-[var(--text)]">
                <Download size={18} /> 下载中心
              </h2>
              <div className="flex items-center gap-1">
                {records.some((r) => !isActive(r)) && (
                  <button
                    type="button"
                    aria-label="清空已结束的下载记录"
                    onClick={clearFinished}
                    className="flex h-8 items-center rounded-lg px-2 text-xs font-medium text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
                  >
                    清空已结束
                  </button>
                )}
                <button
                  type="button"
                  aria-label="关闭下载中心"
                  onClick={closeDownloadCenter}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <p className="px-4 pb-3 text-xs leading-relaxed text-[var(--dim)]">
              {pickerSupported()
                ? "当前环境支持选择保存位置：点下载会先弹保存对话框选路径和文件名，进度和完成都会显示在这里。"
                : "当前环境不支持选择保存位置：文件会交给系统下载，通常在下载文件夹，完成/失败都会显示在这里。"}
              记录保存在本机，闪退回来也能看到上次下没下完。
            </p>
            <div className="scroll-slim min-h-0 flex-1 overflow-y-auto px-4 pb-4">
              {records.length === 0 ? (
                <p className="py-8 text-center text-sm text-[var(--dim)]">
                  还没有下载记录。下载视频、图片或短剧成片后，这里会显示进度和结果。
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {records.map((r) => (
                    <li
                      key={r.id}
                      className="rounded-xl bg-[var(--glass-fill)] px-3 py-2.5"
                    >
                      <RecordRow record={r} inCenter />
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div
              className="shrink-0"
              style={{
                height: "max(8px, env(safe-area-inset-bottom))",
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}
