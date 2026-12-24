// Privileged host handlers for the infinite canvas.
//
// Why this exists: generated media (videos, and images that use wired-in
// reference pictures) are produced by a spawned Muse task running on
// this host. The task used to deliver the finished video by pasting its
// base64 into the completeGeneration action call — a real video is
// several MB, its base64 form is larger still, and delivery reliably
// failed (one task actually reported back: “视频已生成成功，但
// 文件转 base64 后数据过大，无法通过工具调用回填”). Now the task copies
// the file into <spaceDir>/gen-inbox/<jobId>.<ext> on the host filesystem
// and calls completeGeneration with just the file name; this handler runs
// on the host, reads the file directly (no model context in between), and
// returns the bytes as base64 for the action to store as a blob.

import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { openSync } from "node:fs";
import {
mkdir,
readFile,
readdir,
rename,
stat,
unlink,
writeFile,
} from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";

import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";
import {
pollGeneration,
submitGeneration,
type ProviderConfig,
} from "./providers";

const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
// A concatenated episode / converted download may legitimately run
// past the 20MB single-upload cap; the chunked staging + MP4
// transcode path accepts up to this, still bounded so a runaway
// recording cannot fill the disk.
const MAX_EPISODE_BYTES = 48 * 1024 * 1024;

export const Privileged = definePrivilegedContracts({
  claimGenFile: {
    request: z.object({
      // Absolute path of <spaceDir>/gen-inbox, computed by the action from
      // ctx.spaceDir (a trusted server-side value, never task input).
      inboxDir: z.string().min(1).max(500),
      // "<jobId>.<ext>" — re-validated in the handler before any disk use.
      fileName: z.string().min(1).max(120),
      // Episode/transcode claims may raise the 20MB delivery cap
      // (bounded by MAX_EPISODE_BYTES in the handler).
      maxBytes: z.number().int().positive().max(64 * 1024 * 1024).optional(),
    }),
    response: z.object({
      dataBase64: z.string(),
      bytes: z.number().int().nonnegative(),
    }),
    timeoutMs: 120_000,
  },
  readLibrarySeed: {
    // One-time starter content for the character library （素材库）: the
    // user's two established recurring characters (the whale maid and
    // her dad) ship as image files in <spaceDir>/library-seeds/, and
    // the seedCharacters action imports them into blob storage on first
    // run. The file name is an enum, never free-form input, so this
    // handler can only ever read those two files.
    request: z.object({
      seedsDir: z.string().min(1).max(500),
      fileName: z.enum(["whale-maid.jpg", "whale-dad.jpg"]),
    }),
    response: z.object({
      dataBase64: z.string(),
      bytes: z.number().int().nonnegative(),
    }),
    timeoutMs: 60_000,
  },
  readPoseSeedBatch: {
    // Bulk starter import for the asset library （素材库）: a curated set
    // of pose-reference drawings (selected by the user from the
    // hongye007/open-pose-costume GitHub repo — everyday poses only,
    // the suggestive series and all costume material excluded) ships as
    // JPEG files plus a manifest.json in <spaceDir>/pose-seeds/. This
    // handler returns one slice of the manifest with the file bytes, so
    // the importPoseLibrary action can store them as blobs in batches
    // instead of one giant call. File names are validated against the
    // fixed pose-NNN.jpg pattern before any disk use.
    request: z.object({
      seedsDir: z.string().min(1).max(500),
      offset: z.number().int().min(0).max(1000),
      limit: z.number().int().min(1).max(20),
    }),
    response: z.object({
      total: z.number().int().nonnegative(),
      entries: z.array(
        z.object({
          fileName: z.string(),
          name: z.string(),
          dataBase64: z.string(),
          bytes: z.number().int().nonnegative(),
        }),
      ),
    }),
    timeoutMs: 60_000,
  },
  readSeedBatch: {
    // Generic form of readPoseSeedBatch for the other two imported
    // reference groups: curated costume （衣服） and character （人物）
    // selections from the same hongye007/open-pose-costume repo ship as
    // JPEG files plus a manifest.json in <spaceDir>/costume-seeds/ and
    // <spaceDir>/character-seeds/. The group selects which directory
    // layout and file-name pattern applies (costume-NNN.jpg /
    // character-NNN.jpg); names are validated before any disk use.
    request: z.object({
      seedsDir: z.string().min(1).max(500),
      group: z.enum(["costume", "character"]),
      offset: z.number().int().min(0).max(1000),
      limit: z.number().int().min(1).max(20),
    }),
    response: z.object({
      total: z.number().int().nonnegative(),
      entries: z.array(
        z.object({
          fileName: z.string(),
          name: z.string(),
          dataBase64: z.string(),
          bytes: z.number().int().nonnegative(),
        }),
      ),
    }),
    timeoutMs: 60_000,
  },
  stageGenRefImages: {
    // The reverse direction of claimGenFile: when a generation node has
    // image nodes wired into it, the reference pictures must reach the
    // spawned task as real image files so it can pass them to the
    // generator (video or image) as image inputs. Folding them into the
    // prompt as vision text descriptions (the old design) made the
    // generator effectively ignore them — the produced media had
    // nothing to do with the wired image. The action hands over the
    // bytes (base64 from the client request); this handler writes them
    // into the gen-inbox next to where the finished media will land,
    // and returns just the file names.
    request: z.object({
      inboxDir: z.string().min(1).max(500),
      jobId: z.string().min(1).max(64),
      // The action stages references ONE per call and, since 2026-12-03,
      // in ≤600KB base64 CHUNKS (small payloads — a single multi-MB
      // all-at-once request died with ECONNRESET in production, and a
      // 3.5MB single-image request died the same way nine attempts in a
      // row while every ≤2.9MB request landed); startIndex keeps the
      // on-disk numbering canonical
      // (`<jobId>-ref-<startIndex + i + 1>.<ext>`) across those calls.
      startIndex: z.number().int().min(0).max(5).optional(),
      // Chunked staging: the first chunk of a file is written with
      // append=false (truncate/create), later chunks with append=true
      // append their decoded bytes to the same file. A reset then only
      // ever costs one small chunk a retry, never the whole image.
      append: z.boolean().optional(),
      images: z
        .array(
          z.object({
            dataBase64: z.string().min(1).max(8_000_000),
            ext: z.enum(["jpg", "png", "webp"]),
          }),
        )
        .min(1)
        .max(6),
    }),
    response: z.object({
      fileNames: z.array(z.string()),
    }),
    timeoutMs: 60_000,
  },
  stageUploadChunk: {
    // Chunked upload staging for a finished 短剧 episode: the concat
    // recording can be tens of MB, and sending it as one base64
    // string held the whole film (plus its +33% base64 form, plus
    // the JSON copy) in the phone WebView's memory at once — a
    // reliable OOM crash at the last step. The client now slices
    // the recorded file and appends ≤450KB chunks here, one small
    // request at a time; finishVideoUpload claims the assembled
    // file host-side (claimGenFile) and stores it as a blob. The
    // upload id reuses the job-id shape so the claim path's file
    // name validation applies unchanged.
    request: z.object({
      inboxDir: z.string().min(1).max(500),
      uploadId: z.string().min(1).max(64),
      ext: z.enum(["webm", "mp4", "mov", "jpg", "png", "webp", "mp3", "wav", "m4a"]),
      dataBase64: z.string().min(1).max(900_000),
      append: z.boolean(),
      maxBytes: z.number().int().positive().max(64 * 1024 * 1024).optional(),
    }),
    response: z.object({ bytes: z.number().int().nonnegative() }),
    timeoutMs: 60_000,
  },
  startMp4Transcode: {
    // Server-side transcode of a staged recording (WebM/MOV from a
    // browser whose MediaRecorder cannot record MP4, or an older
    // WebM episode being downloaded) into a real MP4 (H.264 + AAC,
    // faststart) with ffmpeg on the host. Like startExternalGen it
    // only STARTS the work — a detached worker runs ffmpeg however
    // long the episode takes, past the 30s action budget — and
    // checkMp4Transcode reads the status file it maintains. The
    // phone never holds the film: it streamed the source up in
    // ≤450KB chunks (stageUploadChunk) and downloads the finished
    // MP4 blob by URL.
    request: z.object({
      inboxDir: z.string().min(1).max(500),
      // Staged source file is `<uploadId>.<ext>` in the inbox.
      uploadId: z.string().min(1).max(64),
      ext: z.enum(["webm", "mov", "mp4"]),
      // Output is `<transcodeId>.mp4`, status `<transcodeId>.transcode.json`.
      transcodeId: z.string().min(1).max(64),
      inWorker: z.boolean().optional(),
    }),
    response: z.object({ started: z.boolean() }),
    timeoutMs: 60_000,
  },
  checkMp4Transcode: {
    request: z.object({
      inboxDir: z.string().min(1).max(500),
      transcodeId: z.string().min(1).max(64),
    }),
    response: z.object({
      state: z.enum(["running", "done", "failed", "missing"]),
      error: z.string().nullable(),
      bytes: z.number().int().nonnegative().nullable(),
    }),
    timeoutMs: 30_000,
  },
  prepareStagedImage: {
    // Server-side image preparation from a chunk-staged upload
    // (stageUploadChunk): the phone streams the stored original up
    // in ≤450KB slices and NEVER decodes it — ffmpeg here does the
    // work that used to OOM the WebView (fetch whole file + decode
    // full-res bitmap + canvas re-encode + hold base64 copies):
    //   mode "ref"   reference picture downscaled to ≤1280px JPEG
    //   mode "tail"  last frame of a video segment （收尾帧对上）
    //   mode "thumb" ≤480px JPEG preview (image scale / video frame)
    // The staged input is consumed (unlinked) either way.
    request: z.object({
      inboxDir: z.string().min(1).max(500),
      uploadId: z.string().min(1).max(64),
      ext: z.enum(["webm", "mp4", "mov", "jpg", "png", "webp"]),
      mode: z.enum(["ref", "tail", "thumb"]),
      maxEdge: z.number().int().min(120).max(1600),
    }),
    response: z.object({
      dataBase64: z.string(),
      mimeType: z.literal("image/jpeg"),
    }),
    timeoutMs: 120_000,
  },
  startDramaConcat: {
    // Server-side episode concat （拼接成片）: segments were streamed
    // up chunk-by-chunk (stageUploadChunk) and ffmpeg hard-cuts
    // them together here — no black/fade inserted, each segment's
    // own black head/tail frames trimmed (blackdetect, capped),
    // normalized to the first segment's size, H.264 + AAC MP4.
    // Replaces the client MediaRecorder realtime re-record, which
    // decoded every segment on the phone for the whole episode
    // length and was the heaviest crash peak in production.
    // Detached worker + status file, same shape as transcode:
    // output `<concatId>.mp4`, status `<concatId>.concat.json`.
    request: z.object({
      inboxDir: z.string().min(1).max(500),
      concatId: z.string().min(1).max(64),
      segments: z
        .array(
          z.object({
            uploadId: z.string().min(1).max(64),
            ext: z.enum(["webm", "mp4", "mov"]),
          }),
        )
        .min(2)
        .max(24),
      inWorker: z.boolean().optional(),
    }),
    response: z.object({ started: z.boolean() }),
    timeoutMs: 60_000,
  },
  checkDramaConcat: {
    request: z.object({
      inboxDir: z.string().min(1).max(500),
      concatId: z.string().min(1).max(64),
    }),
    response: z.object({
      state: z.enum(["running", "done", "failed", "missing"]),
      error: z.string().nullable(),
      bytes: z.number().int().nonnegative().nullable(),
      note: z.string().nullable(),
    }),
    timeoutMs: 30_000,
  },
  providerHttp: {
    // Outbound HTTP for external model-API providers （外接模型 API）.
    // Action code has no direct network egress, so every call to a
    // user-configured platform (OpenAI, fal, 火山， relays…) and every
    // result download rides this handler. The URL is user-configured
    // (their relay's base URL) or platform-returned (result links),
    // so the handler is the SSRF boundary: https only, no credentials
    // in the URL, and the host must resolve to public addresses only
    // (checked again after redirects, which are followed manually).
    // Request bodies can carry reference images as base64 data URLs,
    // hence the generous caps; responses are capped at the same 20MB
    // the canvas accepts for a video.
    request: z.object({
      url: z.string().min(1).max(4000),
      method: z.enum(["GET", "POST"]),
      headers: z.record(z.string().max(100), z.string().max(4000)),
      bodyText: z.string().max(40_000_000).optional(),
      // Per-request cap (browser fetches pass ~15s so a slow site
      // fails fast with a readable error instead of eating the
      // action's 30s wall clock; generation keeps the long default).
      timeoutMs: z.number().int().min(1000).max(240_000).optional(),
      multipart: z
        .object({
          fields: z.record(z.string().max(100), z.string().max(20000)),
          files: z
            .array(
              z.object({
                name: z.string().min(1).max(100),
                filename: z.string().min(1).max(200),
                contentType: z.string().min(1).max(100),
                dataBase64: z.string().min(1).max(8_000_000),
              }),
            )
            .max(6),
        })
        .optional(),
    }),
    response: z.object({
      status: z.number().int(),
      contentType: z.string(),
      dataBase64: z.string(),
      // URL after redirects — the in-space browser resolves the
      // page's relative links/images against where it actually
      // landed, not where the user typed.
      finalUrl: z.string(),
    }),
    timeoutMs: 240_000,
  },
  startExternalGen: {
    // Background runner for external-provider generation. A
    // synchronous image API (OpenAI-compatible relays like the
    // user's agnes, GPT Image, Seedream…) routinely takes 30-120s
    // to answer, but an action request is killed at a 30s
    // wall-clock budget — running submitGeneration inside
    // requestGeneration therefore failed EVERY slow sync generation
    // with "web artifact daemon request exceeded 30000ms" (the
    // user's two agnes jobs on 2026-12-14), even though the
    // platform itself was fine. This handler only STARTS the work:
    // it writes a "running" status file into gen-inbox, launches
    // the submit/poll in the background of this long-lived host
    // process, and returns immediately. The background run writes
    // the finished media to <jobId>.<ext> plus a status JSON
    // (done / pending+externalId / failed+error) that
    // checkExternalGen reads back; the action layer polls that
    // instead of blocking. The provider config (key included)
    // travels the same host-side channel providerHttp already
    // uses and is never written to disk.
    request: z.object({
      inboxDir: z.string().min(1).max(500),
      jobId: z.string().min(1).max(64),
      mode: z.enum(["submit", "poll"]),
      externalId: z.string().min(1).max(4000).optional(),
      // Set only by the detached worker process re-entering this
      // handler to run the work inline (see startExternalGen).
      inWorker: z.boolean().optional(),
      cfg: z.object({
        presetId: z.string().min(1).max(64),
        protocol: z.enum([
          "openai",
          "gemini",
          "fal",
          "replicate",
          "runway",
          "volc",
          "dashscope",
          "siliconflow",
          "minimax",
          "kling",
          "openrouter",
          "runninghub",
          "liblib",
          "comfy",
          "together",
          "huggingface",
        ]),
        baseUrl: z.string().min(1).max(500),
        apiKey: z.string().min(1).max(1000),
        imageModel: z.string().max(60000),
        videoModel: z.string().max(60000),
        textModel: z.string().max(200),
      }),
      input: z.object({
        kind: z.enum(["image", "video"]),
        prompt: z.string().min(1).max(20000),
        aspect: z.string().min(1).max(16),
        durationSec: z.number().int().nullable(),
        resolution: z.enum(["standard", "high", "ultra"]),
        refImages: z
          .array(
            z.object({
              dataBase64: z.string().min(1).max(6_000_000),
              mimeType: z.string().min(1).max(100),
            }),
          )
          .max(6),
      }),
    }),
    response: z.object({ started: z.boolean() }),
    timeoutMs: 60_000,
  },
  checkExternalGen: {
    // Reads the status file startExternalGen's background run
    // maintains in gen-inbox. "missing" means no run ever started
    // (or the host restarted and lost it) — the action layer
    // decides how long to grace that before failing the job.
    request: z.object({
      inboxDir: z.string().min(1).max(500),
      jobId: z.string().min(1).max(64),
    }),
    response: z.object({
      state: z.enum(["running", "done", "pending", "failed", "missing"]),
      externalId: z.string().nullable(),
      error: z.string().nullable(),
      fileName: z.string().nullable(),
      mimeType: z.string().nullable(),
      startedAt: z.number().nullable(),
      // Live progress line from the worker (e.g. platform queue
      // full, auto-retrying) so the node can show why it is waiting.
      note: z.string().nullable(),
    }),
    timeoutMs: 30_000,
  },
  signKlingJwt: {
    // Kling's legacy API authenticates with a short-lived HS256 JWT
    // signed by the user's SecretKey. Signing needs node:crypto, so
    // it happens host-side; the secret never leaves the server.
    request: z.object({
      accessKey: z.string().min(1).max(200),
      secretKey: z.string().min(1).max(200),
    }),
    response: z.object({ token: z.string() }),
    timeoutMs: 30_000,
  },
});

