// Stream a stored media file back to the host for server-side
// processing (reference prep, tail frame, thumbnail, concat)
// WITHOUT decoding or holding it on the phone.
//
// The old production path fetched each reference original whole,
// decoded the full-res bitmap, canvas-re-encoded it and held up to
// 7 base64 copies — plus a video decoder for the tail frame, plus
// thumbnail extraction, plus a realtime MediaRecorder concat.
// Those stacked peaks are what kept getting the phone WebView
// killed mid-production （闪退）. Now the client only moves bytes:
// fetch reader -> ≤450KB slices -> uploadMediaChunk, one slice in
// memory at a time; ffmpeg on the host does every decode/encode.

import { bytesToBase64 } from "@hatch/space-sdk/client";
import { api } from "./api";

export type StagedExt =
  | "webm"
  | "mp4"
  | "mov"
  | "jpg"
  | "png"
  | "webp"
  | "mp3"
  | "wav"
  | "m4a";

export interface StagedUpload {
  uploadId: string;
  ext: StagedExt;
}

/** Image/video staging exts (thumbs, reference prep) — audio exts
 * only travel as reference-audio uploads. */
export type MediaStagedExt = "webm" | "mp4" | "mov" | "jpg" | "png" | "webp";

export function mediaStagedExt(
  ext: StagedExt,
  fallback: MediaStagedExt,
): MediaStagedExt {
  return ext === "mp3" || ext === "wav" || ext === "m4a" ? fallback : ext;
}

const CHUNK_BYTES = 450_000;

function newUploadId(): string {
  return `job-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

/** Extension for staging, from blob key first, then content type. */
export function stagedExtFor(
  blobKey: string | null | undefined,
  contentType: string | null | undefined,
  fallback: StagedExt,
): StagedExt {
  const m = blobKey?.match(/\.(webm|mp4|mov|jpg|jpeg|png|webp|mp3|wav|m4a)$/i);
  if (m?.[1]) {
    const e = m[1].toLowerCase();
    return e === "jpeg" ? "jpg" : (e as StagedExt);
  }
  switch (contentType) {
    case "video/webm":
      return "webm";
    case "video/mp4":
      return "mp4";
    case "video/quicktime":
      return "mov";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/jpeg":
      return "jpg";
    case "audio/mpeg":
      return "mp3";
    case "audio/wav":
    case "audio/x-wav":
      return "wav";
    case "audio/mp4":
    case "audio/x-m4a":
      return "m4a";
    default:
      return fallback;
  }
}

/**
 * Stream `url` to the host in ≤450KB slices. Peak client memory is
 * one slice plus its base64 form (~1MB), regardless of file size.
 * Throws with a readable message on any failure — callers must not
 * silently proceed without the reference/segment.
 */
export async function streamUploadToHost(
  url: string,
  blobKey: string | null | undefined,
  fallbackExt: StagedExt,
  signal?: AbortSignal,
): Promise<StagedUpload> {
  const resp = await fetch(url, { signal });
  if (!resp.ok) throw new Error(`读取文件失败（HTTP ${resp.status}）`);
  const ext = stagedExtFor(
    blobKey,
    resp.headers.get("content-type"),
    fallbackExt,
  );
  const uploadId = newUploadId();
  let append = false;
  const sendChunk = async (chunk: Uint8Array) => {
    if (!chunk.length) return;
    await api.uploadMediaChunk({
      uploadId,
      ext,
      dataBase64: bytesToBase64(chunk),
      append,
    });
    append = true;
  };
  if (resp.body) {
    const reader = resp.body.getReader();
    let pending = new Uint8Array(0);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      const merged = new Uint8Array(pending.length + value.length);
      merged.set(pending);
      merged.set(value, pending.length);
      pending = merged;
      while (pending.length >= CHUNK_BYTES) {
        await sendChunk(pending.subarray(0, CHUNK_BYTES));
        pending = pending.slice(CHUNK_BYTES);
      }
    }
    await sendChunk(pending);
  } else {
    // No streaming body (very old WebView): slice the blob instead
    // of base64-ing it whole.
    const blob = await resp.blob();
    for (let off = 0; off < blob.size; off += CHUNK_BYTES) {
      const buf = await blob
        .slice(off, off + CHUNK_BYTES)
        .arrayBuffer();
      await sendChunk(new Uint8Array(buf));
    }
  }
  if (!append) throw new Error("文件是空的");
  return { uploadId, ext };
}
