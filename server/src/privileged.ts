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

import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

const MAX_VIDEO_BYTES = 20 * 1024 * 1024;

export const Privileged = definePrivilegedContracts({
  claimGenFile: {
    request: z.object({
      // Absolute path of <spaceDir>/gen-inbox, computed by the action from
      // ctx.spaceDir (a trusted server-side value, never task input).
      inboxDir: z.string().min(1).max(500),
      // "<jobId>.<ext>" — re-validated in the handler before any disk use.
      fileName: z.string().min(1).max(120),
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
  readSourceFiles: {
    // Open-source source package （开源源码包）: the panel's one-click
    // ZIP needs the artifact's own code, which only exists on the host
    // filesystem. This handler reads a FIXED whitelist — root config
    // files plus the client/ server/ drizzle/ trees — and returns the
    // bytes; build output (dist/, dist-cvm/), generated contract files
    // (.generated/), tsbuildinfo and every dot-directory are excluded,
    // and user data (app.db, gen-inbox/, *-seeds/, blob storage) is
    // never under a whitelisted path, so it cannot leak into the
    // package. The action adds README / LICENSE / .gitignore itself
    // and zips everything.
    // mode "list" returns the same whitelist as paths + sizes only
    // (no bytes — the per-file retrieval manifest), and mode "one"
    // returns exactly the one whitelisted file named by `path`
    // (validated against the same root-file / tree / extension rules
    // before any disk use, so it can never reach outside the package).
    request: z.object({
      spaceDir: z.string().min(1).max(500),
      mode: z.enum(["list", "one"]).optional(),
      path: z.string().min(1).max(300).optional(),
    }),
    response: z.object({
      files: z.array(
        z.object({
          path: z.string(),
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
      // The action stages references ONE per call (small payloads — a
      // single multi-MB all-at-once request died with ECONNRESET in
      // production); startIndex keeps the on-disk numbering canonical
      // (`<jobId>-ref-<startIndex + i + 1>.<ext>`) across those calls.
      startIndex: z.number().int().min(0).max(5).optional(),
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
});

const FILE_NAME_RE = /^job-[a-z0-9]+-[a-z0-9]+\.(mp4|webm|mov|png|jpg|webp)$/;
const JOB_ID_RE = /^job-[a-z0-9]+-[a-z0-9]+$/;
const MAX_REF_IMAGE_BYTES = 6 * 1024 * 1024;

// Source-package whitelist: root files by exact name, trees by
// directory + extension. Anything else on disk (app.db, gen-inbox/,
// seed image folders, .env) is unreachable through this handler.
const SOURCE_ROOT_FILES = ["package.json", "bunfig.toml", "space.json", "AGENTS.md"];
const SOURCE_TREES = ["client", "server", "drizzle"];
const SOURCE_EXCLUDED_DIRS = new Set(["node_modules", "dist", "dist-cvm"]);
const SOURCE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".json",
  ".css",
  ".html",
  ".sql",
  ".md",
  ".toml",
  ".webp",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
]);
const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024;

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
    if (buf.length > MAX_VIDEO_BYTES) {
      throw new Error("回填的文件超过 20MB，请先压缩再回填");
    }
    // One-shot claim: the action stores the bytes as a blob right after.
    await unlink(path).catch(() => {});
    return { dataBase64: buf.toString("base64"), bytes: buf.length };
  },

  async readSourceFiles(args) {
    const root = resolve(args.spaceDir);
    const files: { path: string; dataBase64: string; bytes: number }[] = [];
    // "list" mode backs the per-file retrieval manifest: same
    // whitelist, but only paths + sizes cross the boundary.
    const listOnly = args.mode === "list";
    const push = async (rel: string) => {
      const path = resolve(root, rel);
      if (!path.startsWith(root + "/")) {
        throw new Error("源码路径不合法");
      }
      const s = await stat(path).catch(() => null);
      if (!s || !s.isFile() || s.size === 0 || s.size > MAX_SOURCE_FILE_BYTES) {
        return;
      }
      if (listOnly) {
        files.push({ path: rel, dataBase64: "", bytes: s.size });
        return;
      }
      const buf = await readFile(path);
      files.push({
        path: rel,
        dataBase64: buf.toString("base64"),
        bytes: buf.length,
      });
    };
    if (args.mode === "one") {
      // Single-file retrieval: the requested path must pass the exact
      // same whitelist as the bulk walk — a root file by name, or a
      // file under one of the source trees with an allowed extension,
      // with no dot segments, no traversal and no excluded directory.
      const rel = (args.path ?? "").replace(/\\/g, "/");
      const segments = rel.split("/");
      const whitelisted =
        rel.length > 0 &&
        !rel.startsWith("/") &&
        segments.every(
          (seg) => seg.length > 0 && !seg.startsWith(".") && seg !== "..",
        ) &&
        !segments.some((seg) => SOURCE_EXCLUDED_DIRS.has(seg)) &&
        (SOURCE_ROOT_FILES.includes(rel) ||
          (SOURCE_TREES.includes(segments[0] ?? "") &&
            SOURCE_EXTS.has(extname(rel).toLowerCase())));
      if (!whitelisted) throw new Error("这个文件不在源码包里");
      await push(rel);
      if (!files.length) throw new Error("源码包里没有这个文件");
      return { files };
    }
    for (const name of SOURCE_ROOT_FILES) {
      await push(name);
    }
    const walk = async (relDir: string): Promise<void> => {
      const entries = await readdir(resolve(root, relDir), {
        withFileTypes: true,
      }).catch(() => []);
      for (const entry of entries) {
        // Dot-entries are build/runtime internals (.generated/,
        // .tsbuildinfo.*, .harness/) — never source.
        if (entry.name.startsWith(".")) continue;
        const rel = `${relDir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!SOURCE_EXCLUDED_DIRS.has(entry.name)) await walk(rel);
        } else if (
          entry.isFile() &&
          SOURCE_EXTS.has(extname(entry.name).toLowerCase())
        ) {
          await push(rel);
        }
      }
    };
    for (const tree of SOURCE_TREES) {
      await walk(tree);
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    if (!files.length) throw new Error("没有读到源码文件");
    return { files };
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
      await writeFile(path, buf);
      fileNames.push(name);
    }
    if (!fileNames.length) throw new Error("没有可用的参考图片");
    return { fileNames };
  },
});