const FILE_NAME_RE = /^job-[a-z0-9]+-[a-z0-9]+\.(mp4|webm|mov|png|jpg|webp|gif)$/;
const JOB_ID_RE = /^job-[a-z0-9]+-[a-z0-9]+$/;
const MAX_REF_IMAGE_BYTES = 6 * 1024 * 1024;
// Background external-generation runs currently in flight in this
// host process, keyed by jobId — a duplicate start for the same job
// (double poll, retry race) must never double-submit to a paid
// platform.
const externalGenRunning = new Set<string>();

export const privilegedHandlers = definePrivilegedHandlers(Privileged, {
  async readLibrarySeed(args) {
    const dir = resolve(args.seedsDir);
    const path = resolve(dir, args.fileName);
    if (!path.startsWith(dir + "/")) {
      throw new Error("素材种子文件路径不合法");
    }
    let buf: Buffer;
    try {
      buf = await readFile(path);
    } catch {
      throw new Error("找不到素材种子文件");
    }
    if (buf.length === 0) throw new Error("素材种子文件是空的");
    return { dataBase64: buf.toString("base64"), bytes: buf.length };
  },

  async readPoseSeedBatch(args) {
    const dir = resolve(args.seedsDir);
    let raw: string;
    try {
      raw = await readFile(join(dir, "manifest.json"), "utf8");
    } catch {
      throw new Error("找不到姿势种子清单");
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("姿势种子清单格式不对");
    const manifest: { file: string; name: string }[] = [];
    for (const e of parsed) {
      if (
        e &&
        typeof e === "object" &&
        typeof (e as { file?: unknown }).file === "string" &&
        typeof (e as { name?: unknown }).name === "string"
      ) {
        manifest.push({
          file: (e as { file: string }).file,
          name: (e as { name: string }).name,
        });
      }
    }
    const slice = manifest.slice(args.offset, args.offset + args.limit);
    const entries: {
      fileName: string;
      name: string;
      dataBase64: string;
      bytes: number;
    }[] = [];
    for (const item of slice) {
      if (!/^pose-\d{3}\.jpg$/.test(item.file)) {
        throw new Error("姿势种子文件名不合法");
      }
      const path = resolve(dir, item.file);
      if (!path.startsWith(dir + "/")) {
        throw new Error("姿势种子文件路径不合法");
      }
      let buf: Buffer;
      try {
        buf = await readFile(path);
      } catch {
        throw new Error("找不到姿势种子文件");
      }
      if (buf.length === 0) throw new Error("姿势种子文件是空的");
      entries.push({
        fileName: item.file,
        name: item.name,
        dataBase64: buf.toString("base64"),
        bytes: buf.length,
      });
    }
    return { total: manifest.length, entries };
  },

  async readSeedBatch(args) {
    const dir = resolve(args.seedsDir);
    let raw: string;
    try {
      raw = await readFile(join(dir, "manifest.json"), "utf8");
    } catch {
      throw new Error("找不到种子清单");
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("种子清单格式不对");
    const manifest: { file: string; name: string }[] = [];
    for (const e of parsed) {
      if (
        e &&
        typeof e === "object" &&
        typeof (e as { file?: unknown }).file === "string" &&
        typeof (e as { name?: unknown }).name === "string"
      ) {
        manifest.push({
          file: (e as { file: string }).file,
          name: (e as { name: string }).name,
        });
      }
    }
    const fileRe =
      args.group === "costume"
        ? /^costume-\d{3}\.jpg$/
        : /^character-\d{3}\.jpg$/;
    const slice = manifest.slice(args.offset, args.offset + args.limit);
    const entries: {
      fileName: string;
      name: string;
      dataBase64: string;
      bytes: number;
    }[] = [];
    for (const item of slice) {
      if (!fileRe.test(item.file)) {
        throw new Error("种子文件名不合法");
      }
      const path = resolve(dir, item.file);
      if (!path.startsWith(dir + "/")) {
        throw new Error("种子文件路径不合法");
      }
      let buf: Buffer;
      try {
        buf = await readFile(path);
      } catch {
        throw new Error("找不到种子文件");
      }
      if (buf.length === 0) throw new Error("种子文件是空的");
      entries.push({
        fileName: item.file,
        name: item.name,
        dataBase64: buf.toString("base64"),
        bytes: buf.length,
      });
    }
    return { total: manifest.length, entries };
  },

  async claimGenFile(args) {
    if (!FILE_NAME_RE.test(args.fileName)) {
      throw new Error("回填文件名不合法");
    }
    const dir = resolve(args.inboxDir);
    const path = resolve(dir, args.fileName);
    if (!path.startsWith(dir + "/")) {
      throw new Error("回填文件路径不合法");
    }
    // Best-effort sweep of abandoned deliveries (jobs that died before
    // claiming their file) so the inbox cannot grow without bound.
    try {
      const names = await readdir(dir);
      const now = Date.now();
      await Promise.all(
        names.map(async (name) => {
          if (name === args.fileName) return;
          const p = join(dir, name);
          const s = await stat(p).catch(() => null);
          if (s && now - s.mtimeMs > 24 * 3600 * 1000) {
            await unlink(p).catch(() => {});
          }
        }),
      );
    } catch {
      // Sweep is optional; a missing directory fails properly on read.
    }
    let buf: Buffer;
    try {
      buf = await readFile(path);
    } catch {
      throw new Error(
        "找不到回填的文件，后台任务可能没有把成品复制到画布收件目录",
      );
    }
    if (buf.length === 0) throw new Error("回填的文件是空的");
    const cap = Math.min(args.maxBytes ?? MAX_VIDEO_BYTES, MAX_EPISODE_BYTES);
    if (buf.length > cap) {
      throw new Error(
        `文件超过 ${Math.round(cap / 1024 / 1024)}MB，请先压缩再回填`,
      );
    }
    // One-shot claim: the action stores the bytes as a blob right after.
    await unlink(path).catch(() => {});
    return { dataBase64: buf.toString("base64"), bytes: buf.length };
  },

  async stageGenRefImages(args) {
    if (!JOB_ID_RE.test(args.jobId)) {
      throw new Error("参考图任务 ID 不合法");
    }
    const dir = resolve(args.inboxDir);
    await mkdir(dir, { recursive: true });
    const fileNames: string[] = [];
    for (let i = 0; i < args.images.length; i++) {
      const img = args.images[i];
      if (!img) continue;
      const buf = Buffer.from(img.dataBase64, "base64");
      if (buf.length === 0) throw new Error("参考图片数据为空");
      if (buf.length > MAX_REF_IMAGE_BYTES) {
        throw new Error("参考图片超过 6MB，请换一张小一点的图");
      }
      const name = `${args.jobId}-ref-${(args.startIndex ?? 0) + i + 1}.${img.ext}`;
      const path = resolve(dir, name);
      if (!path.startsWith(dir + "/")) {
        throw new Error("参考图路径不合法");
      }
      await writeFile(path, buf, { flag: args.append ? "a" : "w" });
      fileNames.push(name);
    }
    if (!fileNames.length) throw new Error("没有可用的参考图片");
    return { fileNames };
  },

  async stageUploadChunk(args) {
    if (!JOB_ID_RE.test(args.uploadId)) {
      throw new Error("上传 ID 不合法");
    }
    const dir = resolve(args.inboxDir);
    await mkdir(dir, { recursive: true });
    const name = `${args.uploadId}.${args.ext}`;
    const path = resolve(dir, name);
    if (!path.startsWith(dir + "/")) {
      throw new Error("上传路径不合法");
    }
    const buf = Buffer.from(args.dataBase64, "base64");
    if (buf.length === 0) throw new Error("上传分片为空");
    await writeFile(path, buf, { flag: args.append ? "a" : "w" });
    const s = await stat(path);
    const cap = Math.min(args.maxBytes ?? MAX_VIDEO_BYTES, MAX_EPISODE_BYTES);
    if (s.size > cap) {
      await unlink(path).catch(() => {});
      throw new Error(
        `视频超过 ${Math.round(cap / 1024 / 1024)}MB，没能存入转 MP4，请分段导出`,
      );
    }
    return { bytes: s.size };
  },

  async startMp4Transcode(args) {
    if (!JOB_ID_RE.test(args.uploadId) || !JOB_ID_RE.test(args.transcodeId)) {
      throw new Error("转码任务 ID 不合法");
    }
    const dir = resolve(args.inboxDir);
    await mkdir(dir, { recursive: true });
    const statusPath = resolve(dir, `${args.transcodeId}.transcode.json`);
    if (!statusPath.startsWith(dir + "/")) {
      throw new Error("转码任务路径不合法");
    }
    const startedAt = Date.now();
    await writeFile(
      statusPath,
      JSON.stringify({ state: "running", startedAt }),
      "utf8",
    );
    if (args.inWorker) {
      await runMp4Transcode(args, dir, statusPath, startedAt);
      return { started: true };
    }
    // Detached worker, same reason as startExternalGen: the daemon
    // holds an action request for async work spawned in-process, so
    // ffmpeg must run in a child process outside that tracking.
    const bundlePath = join(dirname(dir), "server", "dist", "privileged.js");
    const script = [
      `import { privilegedHandlers } from ${JSON.stringify(bundlePath)};`,
      'let data = "";',
      'process.stdin.setEncoding("utf8");',
      "for await (const chunk of process.stdin) data += chunk;",
      "const args = JSON.parse(data);",
      'const entry = privilegedHandlers.entries.find((e) => e.contract.name === "startMp4Transcode");',
      'if (!entry) throw new Error("startMp4Transcode handler missing from bundle");',
      "await entry.handler({ ...args, inWorker: true });",
    ].join("\n");
    const logFd = openSync(
      resolve(dir, `${args.transcodeId}.worker.log`),
      "a",
    );
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script],
      { detached: true, stdio: ["pipe", logFd, logFd] },
    );
    const markFailed = (error: string) => {
      void (async () => {
        try {
          const raw = await readFile(statusPath, "utf8");
          const parsed = JSON.parse(raw) as { state?: string };
          if (parsed.state !== "running") return;
        } catch {
          return;
        }
        await writeFile(
          statusPath,
          JSON.stringify({ state: "failed", startedAt, error }),
          "utf8",
        ).catch(() => {});
      })();
    };
    child.on("exit", (code) => {
      if (code) {
        markFailed(`转 MP4 的后台进程异常退出（code ${code}），再试一次`);
      }
    });
    child.on("error", (err) => {
      markFailed(`转 MP4 启动失败：${err.message.slice(0, 200)}`);
    });
    child.stdin?.end(JSON.stringify(args));
    child.unref();
    return { started: true };
  },

  async checkMp4Transcode(args) {
    if (!JOB_ID_RE.test(args.transcodeId)) {
      throw new Error("转码任务 ID 不合法");
    }
    const dir = resolve(args.inboxDir);
    const statusPath = resolve(dir, `${args.transcodeId}.transcode.json`);
    if (!statusPath.startsWith(dir + "/")) {
      throw new Error("转码任务路径不合法");
    }
    let raw: string;
    try {
      raw = await readFile(statusPath, "utf8");
    } catch {
      return { state: "missing" as const, error: null, bytes: null };
    }
    let parsed: Record<string, unknown> = {};
    try {
      const v: unknown = JSON.parse(raw);
      if (v !== null && typeof v === "object") {
        parsed = v as Record<string, unknown>;
      }
    } catch {
      return { state: "running" as const, error: null, bytes: null };
    }
    const rawState = parsed.state;
    const state: "running" | "done" | "failed" =
      rawState === "done" || rawState === "failed" ? rawState : "running";
    return {
      state,
      error: typeof parsed.error === "string" ? parsed.error : null,
      bytes: typeof parsed.bytes === "number" ? parsed.bytes : null,
    };
  },

  async prepareStagedImage(args) {
    if (!JOB_ID_RE.test(args.uploadId)) {
      throw new Error("图片处理任务 ID 不合法");
    }
    const dir = resolve(args.inboxDir);
    const input = resolve(dir, `${args.uploadId}.${args.ext}`);
    const output = resolve(dir, `${args.uploadId}-prep.jpg`);
    if (!input.startsWith(dir + "/") || !output.startsWith(dir + "/")) {
      throw new Error("图片处理路径不合法");
    }
    const isVideo =
      args.ext === "mp4" || args.ext === "webm" || args.ext === "mov";
    const scale = `scale='min(${args.maxEdge},iw)':'min(${args.maxEdge},ih)':force_original_aspect_ratio=decrease`;
    const ffmpegArgs = ["-hide_banner", "-loglevel", "error", "-y"];
    if (args.mode === "tail") {
      // Last frame: seek to 0.15s before EOF. Very short clips can
      // miss with -sseof; the retry below seeks from the start.
      ffmpegArgs.push("-sseof", "-0.15", "-i", input);
    } else if (args.mode === "thumb" && isVideo) {
      ffmpegArgs.push("-ss", "0.1", "-i", input);
    } else {
      ffmpegArgs.push("-i", input);
    }
    ffmpegArgs.push(
      "-frames:v",
      "1",
      "-vf",
      scale,
      "-q:v",
      args.mode === "thumb" ? "5" : "3",
      "-f",
      "image2",
      output,
    );
    try {
      const src = await stat(input).catch(() => null);
      if (!src || src.size === 0) {
        throw new Error("找不到要处理的源文件，重新生成这一项再试");
      }
      let err = await runFfmpeg(ffmpegArgs, 90_000);
      let out = await stat(output).catch(() => null);
      if ((err || !out || out.size === 0) && args.mode === "tail") {
        // -sseof missed (short/odd container): probe duration and
        // seek to just before the end from the start instead.
        const dur = await probeDuration(input);
        if (dur && dur > 0.2) {
          err = await runFfmpeg(
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-y",
              "-ss",
              String(Math.max(0, dur - 0.15)),
              "-i",
              input,
              "-frames:v",
              "1",
              "-vf",
              scale,
              "-q:v",
              "3",
              "-f",
              "image2",
              output,
            ],
            90_000,
          );
          out = await stat(output).catch(() => null);
        }
      }
      if (err || !out || out.size === 0) {
        throw new Error(
          `服务端处理图片失败：${(err || "没有输出").slice(-200)}`,
        );
      }
      const buf = await readFile(output);
      return {
        dataBase64: buf.toString("base64"),
        mimeType: "image/jpeg" as const,
      };
    } finally {
      await unlink(input).catch(() => {});
      await unlink(output).catch(() => {});
    }
  },

  async startDramaConcat(args) {
    if (
      !JOB_ID_RE.test(args.concatId) ||
      args.segments.some((s) => !JOB_ID_RE.test(s.uploadId))
    ) {
      throw new Error("拼接任务 ID 不合法");
    }
    const dir = resolve(args.inboxDir);
    await mkdir(dir, { recursive: true });
    const statusPath = resolve(dir, `${args.concatId}.concat.json`);
    if (!statusPath.startsWith(dir + "/")) {
      throw new Error("拼接任务路径不合法");
    }
    const startedAt = Date.now();
    await writeFile(
      statusPath,
      JSON.stringify({ state: "running", startedAt, note: "准备拼接…" }),
      "utf8",
    );
    if (args.inWorker) {
      await runDramaConcat(args, dir, statusPath, startedAt);
      return { started: true };
    }
    // Detached worker, same reason as startMp4Transcode.
    const bundlePath = join(dirname(dir), "server", "dist", "privileged.js");
    const script = [
      `import { privilegedHandlers } from ${JSON.stringify(bundlePath)};`,
      'let data = "";',
      'process.stdin.setEncoding("utf8");',
      "for await (const chunk of process.stdin) data += chunk;",
      "const args = JSON.parse(data);",
      'const entry = privilegedHandlers.entries.find((e) => e.contract.name === "startDramaConcat");',
      'if (!entry) throw new Error("startDramaConcat handler missing from bundle");',
      "await entry.handler({ ...args, inWorker: true });",
    ].join("\n");
    const logFd = openSync(
      resolve(dir, `${args.concatId}.worker.log`),
      "a",
    );
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script],
      { detached: true, stdio: ["pipe", logFd, logFd] },
    );
    const markFailed = (error: string) => {
      void (async () => {
        try {
          const raw = await readFile(statusPath, "utf8");
          const parsed = JSON.parse(raw) as { state?: string };
          if (parsed.state !== "running") return;
        } catch {
          return;
        }
        await writeFile(
          statusPath,
          JSON.stringify({ state: "failed", startedAt, error }),
          "utf8",
        ).catch(() => {});
      })();
    };
    child.on("exit", (code) => {
      if (code) {
        markFailed(`拼接的后台进程异常退出（code ${code}），再试一次`);
      }
    });
    child.on("error", (err) => {
      markFailed(`拼接启动失败：${err.message.slice(0, 200)}`);
    });
    child.stdin?.end(JSON.stringify(args));
    child.unref();
    return { started: true };
  },

  async checkDramaConcat(args) {
    if (!JOB_ID_RE.test(args.concatId)) {
      throw new Error("拼接任务 ID 不合法");
    }
    const dir = resolve(args.inboxDir);
    const statusPath = resolve(dir, `${args.concatId}.concat.json`);
    if (!statusPath.startsWith(dir + "/")) {
      throw new Error("拼接任务路径不合法");
    }
    let raw: string;
    try {
      raw = await readFile(statusPath, "utf8");
    } catch {
      return {
        state: "missing" as const,
        error: null,
        bytes: null,
        note: null,
      };
    }
    let parsed: Record<string, unknown> = {};
    try {
      const v: unknown = JSON.parse(raw);
      if (v !== null && typeof v === "object") {
        parsed = v as Record<string, unknown>;
      }
    } catch {
      return {
        state: "running" as const,
        error: null,
        bytes: null,
        note: null,
      };
    }
    const rawState = parsed.state;
    const state: "running" | "done" | "failed" =
      rawState === "done" || rawState === "failed" ? rawState : "running";
    return {
      state,
      error: typeof parsed.error === "string" ? parsed.error : null,
      bytes: typeof parsed.bytes === "number" ? parsed.bytes : null,
      note: typeof parsed.note === "string" ? parsed.note : null,
    };
  },

  async providerHttp(args) {
    return providerHttp(args);
  },

  async startExternalGen(args) {
    if (!JOB_ID_RE.test(args.jobId)) {
      throw new Error("生成任务 ID 不合法");
    }
    if (externalGenRunning.has(args.jobId)) {
      return { started: true };
    }
    const dir = resolve(args.inboxDir);
    await mkdir(dir, { recursive: true });
    const statusPath = resolve(dir, `${args.jobId}.bg.json`);
    if (!statusPath.startsWith(dir + "/")) {
      throw new Error("生成任务路径不合法");
    }
    const startedAt = Date.now();
    await writeFile(
      statusPath,
      JSON.stringify({ state: "running", startedAt }),
      "utf8",
    );
    if (args.inWorker) {
      // Detached worker process: run the whole submit/poll here,
      // however long the platform takes. This process exists
      // only for this job and exits when the status file lands.
      externalGenRunning.add(args.jobId);
      try {
        await runExternalGen(args, dir, statusPath, startedAt);
      } finally {
        externalGenRunning.delete(args.jobId);
      }
      return { started: true };
    }
    // Parent (daemon) process: spawn a detached worker and return
    // immediately. A plain un-awaited promise here does NOT work:
    // the daemon tracks async work spawned by the handler and
    // holds the action request until it settles, so a slow
    // platform still blew the 30s action budget (verified
    // 2026-12-14: request blocked the full 30s while the status
    // file already said running). A detached child process is
    // outside that tracking. The worker re-enters this same
    // handler from the built privileged bundle with inWorker set;
    // the spec (provider key included) travels over its stdin
    // pipe, never to disk.
    const bundlePath = join(dirname(dir), "server", "dist", "privileged.js");
    const script = [
      `import { privilegedHandlers } from ${JSON.stringify(bundlePath)};`,
      'let data = "";',
      'process.stdin.setEncoding("utf8");',
      "for await (const chunk of process.stdin) data += chunk;",
      "const args = JSON.parse(data);",
      // definePrivilegedHandlers returns { entries: [{contract,
      // handler}] }, not a name-keyed map.
      'const entry = privilegedHandlers.entries.find((e) => e.contract.name === "startExternalGen");',
      'if (!entry) throw new Error("startExternalGen handler missing from bundle");',
      "await entry.handler({ ...args, inWorker: true });",
    ].join("\n");
    const logFd = openSync(
      resolve(dir, `${args.jobId}.worker.log`),
      "a",
    );
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script],
      { detached: true, stdio: ["pipe", logFd, logFd] },
    );
    child.on("exit", (code) => {
      if (!code) return;
      // Worker died without landing a status: surface it as a
      // failed job instead of "running" until the watchdog.
      void (async () => {
        try {
          const raw = await readFile(statusPath, "utf8");
          const parsed = JSON.parse(raw) as { state?: string };
          if (parsed.state !== "running") return;
        } catch {
          return;
        }
        await writeFile(
          statusPath,
          JSON.stringify({
            state: "failed",
            startedAt,
            error: `后台生成进程异常退出（code ${code}），点「重新生成」再试一次`,
          }),
          "utf8",
        ).catch(() => {});
      })();
    });
    child.on("error", (err) => {
      void writeFile(
        statusPath,
        JSON.stringify({
          state: "failed",
          startedAt,
          error: `后台生成进程启动失败：${err.message.slice(0, 200)}`,
        }),
        "utf8",
      ).catch(() => {});
    });
    child.stdin?.end(JSON.stringify(args));
    child.unref();
    return { started: true };
  },

  async checkExternalGen(args) {
    if (!JOB_ID_RE.test(args.jobId)) {
      throw new Error("生成任务 ID 不合法");
    }
    const dir = resolve(args.inboxDir);
    const statusPath = resolve(dir, `${args.jobId}.bg.json`);
    if (!statusPath.startsWith(dir + "/")) {
      throw new Error("生成任务路径不合法");
    }
    let raw: string;
    try {
      raw = await readFile(statusPath, "utf8");
    } catch {
      return {
        state: "missing" as const,
        externalId: null,
        error: null,
        fileName: null,
        mimeType: null,
        startedAt: null,
        note: null,
      };
    }
    let parsed: Record<string, unknown> = {};
    try {
      const v: unknown = JSON.parse(raw);
      if (v !== null && typeof v === "object") {
        parsed = v as Record<string, unknown>;
      }
    } catch {
      // A torn write reads as still-running; the next check sees
      // the finished file.
      return {
        state: "running" as const,
        externalId: null,
        error: null,
        fileName: null,
        mimeType: null,
        startedAt: null,
        note: null,
      };
    }
    const rawState = parsed.state;
    const state: "running" | "done" | "pending" | "failed" =
      rawState === "done" ||
      rawState === "pending" ||
      rawState === "failed" ||
      rawState === "running"
        ? rawState
        : "running";
    return {
      state,
      externalId:
        typeof parsed.externalId === "string" ? parsed.externalId : null,
      error: typeof parsed.error === "string" ? parsed.error : null,
      fileName:
        typeof parsed.fileName === "string" ? parsed.fileName : null,
      mimeType:
        typeof parsed.mimeType === "string" ? parsed.mimeType : null,
      startedAt:
        typeof parsed.startedAt === "number" ? parsed.startedAt : null,
      note: typeof parsed.note === "string" ? parsed.note : null,
    };
  },

  async signKlingJwt(args) {
    const now = Math.floor(Date.now() / 1000);
    const b64url = (v: string) =>
      Buffer.from(v, "utf8").toString("base64url");
    const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = b64url(
      JSON.stringify({
        iss: args.accessKey,
        exp: now + 1800,
        nbf: now - 5,
      }),
    );
    const signature = createHmac("sha256", args.secretKey)
      .update(`${header}.${payload}`)
      .digest("base64url");
    return { token: `${header}.${payload}.${signature}` };
  },
});

const MAX_PROVIDER_RESPONSE_BYTES = 20 * 1024 * 1024;
const PROVIDER_HTTP_TIMEOUT_MS = 210_000;

/** True for loopback / private / link-local / reserved IP literals. */
function isPrivateIp(ip: string): boolean {
  if (ip.includes(":")) {
    const v = ip.toLowerCase();
    return (
      v === "::1" ||
      v.startsWith("fe80:") ||
      v.startsWith("fc") ||
      v.startsWith("fd") ||
      v.startsWith("::ffff:127.") ||
      v.startsWith("::ffff:10.") ||
      v.startsWith("::ffff:192.168.")
    );
  }
  const parts = ip.split(".").map(Number);
  const [a = 0, b = 0] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    a >= 224
  );
}

/**
 * SSRF guard for provider URLs: https only, no embedded credentials,
 * and every resolved address must be public. (DNS-rebinding between
 * this check and the fetch is a residual risk accepted for a
 * single-user canvas whose URLs the user configured themselves.)
 */
async function assertPublicHttpsUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("平台地址不是合法 URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("平台地址必须以 https:// 开头");
  }
  if (url.username || url.password) {
    throw new Error("平台地址里不要带账号密码");
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error("平台地址不能指向本机或内网");
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error("平台地址不能指向内网 IP");
    return url;
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new Error(`解析不了平台域名 ${host}，检查 Base URL 是否填对`);
  }
  if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
    throw new Error("平台域名解析到了内网地址，已拒绝");
  }
  return url;
}

async function providerHttp(args: {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  bodyText?: string;
  timeoutMs?: number;
  multipart?: {
    fields: Record<string, string>;
    files: {
      name: string;
      filename: string;
      contentType: string;
      dataBase64: string;
    }[];
  };
}): Promise<{
  status: number;
  contentType: string;
  dataBase64: string;
  finalUrl: string;
}> {
  let url = await assertPublicHttpsUrl(args.url);
  let method = args.method;
  let body: string | FormData | undefined;
  const headers: Record<string, string> = { ...args.headers };
  if (args.multipart) {
    const form = new FormData();
    for (const [k, v] of Object.entries(args.multipart.fields)) {
      form.append(k, v);
    }
    for (const f of args.multipart.files) {
      const bytes = Buffer.from(f.dataBase64, "base64");
      form.append(
        f.name,
        new Blob([bytes], { type: f.contentType }),
        f.filename,
      );
    }
    body = form;
    // fetch sets the multipart Content-Type (with boundary) itself.
    delete headers["Content-Type"];
    delete headers["content-type"];
  } else if (args.bodyText !== undefined) {
    body = args.bodyText;
  }

  for (let hop = 0; hop <= 5; hop++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: method === "GET" ? undefined : body,
        redirect: "manual",
        signal: AbortSignal.timeout(args.timeoutMs ?? PROVIDER_HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `连不上平台（${url.hostname}）：${msg.slice(0, 160)}。检查网络、Base URL，或稍后重试。`,
      );
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location || hop === 5) {
        throw new Error("平台重定向次数过多");
      }
      // Re-validate every hop; a result CDN redirect must not be
      // able to bounce the request into the internal network.
      url = await assertPublicHttpsUrl(new URL(location, url).toString());
      if (res.status === 303) {
        method = "GET";
        body = undefined;
      }
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_PROVIDER_RESPONSE_BYTES) {
      throw new Error("平台返回的文件超过 20MB，画布装不下");
    }
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      dataBase64: buf.toString("base64"),
      finalUrl: url.toString(),
    };
  }
  throw new Error("平台重定向次数过多");
}

/** Strip a provider key out of any error text before it is stored. */
function scrubKey(text: string, apiKey: string): string {
  const out = apiKey ? text.split(apiKey).join("•••") : text;
  return out.slice(0, 500);
}

function signKlingJwtLocal(accessKey: string, secretKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const b64url = (v: string) => Buffer.from(v, "utf8").toString("base64url");
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ iss: accessKey, exp: now + 1800, nbf: now - 5 }),
  );
  const signature = createHmac("sha256", secretKey)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

/** Run ffmpeg/ffprobe, resolving "" on success or the stderr tail. */
function runFfmpeg(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise) => {
    const child = spawn("ffmpeg", args, {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let tail = "";
    child.stderr?.on("data", (d: Buffer) => {
      tail = (tail + d.toString("utf8")).slice(-4000);
    });
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (err) => {
      clearTimeout(killer);
      resolvePromise(`ffmpeg 启动失败：${err.message}`);
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      resolvePromise(
        code === 0 ? "" : tail.trim() || `ffmpeg 退出码 ${code}`,
      );
    });
  });
}

function runProbe(args: string[]): Promise<string> {
  return new Promise((resolvePromise) => {
    const child = spawn("ffprobe", args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    const killer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("error", () => {
      clearTimeout(killer);
      resolvePromise("");
    });
    child.on("close", () => {
      clearTimeout(killer);
      resolvePromise(out);
    });
  });
}

async function probeDuration(path: string): Promise<number | null> {
  const out = await runProbe([
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "csv=p=0",
    path,
  ]);
  const n = Number(out.trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

interface SegmentInfo {
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
  trimStart: number;
  trimEnd: number;
}

async function probeSegment(path: string): Promise<SegmentInfo | null> {
  const out = await runProbe([
    "-v",
    "error",
    "-show_entries",
    "stream=codec_type,width,height",
    "-show_entries",
    "format=duration",
    "-of",
    "json",
    path,
  ]);
  let parsed: {
    streams?: { codec_type?: string; width?: number; height?: number }[];
    format?: { duration?: string };
  } = {};
  try {
    parsed = JSON.parse(out) as typeof parsed;
  } catch {
    return null;
  }
  const video = (parsed.streams ?? []).find((s) => s.codec_type === "video");
  const duration = Number(parsed.format?.duration ?? 0);
  if (!video?.width || !video.height || !(duration > 0)) return null;
  // Black head/tail frames the generator baked in: blackdetect
  // reports black intervals; trim a leading interval that starts
  // at ~0 and a trailing one that ends at ~duration, each capped
  // at 0.6s so real dark scenes/dialogue are never eaten. This is
  // what removes the 黑幕 between segments — the concat itself is
  // a plain hard cut, nothing is inserted.
  let trimStart = 0;
  let trimEnd = duration;
  const detect = await new Promise<string>((resolvePromise) => {
    const child = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-i",
        path,
        "-vf",
        "blackdetect=d=0.04:pix_th=0.10",
        "-an",
        "-f",
        "null",
        "-",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let tail = "";
    child.stderr?.on("data", (d: Buffer) => {
      tail = (tail + d.toString("utf8")).slice(-8000);
    });
    const killer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", () => {
      clearTimeout(killer);
      resolvePromise("");
    });
    child.on("close", () => {
      clearTimeout(killer);
      resolvePromise(tail);
    });
  });
  for (const m of detect.matchAll(
    /black_start:([\d.]+) black_end:([\d.]+)/g,
  )) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start <= 0.05 && end > trimStart) trimStart = Math.min(end, 0.6);
    if (end >= duration - 0.05 && start < trimEnd) {
      trimEnd = Math.max(start, duration - 0.6);
    }
  }
  if (trimEnd - trimStart < 1) {
    trimStart = 0;
    trimEnd = duration;
  }
  return {
    duration,
    width: video.width,
    height: video.height,
    hasAudio: (parsed.streams ?? []).some((s) => s.codec_type === "audio"),
    trimStart,
    trimEnd,
  };
}

type DramaConcatArgs = z.infer<typeof Privileged.startDramaConcat.request>;

/** The actual episode concat; runs only in the detached worker. */
async function runDramaConcat(
  args: DramaConcatArgs,
  dir: string,
  statusPath: string,
  startedAt: number,
): Promise<void> {
  const tmp = resolve(dir, `${args.concatId}-part.mp4`);
  const output = resolve(dir, `${args.concatId}.mp4`);
  const inputs = args.segments.map((s) =>
    resolve(dir, `${s.uploadId}.${s.ext}`),
  );
  const writeStatus = async (v: Record<string, unknown>) => {
    await writeFile(
      statusPath,
      JSON.stringify({ startedAt, ...v }),
      "utf8",
    ).catch(() => {});
  };
  const fail = async (error: string) => {
    await unlink(tmp).catch(() => {});
    await writeStatus({ state: "failed", error });
  };
  try {
    const infos: SegmentInfo[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i] as string;
      const src = await stat(input).catch(() => null);
      if (!src || src.size === 0) {
        await fail(`第 ${i + 1} 段片段没传到服务端，重新拼接再试`);
        return;
      }
      await writeStatus({
        state: "running",
        note: `检查片段 ${i + 1}/${inputs.length}…`,
      });
      const info = await probeSegment(input);
      if (!info) {
        await fail(`第 ${i + 1} 段片段读不出来，重新生成这一段再拼接`);
        return;
      }
      infos.push(info);
    }
    const first = infos[0] as SegmentInfo;
    // Normalize to the first segment's frame (even dims for H.264),
    // capped at 1080 on the long edge so a 4K segment cannot blow
    // up the episode file.
    const capScale = Math.min(
      1,
      1080 / Math.max(first.width, first.height),
    );
    const outW = Math.max(2, Math.round((first.width * capScale) / 2) * 2);
    const outH = Math.max(2, Math.round((first.height * capScale) / 2) * 2);
    const filters: string[] = [];
    const concatInputs: string[] = [];
    infos.forEach((info, i) => {
      filters.push(
        `[${i}:v]trim=start=${info.trimStart.toFixed(3)}:end=${info.trimEnd.toFixed(3)},setpts=PTS-STARTPTS,` +
          `scale=${outW}:${outH}:force_original_aspect_ratio=decrease,` +
          `pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`,
      );
      if (info.hasAudio) {
        filters.push(
          `[${i}:a]atrim=start=${info.trimStart.toFixed(3)}:end=${info.trimEnd.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000[a${i}]`,
        );
      } else {
        filters.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${(info.trimEnd - info.trimStart).toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`,
        );
      }
      concatInputs.push(`[v${i}][a${i}]`);
    });
    filters.push(
      `${concatInputs.join("")}concat=n=${infos.length}:v=1:a=1[vout][aout]`,
    );
    await writeStatus({
      state: "running",
      note: `拼接 ${infos.length} 段（硬切直连）…`,
    });
    const ffmpegArgs = ["-hide_banner", "-loglevel", "error", "-y"];
    for (const input of inputs) ffmpegArgs.push("-i", input);
    ffmpegArgs.push(
      "-filter_complex",
      filters.join(";"),
      "-map",
      "[vout]",
      "-map",
      "[aout]",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-profile:v",
      "high",
      "-level",
      "4.1",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ac",
      "2",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      tmp,
    );
    const err = await runFfmpeg(ffmpegArgs, 15 * 60_000);
    if (err) {
      await fail(`拼接失败：${err.slice(-300)}`);
      return;
    }
    const out = await stat(tmp).catch(() => null);
    if (!out || out.size === 0) {
      await fail("拼接后文件是空的，重新拼接再试");
      return;
    }
    if (out.size > MAX_EPISODE_BYTES) {
      await fail("成片超过 48MB，请减少集内片段或分集拼接");
      return;
    }
    await rename(tmp, output);
    for (const input of inputs) await unlink(input).catch(() => {});
    await writeStatus({ state: "done", bytes: out.size });
  } catch (err) {
    await fail(
      `拼接失败：${err instanceof Error ? err.message.slice(0, 300) : "未知错误"}`,
    );
  }
}

type Mp4TranscodeArgs = z.infer<
  typeof Privileged.startMp4Transcode.request
>;

/** The actual ffmpeg transcode; runs only in the detached worker. */
async function runMp4Transcode(
  args: Mp4TranscodeArgs,
  dir: string,
  statusPath: string,
  startedAt: number,
): Promise<void> {
  const input = resolve(dir, `${args.uploadId}.${args.ext}`);
  const tmp = resolve(dir, `${args.transcodeId}-part.mp4`);
  const output = resolve(dir, `${args.transcodeId}.mp4`);
  const fail = async (error: string) => {
    await unlink(tmp).catch(() => {});
    await writeFile(
      statusPath,
      JSON.stringify({ state: "failed", startedAt, error }),
      "utf8",
    ).catch(() => {});
  };
  try {
    const src = await stat(input).catch(() => null);
    if (!src || src.size === 0) {
      await fail("找不到要转 MP4 的源视频，重新导出再试");
      return;
    }
    if (src.size > MAX_EPISODE_BYTES) {
      await fail("源视频超过 48MB，没能转 MP4，请分段导出");
      return;
    }
    // Real MP4: H.264 High + AAC in an MP4 container, moov up front
    // (faststart) so players can start before the download finishes.
    // Even dimensions (H.264 requires them; a recorded canvas can be
    // odd-sized after letterboxing), fps capped at 30.
    const ffmpegArgs = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      input,
      "-map",
      "0:v:0",
      "-map",
      "0:a?",
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-fpsmax",
      "30",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-profile:v",
      "high",
      "-level",
      "4.1",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ac",
      "2",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      tmp,
    ];
    const stderrTail = await new Promise<string>((resolvePromise) => {
      const child = spawn("ffmpeg", ffmpegArgs, {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let tail = "";
      child.stderr?.on("data", (d: Buffer) => {
        tail = (tail + d.toString("utf8")).slice(-2000);
      });
      const killer = setTimeout(() => child.kill("SIGKILL"), 15 * 60_000);
      child.on("error", (err) => {
        clearTimeout(killer);
        resolvePromise(`ffmpeg 启动失败：${err.message}`);
      });
      child.on("close", (code) => {
        clearTimeout(killer);
        resolvePromise(code === 0 ? "" : tail.trim() || `ffmpeg 退出码 ${code}`);
      });
    });
    if (stderrTail) {
      await fail(`转 MP4 失败：${stderrTail.slice(-300)}`);
      return;
    }
    const out = await stat(tmp).catch(() => null);
    if (!out || out.size === 0) {
      await fail("转 MP4 后文件是空的，重新导出再试");
      return;
    }
    if (out.size > MAX_EPISODE_BYTES) {
      await fail("转出的 MP4 超过 48MB，请分段导出");
      return;
    }
    await rename(tmp, output);
    await unlink(input).catch(() => {});
    await writeFile(
      statusPath,
      JSON.stringify({ state: "done", startedAt, bytes: out.size }),
      "utf8",
    );
  } catch (err) {
    await fail(
      `转 MP4 失败：${err instanceof Error ? err.message.slice(0, 300) : "未知错误"}`,
    );
  }
}

type ExternalGenArgs = z.infer<
  typeof Privileged.startExternalGen.request
>;

/** The actual background submit/poll; runs only in the worker. */
async function runExternalGen(
  args: ExternalGenArgs,
  dir: string,
  statusPath: string,
  startedAt: number,
): Promise<void> {
  const cfg: ProviderConfig = args.cfg;
  const http = (req: Parameters<typeof providerHttp>[0]) =>
    providerHttp(req);
  const signKling = async (accessKey: string, secretKey: string) =>
    signKlingJwtLocal(accessKey, secretKey);

    try {
      // Submit retries transient platform saturation (Agnes
      // answered HTTP 503 "video queue is full" on a real test):
      // the background runner can afford to wait and resubmit,
      // the user should not have to babysit the 生成 button.
      let outcome: Awaited<ReturnType<typeof submitGeneration>> | Awaited<ReturnType<typeof pollGeneration>>;
      for (let attempt = 0; ; attempt++) {
        try {
          outcome =
            args.mode === "submit"
              ? await submitGeneration(http, cfg, args.input, signKling)
              : await pollGeneration(
                  http,
                  cfg,
                  args.input.kind,
                  args.externalId ?? "",
                  signKling,
                );
          break;
        } catch (err) {
          const message =
            err instanceof Error ? err.message : String(err);
          const transient =
            args.mode === "submit" &&
            attempt < 10 &&
            /HTTP (429|503)|queue is full|rate limit|限流|队列/i.test(
              message,
            );
          if (!transient) throw err;
          // Surface the wait on the node: a silent multi-minute
          // queue retry reads as "生成不出来" (user, 2026-12-14).
          await writeFile(
            statusPath,
            JSON.stringify({
              state: "running",
              startedAt,
              note: `平台队列繁忙（${scrubKey(message, cfg.apiKey).slice(0, 120)}），正在自动重试（第 ${attempt + 1} 次），不用重复点生成`,
            }),
            "utf8",
          ).catch(() => {});
          await new Promise((r) =>
            setTimeout(r, Math.min(15_000 * (attempt + 1), 90_000)),
          );
        }
      }
      if (outcome.state === "done") {
        const bytes = Buffer.from(outcome.media.dataBase64, "base64");
        if (!bytes.length) throw new Error("平台返回的结果文件是空的");
        if (bytes.length > MAX_VIDEO_BYTES) {
          throw new Error("平台返回的文件超过 20MB，画布装不下");
        }
        const mime =
          outcome.media.mimeType.split(";")[0]?.trim() || "";
        const ext =
          args.input.kind === "video"
            ? mime === "video/webm"
              ? "webm"
              : mime === "video/quicktime"
                ? "mov"
                : "mp4"
            : mime === "image/jpeg"
              ? "jpg"
              : mime === "image/webp"
                ? "webp"
                : mime === "image/gif"
                  ? "gif"
                  : "png";
        const fileName = `${args.jobId}.${ext}`;
        await writeFile(resolve(dir, fileName), bytes);
        await writeFile(
          statusPath,
          JSON.stringify({
            state: "done",
            startedAt,
            fileName,
            mimeType: mime || (args.input.kind === "video" ? "video/mp4" : "image/png"),
          }),
          "utf8",
        );
      } else if (outcome.state === "pending") {
        await writeFile(
          statusPath,
          JSON.stringify({
            state: "pending",
            startedAt,
            externalId:
              "externalId" in outcome
                ? outcome.externalId
                : (args.externalId ?? null),
          }),
          "utf8",
        );
      } else {
        await writeFile(
          statusPath,
          JSON.stringify({
            state: "failed",
            startedAt,
            error: scrubKey(outcome.error, cfg.apiKey),
          }),
          "utf8",
        );
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "外部平台生成失败";
      await writeFile(
        statusPath,
        JSON.stringify({
          state: "failed",
          startedAt,
          error: scrubKey(message, cfg.apiKey),
        }),
        "utf8",
      ).catch(() => {});
    } finally {
      externalGenRunning.delete(args.jobId);
    }
}
