// Actions for the infinite canvas.
//
// Storage model: one board row holds the whole canvas document as JSON
// (nodes + edges + viewport). Image/video bytes live in ctx.blobs; nodes
// reference them by blob key, and getBoard resolves a fresh display URL
// per media node.
//
// Generation bridge: gen nodes carry a prompt + parameters (aspect ratio,
// video duration). requestGeneration composes the effective prompt from
// the node's own prompt plus whatever is wired into it (edges pointing at
// the gen node): any reference text the client collected is appended, and
// connected image nodes are vision-described via ctx.inference and
// folded in as text.
// That text fold-in is only a supplement: the reference image bytes are
// ALSO staged as files in the gen-inbox (privileged handler
// stageGenRefImages) and the spawned task is told their paths, so it can
// pass the pictures themselves to the generator as image inputs.
// Text-only references were the bug behind "生成的视频没用上参考图".
// Videos always generate through a spawned Muse task (ctx.agent.spawnTask)
// that uses the agent's own media tools and calls back
// completeGeneration / failGeneration. Images WITHOUT wired references
// are produced inline with ctx.tool.generate_media — but that tool takes
// only a text prompt, no image inputs, so an image WITH wired references
// （图生图） takes the same spawned-task bridge as video, or its
// references would again degrade to text descriptions.
// Delivery is by file: the task copies the finished media into
// <spaceDir>/gen-inbox/<jobId>.<ext> and completeGeneration claims the
// bytes host-side through a privileged handler (server/src/privileged.ts)
// — the earlier design, pasting the video's base64 into the callback,
// failed in production because the payload was too large for a tool call.
// gen_jobs tracks every request so the client can poll.
// A watchdog (settleJob) reconciles each pending job with its spawned
// task's lifecycle via ctx.agent.status and fails any job pending over 15
// minutes, so a silently dead task can never wedge a node in
// "generating" forever.

import {
defineAction,
z,
type ActionsModule,
type Ctx,
} from "@hatch/space-sdk";
import { Privileged } from "@space/privileged";
import { and, asc, desc, eq, inArray, isNotNull, lt, ne } from "drizzle-orm";
import {
PROVIDER_ADAPTATION,
PROVIDER_PRESETS,
chatText,
presetById,
testProvider,
type HttpFn,
type ProviderConfig,
} from "./providers";
import * as schema from "./schema";
import {
DRAMA_SKILL_RULES,
countSpokenChars,
dialogueTarget,
snapDramaDuration,
} from "./drama-skill";
import {
parseBaiduResults,
parseBingResults,
parseDdgResults,
parseReaderPage,
type ReaderBlock,
type SearchResult,
} from "./browser";

const ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;
// Muse Video 2 (2026-12-16): one built-in segment runs up to 30s
// with multi-shot cuts + synced audio. External platforms keep the
// 5/10s offer (per-platform caps vary; several silently remap
// unknown durations) — requestGeneration enforces the split.
const DURATIONS = [5, 10, 15, 20, 30] as const;
const EXTERNAL_DURATIONS = [5, 10] as const;
/** Shot-count guidance per previs duration (multi-shot segments). */
function stageShotRange(duration: number): string {
  if (duration >= 30) return "5-10";
  if (duration >= 20) return "4-8";
  if (duration >= 15) return "3-6";
  if (duration >= 10) return "2-5";
  return "1-3";
}

// Query invalidation is ALWAYS targeted (ctx.invalidateQueries(["key"])).
// The no-arg form refetches the ENTIRE query client — board (which
// settles every gen job), boards, assets (200+ rows), stage-projects
// (full scene JSON), warehouse (300 rows) — and generation hot paths
// used to call it on every request/complete/fail/batch-persist. During
// a 短剧 production run that meant a full-app refetch + re-render storm
// per item, which on a phone WebView read as 频繁闪退重新加载. Callers
// already receive job state from action returns and getJobStatuses
// polling, so hot paths invalidate nothing; only the warehouse (new
// finished result) and the specific list a mutation changed refresh.
//
// Watchdog: video generation runs in a spawned Muse task that calls back
// when done. If that task dies silently, the job would sit in
// queued/generating forever and the canvas would show "生成中" for good.
// The leash is deliberately long and, for Muse jobs, only applies when
// the spawned task is NOT known to still be running (see settleJob):
// the user asked for background work to never be cleaned up — closing
// or crashing the page mid-generation and coming back an hour later
// must find the job still alive or finished, never auto-failed by a
// timer while its task was still working. A callback that still
// arrives afterwards for a job that only ever timed out is accepted
// (see completeGeneration).
const GEN_TIMEOUT_MS = 60 * 60 * 1000;
const TIMEOUT_ERROR =
  "生成超时：超过 60 分钟没有等到结果，已自动结束。点「重新生成」再试一次。";

const nodeSchema = z.object({
  id: z.string().min(1).max(64),
  // "stage" is the 3D 预演台 (white-model previs) node: its scene
  // (actors, props, cameras, keyframes) is JSON in stageData, and
  // blobKey holds the last exported preview screenshot as its face.
  type: z.enum(["image", "video", "gen", "stage", "text", "audio"]),
  x: z.number(),
  y: z.number(),
  w: z.number().positive(),
  h: z.number().positive(),
  rotation: z.number(),
  z: z.number(),
  text: z.string().max(20000).nullable(),
  blobKey: z.string().max(300).nullable(),
  color: z.string().max(32).nullable(),
  // Generation fields (gen nodes; the generated media also lands on them).
  genKind: z.enum(["image", "video"]).nullable().optional(),
  aspect: z.enum(ASPECTS).nullable().optional(),
  durationSec: z.number().int().nullable().optional(),
  // Resolution tier picked in the generation panel: "standard" is the
  // generator's native output; "high" / "ultra" ask for enforced
  // target pixel sizes (images: 2K / 4K long edge; videos: "high" is
  // the 1080p-class target table, "ultra" is not offered for video
  // and is treated as "high" server-side).
  resolution: z
    .enum(["standard", "high", "ultra"])
    .nullable()
    .optional(),
  genStatus: z
    .enum(["idle", "generating", "done", "failed"])
    .nullable()
    .optional(),
  // Synced-audio choices for video nodes (Video 2): which of
  // 对白/环境声/配乐 the generation should carry. Missing = the
  // default 对白+环境声 (see requestGeneration).
  audioOpts: z
    .array(z.enum(["dialogue", "ambient", "music"]))
    .max(3)
    .nullable()
    .optional(),
  // How this node was created from an existing video: "extend"
  // （延长片段） / "edit" （文字改视频） — both run as reference-video
  // generation against the wired source clip.
  genMode: z.enum(["normal", "extend", "edit"]).nullable().optional(),
  jobId: z.string().max(64).nullable().optional(),
  genError: z.string().max(500).nullable().optional(),
  // Which external provider this gen node generates with
  // (providers.id). Null/absent = Muse built-in, the default.
  providerId: z.number().int().positive().nullable().optional(),
  // 3D 预演台 scene document (JSON string), stage nodes only.
  stageData: z.string().max(120000).nullable().optional(),
});

const edgeSchema = z.object({
  id: z.string().min(1).max(64),
  fromId: z.string().min(1).max(64),
  toId: z.string().min(1).max(64),
});

const viewportSchema = z.object({
  x: z.number(),
  y: z.number(),
  zoom: z.number().positive(),
});

const docSchema = z.object({
  nodes: z.array(nodeSchema).max(2000),
  edges: z.array(edgeSchema).max(4000).optional(),
  viewport: viewportSchema,
});

type CanvasNodeT = z.infer<typeof nodeSchema>;
type DocT = z.infer<typeof docSchema>;

const jobViewSchema = z.object({
  id: z.string(),
  nodeId: z.string(),
  kind: z.enum(["image", "video"]),
  status: z.enum(["queued", "generating", "done", "failed", "cancelled"]),
  resultBlobKey: z.string().nullable(),
  resultUrl: z.string().nullable(),
  // Server-made ≤480px preview (makeMediaThumb), when one exists:
  // dialogs/lists render this instead of decoding the original.
  thumbBlobKey: z.string().nullable(),
  thumbUrl: z.string().nullable(),
  error: z.string().nullable(),
  // Who produced (or is producing) this job: null = Muse built-in,
  // otherwise the external platform's display name + model id.
  providerName: z.string().nullable(),
  model: z.string().nullable(),
  // Live progress line while pending (external queue retries…).
  progressNote: z.string().nullable(),
  // Epoch ms; the client shows "已等待约 N 分钟" for pending jobs.
  createdAt: z.number(),
});

const boardViewSchema = z.object({
  id: z.number(),
  name: z.string(),
  nodes: z.array(nodeSchema),
  edges: z.array(edgeSchema),
  imageUrls: z.record(z.string(), z.string()),
  // blobKey -> ≤480px server thumbnail URL (when the producing job
  // has one). The canvas renders the thumb while a node is small on
  // screen instead of decoding the full-res original: board 1 alone
  // holds 20 images totalling ~65MP (~247MB decoded RGBA), which is
  // the WebView memory peak when zoomed out — JS heap stays ~20MB.
  thumbUrls: z.record(z.string(), z.string()),
  viewport: viewportSchema,
  jobs: z.array(jobViewSchema),
});

// One finished generation result as the 仓库 (warehouse) panel sees it:
// a generated image or video from any board, with a fresh display URL,
// the prompt that produced it, and the board it was generated on.
const warehouseItemSchema = z.object({
  jobId: z.string(),
  kind: z.enum(["image", "video"]),
  blobKey: z.string(),
  url: z.string(),
  thumbUrl: z.string().nullable(),
  prompt: z.string(),
  aspect: z.string(),
  durationSec: z.number().nullable(),
  boardId: z.number(),
  boardName: z.string(),
  // External platform that made it; null = Muse built-in.
  providerName: z.string().nullable(),
  model: z.string().nullable(),
  createdAt: z.number(),
});

type WarehouseItem = z.infer<typeof warehouseItemSchema>;

// One asset-library （素材库） entry as the client sees it: the stored
// picture's blob key plus a fresh display URL. `collection` says which
// independent group the entry belongs to — the user's own material
// ("mine") or one of the three imported hongye007 reference groups
// ("pose" 动作 / "costume" 衣服 / "character" 人物）.
const assetViewSchema = z.object({
  id: z.number(),
  name: z.string(),
  blobKey: z.string(),
  url: z.string(),
  collection: z.enum(["mine", "pose", "costume", "character"]),
  createdAt: z.number(),
});

type AssetView = z.infer<typeof assetViewSchema>;

async function assetView(
  ctx: Ctx,
  row: typeof schema.assets.$inferSelect,
): Promise<AssetView> {
  return {
    id: row.id,
    name: row.name,
    blobKey: row.blobKey,
    url: await ctx.blobs.getUrl(row.blobKey),
    collection: row.collection,
    createdAt: row.createdAt.getTime(),
  };
}

// One 3D 预演台 project as the client sees it （素材库 · 预演动画）.
// The LIST view deliberately omits the scene document (up to 120KB
// of JSON per project): the home wall / library only render cover +
// name, and shipping every scene on boot was pure heap. Opening or
// importing a project fetches its scene via getStageProject. The
// full view (with scene) is what save/get return.
const stageProjectListItemSchema = z.object({
  id: z.number(),
  name: z.string(),
  prompt: z.string(),
  coverBlobKey: z.string().nullable(),
  coverUrl: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const stageProjectViewSchema = stageProjectListItemSchema.extend({
  scene: z.string(),
});

type StageProjectListItem = z.infer<typeof stageProjectListItemSchema>;
type StageProjectView = z.infer<typeof stageProjectViewSchema>;

async function stageProjectListItem(
  ctx: Ctx,
  row: typeof schema.stageProjects.$inferSelect,
): Promise<StageProjectListItem> {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    coverBlobKey: row.coverBlobKey,
    coverUrl: row.coverBlobKey
      ? await ctx.blobs.getUrl(row.coverBlobKey)
      : null,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

async function stageProjectView(
  ctx: Ctx,
  row: typeof schema.stageProjects.$inferSelect,
): Promise<StageProjectView> {
  return {
    ...(await stageProjectListItem(ctx, row)),
    scene: row.scene,
  };
}

// Shared bulk import for one curated seed group （衣服 or 人物）: reads
// the group's seed JPEGs in batches through the privileged handler and
// stores each as a blob + asset row in that collection. Idempotent —
// entries are keyed by their deterministic blob key
// (library/costume-NNN.jpg / library/character-NNN.jpg), so re-running
// imports only the missing ones and never duplicates.
async function importSeedGroup(
  ctx: Ctx,
  group: "costume" | "character",
): Promise<{ imported: number; skipped: number; total: number }> {
  const db = ctx.db<typeof schema>();
  const BATCH = 10;
  let imported = 0;
  let skipped = 0;
  let total = 0;
  for (let offset = 0; ; offset += BATCH) {
    const batch = await ctx.executePrivileged(Privileged.readSeedBatch, {
      seedsDir: `${ctx.spaceDir}/${group}-seeds`,
      group,
      offset,
      limit: BATCH,
    });
    total = batch.total;
    if (!batch.entries.length) break;
    for (const entry of batch.entries) {
      const blobKey = `library/${entry.fileName}`;
      const existing = await db
        .select({ id: schema.assets.id })
        .from(schema.assets)
        .where(eq(schema.assets.blobKey, blobKey))
        .limit(1);
      if (existing.length) {
        skipped++;
        continue;
      }
      const bytes = Buffer.from(entry.dataBase64, "base64");
      if (!bytes.length) {
        skipped++;
        continue;
      }
      await ctx.blobs.put(blobKey, bytes, { contentType: "image/jpeg" });
      await db.insert(schema.assets).values({
        name: entry.name.slice(0, 40),
        blobKey,
        mimeType: "image/jpeg",
        collection: group,
      });
      imported++;
    }
    if (offset + BATCH >= total) break;
  }
  return { imported, skipped, total };
}

// Lightweight per-board summary for the board switcher (no node payloads).
const boardSummarySchema = z.object({
  id: z.number(),
  name: z.string(),
  nodeCount: z.number(),
  updatedAt: z.number(),
});

type BoardSummary = z.infer<typeof boardSummarySchema>;

type BoardView = z.infer<typeof boardViewSchema>;
type JobView = z.infer<typeof jobViewSchema>;

const EMPTY_DOC = JSON.stringify({
  nodes: [],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
});

async function firstBoard(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.boards)
    .orderBy(asc(schema.boards.id))
    .limit(1);
  if (rows[0]) return rows[0];
  const inserted = await db
    .insert(schema.boards)
    .values({ name: "我的画布", doc: EMPTY_DOC })
    .returning();
  const board = inserted[0];
  if (!board) throw new Error("无法创建画布");
  return board;
}

function parseDoc(raw: string): DocT {
  try {
    const parsed: unknown = JSON.parse(raw);
    // Text and note nodes were removed as node types. Stored docs written
    // before that still contain them; drop those nodes (and any edges
    // touching them) BEFORE schema validation, otherwise one legacy node
    // would fail the whole parse and the fallback below would wipe the
    // entire board.
    if (parsed !== null && typeof parsed === "object") {
      const rec = parsed as { nodes?: unknown; edges?: unknown };
      if (Array.isArray(rec.nodes)) {
        const kept = rec.nodes.filter(
          (n) =>
            n === null ||
            typeof n !== "object" ||
            ((n as { type?: unknown }).type !== "text" &&
              (n as { type?: unknown }).type !== "note"),
        );
        if (kept.length !== rec.nodes.length) {
          const keptIds = new Set(
            kept
              .map((n) =>
                n !== null && typeof n === "object"
                  ? (n as { id?: unknown }).id
                  : undefined,
              )
              .filter((id): id is string => typeof id === "string"),
          );
          rec.nodes = kept;
          if (Array.isArray(rec.edges)) {
            rec.edges = rec.edges.filter(
              (e) =>
                e !== null &&
                typeof e === "object" &&
                keptIds.has((e as { fromId?: unknown }).fromId as string) &&
                keptIds.has((e as { toId?: unknown }).toId as string),
            );
          }
        }
      }
    }
    const doc = docSchema.parse(parsed);
    return { ...doc, edges: doc.edges ?? [] };
  } catch {
    return { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
  }
}

async function jobView(
  ctx: Ctx,
  job: typeof schema.genJobs.$inferSelect,
): Promise<JobView> {
  return {
    id: job.id,
    nodeId: job.nodeId,
    kind: job.kind,
    status: job.status,
    resultBlobKey: job.resultBlobKey,
    resultUrl: job.resultBlobKey
      ? await ctx.blobs.getUrl(job.resultBlobKey)
      : null,
    thumbBlobKey: job.thumbBlobKey,
    thumbUrl: job.thumbBlobKey
      ? await ctx.blobs.getUrl(job.thumbBlobKey)
      : null,
    error: job.error,
    providerName: job.providerName,
    model: job.model,
    progressNote: job.progressNote,
    createdAt: job.createdAt.getTime(),
  };
}

/** Patch one node inside the stored board doc (used by generation actions). */
async function patchStoredNode(
  ctx: Ctx,
  boardId: number,
  nodeId: string,
  patch: Partial<CanvasNodeT>,
) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.boards)
    .where(eq(schema.boards.id, boardId))
    .limit(1);
  const board = rows[0];
  if (!board) return;
  const doc = parseDoc(board.doc);
  const nodes = doc.nodes.map((n) =>
    n.id === nodeId ? { ...n, ...patch } : n,
  );
  await db
    .update(schema.boards)
    .set({
      doc: JSON.stringify({
        nodes,
        edges: doc.edges ?? [],
        viewport: doc.viewport,
      }),
      updatedAt: new Date(),
    })
    .where(eq(schema.boards.id, boardId));
}

type GenJobRow = typeof schema.genJobs.$inferSelect;

/**
 * Patch one node in the stored board doc, but only while that node still
 * tracks the given job (its jobId matches, or it has none). Used by the
 * watchdog and by late callbacks so a stale job can never clobber a node
 * the user has since retried or reset.
 */
async function patchStoredNodeIfTracking(
  ctx: Ctx,
  boardId: number,
  nodeId: string,
  jobId: string,
  patch: Partial<CanvasNodeT>,
) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.boards)
    .where(eq(schema.boards.id, boardId))
    .limit(1);
  const board = rows[0];
  if (!board) return;
  const doc = parseDoc(board.doc);
  const node = doc.nodes.find((n) => n.id === nodeId);
  if (!node) return;
  if (node.jobId && node.jobId !== jobId) return;
  const nodes = doc.nodes.map((n) =>
    n.id === nodeId ? { ...n, ...patch } : n,
  );
  await db
    .update(schema.boards)
    .set({
      doc: JSON.stringify({
        nodes,
        edges: doc.edges ?? [],
        viewport: doc.viewport,
      }),
      updatedAt: new Date(),
    })
    .where(eq(schema.boards.id, boardId));
}

/** Fail a pending job with the given error and flip its node to failed. */
async function failJob(
  ctx: Ctx,
  job: GenJobRow,
  error: string,
): Promise<GenJobRow> {
  const db = ctx.db<typeof schema>();
  const [updated] = await db
    .update(schema.genJobs)
    .set({ status: "failed", error, progressNote: null, updatedAt: new Date() })
    .where(
      and(
        eq(schema.genJobs.id, job.id),
        inArray(schema.genJobs.status, ["queued", "generating"]),
      ),
    )
    .returning();
  if (!updated) {
    // Raced with a callback that just finished the job; report fresh state.
    const rows = await db
      .select()
      .from(schema.genJobs)
      .where(eq(schema.genJobs.id, job.id))
      .limit(1);
    return rows[0] ?? job;
  }
  await patchStoredNodeIfTracking(ctx, job.boardId, job.nodeId, job.id, {
    genStatus: "failed",
    genError: error,
  });
  return updated;
}

/**
 * Watchdog: if a pending job has been waiting longer than GEN_TIMEOUT_MS,
 * fail it so the canvas stops showing "生成中" forever. External
 * provider jobs get a longer leash (platform queues can legitimately
 * run past 15 minutes for video) and their own message.
 */
// External jobs are only advanced while a client polls, so a closed
// or crashed page pauses the download, not the platform task. Six
// hours keeps a session recoverable the same day; the platform's own
// result may expire sooner, which the poll then reports honestly.
const EXTERNAL_GEN_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const EXTERNAL_TIMEOUT_ERROR =
  "外部平台生成超时：超过 6 小时没有等到结果，已自动结束。平台侧任务可能还在跑并计费；点「重新生成」再试一次。";

async function expireJobIfStale(ctx: Ctx, job: GenJobRow): Promise<GenJobRow> {
  if (job.status !== "queued" && job.status !== "generating") return job;
  const external = job.providerId != null;
  const limit = external ? EXTERNAL_GEN_TIMEOUT_MS : GEN_TIMEOUT_MS;
  if (Date.now() - job.createdAt.getTime() <= limit) return job;
  return failJob(ctx, job, external ? EXTERNAL_TIMEOUT_ERROR : TIMEOUT_ERROR);
}

// ------------------------------------------------- external providers ----

/** HTTP channel for provider calls: the privileged host handler. */
function providerHttpFn(ctx: Ctx): HttpFn {
  return (req) => ctx.executePrivileged(Privileged.providerHttp, req);
}

// ------------------------------------------------- in-space browser ----
//
// Server-side fetch + reader extraction (see browser.ts for why the
// iframe route cannot work in this WebView). Fetches ride the same
// SSRF-guarded providerHttp channel: https only, public hosts only,
// and NO cookies/credentials ever leave or enter — public pages and
// search results only. Login-walled sites (Flow/Google) stay on the
// panel's split-window launch, where the user signs in himself.

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

type BrowseEngine = "bing" | "baidu" | "ddg";

const BROWSE_SEARCH_URL: Record<BrowseEngine, (q: string) => string> = {
  bing: (q) =>
    `https://www.bing.com/search?q=${encodeURIComponent(q)}&mkt=zh-CN&count=15`,
  baidu: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`,
  ddg: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
};

const BROWSE_PARSERS: Record<BrowseEngine, (html: string) => SearchResult[]> =
  {
    bing: parseBingResults,
    baidu: parseBaiduResults,
    ddg: parseDdgResults,
  };

const BROWSE_ENGINE_NAMES: Record<BrowseEngine, string> = {
  bing: "必应",
  baidu: "百度",
  ddg: "DuckDuckGo",
};

async function browseFetch(
  ctx: Ctx,
  url: string,
): Promise<{ status: number; contentType: string; text: string; finalUrl: string; bytes: Buffer }> {
  const res = await providerHttpFn(ctx)({
    url,
    method: "GET",
    timeoutMs: 15_000,
    headers: {
      "User-Agent": BROWSER_UA,
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/*;q=0.8,*/*;q=0.5",
    },
  });
  const bytes = Buffer.from(res.dataBase64, "base64");
  const charset =
    res.contentType.match(/charset=([\w-]+)/i)?.[1]?.toLowerCase() ?? "utf-8";
  let text: string;
  try {
    text = new TextDecoder(charset as "utf-8").decode(bytes);
  } catch {
    text = new TextDecoder("utf-8").decode(bytes);
  }
  return {
    status: res.status,
    contentType: res.contentType,
    text,
    finalUrl: res.finalUrl || url,
    bytes,
  };
}

/** Proxy a page image into owned blob storage: external <img> URLs
 * are blocked by the same WebView CSP that killed the iframe, blob
 * URLs are not. Deterministic key, so repeat visits reuse the copy. */
async function proxyBrowserImage(
  ctx: Ctx,
  src: string,
): Promise<string | null> {
  try {
    let hash = 0x811c9dc5;
    for (let i = 0; i < src.length; i++) {
      hash ^= src.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    const key = `browser-img/${(hash >>> 0).toString(16)}`;
    const existing = await ctx.blobs.head(key).catch(() => null);
    if (existing) return await ctx.blobs.getUrl(key);
    const res = await browseFetch(ctx, src);
    if (res.status >= 400) return null;
    const type = res.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!type.startsWith("image/") || type.includes("svg")) return null;
    if (res.bytes.length === 0 || res.bytes.length > 4_000_000) return null;
    await ctx.blobs.put(key, res.bytes, { contentType: type });
    return await ctx.blobs.getUrl(key);
  } catch {
    return null;
  }
}

async function proxyReaderImages(
  ctx: Ctx,
  blocks: ReaderBlock[],
): Promise<ReaderBlock[]> {
  let budget = 6;
  const seenImg = new Set<string>();
  const jobs = blocks.map(async (b) => {
    if (b.kind !== "img") return b;
    if (seenImg.has(b.src)) return null;
    seenImg.add(b.src);
    if (budget-- <= 0) return null;
    const url = await proxyBrowserImage(ctx, b.src);
    return url ? { ...b, src: url } : null;
  });
  const done = await Promise.all(jobs);
  return done.filter((b): b is ReaderBlock => b !== null);
}

function signKlingFn(ctx: Ctx) {
  return async (accessKey: string, secretKey: string) => {
    const { token } = await ctx.executePrivileged(Privileged.signKlingJwt, {
      accessKey,
      secretKey,
    });
    return token;
  };
}

type ProviderRow = typeof schema.providers.$inferSelect;

function providerConfig(row: ProviderRow): ProviderConfig {
  const preset = presetById(row.presetId);
  return {
    presetId: row.presetId,
    protocol: preset?.protocol ?? "openai",
    baseUrl: row.baseUrl,
    apiKey: row.apiKey,
    imageModel: row.imageModel,
    videoModel: row.videoModel,
    textModel: row.textModel,
  };
}

async function loadProvider(
  ctx: Ctx,
  providerId: number,
): Promise<ProviderRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.providers)
    .where(eq(schema.providers.id, providerId))
    .limit(1);
  return rows[0] ?? null;
}

/** Store a finished external result as a blob and land it on the node. */
async function finishExternalJob(
  ctx: Ctx,
  job: GenJobRow,
  media: { dataBase64: string; mimeType: string },
): Promise<GenJobRow> {
  const db = ctx.db<typeof schema>();
  const bytes = Buffer.from(media.dataBase64, "base64");
  if (!bytes.length) {
    return failJob(ctx, job, "平台返回的结果文件是空的，点「重新生成」再试");
  }
  if (bytes.length > 20 * 1024 * 1024) {
    return failJob(ctx, job, "平台返回的文件超过 20MB，画布装不下");
  }
  const mime = media.mimeType.split(";")[0]?.trim() || "";
  const isVideo = job.kind === "video";
  const ext = isVideo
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
  const contentType = isVideo
    ? ext === "webm"
      ? "video/webm"
      : ext === "mov"
        ? "video/quicktime"
        : "video/mp4"
    : ext === "jpg"
      ? "image/jpeg"
      : ext === "webp"
        ? "image/webp"
        : ext === "gif"
          ? "image/gif"
          : "image/png";
  const blobKey = isVideo
    ? `canvas-videos/gen-${job.id}.${ext}`
    : `canvas-images/gen-${job.id}.${ext}`;
  await ctx.blobs.put(blobKey, bytes, { contentType });
  const [updated] = await db
    .update(schema.genJobs)
    .set({
      status: "done",
      resultBlobKey: blobKey,
      error: null,
      progressNote: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.genJobs.id, job.id),
        inArray(schema.genJobs.status, ["queued", "generating"]),
      ),
    )
    .returning();
  if (!updated) {
    // Superseded/cancelled while the result downloaded: keep the
    // blob (warehouse may still surface it via this job only if the
    // job is done — it isn't) and report the job's real state.
    const rows = await db
      .select()
      .from(schema.genJobs)
      .where(eq(schema.genJobs.id, job.id))
      .limit(1);
    return rows[0] ?? job;
  }
  await patchStoredNodeIfTracking(ctx, job.boardId, job.nodeId, job.id, {
    blobKey,
    genStatus: "done",
    genError: null,
  });
  ctx.invalidateQueries(["warehouse"]);
  return updated;
}

/**
 * Advance one pending external-provider job. ALL platform traffic
 * runs in the background privileged runner (startExternalGen):
 * a synchronous image API routinely answers in 30-120s, but an
 * action request dies at a 30s wall-clock budget, so the old
 * in-action submit failed every slow sync generation with
 * "web artifact daemon request exceeded 30000ms" (the user's
 * agnes jobs, 2026-12-14) while the platform was fine. Now:
 * requestGeneration starts a background submit and returns at
 * once (externalTaskId "bg-submit"); this poller reads the
 * runner's status file — done lands the media, pending swaps in
 * the platform's real task id, and a real task id starts a
 * background poll ("bg-poll:<id>") so result downloads can't
 * blow the budget either. Called from settleJob whenever the
 * client polls job statuses or loads the board.
 */
async function advanceExternalJob(
  ctx: Ctx,
  job: GenJobRow,
): Promise<GenJobRow> {
  if (job.providerId == null || !job.externalTaskId) return job;
  if (job.status !== "queued" && job.status !== "generating") return job;
  const isBackground = job.externalTaskId.startsWith("bg-");
  // Background status checks are cheap file reads; starting a new
  // platform poll is throttled so a 4s client poll doesn't hammer
  // the platform.
  const throttleMs = isBackground ? 2000 : 8000;
  if (Date.now() - job.updatedAt.getTime() < throttleMs) return job;
  const db = ctx.db<typeof schema>();
  const inboxDir = `${ctx.spaceDir}/gen-inbox`;
  // Touch first: concurrent polls then throttle against this
  // attempt instead of double-advancing.
  await db
    .update(schema.genJobs)
    .set({ updatedAt: new Date() })
    .where(eq(schema.genJobs.id, job.id));
  const touched = { ...job, updatedAt: new Date() };
  const row = await loadProvider(ctx, job.providerId);
  if (!row) {
    return failJob(
      ctx,
      job,
      "这个任务用的平台配置已被删除，无法继续查询结果。点「重新生成」换个平台再试。",
    );
  }
  try {
    if (!isBackground) {
      // Real platform task id: poll it in the background.
      await ctx.executePrivileged(Privileged.startExternalGen, {
        inboxDir,
        jobId: job.id,
        mode: "poll",
        externalId: job.externalTaskId,
        cfg: providerConfig(row),
        input: {
          kind: job.kind,
          prompt: job.prompt,
          aspect: job.aspect,
          durationSec: job.durationSec,
          resolution: job.resolution,
          refImages: [],
        },
      });
      const externalTaskId = `bg-poll:${encodeURIComponent(job.externalTaskId)}`;
      await db
        .update(schema.genJobs)
        .set({ externalTaskId, updatedAt: new Date() })
        .where(eq(schema.genJobs.id, job.id));
      return { ...touched, externalTaskId };
    }
    const check = await ctx.executePrivileged(
      Privileged.checkExternalGen,
      { inboxDir, jobId: job.id },
    );
    if (check.state === "running") {
      // Persist the worker's progress line (platform queue full,
      // auto-retrying…) so the node shows why it is waiting
      // instead of a silent spinner.
      if (check.note && check.note !== job.progressNote) {
        await db
          .update(schema.genJobs)
          .set({ progressNote: check.note, updatedAt: new Date() })
          .where(eq(schema.genJobs.id, job.id));
        return { ...touched, progressNote: check.note };
      }
      return touched;
    }
    if (check.state === "missing") {
      // Status file is written before the runner starts, so a
      // missing file after a grace period means the host lost
      // the background run (restart). A poll run carries the
      // platform task id inside externalTaskId ("bg-poll:<id>"):
      // restore it so the next poll re-attaches to the platform
      // task instead of throwing the generation away. A lost
      // submit has no platform handle to re-attach to (and
      // resubmitting could double-bill), so it fails honestly.
      if (
        job.externalTaskId?.startsWith("bg-poll:") &&
        Date.now() - job.createdAt.getTime() > 90_000
      ) {
        const externalId = decodeURIComponent(
          job.externalTaskId.slice("bg-poll:".length),
        );
        await db
          .update(schema.genJobs)
          .set({
            externalTaskId: externalId,
            progressNote: "后台查询中断过，已重新接上平台任务…",
            updatedAt: new Date(Date.now() - 9000),
          })
          .where(eq(schema.genJobs.id, job.id));
        return { ...touched, externalTaskId: externalId };
      }
      if (Date.now() - job.createdAt.getTime() > 90_000) {
        return failJob(
          ctx,
          job,
          "后台生成任务已丢失（可能服务重启过），没有拿到结果。点「重新生成」再试一次。",
        );
      }
      return touched;
    }
    if (check.state === "failed") {
      return failJob(
        ctx,
        job,
        check.error ?? "外部平台生成失败，点「重新生成」再试",
      );
    }
    if (check.state === "pending") {
      const externalId = check.externalId;
      if (!externalId) return touched;
      const fromSubmit = job.externalTaskId === "bg-submit";
      await db
        .update(schema.genJobs)
        .set({
          externalTaskId: externalId,
          progressNote: fromSubmit
            ? "平台已受理任务，正在生成…"
            : job.progressNote,
          // After submit, poll the platform soon; after a poll
          // that is still pending, wait out the normal throttle.
          updatedAt: fromSubmit
            ? new Date(Date.now() - 9000)
            : new Date(),
        })
        .where(eq(schema.genJobs.id, job.id));
      return { ...touched, externalTaskId: externalId };
    }
    // done: claim the media file the runner wrote and land it.
    if (!check.fileName) return touched;
    const claimed = await ctx.executePrivileged(
      Privileged.claimGenFile,
      { inboxDir, fileName: check.fileName },
    );
    return await finishExternalJob(ctx, job, {
      dataBase64: claimed.dataBase64,
      mimeType:
        check.mimeType ??
        (job.kind === "video" ? "video/mp4" : "image/png"),
    });
  } catch {
    // Transient advance failure: stay pending, next poll retries.
    // The 30-minute watchdog is the backstop, not one bad request.
    return touched;
  }
}

/**
 * Reconcile a pending video job with its spawned Muse task's lifecycle
 * (ctx.agent.status). The task runs as its own detached agent — it does not
 * need an open chat — but if it dies, ends without calling back, or its
 * handle is lost, the job would otherwise hang until the timeout. Fail it
 * as soon as the task is known to be over, carrying the task's own failure
 * reason when there is one.
 */
async function reconcileJobWithTask(
  ctx: Ctx,
  job: GenJobRow,
): Promise<{ job: GenJobRow; taskAlive: boolean }> {
  if (job.status !== "queued" && job.status !== "generating") {
    return { job, taskAlive: false };
  }
  if (!job.taskId) return { job, taskAlive: false };
  let st: Awaited<ReturnType<typeof ctx.agent.status>>;
  try {
    st = await ctx.agent.status(job.taskId);
  } catch {
    // Status is best-effort; the timeout watchdog remains the backstop.
    return { job, taskAlive: false };
  }
  const reason = (st.failureReason ?? st.finalResponse ?? "")
    .trim()
    .slice(0, 200);
  if (st.status === "failed") {
    return {
      job: await failJob(
        ctx,
        job,
        reason
          ? `后台生成任务失败：${reason}。点「重新生成」再试一次。`
          : "后台生成任务失败，没有回填结果。点「重新生成」再试一次。",
      ),
      taskAlive: false,
    };
  }
  if (st.status === "completed" && st.returnContractStatus === "unsatisfied") {
    // The raw reason for this case is an internal code
    // ("expected_return_action_missing"); show the user what it means
    // instead of leaking the code into the node.
    const friendly =
      reason === "expected_return_action_missing" ? "" : reason;
    return {
      job: await failJob(
        ctx,
        job,
        friendly
          ? `后台生成任务已结束，但没有回填结果：${friendly}。点「重新生成」再试一次。`
          : "后台生成任务已结束，但没有回填结果。点「重新生成」再试一次。",
      ),
      taskAlive: false,
    };
  }
  if (
    st.status === "not_found" &&
    Date.now() - job.createdAt.getTime() > 5 * 60 * 1000
  ) {
    // Status is an in-memory registry; give a fresh task a grace period
    // before concluding its handle is really gone.
    return {
      job: await failJob(
        ctx,
        job,
        "后台生成任务已丢失（可能服务重启过），没有回填结果。点「重新生成」再试一次。",
      ),
      taskAlive: false,
    };
  }
  // Any non-terminal status means the detached task is still working:
  // the timeout watchdog must not clean it up, however long the page
  // was closed or crashed in between.
  const taskAlive = st.status === "running" || st.status === "queued";
  return { job, taskAlive };
}

/**
 * Settle one job row for display: external jobs poll their platform,
 * Muse jobs reconcile with their spawned task; then the timeout.
 */
async function settleJob(ctx: Ctx, job: GenJobRow): Promise<GenJobRow> {
  if (job.providerId != null) {
    return expireJobIfStale(ctx, await advanceExternalJob(ctx, job));
  }
  const { job: reconciled, taskAlive } = await reconcileJobWithTask(ctx, job);
  if (taskAlive) return reconciled;
  return expireJobIfStale(ctx, reconciled);
}

// Transport-level failures on the privileged channel (the host process
// that writes reference files into the gen-inbox). A reset mid-request
// says nothing about the payload — the same bytes usually land fine on a
// retry. Two consecutive multi-reference video jobs died exactly here
// with "read ECONNRESET" because staging was a single all-or-nothing
// call carrying every reference's base64 at once, and any error failed
// the job on the spot.
const TRANSIENT_PRIVILEGED_RE =
  /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|socket hang up|connection reset|connection refused|timed out|timeout/i;

function isTransientPrivilegedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return TRANSIENT_PRIVILEGED_RE.test(msg);
}

// Base64 characters per privileged staging request. The privileged
// channel has now reset mid-request on every payload ≥ ~3.4MB (a ~6MB
// two-reference request on 2026-12-02; a single 3.5MB PNG reference
// three jobs in a row on 2026-12-03, nine attempts total) while every
// request ≤ ~2.9MB landed — per-image calls alone were not small
// enough. 600K chars (~450KB of bytes) keeps each request far below
// anything that has ever failed. Must stay a multiple of 4 so chunk
// boundaries never split a base64 quartet: decoding the chunks in
// order and concatenating the bytes reproduces the original file.
const REF_STAGE_CHUNK_CHARS = 600_000;

/**
 * Stage ONE reference image into the gen-inbox via the privileged
 * handler, in REF_STAGE_CHUNK_CHARS-sized base64 chunks appended to
 * the same file, retrying transient transport failures per chunk (up
 * to 3 attempts with a short backoff). A reset then only ever costs
 * one small chunk a retry — never the whole image, never the job.
 * The first chunk truncates/creates the file, so re-staging the same
 * job after a failure starts from a clean file, not a partial one.
 */
async function stageOneRefImage(
  ctx: Ctx,
  args: {
    inboxDir: string;
    jobId: string;
    index: number;
    dataBase64: string;
    ext: "jpg" | "png" | "webp";
  },
): Promise<string> {
  const chunks: string[] = [];
  for (
    let off = 0;
    off < args.dataBase64.length;
    off += REF_STAGE_CHUNK_CHARS
  ) {
    chunks.push(args.dataBase64.slice(off, off + REF_STAGE_CHUNK_CHARS));
  }
  let fileName: string | null = null;
  for (let c = 0; c < chunks.length; c++) {
    const chunk = chunks[c] ?? "";
    let lastErr: unknown;
    let stagedName: string | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const staged = await ctx.executePrivileged(
          Privileged.stageGenRefImages,
          {
            inboxDir: args.inboxDir,
            jobId: args.jobId,
            startIndex: args.index,
            append: c > 0,
            images: [{ dataBase64: chunk, ext: args.ext }],
          },
        );
        stagedName = staged.fileNames[0];
        break;
      } catch (err) {
        lastErr = err;
        if (!isTransientPrivilegedError(err) || attempt === 2) throw err;
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
    if (!stagedName) {
      throw lastErr instanceof Error
        ? lastErr
        : new Error("参考图写入失败");
    }
    fileName ??= stagedName;
  }
  if (!fileName) throw new Error("参考图写入后没有返回文件名");
  return fileName;
}

const ORPHAN_JOB_ERROR =
  "生成任务记录丢失，已自动结束。点「重新生成」再试一次。";

/**
 * Reconcile gen nodes in a board doc against the board's job rows, so the
 * node's displayed state always mirrors its authoritative job.
 *
 * Why this exists: node state lives in the client-saved doc, job state
 * lives in gen_jobs, and the two can desync — e.g. a retry that left the
 * node pointing at the previous (already failed) job while the client
 * merge guard then refused every newer result, wedging the node in
 * "generating" forever even though every job had finished. The watchdog
 * only patches the node at the moment a job transitions; this pass runs
 * on every read/save and repairs any drift, whichever side caused it.
 *
 * `jobs` must be ordered by createdAt ascending (latest per node wins).
 */
function reconcileNodesWithJobs(
  nodes: CanvasNodeT[],
  jobs: GenJobRow[],
): { nodes: CanvasNodeT[]; changed: boolean } {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const latestByNode = new Map<string, GenJobRow>();
  for (const j of jobs) latestByNode.set(j.nodeId, j);
  const isPending = (j: GenJobRow) =>
    j.status === "queued" || j.status === "generating";
  let changed = false;
  const next = nodes.map((n) => {
    if (n.type !== "gen") return n;
    const tracked = n.jobId ? byId.get(n.jobId) : undefined;
    const latest = latestByNode.get(n.id);
    // A pending job (tracked or latest) is authoritative while it runs;
    // otherwise the latest job for the node reflects the newest attempt.
    const job =
      latest && isPending(latest)
        ? latest
        : tracked && isPending(tracked)
          ? tracked
          : (latest ?? tracked);
    if (!job) {
      if (n.genStatus === "generating") {
        changed = true;
        return {
          ...n,
          genStatus: "failed" as const,
          genError: ORPHAN_JOB_ERROR,
          jobId: null,
        };
      }
      return n;
    }
    if (isPending(job)) {
      if (n.genStatus !== "generating" || n.jobId !== job.id) {
        changed = true;
        return {
          ...n,
          genStatus: "generating" as const,
          genError: null,
          jobId: job.id,
        };
      }
      return n;
    }
    if (job.status === "done") {
      if (
        n.genStatus !== "done" ||
        n.jobId !== job.id ||
        (job.resultBlobKey != null && n.blobKey !== job.resultBlobKey)
      ) {
        changed = true;
        return {
          ...n,
          genStatus: "done" as const,
          genError: null,
          jobId: job.id,
          blobKey: job.resultBlobKey ?? n.blobKey,
        };
      }
      return n;
    }
    if (job.status === "failed") {
      const err = job.error ?? "生成失败，请重试";
      if (
        n.genStatus !== "failed" ||
        n.jobId !== job.id ||
        n.genError !== err
      ) {
        changed = true;
        return {
          ...n,
          genStatus: "failed" as const,
          genError: err,
          jobId: job.id,
        };
      }
      return n;
    }
    // cancelled
    if (n.genStatus === "generating") {
      changed = true;
      return { ...n, genStatus: "idle" as const, genError: null, jobId: null };
    }
    return n;
  });
  return { nodes: next, changed };
}

function orientationFor(aspect: string): "square" | "landscape" | "portrait" {
  if (aspect === "1:1") return "square";
  if (aspect === "9:16" || aspect === "3:4") return "portrait";
  return "landscape";
}

// Canonical output size per aspect for generated VIDEO. The video
// generator takes no aspect parameter — the selected ratio reaches it
// only as prompt text — and it has shipped a 4:3 file for a 16:9 request
// before (1088×816 delivered for a 16:9 job). So the ratio is enforced
// twice: the spawned task must ffprobe the finished file and, when the
// ratio is off, transcode to exactly this size (scale-to-cover +
// center-crop, never stretch, never letterbox) before delivering; and
// completeGeneration rejects any file delivery whose reported dimensions
// still don't match the job's aspect, so a wrong-ratio video can no
// longer slip in silently.
const VIDEO_TARGET_SIZE: Record<string, { w: number; h: number }> = {
  "16:9": { w: 1280, h: 720 },
  "9:16": { w: 720, h: 1280 },
  "1:1": { w: 960, h: 960 },
  "4:3": { w: 1024, h: 768 },
  "3:4": { w: 768, h: 1024 },
  "21:9": { w: 1680, h: 720 },
};

// "high" tier for generated VIDEO: the same aspects at 1080p class
// (standard × 1.5 per side). The video generator still has no size
// parameter, so this only raises the size the spawned task must
// measure and transcode to, and the size completeGeneration enforces.
const VIDEO_TARGET_SIZE_HD: Record<string, { w: number; h: number }> = {
  "16:9": { w: 1920, h: 1080 },
  "9:16": { w: 1080, h: 1920 },
  "1:1": { w: 1440, h: 1440 },
  "4:3": { w: 1536, h: 1152 },
  "3:4": { w: 1152, h: 1536 },
  "21:9": { w: 2520, h: 1080 },
};

type ResolutionTier = "standard" | "high" | "ultra";

/** Canonical target size for a generated video at the job's tier. */
function videoTargetFor(
  aspect: string,
  tier: ResolutionTier,
): { w: number; h: number } {
  const table = tier === "standard" ? VIDEO_TARGET_SIZE : VIDEO_TARGET_SIZE_HD;
  return table[aspect] ?? { w: 1280, h: 720 };
}

// Canonical target size per aspect for generated IMAGES at the "high"
// （高清 2K, long edge 2560) and "ultra" （超清 4K, long edge 3840)
// tiers; "standard" has no target — the generator's native output
// stands. Neither generator available to this canvas takes a size
// parameter, and both cap their native output at a ~2048px long edge
// (verified 2026-12-03: the inline generator returned 1152×2048 for
// both a plain prompt and one explicitly demanding 3072×4096; the
// task-side image tool returned 1344×1792 for a "4K" prompt). So a
// high tier is produced on the bridge path: the spawned task measures
// its result and, when it falls short, upscales to exactly this size
// with ffmpeg (Lanczos + mild sharpening) before delivering, and
// completeGeneration rejects a file delivery whose reported size
// misses the target — the same measure-and-enforce pattern the video
// path already uses for aspect.
const IMAGE_LONG_EDGE: Record<"high" | "ultra", number> = {
  high: 2560,
  ultra: 3840,
};

function imageTargetFor(
  aspect: string,
  tier: ResolutionTier,
): { w: number; h: number } | null {
  if (tier === "standard") return null;
  const longEdge = IMAGE_LONG_EDGE[tier];
  const [a, b] = aspect.split(":").map(Number);
  if (!a || !b) return { w: longEdge, h: longEdge };
  const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
  if (a >= b) return { w: longEdge, h: even((longEdge * b) / a) };
  return { w: even((longEdge * a) / b), h: longEdge };
}

type BoardRow = typeof schema.boards.$inferSelect;

/** Full display view of one board (watchdog + node/job reconcile included). */
async function boardViewFor(ctx: Ctx, board: BoardRow): Promise<BoardView> {
  const db = ctx.db<typeof schema>();
  // Watchdog first: expiring a stale job also patches the stored doc,
  // so run it before parsing the doc for the response.
  const rawJobRows = await db
    .select()
    .from(schema.genJobs)
    .where(eq(schema.genJobs.boardId, board.id))
    .orderBy(asc(schema.genJobs.createdAt));
  const jobRows: GenJobRow[] = [];
  for (const row of rawJobRows) {
    jobRows.push(await settleJob(ctx, row));
  }
  const freshRows = await db
    .select()
    .from(schema.boards)
    .where(eq(schema.boards.id, board.id))
    .limit(1);
  const parsed = parseDoc((freshRows[0] ?? board).doc);
  // Repair any node/job desync (see reconcileNodesWithJobs) and
  // persist the repair so a stale client save cannot resurrect it.
  const healed = reconcileNodesWithJobs(parsed.nodes, jobRows);
  if (healed.changed) {
    await db
      .update(schema.boards)
      .set({
        doc: JSON.stringify({
          nodes: healed.nodes,
          edges: parsed.edges ?? [],
          viewport: parsed.viewport,
        }),
        updatedAt: new Date(),
      })
      .where(eq(schema.boards.id, board.id));
  }
  const doc = { ...parsed, nodes: healed.nodes };
  const imageUrls: Record<string, string> = {};
  await Promise.all(
    doc.nodes
      .filter((n) => n.blobKey)
      .map(async (n) => {
        const key = n.blobKey as string;
        imageUrls[key] = await ctx.blobs.getUrl(key);
      }),
  );
  const thumbUrls: Record<string, string> = {};
  await Promise.all(
    jobRows
      .filter(
        (j) =>
          j.resultBlobKey &&
          j.thumbBlobKey &&
          imageUrls[j.resultBlobKey] !== undefined,
      )
      .map(async (j) => {
        thumbUrls[j.resultBlobKey as string] = await ctx.blobs.getUrl(
          j.thumbBlobKey as string,
        );
      }),
  );
  // Only jobs the client can still act on ride along: ones a node
  // references (status badge / result / retry) and ones still
  // pending. The board's full generation history (100+ rows with
  // URLs) was boot payload the canvas never renders — finished
  // results live in the warehouse list instead.
  const referencedJobIds = new Set(
    doc.nodes.map((n) => n.jobId).filter((id): id is string => Boolean(id)),
  );
  const visibleJobRows = jobRows.filter(
    (j) =>
      referencedJobIds.has(j.id) ||
      j.status === "queued" ||
      j.status === "generating",
  );
  const jobs = await Promise.all(visibleJobRows.map((j) => jobView(ctx, j)));
  return {
    id: board.id,
    name: board.name,
    nodes: doc.nodes,
    edges: doc.edges ?? [],
    imageUrls,
    thumbUrls,
    viewport: doc.viewport,
    jobs,
  };
}

// ---- 3D 预演台 LLM scene planning -------------------------------------
// The Pavo 3D-Box flow, as a live bridge: the user's prompt goes to a
// large language model (Muse built-in inference by default, or a text
// model from the user's external provider config in the 模型 API
// panel), and the model plans THIS prompt from scratch — environment
// and lighting, the scene elements that belong to the described
// place, each actor's action/blocking timeline, and a storyboard
// split into shots, each shot with its own camera position and move
// trajectory. The client's three.js stage then builds exactly that
// plan and plays it. There is no template scene anywhere in this
// path: a new stage node starts as an empty floor, and a failed plan
// surfaces as an error the user can retry, never a canned fallback.

const stagePoseSchema = z.enum([
  "stand", "walk", "run", "sit", "crouch", "lie", "fall",
  "point", "wave", "crossArms", "fight", "lookBack", "bend", "fly",
]);
// Articulated-mannequin proportions the planner assigns per character
// (Pavo-style: stance/pose/proportions fixed before generation).
const stageBodySchema = z.object({
  height: z.number(), // metres, adult ~1.65-1.8, child ~1.1-1.3
  build: z.number(), // 0.75 slim .. 1.35 heavy
  shoulder: z.number(), // shoulder width multiplier
  hip: z.number(), // hip width multiplier (shoulder>hip male, hip>=shoulder female)
  headRatio: z.number(), // heads tall: 7.5 adult, 6.5 teen, 5.5 child, 3.8 chibi
});

const stagePlanSchema = z.object({
  summary: z.string().max(800),
  environment: z.object({
    // Time-of-day / weather / mood in words, e.g. "雨夜" "黄昏海边".
    mood: z.string().max(80),
    skyColor: z.string().max(32),
    groundColor: z.string().max(32),
    lightColor: z.string().max(32),
    lightIntensity: z.number(),
  }),
  actors: z
    .array(
      z.object({
        name: z.string().max(60),
        color: z.string().max(32),
        scale: z.number(),
        body: stageBodySchema,
        // Action/blocking timeline: keyframes across the whole clip,
        // aligned to the storyboard cuts. Position/pose interpolate
        // between keys, so a turn, a stop, a sit-down each get a key.
        path: z
          .array(
            z.object({
              t: z.number(),
              x: z.number(),
              z: z.number(),
              y: z.number(),
              rotY: z.number(),
              pose: stagePoseSchema,
            }),
          )
          .min(1)
          .max(12),
      }),
    )
    .min(1)
    .max(8),
  props: z
    .array(
      z.object({
        // What this white-model piece represents in the described
        // scene （便利店货架 / 路灯 / 拱桥栏杆…), shown in the UI so
        // the user can see the model understood their prompt.
        label: z.string().max(80),
        kind: z.enum([
          "box",
          "wall",
          "cylinder",
          "sphere",
          "table",
          "tree",
          "car",
          "building",
          "rock",
          "stairs",
          "arch",
          "bridge",
          "tower",
          "boat",
          "cone",
          "door",
          "chair",
          "lamp",
        ]),
        x: z.number(),
        z: z.number(),
        // Height above ground for pieces that float or stack
        // （路灯灯头、招牌、屋顶…); 0 for ground pieces.
        y: z.number(),
        rotY: z.number(),
        scale: z.number(),
        // Non-uniform stretch so one primitive can become a long
        // counter, a wide facade, a narrow alley wall…
        sx: z.number(),
        sz: z.number(),
        color: z.string().max(32),
      }),
    )
    .max(40),
  // The storyboard: shots tile the whole duration back to back, each
  // with its own camera trajectory keys (absolute t in seconds).
  shots: z
    .array(
      z.object({
        title: z.string().max(80),
        start: z.number(),
        end: z.number(),
        description: z.string().max(600),
        cameraMove: z.string().max(400),
        keys: z
          .array(
            z.object({
              t: z.number(),
              x: z.number(),
              y: z.number(),
              z: z.number(),
              tx: z.number(),
              ty: z.number(),
              tz: z.number(),
              fov: z.number(),
            }),
          )
          .min(1)
          .max(8),
      }),
    )
    .min(1)
    .max(10),
});

type StagePlan = z.infer<typeof stagePlanSchema>;

const STAGE_PLAN_SYSTEM = `你是影视分镜预演（3D 白模预演）的场景规划师，工作方式和 Pavo 3D-Box 一样：用户给你一段自然语言描述，你现场为这一段描述规划并搭建三维白模场景——先拆分镜，再定每个镜头的机位与运镜，同时规划人物在每个时间点的动作与走位、场景里有什么元素、环境光色是什么。预演台会严格按你的规划用 three.js 搭出场景并播放，用户核对走位和运镜对不对。

铁律：每次都根据用户这段描述重新发明场景。场景元素必须来自描述的地点、物件和氛围（描述里写了便利店就搭货架、冰柜、玻璃门、招牌墙；写了沙漠就搭沙丘、枯树、驼队营地；写了太空站就搭舱体、舷窗、控制台），描述没写到的用与题材一致的环境元素补齐。禁止套用任何固定场景或示例打法，换一个描述就必须是完全不同的场景与分镜。

坐标系（单位：米）：地面 y=0；x 向右，z 朝向镜头外（南），-z 是画面深处（背景）。人物身高见 body.height（成人约1.7）；场景元素按真实尺寸：门2.1高、桌0.76高、椅座0.45、台阶每级0.18、汽车长4.1，人物站进去比例正确、不穿模不悬空。活动范围 x -8..8、z -8..6，背景元素可到 z=-11。

输出字段：
- summary：一句中文概括这支预演的分镜与运镜设计。
- environment：mood 写时间天气氛围（如"雨夜""黄昏海边""清晨雪原"）；skyColor 背景色、groundColor 地面色、lightColor 主光色、lightIntensity 主光强度 0.5-3。按描述定：雨夜深蓝灰低强度、黄昏暖橙、雪原冷白高强度、室内暖黄。颜色用十六进制。
- actors：1-6 人。name 写角色（如"撑伞女孩"），color 用不同深浅的 clay 色区分角色（主角 #ffb020，其他人 #4da3ff/#ff6b6b/#51cf66/#b197fc），scale=身高/1.72。body 是人物体型参数，必须按角色给：height 身高米（成年男1.72-1.82、成年女1.6-1.7、少年1.45-1.6、儿童1.05-1.3、Q版0.95-1.1、巨人2.0+），build 胖瘦0.75-1.35，shoulder 肩宽倍数/hip 胯宽倍数（男肩>胯如1.08/0.92，女胯>=肩如0.9/1.05），headRatio 头身比（成人7.5、少年6.5、儿童5.5、Q版3.8）。人物之间身高比例要拉开、符合描述（大人小孩同框不能一样高）。path 是动作走位时间轴关键帧（1-8 个，t 从 0 到总时长）：每个动作变化点打一帧——出发、转弯、停下、回头、坐下、指向、挥手、起飞、落地。x/z 位置，y 离地高度（地面 0，脚贴地不悬空；飞行 1-6 且 pose 用 fly），rotY 朝向（0 朝镜头 +z，90 朝右 +x，-90 朝左，180 背对镜头），pose 只能 stand/walk/run/sit/crouch/lie/fall/point/wave/crossArms/fight/lookBack/bend/fly，按分镜动作选最贴的（追赶逃跑用 run、躲藏蹲下 crouch、睡觉躺卧 lie、被打倒 fall、对峙抱臂 crossArms、打斗起手 fight、回眸 lookBack、弯腰捡东西 bend）。移动段 pose 用 walk/run（速度快用 run，飞行 fly），停下后改 stand 等。path 的时间点要和分镜切点对齐：每个镜头里人物在做什么，path 就在那段时间里演什么。人物站位避开道具不穿模，坐姿要对准椅子/台阶位置（椅面高0.45），走过门口用 door 件（门高2.1）校准比例。
- props：8-24 件白模场景元素，拼出描述的地点。label 写它代表什么（"便利店玻璃门""路灯""沙丘""舱体舷窗"），kind 是几何原型：box 箱体（1.1 见方）/wall 墙面（长4.4高2.9）/cylinder 柱体（高3.1）/sphere 球/table 桌/tree 树/car 汽车（长4.1车头朝+z）/building 楼体（高6.4带窗）/rock 石峰（高约5）/stairs 台阶（宽2.2共5级升向-z）/arch 拱门（宽3高3.4）/bridge 桥（长6.4带栏杆，沿 x 向）/tower 塔（高7带锥顶）/boat 船（长4.6带桅杆帆）/cone 锥体（帐篷/沙丘/山包，高2.2）/door 门（0.95宽2.1高带门框，室内必备比例参照）/chair 椅子（座高0.45，坐姿对准它）/lamp 路灯（高3.4带灯头）。复杂物件用多件组合（货架=box 拉长+box 叠层，路灯=cylinder 细长+sphere 灯头，柜台=box 拉长压扁）。sx/sz 是横向/纵向拉伸倍数（0.3-4，一般 1），scale 整体缩放 0.3-3，y 是离地高度（路灯灯头、招牌、叠放的上层件用 y 抬到对应高度，地面件 y=0）。color 用与场景氛围一致的低饱和色区分区域材质（雨夜偏蓝灰、黄昏偏暖褐、雪原偏冷白），不要全场一个灰。元素分前景/中景/背景三层错落，不要挡住人物活动区和镜头视线，人物要走的路线上不要放东西。
- shots：分镜表，镜头首尾相接铺满总时长（5 秒拆 1-3 镜，10 秒拆 2-5 镜，15 秒拆 3-6 镜，20 秒拆 4-8 镜，30 秒拆 5-10 镜；用户明确说一镜到底才只给 1 镜）。每镜：title 镜头名（如"店内隔玻璃""路灯下回头"），start/end 秒，description 写这一镜画面里发生什么，cameraMove 写运镜方式（如"过肩缓推""低位跟拍后拉高环绕""固定机位等人物入画"），keys 是该镜摄像机轨迹关键帧（1-5 个，t 在本镜 start-end 内，第一帧 t=start、最后一帧 t=end）：x/y/z 机位位置，tx/ty/tz 注视点（人物胸口 ty≈1，面部近景 ty≈1.55，注视点要落在该时刻人物的实际位置上），fov 32-52（近景小、广角大）。机位设计要有电影感且每镜不同：跟拍与人物同向保持距离，推近距离缩小，环绕绕主体变角度，过肩放在一人肩后侧注视另一人，俯拍 y 到 5-8，低角度 y 0.5-1。切镜时新机位可以跳到完全不同的角度（这正是分镜），但同一镜内轨迹要平滑。相机不要穿进道具或地面（y≥0.4），不要背对主体。

规划顺序：先读描述拆分镜（几个镜头、每镜拍什么）→ 再定人物 path 与每镜机位（注视点跟住人物）→ 最后搭场景元素与环境光色，让每一镜的画面里都有与描述对应的空间层次。`;

function clampNum(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
}

function planUid(): string {
  return (
    Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4)
  );
}

function clampBody(b: StagePlan["actors"][number]["body"] | undefined): {
  height: number; build: number; shoulder: number; hip: number; headRatio: number;
} {
  return {
    height: clampNum(b?.height ?? 1.72, 0.7, 2.4),
    build: clampNum(b?.build ?? 1, 0.65, 1.5),
    shoulder: clampNum(b?.shoulder ?? 1, 0.7, 1.4),
    hip: clampNum(b?.hip ?? 1, 0.7, 1.4),
    headRatio: clampNum(b?.headRatio ?? 7.5, 3.2, 8.5),
  };
}

const PLAN_ACTOR_COLORS = ["#ffb020", "#4da3ff", "#ff6b6b", "#51cf66", "#b197fc", "#63e6be"];

/**
 * Clamp a model-produced plan into the stage's safe ranges, assign
 * ids, derive the legacy start/end fields from each actor's path,
 * turn every storyboard shot into its own camera, and stamp the
 * scene with the prompt + engine that produced it (provenance the
 * UI shows, so a planned scene never looks like a preset).
 */
function sanitizeStagePlan(
  plan: StagePlan,
  duration: number,
  aspect: string,
  prompt: string,
  engine: string,
): { scene: string; summary: string } {
  const hex = (c: string, fallback: string) =>
    /^#[0-9a-fA-F]{6}$/.test(c) ? c : fallback;
  const actors = plan.actors.slice(0, 6).map((a, i) => {
    const path = a.path
      .slice(0, 8)
      .map((k) => ({
        t: clampNum(k.t, 0, duration),
        x: clampNum(k.x, -9, 9),
        z: clampNum(k.z, -9, 7),
        y: clampNum(k.y, 0, 8),
        rotY: clampNum(k.rotY, -360, 360),
        pose: k.pose,
      }))
      .sort((u, v) => u.t - v.t);
    const first = path[0] ?? { t: 0, x: 0, z: 0, y: 0, rotY: 0, pose: "stand" as const };
    const last = path[path.length - 1] ?? first;
    const moves =
      path.length > 1 &&
      (Math.abs(last.x - first.x) > 0.05 ||
        Math.abs(last.z - first.z) > 0.05 ||
        Math.abs(last.y - first.y) > 0.05);
    return {
      id: planUid(),
      name: a.name.trim() || `演员 ${i + 1}`,
      x: first.x,
      z: first.z,
      y: first.y,
      x2: moves ? last.x : null,
      z2: moves ? last.z : null,
      y2: moves ? last.y : null,
      rotY: first.rotY,
      color: hex(a.color, PLAN_ACTOR_COLORS[i % PLAN_ACTOR_COLORS.length] ?? "#ffb020"),
      scale: clampBody(a.body).height / 1.72,
      body: clampBody(a.body),
      pose: first.pose,
      path,
    };
  });
  const props = plan.props.slice(0, 28).map((p) => ({
    id: planUid(),
    label: p.label.trim().slice(0, 24),
    kind: p.kind,
    x: clampNum(p.x, -13, 13),
    z: clampNum(p.z, -13, 9),
    y: clampNum(p.y, 0, 9),
    rotY: clampNum(p.rotY, -360, 360),
    scale: clampNum(p.scale, 0.25, 3.5),
    sx: clampNum(p.sx, 0.25, 4),
    sz: clampNum(p.sz, 0.25, 4),
    color: hex(p.color, "#d8d8de"),
  }));
  // Storyboard shots tile the clip: sort by start, then force a
  // contiguous cover of [0, duration] so playback always has a shot.
  const rawShots = [...plan.shots].sort((a, b) => a.start - b.start).slice(0, 10);
  const shots: {
    id: string;
    title: string;
    start: number;
    end: number;
    description: string;
    cameraMove: string;
    cameraId: string;
  }[] = [];
  const cameras: { id: string; name: string; keys: StagePlan["shots"][number]["keys"] }[] = [];
  let cursor = 0;
  rawShots.forEach((shot, i) => {
    const isLast = i === rawShots.length - 1;
    const start = i === 0 ? 0 : cursor;
    const end = isLast
      ? duration
      : clampNum(Math.max(shot.end, start + 0.4), start + 0.4, duration - 0.4 * (rawShots.length - i - 1));
    cursor = end;
    const cameraId = planUid();
    const keys = shot.keys
      .slice(0, 5)
      .map((k) => ({
        t: clampNum(k.t, start, end),
        x: clampNum(k.x, -17, 17),
        y: clampNum(k.y, 0.4, 13),
        z: clampNum(k.z, -17, 19),
        tx: clampNum(k.tx, -11, 11),
        ty: clampNum(k.ty, 0, 9),
        tz: clampNum(k.tz, -11, 11),
        fov: clampNum(k.fov, 24, 70),
      }))
      .sort((a, b) => a.t - b.t);
    const title = shot.title.trim() || `镜头 ${i + 1}`;
    cameras.push({ id: cameraId, name: `镜${i + 1} · ${title}`, keys });
    shots.push({
      id: planUid(),
      title,
      start,
      end,
      description: shot.description.trim(),
      cameraMove: shot.cameraMove.trim(),
      cameraId,
    });
  });
  const scene = {
    version: 1,
    duration,
    aspect,
    prompt,
    engine,
    summary: plan.summary,
    environment: {
      mood: plan.environment.mood.trim().slice(0, 24),
      skyColor: hex(plan.environment.skyColor, "#17191f"),
      groundColor: hex(plan.environment.groundColor, "#22242b"),
      lightColor: hex(plan.environment.lightColor, "#fff2dd"),
      lightIntensity: clampNum(plan.environment.lightIntensity, 0.4, 3.2),
    },
    actors,
    props,
    cameras,
    shots,
    activeCameraId: cameras[0]?.id ?? "",
  };
  return { scene: JSON.stringify(scene), summary: plan.summary };
}


// ---- Async stage planning jobs ---------------------------------------
// Scene planning is a slow LLM call (30-180s). Running it inside the
// client's action request means one long-held HTTP request: the
// daemon kills action requests at a 30s wall-clock budget and mobile
// gateways drop long fetches, so the user's real builds kept dying
// with a bare「搭建失败」while short sandbox calls passed (the same
// root cause already fixed for external generation, see
// advanceExternalJob). Planning therefore runs as a background job:
// startStagePlan creates a stage_plan_jobs row and spawns a task
// that calls runStagePlanJob (the actual inference, outside any
// client request); the client polls getStagePlanJob with short
// requests and the finished scene — or the verbatim failure reason —
// is read off the row.

const PLAN_POSES = ["stand", "walk", "run", "sit", "crouch", "lie", "fall", "point", "wave", "crossArms", "fight", "lookBack", "bend", "fly"];
const PLAN_KINDS = [
  "box", "wall", "cylinder", "sphere", "table", "tree", "car",
  "building", "rock", "stairs", "arch", "bridge", "tower", "boat",
  "cone", "door", "chair", "lamp",
];

/**
 * Repair an external text model's plan JSON before schema checking:
 * coerce numeric strings, fill missing optional-feeling fields with
 * safe defaults, map unknown pose/kind values to a valid fallback,
 * truncate over-long strings. External models routinely miss one
 * field (sx/sz/y) or stringify numbers; rejecting the whole plan for
 * that read to the user as「搭建失败」even though the plan was fine.
 */
function normalizePlanInput(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object") return raw;
  const num = (v: unknown, d: number): number => {
    const n = typeof v === "string" ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) ? n : d;
  };
  const str = (v: unknown, d: string, max: number): string =>
    (typeof v === "string" && v.trim() ? v : d).slice(0, max);
  const obj = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  const arr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.map(obj) : [];
  const r = obj(raw);
  const env = obj(r.environment);
  return {
    summary: str(r.summary, "模型规划的预演场景", 800),
    environment: {
      mood: str(env.mood, "自然光", 80),
      skyColor: str(env.skyColor, "#17191f", 32),
      groundColor: str(env.groundColor, "#22242b", 32),
      lightColor: str(env.lightColor, "#fff2dd", 32),
      lightIntensity: num(env.lightIntensity, 1.4),
    },
    actors: arr(r.actors).slice(0, 8).map((a, i) => ({
      name: str(a.name, `演员 ${i + 1}`, 60),
      color: str(a.color, PLAN_ACTOR_COLORS[i % PLAN_ACTOR_COLORS.length] ?? "#ffb020", 32),
      scale: num(a.scale, 1),
      body: (() => {
        const b = obj(a.body);
        const scaleH = num(a.scale, 1) * 1.72;
        return {
          height: num(b.height, scaleH),
          build: num(b.build, 1),
          shoulder: num(b.shoulder, 1),
          hip: num(b.hip, 1),
          headRatio: num(b.headRatio, scaleH < 1.3 ? 5.5 : 7.5),
        };
      })(),
      path: (arr(a.path).length ? arr(a.path) : [{}]).slice(0, 16).map((k) => ({
        t: num(k.t, 0),
        x: num(k.x, 0),
        z: num(k.z, 0),
        y: num(k.y, 0),
        rotY: num(k.rotY, 0),
        pose: PLAN_POSES.includes(String(k.pose)) ? String(k.pose) : "stand",
      })),
    })),
    props: arr(r.props).slice(0, 40).map((p) => ({
      label: str(p.label, "场景元素", 80),
      kind: PLAN_KINDS.includes(String(p.kind)) ? String(p.kind) : "box",
      x: num(p.x, 0),
      z: num(p.z, -4),
      y: num(p.y, 0),
      rotY: num(p.rotY, 0),
      scale: num(p.scale, 1),
      sx: num(p.sx, 1),
      sz: num(p.sz, 1),
      color: str(p.color, "#d8d8de", 32),
    })),
    shots: arr(r.shots).slice(0, 10).map((s, i) => ({
      title: str(s.title, `镜头 ${i + 1}`, 80),
      start: num(s.start, 0),
      end: num(s.end, 0),
      description: str(s.description, "", 600),
      cameraMove: str(s.cameraMove, "固定机位", 400),
      keys: (arr(s.keys).length ? arr(s.keys) : [{}]).slice(0, 8).map((k) => ({
        t: num(k.t, num(s.start, 0)),
        x: num(k.x, 0),
        y: num(k.y, 1.6),
        z: num(k.z, 7),
        tx: num(k.tx, 0),
        ty: num(k.ty, 1),
        tz: num(k.tz, 0),
        fov: num(k.fov, 42),
      })),
    })),
  };
}

interface StagePlanArgs {
  description: string;
  duration: number;
  aspect: string;
  providerId?: number | null;
}

/**
 * The actual planning call (Muse built-in inference or an external
 * text model). Slow — only ever invoked from runStagePlanJob's
 * background task or the legacy synchronous planStageScene action,
 * never held open by the stage UI anymore. Errors carry the real
 * cause (platform原文 / inference error) so the job row and the UI
 * can show it verbatim.
 */
async function planStageSceneInternal(
  ctx: Ctx,
  args: StagePlanArgs,
): Promise<{ scene: string; summary: string; engine: string }> {
  const userPrompt = `预演总时长 ${args.duration} 秒，画幅 ${args.aspect}。请为下面这段描述现场规划：先拆分镜（${stageShotRange(args.duration)} 个镜头，除非描述明确要求一镜到底），再规划人物动作走位时间轴、每镜机位与运镜、场景元素和环境光色。场景必须只属于这段描述的地点与氛围。\n用户描述：${args.description}`;
  let plan: StagePlan;
  let engine = "Muse 内置";
  if (args.providerId != null) {
    const row = await loadProvider(ctx, args.providerId);
    if (!row) {
      throw new Error("选的文本平台配置不存在，去「模型 API」里重新选一个");
    }
    const preset = presetById(row.presetId);
    if (!preset?.supportsText) {
      throw new Error(
        `${row.name} 不支持文本规划，换 DeepSeek / OpenRouter / 硅基流动等文本平台，或用 Muse 内置`,
      );
    }
    engine = row.name;
    const text = await chatText(
      providerHttpFn(ctx),
      providerConfig(row),
      STAGE_PLAN_SYSTEM,
      `${userPrompt}\n\n只输出一个 JSON 对象，不要解释、不要代码围栏。字段：summary(string), environment{mood,skyColor,groundColor,lightColor,lightIntensity}, actors[{name,color,scale,body{height,build,shoulder,hip,headRatio},path[{t,x,z,y,rotY,pose}]}], props[{label,kind,x,z,y,rotY,scale,sx,sz,color}], shots[{title,start,end,description,cameraMove,keys[{t,x,y,z,tx,ty,tz,fov}]}]。shots 首尾相接铺满总时长；actors.path 是动作走位时间轴关键帧。`,
    );
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) {
      throw new Error(
        `${row.name} 没有返回可用的场景规划（返回内容开头：${text.trim().slice(0, 120)}），换个描述或换个模型再试`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch (e) {
      throw new Error(
        `${row.name} 返回的规划不是合法 JSON（${e instanceof Error ? e.message : String(e)}），换个模型再试`,
      );
    }
    const checked = stagePlanSchema.safeParse(normalizePlanInput(parsed));
    if (!checked.success) {
      const first = checked.error.issues[0];
      throw new Error(
        `${row.name} 返回的规划结构不对（${first ? `${first.path.join(".")}: ${first.message}` : "缺人物/分镜/机位"}），换个描述或换个模型再试`,
      );
    }
    plan = checked.data;
  } else {
    // One automatic retry with a leaner ask: a schema-validation
    // miss or a slow first attempt must not read as「建不出来」.
    try {
      plan = await ctx.inference.complete(userPrompt, {
        schema: stagePlanSchema,
        system: STAGE_PLAN_SYSTEM,
        timeout_secs: 180,
      });
    } catch (firstErr) {
      try {
        plan = await ctx.inference.complete(
          `${userPrompt}\n（上一次规划没有成功返回，这次请更简洁：场景元素 8-18 件、分镜不超过 3 个、每镜机位关键帧不超过 3 个，确保完整输出。）`,
          {
            schema: stagePlanSchema,
            system: STAGE_PLAN_SYSTEM,
            timeout_secs: 180,
          },
        );
      } catch (secondErr) {
        const msg = (e: unknown) =>
          e instanceof Error ? e.message : String(e);
        throw new Error(
          `Muse 内置规划两次都没有成功。第一次：${msg(firstErr).slice(0, 240)}；第二次：${msg(secondErr).slice(0, 240)}。可以换个描述重试，或在规划模型里换外接文本模型。`,
        );
      }
    }
  }
  const { scene, summary } = sanitizeStagePlan(
    plan,
    args.duration,
    args.aspect,
    args.description,
    engine,
  );
  return { scene, summary, engine };
}

type StagePlanJobRow = typeof schema.stagePlanJobs.$inferSelect;

const stagePlanJobViewSchema = z.object({
  jobId: z.string(),
  status: z.enum(["queued", "planning", "done", "failed"]),
  engine: z.string(),
  scene: z.string().nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  // Streaming progress: completed batches 0-4 + what the model is
  // doing next, so the stage shows real progress while building.
  stage: z.number(),
  stageLabel: z.string(),
  createdAt: z.number(),
});
type StagePlanJobView = z.infer<typeof stagePlanJobViewSchema>;

function stagePlanJobView(row: StagePlanJobRow): StagePlanJobView {
  return {
    jobId: row.id,
    status: row.status,
    engine: row.engine,
    scene: row.scene,
    summary: row.summary,
    error: row.error,
    stage: row.stage,
    stageLabel:
      row.status === "done"
        ? "搭建完成"
        : row.stage >= 4
          ? "搭建完成"
          : `第 ${row.stage + 1}/4 步：${PLAN_STAGE_LABELS[row.stage] ?? ""}`,
    createdAt: row.createdAt.getTime(),
  };
}

/**
 * Watchdog for a planning job the client is polling: if the spawned
 * task died without calling runStagePlanJob, or the job has been
 * pending far past any plausible planning time, fail it with the
 * real reason instead of spinning forever.
 */
async function settleStagePlanJob(
  ctx: Ctx,
  job: StagePlanJobRow,
): Promise<StagePlanJobRow> {
  if (job.status !== "queued" && job.status !== "planning") return job;
  const ageMs = Date.now() - job.createdAt.getTime();
  const fail = async (error: string): Promise<StagePlanJobRow> => {
    const db = ctx.db<typeof schema>();
    const [updated] = await db
      .update(schema.stagePlanJobs)
      .set({ status: "failed", error, updatedAt: new Date() })
      .where(
        and(
          eq(schema.stagePlanJobs.id, job.id),
          inArray(schema.stagePlanJobs.status, ["queued", "planning"]),
        ),
      )
      .returning();
    return updated ?? job;
  };
  if (Date.now() - job.updatedAt.getTime() > 10 * 60 * 1000) {
    return fail(
      `规划超过 10 分钟没有新进展（已完成 ${job.stage}/4 步，引擎：${job.engine || "Muse 内置"}），已自动结束。已搭好的部分保留，点「继续补齐」接着搭，或换个规划模型。`,
    );
  }
  if (job.taskId && ageMs > 20_000) {
    try {
      const st = await ctx.agent.status(job.taskId);
      const reason = (st.failureReason ?? st.finalResponse ?? "")
        .trim()
        .slice(0, 240);
      if (st.status === "failed") {
        return fail(
          reason
            ? `后台规划任务失败：${reason}。点「重试规划」再试一次。`
            : "后台规划任务失败，没有返回规划结果。点「重试规划」再试一次。",
        );
      }
      if (
        st.status === "completed" &&
        st.returnContractStatus === "unsatisfied"
      ) {
        return fail(
          "后台规划任务已结束，但没有回填规划结果。点「重试规划」再试一次。",
        );
      }
      if (st.status === "not_found" && ageMs > 5 * 60 * 1000) {
        return fail(
          "后台规划任务已丢失（可能服务重启过），没有拿到规划结果。点「重试规划」再试一次。",
        );
      }
    } catch {
      // Status is best-effort; the 10-minute watchdog is the backstop.
    }
  }
  return job;
}


// ---- Streaming (staged) planning -------------------------------------
// Planning is split into 4 batches the model produces one at a time —
// 分镜骨架 -> 场景元素 -> 人物走位 -> 机位运镜 — and each batch is
// persisted + composed into a partial scene immediately, so the
// stage renders the set growing piece by piece while the model is
// still thinking, and a mid-way failure keeps everything already
// built (resumeStagePlan continues from the failed batch instead of
// clearing the stage). Each batch is also a smaller, faster model
// call than the old all-at-once plan.

const PLAN_STAGE_LABELS = [
  "拆分镜骨架",
  "搭场景元素",
  "定人物走位",
  "定机位运镜",
] as const;

type PlanState = {
  // AI 增量修改：the user's edit instruction. When set, each batch
  // revises its section of the existing scene (unchanged pieces
  // kept verbatim) instead of inventing a new scene from scratch.
  editInstruction?: string;
  summary?: string;
  environment?: StagePlan["environment"];
  shots?: Omit<StagePlan["shots"][number], "keys">[];
  props?: StagePlan["props"];
  actors?: StagePlan["actors"];
  cameraKeys?: StagePlan["shots"][number]["keys"][];
};

const skeletonSchema = z.object({
  summary: stagePlanSchema.shape.summary,
  environment: stagePlanSchema.shape.environment,
  shots: z
    .array(stagePlanSchema.shape.shots.element.omit({ keys: true }))
    .min(1)
    .max(6),
});
const propsStageSchema = z.object({ props: stagePlanSchema.shape.props });
const actorsStageSchema = z.object({
  actors: stagePlanSchema.shape.actors,
});
const camerasStageSchema = z.object({
  shots: z
    .array(
      z.object({
        keys: stagePlanSchema.shape.shots.element.shape.keys,
      }),
    )
    .min(1)
    .max(6),
});

/**
 * Compose the partial scene from whatever batches have landed.
 * Deterministic ids (prop-0, actor-0, shot-0, cam-0) keep piece
 * identity stable across batches so the client only animates the
 * newly arrived pieces. Shots without camera keys yet get a neutral
 * placeholder camera so the scene always renders; stage 4 replaces
 * them with the model's real trajectories.
 */
function composePartialScene(
  state: PlanState,
  duration: number,
  aspect: string,
  prompt: string,
  engine: string,
): string {
  const hex = (c: string, fallback: string) =>
    /^#[0-9a-fA-F]{6}$/.test(c) ? c : fallback;
  const actors = (state.actors ?? []).slice(0, 6).map((a, i) => {
    const path = a.path
      .slice(0, 12)
      .map((k) => ({
        t: clampNum(k.t, 0, duration),
        x: clampNum(k.x, -9, 9),
        z: clampNum(k.z, -9, 7),
        y: clampNum(k.y, 0, 8),
        rotY: clampNum(k.rotY, -360, 360),
        pose: k.pose,
      }))
      .sort((u, v) => u.t - v.t);
    const first =
      path[0] ?? { t: 0, x: 0, z: 0, y: 0, rotY: 0, pose: "stand" as const };
    const last = path[path.length - 1] ?? first;
    const moves =
      path.length > 1 &&
      (Math.abs(last.x - first.x) > 0.05 ||
        Math.abs(last.z - first.z) > 0.05 ||
        Math.abs(last.y - first.y) > 0.05);
    return {
      id: `actor-${i}`,
      name: a.name.trim() || `演员 ${i + 1}`,
      x: first.x,
      z: first.z,
      y: first.y,
      x2: moves ? last.x : null,
      z2: moves ? last.z : null,
      y2: moves ? last.y : null,
      rotY: first.rotY,
      color: hex(
        a.color,
        PLAN_ACTOR_COLORS[i % PLAN_ACTOR_COLORS.length] ?? "#ffb020",
      ),
      scale: clampBody(a.body).height / 1.72,
      body: clampBody(a.body),
      pose: first.pose,
      path,
    };
  });
  const props = (state.props ?? []).slice(0, 28).map((p, i) => ({
    id: `prop-${i}`,
    label: p.label.trim().slice(0, 24),
    kind: p.kind,
    x: clampNum(p.x, -13, 13),
    z: clampNum(p.z, -13, 9),
    y: clampNum(p.y, 0, 9),
    rotY: clampNum(p.rotY, -360, 360),
    scale: clampNum(p.scale, 0.25, 3.5),
    sx: clampNum(p.sx, 0.25, 4),
    sz: clampNum(p.sz, 0.25, 4),
    color: hex(p.color, "#d8d8de"),
  }));
  const rawShots = [...(state.shots ?? [])]
    .sort((a, b) => a.start - b.start)
    .slice(0, 5);
  const shots: {
    id: string;
    title: string;
    start: number;
    end: number;
    description: string;
    cameraMove: string;
    cameraId: string;
  }[] = [];
  const cameras: {
    id: string;
    name: string;
    keys: StagePlan["shots"][number]["keys"];
  }[] = [];
  let cursor = 0;
  rawShots.forEach((shot, i) => {
    const isLast = i === rawShots.length - 1;
    const start = i === 0 ? 0 : cursor;
    const end = isLast
      ? duration
      : clampNum(
          Math.max(shot.end, start + 0.4),
          start + 0.4,
          duration - 0.4 * (rawShots.length - i - 1),
        );
    cursor = end;
    const cameraId = `cam-${i}`;
    const rawKeys = state.cameraKeys?.[i];
    const keys = (
      rawKeys?.length
        ? rawKeys.slice(0, 8).map((k) => ({
            t: clampNum(k.t, start, end),
            x: clampNum(k.x, -17, 17),
            y: clampNum(k.y, 0.4, 13),
            z: clampNum(k.z, -17, 19),
            tx: clampNum(k.tx, -11, 11),
            ty: clampNum(k.ty, 0, 9),
            tz: clampNum(k.tz, -11, 11),
            fov: clampNum(k.fov, 24, 70),
          }))
        : [
            { t: start, x: 0, y: 1.8, z: 8.5, tx: 0, ty: 1, tz: 0, fov: 42 },
            { t: end, x: 0, y: 1.8, z: 8.5, tx: 0, ty: 1, tz: 0, fov: 42 },
          ]
    ).sort((a, b) => a.t - b.t);
    const title = shot.title.trim() || `镜头 ${i + 1}`;
    cameras.push({ id: cameraId, name: `镜${i + 1} · ${title}`, keys });
    shots.push({
      id: `shot-${i}`,
      title,
      start,
      end,
      description: shot.description.trim(),
      cameraMove: shot.cameraMove.trim(),
      cameraId,
    });
  });
  if (!cameras.length) {
    cameras.push({
      id: "cam-0",
      name: "机位 1",
      keys: [
        { t: 0, x: 0, y: 1.8, z: 8.5, tx: 0, ty: 1, tz: 0, fov: 42 },
        {
          t: duration,
          x: 0,
          y: 1.8,
          z: 8.5,
          tx: 0,
          ty: 1,
          tz: 0,
          fov: 42,
        },
      ],
    });
  }
  const env = state.environment;
  return JSON.stringify({
    version: 1,
    duration,
    aspect,
    prompt,
    engine,
    summary: state.summary ?? "",
    environment: {
      mood: (env?.mood ?? "").trim().slice(0, 24),
      skyColor: hex(env?.skyColor ?? "", "#17191f"),
      groundColor: hex(env?.groundColor ?? "", "#22242b"),
      lightColor: hex(env?.lightColor ?? "", "#fff2dd"),
      lightIntensity: clampNum(env?.lightIntensity ?? 1.4, 0.4, 3.2),
    },
    actors,
    props,
    cameras,
    shots,
    activeCameraId: cameras[0]?.id ?? "",
  });
}

/**
 * One planning batch via the chosen engine. Muse built-in uses
 * structured inference; external text models get the same ask as
 * JSON-only chat with normalizePlanInput repair. `context` carries
 * the batches already decided so later batches stay consistent
 * (props fit the storyboard, cameras follow the actors).
 */
async function planStageBatch<T>(
  ctx: Ctx,
  args: StagePlanArgs,
  stageIndex: number,
  schema: z.ZodType<T>,
  ask: string,
  context: string,
  normalize: (raw: unknown) => unknown,
): Promise<T> {
  const userPrompt = `预演总时长 ${args.duration} 秒，画幅 ${args.aspect}。用户描述：${args.description}\n${context}\n本次只做第 ${stageIndex + 1}/4 步「${PLAN_STAGE_LABELS[stageIndex]}」：${ask}`;
  if (args.providerId != null) {
    const row = await loadProvider(ctx, args.providerId);
    if (!row) {
      throw new Error("选的文本平台配置不存在，去「模型 API」里重新选一个");
    }
    const text = await chatText(
      providerHttpFn(ctx),
      providerConfig(row),
      STAGE_PLAN_SYSTEM,
      `${userPrompt}\n\n只输出一个 JSON 对象，不要解释、不要代码围栏。`,
    );
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) {
      throw new Error(
        `${row.name} 第 ${stageIndex + 1} 步「${PLAN_STAGE_LABELS[stageIndex]}」没有返回可用规划（返回开头：${text.trim().slice(0, 120)}）`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch (e) {
      throw new Error(
        `${row.name} 第 ${stageIndex + 1} 步返回的不是合法 JSON（${e instanceof Error ? e.message : String(e)}）`,
      );
    }
    const checked = schema.safeParse(normalize(parsed));
    if (!checked.success) {
      const first = checked.error.issues[0];
      throw new Error(
        `${row.name} 第 ${stageIndex + 1} 步「${PLAN_STAGE_LABELS[stageIndex]}」结构不对（${first ? `${first.path.join(".")}: ${first.message}` : "缺字段"}）`,
      );
    }
    return checked.data;
  }
  try {
    return await ctx.inference.complete(userPrompt, {
      schema,
      system: STAGE_PLAN_SYSTEM,
      timeout_secs: 150,
    });
  } catch (firstErr) {
    try {
      return await ctx.inference.complete(
        `${userPrompt}\n（上一次这一步没有成功返回，这次请更简洁，确保完整输出。）`,
        { schema, system: STAGE_PLAN_SYSTEM, timeout_secs: 150 },
      );
    } catch (secondErr) {
      const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
      throw new Error(
        `Muse 内置规划第 ${stageIndex + 1} 步「${PLAN_STAGE_LABELS[stageIndex]}」两次都没有成功。第一次：${msg(firstErr).slice(0, 200)}；第二次：${msg(secondErr).slice(0, 200)}`,
      );
    }
  }
}

/**
 * Derive the editable plan state from a built scene document, so an
 * AI edit revises the existing scene section by section （分镜 ->
 * 元素 -> 人物 -> 机位） with unchanged pieces carried verbatim,
 * instead of replanning from scratch.
 */
function planStateFromScene(sceneJson: string): PlanState | null {
  let doc: {
    summary?: unknown;
    environment?: unknown;
    actors?: unknown;
    props?: unknown;
    cameras?: unknown;
    shots?: unknown;
  };
  try {
    doc = JSON.parse(sceneJson) as typeof doc;
  } catch {
    return null;
  }
  if (
    !Array.isArray(doc.actors) ||
    !Array.isArray(doc.props) ||
    !Array.isArray(doc.cameras) ||
    !doc.cameras.length
  ) {
    return null;
  }
  const cameras = doc.cameras as {
    id?: string;
    keys?: StagePlan["shots"][number]["keys"];
  }[];
  const shotsRaw = (Array.isArray(doc.shots) ? doc.shots : []) as {
    title?: string;
    start?: number;
    end?: number;
    description?: string;
    cameraMove?: string;
    cameraId?: string;
  }[];
  const shots = shotsRaw.map((sh) => ({
    title: sh.title ?? "",
    start: sh.start ?? 0,
    end: sh.end ?? 0,
    description: sh.description ?? "",
    cameraMove: sh.cameraMove ?? "",
  }));
  const cameraKeys = shotsRaw.map((sh) => {
    const cam =
      cameras.find((c) => c.id === sh.cameraId) ?? cameras[0];
    return cam?.keys ?? [];
  });
  const actors = (
    doc.actors as {
      name?: string;
      color?: string;
      scale?: number;
      body?: StagePlan["actors"][number]["body"];
      pose?: StagePlan["actors"][number]["path"][number]["pose"];
      x?: number;
      z?: number;
      y?: number;
      rotY?: number;
      path?: StagePlan["actors"][number]["path"];
    }[]
  ).map((a) => ({
    name: a.name ?? "演员",
    color: a.color ?? "#ffb020",
    scale: a.scale ?? 1,
    body: clampBody(a.body),
    path: a.path?.length
      ? a.path
      : [
          {
            t: 0,
            x: a.x ?? 0,
            z: a.z ?? 0,
            y: a.y ?? 0,
            rotY: a.rotY ?? 0,
            pose: a.pose ?? ("stand" as const),
          },
        ],
  }));
  const props = (
    doc.props as {
      label?: string;
      kind?: StagePlan["props"][number]["kind"];
      x?: number;
      z?: number;
      y?: number;
      rotY?: number;
      scale?: number;
      sx?: number;
      sz?: number;
      color?: string;
    }[]
  ).map((p) => ({
    label: p.label ?? "",
    kind: p.kind ?? ("box" as const),
    x: p.x ?? 0,
    z: p.z ?? 0,
    y: p.y ?? 0,
    rotY: p.rotY ?? 0,
    scale: p.scale ?? 1,
    sx: p.sx ?? 1,
    sz: p.sz ?? 1,
    color: p.color ?? "#d8d8de",
  }));
  const env = doc.environment as StagePlan["environment"] | undefined;
  return {
    summary: typeof doc.summary === "string" ? doc.summary : "",
    environment: env,
    shots,
    props,
    actors,
    cameraKeys,
  };
}

/**
 * Run (or resume) the staged planning for one job row, persisting
 * each batch as it lands. Returns the final row; failures keep the
 * partial scene + completed stage count for resume.
 */
async function runStagedPlan(
  ctx: Ctx,
  job: StagePlanJobRow,
): Promise<StagePlanJobRow> {
  const db = ctx.db<typeof schema>();
  let state: PlanState = {};
  if (job.planState) {
    try {
      state = JSON.parse(job.planState) as PlanState;
    } catch {
      state = {};
    }
  }
  const editInstruction = state.editInstruction?.trim() || null;
  const args: StagePlanArgs = {
    // In edit mode the model is told the edit instruction; the
    // scene's own prompt (job.description) stays the provenance.
    description: editInstruction
      ? `【增量修改】当前场景已搭好，用户要改：${editInstruction}。只改指令涉及的部分，其余人物、元素、分镜、机位、氛围原样保留（名称、坐标、颜色、时间不要动），输出修改后的完整该部分，不要推倒重来。`
      : job.description,
    duration: (DURATIONS as readonly number[]).includes(job.duration) ? job.duration : 5,
    aspect: job.aspect,
    providerId: job.providerId,
  };
  let engine = job.engine || "Muse 内置";
  if (args.providerId != null) {
    const row = await loadProvider(ctx, args.providerId);
    if (row) engine = row.name;
  }
  const persist = async (
    stage: number,
    status: "planning" | "done" | "failed",
    error: string | null,
  ): Promise<StagePlanJobRow> => {
    const scene =
      stage > 0
        ? composePartialScene(
            state,
            args.duration,
            args.aspect,
            job.description,
            engine,
          )
        : job.scene;
    const [updated] = await db
      .update(schema.stagePlanJobs)
      .set({
        status,
        stage,
        planState: JSON.stringify(state),
        scene,
        summary: state.summary ?? job.summary,
        engine,
        error,
        updatedAt: new Date(),
      })
      .where(eq(schema.stagePlanJobs.id, job.id))
      .returning();
    return updated ?? { ...job, status, stage, scene, error };
  };
  let stage = Math.min(Math.max(job.stage, 0), 4);
  try {
    while (stage < 4) {
      if (stage === 0) {
        const out = await planStageBatch(
          ctx,
          args,
          0,
          skeletonSchema,
          editInstruction
            ? "改分镜骨架：按修改指令调整 summary/environment/shots（可加减分镜、改时长切分、改氛围光色）；指令没提到的分镜与氛围原样保留。shots 首尾相接铺满总时长，每镜 title/start/end/description/cameraMove，先不定机位坐标。"
            : `拆分镜骨架：summary 一句概括；environment 定氛围与光色；shots ${stageShotRange(args.duration)} 个镜头首尾相接铺满总时长（除非描述明确一镜到底），每镜 title/start/end/description/cameraMove，先不定机位坐标。`,
          editInstruction
            ? `当前分镜骨架（在此基础上改）：${JSON.stringify({ summary: state.summary, environment: state.environment, shots: state.shots })}`
            : "",
          (raw) => {
            const n = normalizePlanInput(raw) as {
              summary?: string;
              environment?: StagePlan["environment"];
              shots?: (Omit<StagePlan["shots"][number], "keys"> & {
                keys?: unknown;
              })[];
            };
            return {
              summary: n.summary,
              environment: n.environment,
              shots: (n.shots ?? []).map(({ keys: _keys, ...rest }) => rest),
            };
          },
        );
        state = { ...state, summary: out.summary, environment: out.environment, shots: out.shots };
      } else if (stage === 1) {
        const out = await planStageBatch(
          ctx,
          args,
          1,
          propsStageSchema,
          editInstruction
            ? "改场景元素：按修改指令增删/移动/换掉元素；指令没提到的元素原样保留（label/kind/坐标/大小/颜色不变，顺序不变）。输出修改后的完整 props。"
            : "搭场景元素：props 10-24 件白模元素拼出描述的地点，label 写它代表什么，kind 用几何原型，前景/中景/背景三层错落，不要挡人物活动区与镜头视线，复杂物件多件组合，color 与氛围一致。",
          editInstruction
            ? `当前场景元素（在此基础上改）：${JSON.stringify(state.props ?? [])}。分镜骨架：${JSON.stringify({ summary: state.summary, environment: state.environment, shots: state.shots })}`
            : `已定的分镜骨架：${JSON.stringify({ summary: state.summary, environment: state.environment, shots: state.shots })}`,
          (raw) => ({ props: (normalizePlanInput(raw) as PlanState).props ?? [] }),
        );
        state = { ...state, props: out.props };
      } else if (stage === 2) {
        const out = await planStageBatch(
          ctx,
          args,
          2,
          actorsStageSchema,
          editInstruction
            ? "改人物走位：按修改指令调整人物数量、动作与 path 走位时间轴；指令没提到的人物原样保留（name/color/scale/body/path 不变）；改姿势/体型/身高时改对应 pose/body。输出修改后的完整 actors，关键帧时间与分镜切点对齐，路线避开场景元素。"
            : "定人物走位：actors 1-6 人，path 是动作走位时间轴关键帧（每个动作变化点一帧，时间点与分镜切点对齐），每人给 body 体型参数（身高/胖瘦/肩胯/头身比，人物间比例拉开）；移动段 pose 用 walk/run、飞行 fly、停下改 stand，蹲/躺/倒地/抱臂/打斗/回头/弯腰按动作选 crouch/lie/fall/crossArms/fight/lookBack/bend，路线避开已搭的场景元素、脚贴地不穿模。",
          editInstruction
            ? `当前人物走位（在此基础上改）：${JSON.stringify(state.actors ?? [])}。分镜与场景元素：${JSON.stringify({ shots: state.shots, props: (state.props ?? []).map((p) => ({ label: p.label, x: p.x, z: p.z })) })}`
            : `已定的分镜与场景元素：${JSON.stringify({ shots: state.shots, props: (state.props ?? []).map((p) => ({ label: p.label, x: p.x, z: p.z })) })}`,
          (raw) => ({ actors: (normalizePlanInput(raw) as PlanState).actors ?? [] }),
        );
        state = { ...state, actors: out.actors };
      } else {
        const shotCount = state.shots?.length ?? 1;
        const out = await planStageBatch(
          ctx,
          args,
          3,
          camerasStageSchema,
          editInstruction
            ? `改机位运镜：按修改指令调整机位轨迹；指令没提到的镜头机位原样保留。为 ${shotCount} 个分镜逐镜给 keys（与分镜同序、数量一致，每镜 2-4 个关键帧，t 在该镜 start-end 内、首帧 t=start、末帧 t=end），注视点落在该时刻人物实际位置上，相机不穿道具不入地（y≥0.4）。`
            : `定机位运镜：为已定的 ${shotCount} 个分镜逐镜给机位轨迹 keys（与分镜同序、数量一致，每镜 2-4 个关键帧，t 在该镜 start-end 内、首帧 t=start、末帧 t=end），注视点落在该时刻人物实际位置上，运镜与每镜 cameraMove 一致且每镜角度不同，相机不穿道具不入地（y≥0.4）。`,
          editInstruction
            ? `当前机位轨迹（在此基础上改，与分镜同序）：${JSON.stringify(state.cameraKeys ?? [])}。分镜、人物走位：${JSON.stringify({ shots: state.shots, actors: state.actors })}`
            : `已定的分镜、人物走位：${JSON.stringify({ shots: state.shots, actors: state.actors })}`,
          (raw) => {
            const r =
              raw !== null && typeof raw === "object"
                ? (raw as Record<string, unknown>)
                : {};
            const shotsRaw = Array.isArray(r.shots)
              ? r.shots
              : Array.isArray(r.cameras)
                ? r.cameras
                : [];
            const norm = normalizePlanInput({
              shots: shotsRaw.map((s) => {
                const so =
                  s !== null && typeof s === "object"
                    ? (s as Record<string, unknown>)
                    : {};
                return { keys: so.keys ?? [] };
              }),
            }) as {
              shots?: { keys: StagePlan["shots"][number]["keys"] }[];
            };
            return {
              shots: (norm.shots ?? []).map((s) => ({ keys: s.keys })),
            };
          },
        );
        state = {
          ...state,
          cameraKeys: out.shots.map((s) => s.keys),
        };
      }
      stage += 1;
      await persist(stage, stage >= 4 ? "done" : "planning", null);
    }
    return persist(4, "done", null);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const kept =
      stage > 0
        ? `已搭好的 ${stage}/4 步（${PLAN_STAGE_LABELS.slice(0, stage).join("、")}）已保留在预演台里，点「继续补齐」从第 ${stage + 1} 步「${PLAN_STAGE_LABELS[stage]}」接着搭，不用从头来。`
        : "点「继续补齐」重试。";
    return persist(stage, "failed", `${message.slice(0, 600)}。${kept}`);
  }
}

// ---- AI planning jobs: 剧情短剧 + 画布 Agent -------------------------------
// Same background-job shape as stage planning: startAiPlan records the
// request and spawns a task that calls runAiPlanJob (the slow LLM
// call); the client polls getAiPlanJob. Drama plans follow the full
// short-drama pipeline （梗概/剧本 -> 大纲 -> 角色设定 -> 场景 ->
// 分镜脚本， then the client's production dialog generates 人物
// 四视图/场景图/逐镜视频 and concatenates each episode); agent plans
// turn one instruction
// into a small node graph the client lays out on the canvas.

const dramaPlanSchema = z.object({
  title: z.string().max(120),
  logline: z.string().max(600),
  style: z.string().max(200),
  outline: z.string().max(4000),
  episodes: z
    .array(
      z.object({
        episode: z.number().int().min(1).max(20),
        title: z.string().max(120),
        summary: z.string().max(1200),
      }),
    )
    .min(1)
    .max(6),
  characters: z
    .array(
      z.object({
        name: z.string().max(60),
        role: z.string().max(300),
        appearance: z.string().max(800),
        threeViewPrompt: z.string().max(1200),
      }),
    )
    .min(1)
    .max(8),
  scenes: z
    .array(
      z.object({
        name: z.string().max(80),
        description: z.string().max(800),
        imagePrompt: z.string().max(1200),
      }),
    )
    .min(1)
    .max(8),
  shots: z
    .array(
      z.object({
        episode: z.number().int().min(1).max(20),
        shot: z.number().int().min(1).max(40),
        title: z.string().max(120),
        scene: z.string().max(80),
        characters: z.array(z.string().max(60)).max(8),
        action: z.string().max(800),
        camera: z.string().max(400),
        dialogue: z.string().max(1200),
        durationSec: z.number().int().min(3).max(30),
        // 短剧连贯编排 Skill fields: continuity chains each segment
        // to the previous hook and leaves the next one; timing is
        // the second-by-second beat sheet (first line ≤1s, motivated
        // pauses only, last line ≤9.5s). See drama-skill.ts.
        continuity: z.string().max(500),
        timing: z.string().max(1200),
        keyframePrompt: z.string().max(1400),
        videoPrompt: z.string().max(2600),
      }),
    )
    .min(1)
    .max(30),
});
type DramaPlan = z.infer<typeof dramaPlanSchema>;

const agentPlanSchema = z.object({
  reply: z.string().max(1200),
  nodes: z
    .array(
      z.object({
        key: z.string().max(40),
        kind: z.enum(["text", "image", "video"]),
        label: z.string().max(80),
        prompt: z.string().max(3000),
        aspect: z.enum(ASPECTS),
      }),
    )
    .min(1)
    .max(12),
  edges: z
    .array(z.object({ from: z.string().max(40), to: z.string().max(40) }))
    .max(24),
});
type AgentPlan = z.infer<typeof agentPlanSchema>;

const aiPlanJobViewSchema = z.object({
  jobId: z.string(),
  kind: z.enum(["drama", "agent"]),
  status: z.enum(["queued", "planning", "done", "failed"]),
  engine: z.string(),
  result: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.number(),
});
type AiPlanJobView = z.infer<typeof aiPlanJobViewSchema>;
type AiPlanJobRow = typeof schema.aiPlanJobs.$inferSelect;

function aiPlanJobView(row: AiPlanJobRow): AiPlanJobView {
  return {
    jobId: row.id,
    kind: row.kind,
    status: row.status,
    engine: row.engine,
    result: row.result,
    error: row.error,
    createdAt: row.createdAt.getTime(),
  };
}

const DRAMA_SYSTEM = `你是短剧导演兼编剧。把用户的一句话梗概或完整剧本拆成可直接生产的短剧方案：标题、梗概、视觉风格、故事大纲、分集梗概、角色设定（每人给出可锚定一致性的外貌描述 appearance：脸型五官、发型发色、年龄感、体型、服装鞋履配饰写全；threeViewPrompt 是人物四视图共用的外貌服装锚点提示词，生产时会据此生成一张近脸特写加一张正/侧/背无头三视图，所以只写人物本身、不要写构图和背景）、场景设定（无人物场景图提示词）、分镜脚本（每镜：所属集、镜号、场景名、出场角色名、动作、运镜、台词、时长秒、剧情承接 continuity、秒级节拍 timing、关键帧生图提示词、视频生成提示词）。关键帧和视频提示词必须复述出场角色的外貌锚点和场景氛围，保证跨镜一致；视频提示词写清运镜和动作时间顺序。只按用户给的故事走，不 invent 与梗概冲突的主线；剧本已给的台词尽量保留（台词量不足时按下面 Skill 补足回合，不改剧情走向）。

${DRAMA_SKILL_RULES}`;

const AGENT_SYSTEM = `你是无限画布的画布 Agent。用户用一句话指挥创作，你把指令拆成一小组画布节点摆到画布上：text 是文本/说明节点，image 是生图节点，video 是生视频节点；edges 表示参考连线（from 的结果作 to 的参考）。典型链路：角色三视图/场景图（image）-> 关键帧（image）-> 视频（video）。每个节点的 prompt 要完整可直接生成，复述一致性锚点。节点不超过 8 个，宁少勿滥；reply 用一句话告诉用户摆了什么、下一步点哪个节点生成。`;

function planObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}
function planArr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.map(planObj) : [];
}
function planStr(v: unknown, d: string, max: number): string {
  return (typeof v === "string" && v.trim() ? v : d).slice(0, max);
}
function planNum(v: unknown, d: number): number {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n) : d;
}

function normalizeDramaPlan(raw: unknown): unknown {
  const r = planObj(raw);
  return {
    title: planStr(r.title, "未命名短剧", 120),
    logline: planStr(r.logline, "", 600),
    style: planStr(r.style, "写实电影感", 200),
    outline: planStr(r.outline, "", 4000),
    episodes: (planArr(r.episodes).length ? planArr(r.episodes) : [{}])
      .slice(0, 6)
      .map((e, i) => ({
        episode: planNum(e.episode, i + 1),
        title: planStr(e.title, `第 ${i + 1} 集`, 120),
        summary: planStr(e.summary, "", 1200),
      })),
    characters: (planArr(r.characters).length ? planArr(r.characters) : [{}])
      .slice(0, 8)
      .map((c, i) => ({
        name: planStr(c.name, `角色 ${i + 1}`, 60),
        role: planStr(c.role, "", 300),
        appearance: planStr(c.appearance, "", 800),
        threeViewPrompt: planStr(c.threeViewPrompt, planStr(c.appearance, "", 800), 1200),
      })),
    scenes: (planArr(r.scenes).length ? planArr(r.scenes) : [{}])
      .slice(0, 8)
      .map((s, i) => ({
        name: planStr(s.name, `场景 ${i + 1}`, 80),
        description: planStr(s.description, "", 800),
        imagePrompt: planStr(s.imagePrompt, planStr(s.description, "", 800), 1200),
      })),
    shots: (planArr(r.shots).length ? planArr(r.shots) : [{}])
      .slice(0, 30)
      .map((s, i) => ({
        episode: planNum(s.episode, 1),
        shot: planNum(s.shot, i + 1),
        title: planStr(s.title, `镜头 ${i + 1}`, 120),
        scene: planStr(s.scene, "", 80),
        characters: Array.isArray(s.characters)
          ? s.characters.map((c) => String(c).slice(0, 60)).slice(0, 8)
          : [],
        action: planStr(s.action, "", 800),
        camera: planStr(s.camera, "固定机位", 400),
        dialogue: planStr(s.dialogue, "", 1200),
        // 短剧连贯编排 Skill (Video 2): same-scene shots merge
        // into 20-30s multi-shot segments; 10s stays for scene
        // changes / complex action. Snap whatever the planner
        // chose to a supported length (old 10s plans unchanged).
        durationSec: snapDramaDuration(planNum(s.durationSec, 20)),
        continuity: planStr(s.continuity, "", 500),
        timing: planStr(s.timing, "", 1200),
        keyframePrompt: planStr(s.keyframePrompt, planStr(s.action, "", 800), 1400),
        videoPrompt: planStr(s.videoPrompt, planStr(s.action, "", 800), 2600),
      })),
  };
}

function normalizeAgentPlan(raw: unknown): unknown {
  const r = planObj(raw);
  const nodes = (planArr(r.nodes).length ? planArr(r.nodes) : [{}])
    .slice(0, 12)
    .map((n, i) => ({
      key: planStr(n.key, `n${i + 1}`, 40),
      kind: ["text", "image", "video"].includes(String(n.kind))
        ? String(n.kind)
        : "image",
      label: planStr(n.label, `节点 ${i + 1}`, 80),
      prompt: planStr(n.prompt, "", 3000),
      aspect: (ASPECTS as readonly string[]).includes(String(n.aspect))
        ? String(n.aspect)
        : "16:9",
    }));
  const keys = new Set(nodes.map((n) => n.key));
  return {
    reply: planStr(r.reply, "已摆好节点，逐个点生成即可", 1200),
    nodes,
    edges: planArr(r.edges)
      .map((e) => ({ from: planStr(e.from, "", 40), to: planStr(e.to, "", 40) }))
      .filter((e) => keys.has(e.from) && keys.has(e.to) && e.from !== e.to)
      .slice(0, 24),
  };
}

/** 短剧连贯编排 Skill checker: deterministic violations of the
 * pacing/continuity rules (drama-skill.ts) in a finished plan —
 * sparse dialogue that leaves dead air in a 10s segment, scene
 * hopping a few lines at a time, missing continuity/timing, or
 * black/fade language that would bake a black curtain into a
 * segment. A non-empty list triggers one repair pass. */
function dramaPlanIssues(plan: DramaPlan): string[] {
  const issues: string[] = [];
  const shots = [...plan.shots].sort(
    (a, b) => a.episode - b.episode || a.shot - b.shot,
  );
  let missingChain = 0;
  for (const s of shots) {
    const target = dialogueTarget(s.durationSec);
    const spoken = countSpokenChars(s.dialogue);
    if (spoken > 0 && spoken < target.min - 5) {
      issues.push(
        `第${s.episode}集镜${s.shot}「${s.title}」台词只有约${spoken}字，${s.durationSec}秒段会大段停顿没人说话，补到${target.min}-${target.max}字、多回合推进（或把本段缩到10秒）`,
      );
    } else if (spoken > target.max + 12) {
      issues.push(
        `第${s.episode}集镜${s.shot}「${s.title}」台词约${spoken}字，${s.durationSec}秒说不完，删减到${target.min}-${target.max}字或拆到相邻段`,
      );
    } else if (spoken === 0 && s.action.trim().length < 40) {
      issues.push(
        `第${s.episode}集镜${s.shot}「${s.title}」无台词且动作太单薄，${s.durationSec}秒会空转：补足台词回合，或写满每约2秒一个的动作节拍（无台词段用10秒）`,
      );
    }
    if (!s.continuity.trim() || !s.timing.trim()) missingChain++;
    if (/淡入|淡出|黑场|黑幕|标题卡/.test(s.videoPrompt)) {
      issues.push(
        `第${s.episode}集镜${s.shot}「${s.title}」videoPrompt 含淡入/淡出/黑场，删掉，改为首帧直接进入动作、硬切拼接`,
      );
    }
  }
  if (missingChain > 0) {
    issues.push(
      `${missingChain} 个镜头缺 continuity（承接/推进/结尾钩子）或 timing（秒级节拍），逐镜补全，相邻段首尾相接`,
    );
  }
  const byEpisode = new Map<number, typeof shots>();
  for (const s of shots) {
    const list = byEpisode.get(s.episode) ?? [];
    list.push(s);
    byEpisode.set(s.episode, list);
  }
  for (const [episode, list] of byEpisode) {
    if (list.length < 4) continue;
    let changes = 0;
    for (let i = 1; i < list.length; i++) {
      if (list[i]?.scene !== list[i - 1]?.scene) changes++;
    }
    if (changes > (list.length - 1) / 2) {
      issues.push(
        `第${episode}集 ${list.length} 段换了 ${changes} 次场景，几句话就换场景剧情太杂：同一场景的连续戏合并成20-30秒多镜头长段拍完，换场景要有台词/动作交代去向，剧情一点点推进`,
      );
    }
  }
  return issues;
}

/** Snap segment durations to 10/20/30s, run the Skill checker, and give the
 * planner one repair pass when it violated the rules. A failed or
 * worse repair keeps the original plan — planning never fails over
 * pacing. */
async function finalizeDramaPlan(
  plan: DramaPlan,
  repair: (issues: string[], plan: DramaPlan) => Promise<DramaPlan | null>,
): Promise<DramaPlan> {
  const fixed: DramaPlan = {
    ...plan,
    shots: plan.shots.map((s) => ({ ...s, durationSec: snapDramaDuration(s.durationSec) })),
  };
  const issues = dramaPlanIssues(fixed);
  if (!issues.length) return fixed;
  try {
    const repaired = await repair(issues, fixed);
    if (!repaired) return fixed;
    const candidate: DramaPlan = {
      ...repaired,
      shots: repaired.shots.map((s) => ({ ...s, durationSec: snapDramaDuration(s.durationSec) })),
    };
    return dramaPlanIssues(candidate).length < issues.length
      ? candidate
      : fixed;
  } catch {
    return fixed;
  }
}

function dramaRepairPrompt(issues: string[], plan: DramaPlan): string {
  return [
    "下面这份短剧方案违反了【短剧连贯编排 Skill】，逐条修正后输出完整方案（结构不变，标题/角色/场景设定尽量保留，只改分镜的台词量、节拍、承接与场景安排；不改主线剧情走向）：",
    ...issues.map((i) => `- ${i}`),
    "修正要求：同场景连续戏合并成20-30秒多镜头长段（段内切镜、台词与环境声同步），只有换场/复杂动作/短节拍才用10秒段，durationSec 只能填10/20/30；有对白段台词按时长给足（10秒35-50字、20秒70-100字、30秒105-150字）多回合推进，第一句≤1秒开口，停顿0.3-0.8秒且有反应动作，最后一句在段尾前1.5秒内落点；每段 continuity 写清承接/推进/结尾钩子且相邻段首尾相接；timing 写铺满全段的分镜时间轴；换场景有因果交代；videoPrompt 无淡入淡出黑场，首帧直接进入动作。",
    `原方案：${JSON.stringify(plan)}`,
  ].join("\n");
}

async function runAiPlanInternal(
  ctx: Ctx,
  job: AiPlanJobRow,
): Promise<string> {
  let payload: Record<string, unknown>;
  try {
    payload = planObj(JSON.parse(job.payload));
  } catch {
    throw new Error("规划请求数据损坏，重新发起一次");
  }
  const isDrama = job.kind === "drama";
  const system = isDrama ? DRAMA_SYSTEM : AGENT_SYSTEM;
  let userPrompt: string;
  if (isDrama) {
    const source = planStr(payload.source, "", 60000);
    if (source.trim().length < 2) throw new Error("先写一句话梗概或上传剧本");
    userPrompt = [
      `画幅 ${planStr(payload.aspect, "9:16", 10)}，视觉风格 ${planStr(payload.style, "写实电影感", 100)}，共 ${planNum(payload.episodes, 1)} 集，每集约 ${planNum(payload.shotsPerEpisode, 4)} 段。调用【短剧连贯编排 Skill】编排：同一场景的连续镜头合并成 20-30 秒多镜头长段（段内切镜、台词与声音同步），只有换场、复杂动作或短节拍才拆 10 秒段；台词足量、停顿有因、剧情一点点推进、段段相接、直接拼接无黑幕，输出前按 Skill 逐段自检。`,
      payload.isScript
        ? `下面是用户上传的剧本，请按剧本拆分，不要改主线和关键台词：\n${source}`
        : `一句话梗概：${source}`,
    ].join("\n");
  } else {
    const instruction = planStr(payload.instruction, "", 2000);
    if (instruction.trim().length < 2) throw new Error("先告诉 Agent 想做什么");
    const context = planStr(payload.context, "", 4000);
    userPrompt = context
      ? `画布现状（已有节点）：\n${context}\n\n用户指令：${instruction}`
      : `用户指令：${instruction}`;
  }
  if (job.providerId != null) {
    const row = await loadProvider(ctx, job.providerId);
    if (!row) throw new Error("选的文本平台配置不存在，去「模型 API」里重新选一个");
    const preset = presetById(row.presetId);
    if (!preset?.supportsText) {
      throw new Error(
        `${row.name} 不支持文本规划，换 DeepSeek / OpenRouter / 硅基流动等文本平台，或用 Muse 内置`,
      );
    }
    const shape = isDrama
      ? "字段：title,logline,style,outline,episodes[{episode,title,summary}],characters[{name,role,appearance,threeViewPrompt}],scenes[{name,description,imagePrompt}],shots[{episode,shot,title,scene,characters[string],action,camera,dialogue,durationSec,continuity,timing,keyframePrompt,videoPrompt}]"
      : "字段：reply,nodes[{key,kind(text|image|video),label,prompt,aspect}],edges[{from,to}]（from/to 用 nodes 的 key）";
    const text = await chatText(
      providerHttpFn(ctx),
      providerConfig(row),
      system,
      `${userPrompt}\n\n只输出一个 JSON 对象，不要解释、不要代码围栏。${shape}`,
    );
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) {
      throw new Error(
        `${row.name} 没有返回可用规划（开头：${text.trim().slice(0, 120)}），换个模型再试`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch (e) {
      throw new Error(
        `${row.name} 返回的规划不是合法 JSON（${e instanceof Error ? e.message : String(e)}），换个模型再试`,
      );
    }
    const normalized = isDrama
      ? normalizeDramaPlan(parsed)
      : normalizeAgentPlan(parsed);
    const checked = (isDrama ? dramaPlanSchema : agentPlanSchema).safeParse(
      normalized,
    );
    if (!checked.success) {
      const first = checked.error.issues[0];
      throw new Error(
        `${row.name} 返回的规划结构不对（${first ? `${first.path.join(".")}: ${first.message}` : "缺关键字段"}），换个模型再试`,
      );
    }
    if (!isDrama) return JSON.stringify(checked.data);
    const plan = await finalizeDramaPlan(
      checked.data as DramaPlan,
      async (issues, current) => {
        const text2 = await chatText(
          providerHttpFn(ctx),
          providerConfig(row),
          system,
          `${dramaRepairPrompt(issues, current)}\n\n只输出一个 JSON 对象，不要解释、不要代码围栏。${shape}`,
        );
        const s2 = text2.indexOf("{");
        const e2 = text2.lastIndexOf("}");
        if (s2 < 0 || e2 <= s2) return null;
        const parsed2: unknown = JSON.parse(text2.slice(s2, e2 + 1));
        const checked2 = dramaPlanSchema.safeParse(
          normalizeDramaPlan(parsed2),
        );
        return checked2.success ? checked2.data : null;
      },
    );
    return JSON.stringify(plan);
  }
  if (isDrama) {
    const plan: DramaPlan = await ctx.inference.complete(userPrompt, {
      schema: dramaPlanSchema,
      system,
      timeout_secs: 240,
    });
    const finalized = await finalizeDramaPlan(plan, async (issues, current) =>
      ctx.inference.complete(dramaRepairPrompt(issues, current), {
        schema: dramaPlanSchema,
        system,
        timeout_secs: 240,
      }),
    );
    return JSON.stringify(finalized);
  }
  const plan: AgentPlan = await ctx.inference.complete(userPrompt, {
    schema: agentPlanSchema,
    system,
    timeout_secs: 180,
  });
  return JSON.stringify(plan);
}

async function settleAiPlanJob(
  ctx: Ctx,
  job: AiPlanJobRow,
): Promise<AiPlanJobRow> {
  if (job.status !== "queued" && job.status !== "planning") return job;
  // Background planning must survive the page closing/crashing: while
  // its spawned task is still alive the job is never timed out, and
  // the backstop leash is 30 minutes, not 10 — a user who returns
  // late finds the plan (or a still-running planner), not a cleanup.
  let taskDead = false;
  if (job.taskId) {
    try {
      const st = await ctx.agent.status(job.taskId);
      if (
        st.status !== "completed" &&
        st.status !== "failed" &&
        st.status !== "not_found"
      ) {
        return job;
      }
      if (st.status === "failed" || st.status === "completed") {
        // Task ended; runAiPlanJob writes the result itself, so a
        // still-pending row here means it ended without writing.
        // Give the write a grace period before failing the job.
        if (Date.now() - job.updatedAt.getTime() < 60 * 1000) return job;
        taskDead = true;
      }
    } catch {
      // Status is best-effort; fall through to the leash.
    }
  }
  if (!taskDead && Date.now() - job.createdAt.getTime() < 30 * 60 * 1000) {
    return job;
  }
  const db = ctx.db<typeof schema>();
  const [updated] = await db
    .update(schema.aiPlanJobs)
    .set({
      status: "failed",
      error: taskDead
        ? "后台规划任务已结束但没有回填结果。重新发起一次，或换外接文本模型。"
        : "规划超过 30 分钟没有结果，已自动结束。重新发起一次，或换外接文本模型。",
      updatedAt: new Date(),
    })
    .where(eq(schema.aiPlanJobs.id, job.id))
    .returning();
  return updated ?? job;
}

// ------------------------------------------------ drama reconcile ----
// A saved drama workspace is only as fresh as the client's last
// save: the page can die (or the save can fail) while background
// jobs keep finishing, leaving the session claiming e.g. 6/14 with
// 镜1 still "generating" when the job row says done — exactly the
// user's 2026-12-16 crash （镜1 13:53:37 已完成，会话停在 6/14).
// gen_jobs is the source of truth, so every session read overlays
// job states onto the workspace items before returning it: done
// items come back done with fresh URLs, failed/cancelled settle,
// skipped stays skipped. The client then never has to guess, and
// the home/library progress is the real progress.
type DramaItemRec = Record<string, unknown>;

function dramaObj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null
    ? (v as Record<string, unknown>)
    : {};
}

function dramaArr(v: unknown): DramaItemRec[] {
  return Array.isArray(v)
    ? v.filter(
        (x): x is DramaItemRec => typeof x === "object" && x !== null,
      )
    : [];
}

const DRAMA_STEP_LABEL: Record<string, string> = {
  characters: "人物四视图",
  scenes: "场景图",
  videos: "逐镜视频",
  final: "拼接成片",
};

interface ReconciledDrama {
  workspace: Record<string, unknown>;
  changed: boolean;
  lastJobAt: number;
  summary: string;
  itemsDone: number;
  itemsTotal: number;
  finalsDone: number;
  finalsTotal: number;
}

async function reconcileDramaWorkspace(
  ctx: Ctx,
  stateJson: string,
): Promise<ReconciledDrama | null> {
  let w: Record<string, unknown>;
  try {
    w = dramaObj(JSON.parse(stateJson));
  } catch {
    return null;
  }
  const produce = dramaObj(w.produce);
  const items = dramaArr(produce.items);
  const finals = dramaArr(produce.finals);
  const jobIds = items
    .map((i) => (typeof i.jobId === "string" ? i.jobId : ""))
    .filter(Boolean);
  const jobsById = new Map<string, GenJobRow>();
  if (jobIds.length) {
    const db = ctx.db<typeof schema>();
    const rows = await db
      .select()
      .from(schema.genJobs)
      .where(inArray(schema.genJobs.id, jobIds));
    for (const r of rows) jobsById.set(r.id, r);
  }
  let changed = false;
  let lastJobAt = 0;
  const nextItems = await Promise.all(
    items.map(async (item) => {
      const jobId = typeof item.jobId === "string" ? item.jobId : null;
      const job = jobId ? jobsById.get(jobId) : undefined;
      if (!job) return item;
      lastJobAt = Math.max(lastJobAt, job.updatedAt.getTime());
      const next: DramaItemRec = { ...item };
      if (job.status === "done" && job.resultBlobKey) {
        if (next.status !== "skipped" && next.status !== "done") {
          next.status = "done";
          changed = true;
        }
        if (next.blobKey !== job.resultBlobKey) {
          next.blobKey = job.resultBlobKey;
          next.thumbUrl = null;
          next.thumbBlobKey = null;
          changed = true;
        }
        next.url = await ctx.blobs.getUrl(job.resultBlobKey);
        if (job.thumbBlobKey && next.thumbBlobKey !== job.thumbBlobKey) {
          next.thumbBlobKey = job.thumbBlobKey;
          next.thumbUrl = await ctx.blobs.getUrl(job.thumbBlobKey);
          changed = true;
        } else if (
          typeof next.thumbBlobKey === "string" &&
          next.thumbBlobKey
        ) {
          next.thumbUrl = await ctx.blobs.getUrl(next.thumbBlobKey);
        }
        if (next.error != null || next.progressNote != null) {
          next.error = null;
          next.progressNote = null;
          changed = true;
        }
      } else if (
        job.status === "failed" &&
        next.status === "generating"
      ) {
        next.status = "failed";
        next.error = job.error ?? "生成失败，点重新生成再试";
        next.progressNote = null;
        changed = true;
      } else if (
        job.status === "cancelled" &&
        next.status === "generating"
      ) {
        next.status = "pending";
        next.error = null;
        next.progressNote = null;
        changed = true;
      } else if (
        (job.status === "queued" || job.status === "generating") &&
        next.status === "pending"
      ) {
        next.status = "generating";
        changed = true;
      }
      return next;
    }),
  );
  const itemsDone = nextItems.filter(
    (i) => i.status === "done" || i.status === "skipped",
  ).length;
  const finalsDone = finals.filter((f) => f.status === "done").length;
  const step = typeof produce.step === "string" ? produce.step : "";
  let summary: string;
  if (w.planning) {
    summary = "正在拆大纲和分镜…";
  } else if (nextItems.length) {
    summary =
      step === "final" && finals.length && finalsDone >= finals.length
        ? `成片已拼好（${finalsDone} 集）`
        : `${DRAMA_STEP_LABEL[step] ?? step} · ${itemsDone}/${nextItems.length} 项已完成`;
  } else if (w.plan) {
    summary = "大纲分镜已拆好，待生成";
  } else if (typeof w.source === "string" && w.source.trim()) {
    summary = "梗概/剧本已保存，待拆分";
  } else {
    summary = "刚开始";
  }
  const workspace = changed
    ? {
        ...w,
        updatedAt: Math.max(
          typeof w.updatedAt === "number" ? w.updatedAt : 0,
          lastJobAt,
        ),
        produce: { ...produce, items: nextItems },
      }
    : w;
  return {
    workspace,
    changed,
    lastJobAt,
    summary,
    itemsDone,
    itemsTotal: nextItems.length,
    finalsDone,
    finalsTotal: finals.length,
  };
}

// ---- 云端浏览器桥接 (Flow bridge) view helpers ----------------------
// Screenshot-relay bridge: a spawned task operates the cloud browser
// on Flow and reports a frame + status every ~20s (reportBridgeFrame);
// the panel polls getFlowBridge. See schema.ts bridgeSessions.

const bridgeViewSchema = z.object({
  sessionId: z.string().nullable(),
  status: z.enum([
    "idle",
    "starting",
    "live",
    "waiting_login",
    "working",
    "stopping",
    "stopped",
    "error",
  ]),
  pageUrl: z.string(),
  pageTitle: z.string(),
  note: z.string(),
  frameUrl: z.string().nullable(),
  frameSeq: z.number(),
  frameAt: z.number().nullable(),
  heartbeatAt: z.number().nullable(),
  lastResultAt: z.number().nullable(),
  commands: z.array(
    z.object({
      id: z.number(),
      text: z.string(),
      status: z.enum(["pending", "running", "done", "failed"]),
      result: z.string(),
      createdAt: z.number(),
    }),
  ),
});
type BridgeView = z.infer<typeof bridgeViewSchema>;
type BridgeSessionRow = typeof schema.bridgeSessions.$inferSelect;

function emptyBridgeView(): BridgeView {
  return {
    sessionId: null,
    status: "idle",
    pageUrl: "",
    pageTitle: "",
    note: "",
    frameUrl: null,
    frameSeq: 0,
    frameAt: null,
    heartbeatAt: null,
    lastResultAt: null,
    commands: [],
  };
}

async function latestBridgeSession(
  ctx: Ctx,
): Promise<BridgeSessionRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.bridgeSessions)
    .orderBy(desc(schema.bridgeSessions.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

async function bridgeView(
  ctx: Ctx,
  row: BridgeSessionRow,
): Promise<BridgeView> {
  const db = ctx.db<typeof schema>();
  const commands = await db
    .select()
    .from(schema.bridgeCommands)
    .where(eq(schema.bridgeCommands.sessionId, row.id))
    .orderBy(desc(schema.bridgeCommands.id))
    .limit(10);
  return {
    sessionId: row.id,
    status: row.status,
    pageUrl: row.pageUrl,
    pageTitle: row.pageTitle,
    note: row.note,
    frameUrl: row.frameBlobKey
      ? await ctx.blobs.getUrl(row.frameBlobKey)
      : null,
    frameSeq: row.frameSeq,
    frameAt: row.frameAt ? row.frameAt.getTime() : null,
    heartbeatAt: row.heartbeatAt ? row.heartbeatAt.getTime() : null,
    lastResultAt: row.lastResultAt ? row.lastResultAt.getTime() : null,
    commands: commands.reverse().map((c) => ({
      id: c.id,
      text: c.text,
      status: c.status,
      result: c.result,
      createdAt: c.createdAt.getTime(),
    })),
  };
}

/** A bridge whose task died must not keep showing its last frame as
 * live: when the heartbeat is stale, ask the task registry and settle
 * the session to error/stopped with the real reason. */
async function reconcileBridgeSession(
  ctx: Ctx,
  row: BridgeSessionRow,
): Promise<BridgeSessionRow> {
  if (!["starting", "live", "waiting_login", "working", "stopping"].includes(row.status)) {
    return row;
  }
  const heartbeatAge = row.heartbeatAt
    ? Date.now() - row.heartbeatAt.getTime()
    : Date.now() - row.createdAt.getTime();
  if (heartbeatAge < 45_000) return row;
  if (!row.taskId) return row;
  let st: Awaited<ReturnType<typeof ctx.agent.status>>;
  try {
    st = await ctx.agent.status(row.taskId);
  } catch {
    return row;
  }
  if (st.status === "running" || st.status === "queued") return row;
  const reason = (st.failureReason ?? st.finalResponse ?? "")
    .trim()
    .slice(0, 200);
  const db = ctx.db<typeof schema>();
  const settled =
    row.status === "stopping"
      ? { status: "stopped" as const, note: "桥接已停止" }
      : {
          status: "error" as const,
          note:
            reason && reason !== "expected_return_action_missing"
              ? `桥接任务已结束：${reason}。点「重新连接」再试。`
              : "桥接任务已结束且没有继续回传画面。点「重新连接」再试。",
        };
  const [updated] = await db
    .update(schema.bridgeSessions)
    .set({ ...settled, updatedAt: new Date() })
    .where(eq(schema.bridgeSessions.id, row.id))
    .returning();
  // Commands the dead task never finished must not hang as running.
  await db
    .update(schema.bridgeCommands)
    .set({ status: "failed", result: "桥接已断开，这条指令没有执行完", updatedAt: new Date() })
    .where(
      and(
        eq(schema.bridgeCommands.sessionId, row.id),
        inArray(schema.bridgeCommands.status, ["pending", "running"]),
      ),
    );
  return updated ?? row;
}

export const Actions = {
  getBoard: defineAction({
    privileged: [
      Privileged.startExternalGen,
      Privileged.checkExternalGen,
      Privileged.claimGenFile,
    ],
    description:
      "Returns one canvas board: all nodes, edges, the saved viewport, a fresh display URL for every media node's stored blob, and all generation jobs. Without boardId it returns the first board (creating one when none exists).",
    request: z.object({
      boardId: z.number().int().positive().optional(),
    }),
    response: boardViewSchema,
    async handler(ctx, args): Promise<BoardView> {
      const db = ctx.db<typeof schema>();
      if (args.boardId != null) {
        const rows = await db
          .select()
          .from(schema.boards)
          .where(eq(schema.boards.id, args.boardId))
          .limit(1);
        if (rows[0]) return boardViewFor(ctx, rows[0]);
      }
      return boardViewFor(ctx, await firstBoard(ctx));
    },
  }),

  listBoards: defineAction({
    description:
      "Lists every canvas board (id, name, node count, last-updated time) for the board switcher.",
    request: z.object({}),
    response: z.object({ boards: z.array(boardSummarySchema) }),
    async handler(ctx): Promise<{ boards: BoardSummary[] }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.boards)
        .orderBy(asc(schema.boards.id));
      return {
        boards: rows.map((b) => {
          let nodeCount = 0;
          try {
            const parsed: unknown = JSON.parse(b.doc);
            if (
              parsed !== null &&
              typeof parsed === "object" &&
              Array.isArray((parsed as { nodes?: unknown }).nodes)
            ) {
              nodeCount = (parsed as { nodes: unknown[] }).nodes.length;
            }
          } catch {
            nodeCount = 0;
          }
          return {
            id: b.id,
            name: b.name,
            nodeCount,
            updatedAt: b.updatedAt.getTime(),
          };
        }),
      };
    },
  }),

  createBoard: defineAction({
    description:
      "Creates a new empty canvas board and returns its id and name, so the client can switch straight to it.",
    request: z.object({
      name: z.string().trim().min(1).max(60).optional(),
    }),
    response: z.object({ id: z.number(), name: z.string() }),
    async handler(ctx, args): Promise<{ id: number; name: string }> {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.boards.id })
        .from(schema.boards);
      const name = args.name ?? `画布 ${existing.length + 1}`;
      const inserted = await db
        .insert(schema.boards)
        .values({ name, doc: EMPTY_DOC })
        .returning();
      const board = inserted[0];
      if (!board) throw new Error("无法创建画布");
      ctx.invalidateQueries(["boards"]);
      return { id: board.id, name: board.name };
    },
  }),

  deleteBoard: defineAction({
    description:
      "Deletes one canvas board together with its generation job rows. Refuses to delete the last remaining board.",
    request: z.object({ boardId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const all = await db.select({ id: schema.boards.id }).from(schema.boards);
      if (all.length <= 1) {
        throw new Error("至少要保留一个画布，不能删除最后一个");
      }
      await db
        .delete(schema.genJobs)
        .where(eq(schema.genJobs.boardId, args.boardId));
      await db
        .delete(schema.boards)
        .where(eq(schema.boards.id, args.boardId));
      ctx.invalidateQueries({ queryKeys: [["boards"], ["board"]] });
      return { ok: true as const };
    },
  }),

  saveBoard: defineAction({
    description:
      "Replaces the whole canvas document (nodes + edges + viewport) for a board. Called by the client's debounced autosave.",
    request: z.object({
      boardId: z.number().int().positive(),
      nodes: docSchema.shape.nodes,
      edges: z.array(edgeSchema).max(4000),
      viewport: viewportSchema,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      // Never let a stale client save resurrect a node state its job has
      // already moved past (e.g. "generating" for a failed job): reconcile
      // the incoming nodes against the board's jobs before storing.
      const jobRows = await db
        .select()
        .from(schema.genJobs)
        .where(eq(schema.genJobs.boardId, args.boardId))
        .orderBy(asc(schema.genJobs.createdAt));
      const { nodes } = reconcileNodesWithJobs(args.nodes, jobRows);
      const doc = JSON.stringify({
        nodes,
        edges: args.edges,
        viewport: args.viewport,
      });
      await db
        .update(schema.boards)
        .set({ doc, updatedAt: new Date() })
        .where(eq(schema.boards.id, args.boardId));
      return { ok: true as const };
    },
  }),

  renameBoard: defineAction({
    description: "Renames the canvas board.",
    request: z.object({
      boardId: z.number().int().positive(),
      name: z.string().trim().min(1).max(60),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.boards)
        .set({ name: args.name, updatedAt: new Date() })
        .where(eq(schema.boards.id, args.boardId));
      ctx.invalidateQueries(["boards"]);
      return { ok: true as const };
    },
  }),

  uploadImage: defineAction({
    description:
      "Stores one uploaded image (JPEG/PNG/WebP/GIF, base64) in blob storage and returns its blob key and display URL so the client can place it as an image node.",
    request: z.object({
      dataBase64: z.string().min(1).max(14_000_000),
      mimeType: z.string().min(1).max(100),
    }),
    response: z.object({ blobKey: z.string(), url: z.string() }),
    async handler(ctx, args) {
      const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
      if (!allowed.includes(args.mimeType)) {
        throw new Error("只支持 JPG、PNG、WebP、GIF 图片");
      }
      const bytes = Buffer.from(args.dataBase64, "base64");
      if (bytes.length === 0) throw new Error("图片数据为空");
      if (bytes.length > 10 * 1024 * 1024) {
        throw new Error("图片超过 10MB，请压缩后再上传");
      }
      const ext =
        args.mimeType === "image/png"
          ? "png"
          : args.mimeType === "image/webp"
            ? "webp"
            : args.mimeType === "image/gif"
              ? "gif"
              : "jpg";
      const blobKey = `canvas-images/${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 10)}.${ext}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: args.mimeType });
      const url = await ctx.blobs.getUrl(blobKey);
      return { blobKey, url };
    },
  }),

  uploadVideo: defineAction({
    description:
      "Stores one uploaded video (MP4/WebM/MOV, base64, up to 20MB) in blob storage and returns its blob key and display URL so the client can place it as a video node.",
    request: z.object({
      dataBase64: z.string().min(1).max(28_000_000),
      mimeType: z.string().min(1).max(100),
    }),
    response: z.object({ blobKey: z.string(), url: z.string() }),
    async handler(ctx, args) {
      const allowed = ["video/mp4", "video/webm", "video/quicktime"];
      if (!allowed.includes(args.mimeType)) {
        throw new Error("只支持 MP4、WebM、MOV 视频");
      }
      const bytes = Buffer.from(args.dataBase64, "base64");
      if (bytes.length === 0) throw new Error("视频数据为空");
      if (bytes.length > 20 * 1024 * 1024) {
        throw new Error("视频超过 20MB，请压缩后再上传");
      }
      const ext =
        args.mimeType === "video/webm"
          ? "webm"
          : args.mimeType === "video/quicktime"
            ? "mov"
            : "mp4";
      const blobKey = `canvas-videos/${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 10)}.${ext}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: args.mimeType });
      const url = await ctx.blobs.getUrl(blobKey);
      return { blobKey, url };
    },
  }),

  uploadVideoChunk: defineAction({
    description:
      "Appends one ≤450KB slice of a chunked video upload (a finished 短剧 episode, a canvas 合成导出， or a stored WebM being converted for download) to a staging file on the host, so the phone never holds the whole film as one base64 string. Call with append=false for the first slice, then append=true; finish with finishVideoUpload (already MP4) or startVideoTranscode (WebM/MOV → MP4).",
    privileged: [Privileged.stageUploadChunk],
    request: z.object({
      uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
      ext: z.enum(["webm", "mp4", "mov"]),
      dataBase64: z.string().min(1).max(900_000),
      append: z.boolean(),
      maxBytes: z.number().int().positive().max(64 * 1024 * 1024).optional(),
    }),
    response: z.object({ bytes: z.number() }),
    async handler(ctx, args) {
      return ctx.executePrivileged(Privileged.stageUploadChunk, {
        inboxDir: `${ctx.spaceDir}/gen-inbox`,
        uploadId: args.uploadId,
        ext: args.ext,
        dataBase64: args.dataBase64,
        append: args.append,
        maxBytes: args.maxBytes,
      });
    },
  }),

  finishVideoUpload: defineAction({
    description:
      "Claims the assembled chunked video upload (see uploadVideoChunk) host-side and stores it as a blob, returning its blob key and display URL. Used by the 短剧 production dialog to save a concatenated episode without a whole-film base64 payload.",
    privileged: [Privileged.claimGenFile],
    request: z.object({
      uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
      mimeType: z.enum(["video/webm", "video/mp4", "video/quicktime"]),
    }),
    response: z.object({ blobKey: z.string(), url: z.string() }),
    async handler(ctx, args) {
      const ext =
        args.mimeType === "video/webm"
          ? "webm"
          : args.mimeType === "video/quicktime"
            ? "mov"
            : "mp4";
      const claimed = await ctx.executePrivileged(Privileged.claimGenFile, {
        inboxDir: `${ctx.spaceDir}/gen-inbox`,
        fileName: `${args.uploadId}.${ext}`,
        maxBytes: 48 * 1024 * 1024,
      });
      const bytes = Buffer.from(claimed.dataBase64, "base64");
      if (bytes.length === 0) throw new Error("成片数据为空");
      const blobKey = `canvas-videos/${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 10)}.${ext}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: args.mimeType });
      const url = await ctx.blobs.getUrl(blobKey);
      return { blobKey, url };
    },
  }),

  startVideoTranscode: defineAction({
    description:
      "Starts a background server-side transcode of a staged WebM/MOV upload (see uploadVideoChunk) into a real MP4 (H.264 + AAC, faststart) with ffmpeg on the host, returning a transcodeId to poll with finishVideoTranscode. Used whenever an exported/downloaded video is not already MP4, so every video the user saves is MP4 without the phone transcoding or holding the film in memory.",
    privileged: [Privileged.startMp4Transcode],
    request: z.object({
      uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
      ext: z.enum(["webm", "mov", "mp4"]),
    }),
    response: z.object({ transcodeId: z.string() }),
    async handler(ctx, args) {
      const transcodeId = `job-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      await ctx.executePrivileged(Privileged.startMp4Transcode, {
        inboxDir: `${ctx.spaceDir}/gen-inbox`,
        uploadId: args.uploadId,
        ext: args.ext,
        transcodeId,
      });
      return { transcodeId };
    },
  }),

  finishVideoTranscode: defineAction({
    description:
      "Polls a background MP4 transcode started by startVideoTranscode: while running returns status running; when done, claims the finished MP4 host-side, stores it as a blob (idempotently, under a key derived from the transcodeId) and returns its blob key and display URL for playback/download; on failure returns the verbatim ffmpeg-side reason.",
    privileged: [Privileged.checkMp4Transcode, Privileged.claimGenFile],
    request: z.object({
      transcodeId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
    }),
    response: z.object({
      status: z.enum(["running", "done", "failed"]),
      blobKey: z.string().nullable(),
      url: z.string().nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const blobKey = `canvas-videos/mp4-${args.transcodeId}.mp4`;
      // Idempotent finish: a retry after the blob landed (response
      // lost, page reloaded) returns the stored MP4 instead of
      // re-claiming a file that is already gone.
      if (await ctx.blobs.head(blobKey)) {
        return {
          status: "done" as const,
          blobKey,
          url: await ctx.blobs.getUrl(blobKey),
          error: null,
        };
      }
      const check = await ctx.executePrivileged(
        Privileged.checkMp4Transcode,
        {
          inboxDir: `${ctx.spaceDir}/gen-inbox`,
          transcodeId: args.transcodeId,
        },
      );
      if (check.state === "running") {
        return { status: "running" as const, blobKey: null, url: null, error: null };
      }
      if (check.state === "missing") {
        return {
          status: "failed" as const,
          blobKey: null,
          url: null,
          error: "转 MP4 的任务记录丢失，重新导出再试",
        };
      }
      if (check.state === "failed") {
        return {
          status: "failed" as const,
          blobKey: null,
          url: null,
          error: check.error ?? "转 MP4 失败，再试一次",
        };
      }
      const claimed = await ctx.executePrivileged(Privileged.claimGenFile, {
        inboxDir: `${ctx.spaceDir}/gen-inbox`,
        fileName: `${args.transcodeId}.mp4`,
        maxBytes: 48 * 1024 * 1024,
      });
      const bytes = Buffer.from(claimed.dataBase64, "base64");
      if (bytes.length === 0) throw new Error("转出的 MP4 数据为空");
      await ctx.blobs.put(blobKey, bytes, { contentType: "video/mp4" });
      return {
        status: "done" as const,
        blobKey,
        url: await ctx.blobs.getUrl(blobKey),
        error: null,
      };
    },
  }),

  uploadMediaChunk: defineAction({
    description:
      "Appends one ≤450KB slice of a stored media file the client is streaming back to the host for server-side processing (reference preparation, tail-frame extraction, thumbnail, episode concat). The client streams with a fetch reader and never decodes or holds the whole file — the phone-side decode/encode of references, thumbs and concat was the production crash peak. Finish by calling the processing action with the same uploadId.",
    privileged: [Privileged.stageUploadChunk],
    request: z.object({
      uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
      ext: z.enum(["webm", "mp4", "mov", "jpg", "png", "webp", "mp3", "wav", "m4a"]),
      dataBase64: z.string().min(1).max(900_000),
      append: z.boolean(),
    }),
    response: z.object({ bytes: z.number() }),
    async handler(ctx, args) {
      return ctx.executePrivileged(Privileged.stageUploadChunk, {
        inboxDir: `${ctx.spaceDir}/gen-inbox`,
        uploadId: args.uploadId,
        ext: args.ext,
        dataBase64: args.dataBase64,
        append: args.append,
        maxBytes: 48 * 1024 * 1024,
      });
    },
  }),

  makeMediaThumb: defineAction({
    description:
      "Makes a ≤480px JPEG thumbnail on the server (ffmpeg) from a media file the client streamed up via uploadMediaChunk, stores it as a blob and returns its key/URL; when jobId is given the thumb is also recorded on that generation job so warehouse/dialog reads reuse it. The phone never decodes the original for a preview.",
    privileged: [Privileged.prepareStagedImage],
    request: z.object({
      uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
      ext: z.enum(["webm", "mp4", "mov", "jpg", "png", "webp"]),
      jobId: z.string().min(1).max(64).nullable().optional(),
    }),
    response: z.object({ blobKey: z.string(), url: z.string() }),
    async handler(ctx, args) {
      const prepared = await ctx.executePrivileged(
        Privileged.prepareStagedImage,
        {
          inboxDir: `${ctx.spaceDir}/gen-inbox`,
          uploadId: args.uploadId,
          ext: args.ext,
          mode: "thumb",
          maxEdge: 480,
        },
      );
      const bytes = Buffer.from(prepared.dataBase64, "base64");
      if (bytes.length === 0) throw new Error("缩略图生成失败");
      const blobKey = `thumbs/${args.uploadId}.jpg`;
      await ctx.blobs.put(blobKey, bytes, { contentType: "image/jpeg" });
      if (args.jobId) {
        const db = ctx.db<typeof schema>();
        await db
          .update(schema.genJobs)
          .set({ thumbBlobKey: blobKey })
          .where(eq(schema.genJobs.id, args.jobId));
      }
      return { blobKey, url: await ctx.blobs.getUrl(blobKey) };
    },
  }),

  startDramaConcat: defineAction({
    description:
      "Starts a background server-side episode concat （拼接成片） with ffmpeg: the client streamed each finished segment up via uploadMediaChunk, and the host hard-cuts them together (no black/fade inserted, each segment's baked-in black head/tail frames trimmed) into one H.264+AAC MP4. Poll finishDramaConcat. The phone only polls — it no longer decodes/re-records the whole episode, which was the heaviest crash peak.",
    privileged: [Privileged.startDramaConcat],
    request: z.object({
      segments: z
        .array(
          z.object({
            uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
            ext: z.enum(["webm", "mp4", "mov"]),
          }),
        )
        .min(2)
        .max(24),
    }),
    response: z.object({ concatId: z.string() }),
    async handler(ctx, args) {
      const concatId = `job-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      await ctx.executePrivileged(Privileged.startDramaConcat, {
        inboxDir: `${ctx.spaceDir}/gen-inbox`,
        concatId,
        segments: args.segments,
      });
      return { concatId };
    },
  }),

  finishDramaConcat: defineAction({
    description:
      "Polls a background episode concat started by startDramaConcat: while running returns status running with a progress note; when done, claims the finished MP4 host-side, stores it as a blob (idempotently, under a key derived from the concatId) and returns its blob key and display URL; on failure returns the verbatim reason.",
    privileged: [Privileged.checkDramaConcat, Privileged.claimGenFile],
    request: z.object({
      concatId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
    }),
    response: z.object({
      status: z.enum(["running", "done", "failed"]),
      blobKey: z.string().nullable(),
      url: z.string().nullable(),
      error: z.string().nullable(),
      note: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const blobKey = `canvas-videos/drama-final-${args.concatId}.mp4`;
      if (await ctx.blobs.head(blobKey)) {
        return {
          status: "done" as const,
          blobKey,
          url: await ctx.blobs.getUrl(blobKey),
          error: null,
          note: null,
        };
      }
      const check = await ctx.executePrivileged(
        Privileged.checkDramaConcat,
        {
          inboxDir: `${ctx.spaceDir}/gen-inbox`,
          concatId: args.concatId,
        },
      );
      if (check.state === "running") {
        return {
          status: "running" as const,
          blobKey: null,
          url: null,
          error: null,
          note: check.note,
        };
      }
      if (check.state === "missing") {
        return {
          status: "failed" as const,
          blobKey: null,
          url: null,
          error: "拼接任务记录丢失，重新拼接再试",
          note: null,
        };
      }
      if (check.state === "failed") {
        return {
          status: "failed" as const,
          blobKey: null,
          url: null,
          error: check.error ?? "拼接失败，再试一次",
          note: null,
        };
      }
      const claimed = await ctx.executePrivileged(Privileged.claimGenFile, {
        inboxDir: `${ctx.spaceDir}/gen-inbox`,
        fileName: `${args.concatId}.mp4`,
        maxBytes: 48 * 1024 * 1024,
      });
      const bytes = Buffer.from(claimed.dataBase64, "base64");
      if (bytes.length === 0) throw new Error("拼接出的成片数据为空");
      await ctx.blobs.put(blobKey, bytes, { contentType: "video/mp4" });
      ctx.invalidateQueries(["warehouse"]);
      return {
        status: "done" as const,
        blobKey,
        url: await ctx.blobs.getUrl(blobKey),
        error: null,
        note: null,
      };
    },
  }),

  reportCrash: defineAction({
    description:
      "Stores one client crash-forensics heartbeat record (previous session ended without a clean close: surface, step detail, JS heap, last error) so where the page died is readable server-side instead of only in the phone's localStorage. Idempotent per session start time.",
    request: z.object({
      startedAt: z.number().int().positive(),
      heartbeatAt: z.number().int().positive(),
      surface: z.string().max(40),
      detail: z.string().max(200),
      record: z.string().min(2).max(4000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      // Dedupe by startedAt, NOT heartbeatAt: the same dead session
      // arrives twice — once via this local-record upload (client
      // heartbeat time) and once via sessionStart's server copy
      // (server receive time, ~0.2s later) — so heartbeat dedupe
      // double-counted every crash (9 rows for 5 sessions,
      // 2026-12-17). startedAt is identical on both paths.
      const existing = await db
        .select({ id: schema.crashReports.id })
        .from(schema.crashReports)
        .where(eq(schema.crashReports.startedAt, args.startedAt))
        .limit(1);
      if (!existing.length) {
        await db.insert(schema.crashReports).values({
          startedAt: args.startedAt,
          heartbeatAt: args.heartbeatAt,
          surface: args.surface,
          detail: args.detail,
          record: args.record,
        });
      }
      return { ok: true };
    },
  }),

  getCrashReports: defineAction({
    description:
      "Lists recent client crash-forensics reports (newest first): when the previous session last heartbeat, which surface/step it was on, JS heap and last error — the evidence for diagnosing 闪退 instead of guessing.",
    request: z.object({
      limit: z.number().int().min(1).max(20).optional(),
    }),
    response: z.object({
      reports: z.array(
        z.object({
          id: z.number(),
          startedAt: z.number(),
          heartbeatAt: z.number(),
          surface: z.string(),
          detail: z.string(),
          record: z.string(),
          createdAt: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.crashReports)
        .orderBy(desc(schema.crashReports.id))
        .limit(args.limit ?? 10);
      return {
        reports: rows.map((r) => ({
          id: r.id,
          startedAt: r.startedAt,
          heartbeatAt: r.heartbeatAt,
          surface: r.surface,
          detail: r.detail,
          record: r.record,
          createdAt: r.createdAt.getTime(),
        })),
      };
    },
  }),

  getMemoryDiagnostics: defineAction({
    description:
      "Memory/storage evidence for the 闪退 diagnosis, split by side: server storage actually used (blob count/bytes by prefix and type, board document bytes, row counts, crash/session tallies) so it can be compared against the client's JS heap and decoded-media estimate. The platform publishes no storage quota or server process memory limit to this Space, so this reports measured usage only, never an invented cap.",
    request: z.object({}),
    response: z.object({
      blobCount: z.number(),
      blobBytes: z.number(),
      byPrefix: z.array(
        z.object({ name: z.string(), count: z.number(), bytes: z.number() }),
      ),
      byType: z.array(
        z.object({ name: z.string(), count: z.number(), bytes: z.number() }),
      ),
      boards: z.array(
        z.object({ name: z.string(), docBytes: z.number() }),
      ),
      counts: z.object({
        assets: z.number(),
        genJobs: z.number(),
        dramaSessions: z.number(),
        crashReports: z.number(),
        crashSessions: z.number(),
        clientSessions: z.number(),
        cleanSessions: z.number(),
      }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const blobs = await ctx.blobs.list();
      const agg = (keyOf: (b: (typeof blobs)[number]) => string) => {
        const map = new Map<string, { name: string; count: number; bytes: number }>();
        for (const b of blobs) {
          const name = keyOf(b);
          const row = map.get(name) ?? { name, count: 0, bytes: 0 };
          row.count += 1;
          row.bytes += b.sizeBytes;
          map.set(name, row);
        }
        return [...map.values()].sort((a, b) => b.bytes - a.bytes);
      };
      const boardRows = await db.select().from(schema.boards);
      const crashRows = await db
        .select({ startedAt: schema.crashReports.startedAt })
        .from(schema.crashReports);
      const sessionRows = await db
        .select({ clean: schema.clientSessions.clean })
        .from(schema.clientSessions);
      const count = async (rows: Promise<unknown[]>) => (await rows).length;
      return {
        blobCount: blobs.length,
        blobBytes: blobs.reduce((sum, b) => sum + b.sizeBytes, 0),
        byPrefix: agg((b) => b.key.split("/")[0] ?? b.key),
        byType: agg((b) => b.contentType),
        boards: boardRows.map((b) => ({
          name: b.name,
          docBytes: b.doc.length,
        })),
        counts: {
          assets: await count(db.select({ id: schema.assets.id }).from(schema.assets)),
          genJobs: await count(db.select({ id: schema.genJobs.id }).from(schema.genJobs)),
          dramaSessions: await count(
            db.select({ id: schema.dramaSessions.id }).from(schema.dramaSessions),
          ),
          crashReports: crashRows.length,
          crashSessions: new Set(crashRows.map((r) => r.startedAt)).size,
          clientSessions: sessionRows.length,
          cleanSessions: sessionRows.filter((r) => r.clean === 1).length,
        },
      };
    },
  }),

  // ---- client session heartbeat （闪退取证） ------------------------------
  // The localStorage crash log never produced a single server report
  // across many real crashes, so the heartbeat lives server-side now
  // (see client_sessions in schema.ts). sessionStart registers this
  // page load and judges the previous one: a session that stopped
  // heartbeating >25s ago without the clean-close signal died
  // abnormally (WebView killed / force-reloaded) and is copied into
  // crash_reports with its last surface/step/heap. The 25s grace
  // keeps a second live tab/device (heartbeat every ~15s) from
  // being misjudged; a crash reopened inside the grace window is
  // judged on the NEXT boot instead.
  sessionStart: defineAction({
    description:
      "Registers this page load's session heartbeat and judges the previous session: if it stopped heartbeating without a clean close, it is recorded as a crash report (last surface/step/heap) and returned so the home banner can show where it died. This is the server-side replacement for the localStorage crash log that never survived relaunches.",
    request: z.object({
      sessionId: z.string().min(8).max(80),
      startedAt: z.number().int().positive(),
      surface: z.string().max(40),
      detail: z.string().max(200),
      record: z.string().max(4000),
    }),
    response: z.object({
      ok: z.literal(true),
      previousCrash: z
        .object({
          startedAt: z.number(),
          heartbeatAt: z.number(),
          surface: z.string(),
          detail: z.string(),
          record: z.string(),
        })
        .nullable(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: true;
      previousCrash: {
        startedAt: number;
        heartbeatAt: number;
        surface: string;
        detail: string;
        record: string;
      } | null;
    }> {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const staleBefore = now - 25_000;
      const previous = await db
        .select()
        .from(schema.clientSessions)
        .where(
          and(
            ne(schema.clientSessions.id, args.sessionId),
            eq(schema.clientSessions.clean, 0),
            lt(schema.clientSessions.heartbeatAt, staleBefore),
          ),
        )
        .orderBy(desc(schema.clientSessions.heartbeatAt))
        .limit(5);
      let previousCrash: {
        startedAt: number;
        heartbeatAt: number;
        surface: string;
        detail: string;
        record: string;
      } | null = null;
      for (const row of previous) {
        // Copy into crash_reports once (dedupe by startedAt — the
        // local-record upload of the same session carries a client
        // heartbeat time ~0.2s off this server one), then mark the
        // session judged so it is never re-reported.
        const existing = await db
          .select({ id: schema.crashReports.id })
          .from(schema.crashReports)
          .where(eq(schema.crashReports.startedAt, row.startedAt))
          .limit(1);
        if (!existing.length) {
          await db.insert(schema.crashReports).values({
            startedAt: row.startedAt,
            heartbeatAt: row.heartbeatAt,
            surface: row.surface,
            detail: row.detail,
            record: row.record || "{}",
          });
        }
        await db
          .update(schema.clientSessions)
          .set({ clean: 2 })
          .where(eq(schema.clientSessions.id, row.id));
        if (!previousCrash) {
          previousCrash = {
            startedAt: row.startedAt,
            heartbeatAt: row.heartbeatAt,
            surface: row.surface,
            detail: row.detail,
            record: row.record,
          };
        }
      }
      await db
        .insert(schema.clientSessions)
        .values({
          id: args.sessionId,
          startedAt: args.startedAt,
          heartbeatAt: now,
          clean: 0,
          surface: args.surface,
          detail: args.detail,
          record: args.record,
        })
        .onConflictDoUpdate({
          target: schema.clientSessions.id,
          set: { heartbeatAt: now, surface: args.surface, detail: args.detail, record: args.record },
        });
      // Prune: keep the newest 20 sessions, drop the rest.
      const all = await db
        .select({ id: schema.clientSessions.id })
        .from(schema.clientSessions)
        .orderBy(desc(schema.clientSessions.heartbeatAt));
      const drop = all.slice(20).map((r) => r.id);
      if (drop.length) {
        await db
          .delete(schema.clientSessions)
          .where(inArray(schema.clientSessions.id, drop));
      }
      return { ok: true, previousCrash };
    },
  }),

  sessionHeartbeat: defineAction({
    description:
      "Updates this page load's session heartbeat (surface, step detail, JS heap, full record) so if the WebView is killed, the server holds where it died. Called every ~15s and on surface change; one small row update.",
    request: z.object({
      sessionId: z.string().min(8).max(80),
      surface: z.string().max(40),
      detail: z.string().max(200),
      heapUsedMB: z.number().int().min(0).max(100000).nullable(),
      record: z.string().max(4000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.clientSessions)
        .set({
          heartbeatAt: Date.now(),
          surface: args.surface,
          detail: args.detail,
          heapUsedMB: args.heapUsedMB,
          record: args.record,
        })
        .where(eq(schema.clientSessions.id, args.sessionId));
      return { ok: true };
    },
  }),

  sessionEnd: defineAction({
    description:
      "Marks this page load's session cleanly closed (pagehide beacon). A session without this signal that stops heartbeating is judged a crash on the next boot.",
    request: z.object({ sessionId: z.string().min(8).max(80) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.clientSessions)
        .set({ clean: 1, heartbeatAt: Date.now() })
        .where(eq(schema.clientSessions.id, args.sessionId));
      return { ok: true };
    },
  }),

  getVideoBlobUrl: defineAction({
    description:
      "Returns a fresh display/download URL for an MP4 video blob already in storage (e.g. a previously converted download cached by blob key), after verifying the key is one of this Space's canvas-videos MP4s and the blob exists.",
    request: z.object({
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({ url: z.string() }),
    async handler(ctx, args) {
      if (
        !/^canvas-videos\/[A-Za-z0-9._-]+\.mp4$/.test(args.blobKey) ||
        !(await ctx.blobs.head(args.blobKey))
      ) {
        throw new Error("找不到这个 MP4 文件");
      }
      return { url: await ctx.blobs.getUrl(args.blobKey) };
    },
  }),

  getDownloadBlobUrl: defineAction({
    description:
      "Resolves a stored media blob (canvas image/video/audio, library asset, or browser-imported image) to a fresh download URL with its exact byte size and content type, so the client's download center can show real progress, decide streaming vs direct download, and re-download after a crash from the persisted blob key alone.",
    request: z.object({
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({
      url: z.string(),
      sizeBytes: z.number(),
      contentType: z.string(),
    }),
    async handler(ctx, args) {
      if (
        !/^(canvas-images|canvas-videos|canvas-audio|library|browser-img)\/[A-Za-z0-9._-]+$/.test(
          args.blobKey,
        ) ||
        args.blobKey.includes("..")
      ) {
        throw new Error("找不到这个文件");
      }
      const head = await ctx.blobs.head(args.blobKey);
      if (!head) throw new Error("找不到这个文件，可能已被删除");
      return {
        url: await ctx.blobs.getUrl(args.blobKey),
        sizeBytes: head.sizeBytes,
        contentType: head.contentType,
      };
    },
  }),

  uploadAudio: defineAction({
    description:
      "Stores one uploaded audio file (MP3/WAV/M4A/OGG/WebM, base64, up to 20MB) in blob storage and returns its blob key and display URL so the client can place it as an audio node (also used for audio extracted from a video node).",
    request: z.object({
      dataBase64: z.string().min(1).max(28_000_000),
      mimeType: z.string().min(1).max(100),
    }),
    response: z.object({ blobKey: z.string(), url: z.string() }),
    async handler(ctx, args) {
      const allowed: Record<string, string> = {
        "audio/mpeg": "mp3",
        "audio/wav": "wav",
        "audio/x-wav": "wav",
        "audio/mp4": "m4a",
        "audio/ogg": "ogg",
        "audio/webm": "webm",
      };
      const ext = allowed[args.mimeType.split(";")[0]?.trim() ?? ""];
      if (!ext) {
        throw new Error("只支持 MP3、WAV、M4A、OGG、WebM 音频");
      }
      const bytes = Buffer.from(args.dataBase64, "base64");
      if (bytes.length === 0) throw new Error("音频数据为空");
      if (bytes.length > 20 * 1024 * 1024) {
        throw new Error("音频超过 20MB，请压缩后再上传");
      }
      const blobKey = `canvas-audio/${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 10)}.${ext}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: args.mimeType });
      const url = await ctx.blobs.getUrl(blobKey);
      return { blobKey, url };
    },
  }),

  requestGeneration: defineAction({
    description:
      "Starts generation for one gen node. Default (no providerId) is Muse built-in: composes the prompt from the node plus its wired-in reference nodes; standard-tier images without wired references generate inline, videos / referenced images / high-tier images queue to a spawned Muse task that calls back completeGeneration. With providerId, the job instead goes to that external platform （外接模型 API: OpenAI, Gemini, fal, 火山， relays…) using the user's stored key: all platform traffic runs in a background runner (a synchronous image API can take minutes, past the 30s action budget) and getJobStatuses polls it to completion. Wired reference images are passed to the platform as real image inputs either way.",
    privileged: [
      Privileged.stageGenRefImages,
      Privileged.prepareStagedImage,
      Privileged.providerHttp,
      Privileged.signKlingJwt,
      Privileged.startExternalGen,
      Privileged.checkExternalGen,
      Privileged.claimGenFile,
    ],
    request: z.object({
      boardId: z.number().int().positive(),
      nodeId: z.string().min(1).max(64),
      // External provider row id; absent/null = Muse built-in.
      providerId: z.number().int().positive().nullable().optional(),
      kind: z.enum(["image", "video"]),
      prompt: z.string().trim().min(1).max(4000),
      aspect: z.enum(ASPECTS),
      // Resolution tier from the node's panel setting; absent = the
      // pre-tier behavior ("standard", generator-native output).
      resolution: z.enum(["standard", "high", "ultra"]).optional(),
      durationSec: z
        .number()
        .int()
        .refine((v) => (DURATIONS as readonly number[]).includes(v), {
          message: "时长只能选 5/10/15/20/30 秒",
        })
        .nullable(),
      refTexts: z.array(z.string().max(2000)).max(10),
      refImages: z
        .array(
          z.object({
            dataBase64: z.string().min(1).max(6_000_000),
            mimeType: z.string().min(1).max(100),
          }),
        )
        .max(20),
      // Synced-audio choices (Video 2): 对白/环境声/配乐. Absent =
      // default 对白+环境声 for video; ignored for images.
      audioOpts: z
        .array(z.enum(["dialogue", "ambient", "music"]))
        .max(3)
        .nullable()
        .optional(),
      // "extend" （延长片段） / "edit" （文字改视频）: the wired source
      // clip travels as a reference video and the prompt describes
      // the continuation / the change.
      genMode: z.enum(["normal", "extend", "edit"]).nullable().optional(),
      // Reference videos / audio clips the client streamed up via
      // uploadMediaChunk (Video 2 takes up to 5 of each). The files
      // already sit in gen-inbox; the spawned task passes them to
      // the generation tool as video/audio inputs. Built-in only —
      // external platforms get a readable refusal below.
      refVideos: z
        .array(
          z.object({
            uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
            ext: z.enum(["webm", "mp4", "mov"]),
          }),
        )
        .max(5)
        .optional(),
      refAudios: z
        .array(
          z.object({
            uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
            ext: z.enum(["mp3", "wav", "m4a"]),
          }),
        )
        .max(5)
        .optional(),
      // Server-prepared references: media the client streamed up via
      // uploadMediaChunk (≤450KB slices, never decoded on the phone);
      // ffmpeg here downscales each to a ≤1280px JPEG reference.
      // tailFrameUpload is the previous segment video — its last
      // frame becomes reference #1 （收尾帧对上）. Drama production
      // uses these exclusively; canvas nodes keep refImages.
      stagedRefs: z
        .array(
          z.object({
            uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
            ext: z.enum(["webm", "mp4", "mov", "jpg", "png", "webp"]),
          }),
        )
        .max(20)
        .optional(),
      tailFrameUpload: z
        .object({
          uploadId: z.string().regex(/^job-[a-z0-9]+-[a-z0-9]+$/).max(64),
          ext: z.enum(["webm", "mp4", "mov"]),
        })
        .nullable()
        .optional(),
    }),
    response: jobViewSchema,
    async handler(ctx, args): Promise<JobView> {
      const db = ctx.db<typeof schema>();
      const jobId = `job-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;

      // Compose the effective prompt: own prompt + wired reference texts +
      // vision descriptions of wired reference images.
      let effective = args.prompt;
      const refTextBlock = args.refTexts
        .map((t) => t.trim())
        .filter(Boolean)
        .join("\n");
      if (refTextBlock) {
        effective += `\n\n参考文字（来自连线节点）：\n${refTextBlock}`;
      }
      // ONE canonical, ordered reference list drives everything below:
      // vision descriptions, staged files, and the spawned task's
      // message all number references by their position in this list.
      // They used to be numbered by two different sublists — descriptions
      // by position among JPEG/PNG only, files by position among
      // JPEG/PNG/WebP — so in a mixed-format set "参考图 1" in the
      // prompt text described a different picture than 参考图 1 the
      // file, and the generator anchored on the wrong image. That is
      // the multi-reference （多参） bug. A reference in a format nothing
      // downstream can consume fails the request loudly instead of
      // vanishing from the list.
      const inlineRefs = args.refImages.filter(
        (r) =>
          r.mimeType === "image/jpeg" ||
          r.mimeType === "image/png" ||
          r.mimeType === "image/webp",
      );
      if (inlineRefs.length !== args.refImages.length) {
        throw new Error(
          "有一张连线参考图的格式不受支持（只支持 JPG、PNG、WebP），已停止生成。换一张图再试。",
        );
      }
      // Server-prepared references (drama production): ffmpeg
      // downscales each streamed-up original / extracts the tail
      // frame here, so the phone never decoded any of them. Order
      // is canonical: tail frame first, then staged refs, then any
      // inline refs. A preparation failure stops the request loudly
      // — generating unanchored is worse than not generating.
      const preparedRefs: { dataBase64: string; mimeType: string }[] = [];
      if (args.tailFrameUpload) {
        const tail = await ctx.executePrivileged(
          Privileged.prepareStagedImage,
          {
            inboxDir: `${ctx.spaceDir}/gen-inbox`,
            uploadId: args.tailFrameUpload.uploadId,
            ext: args.tailFrameUpload.ext,
            mode: "tail",
            maxEdge: 1280,
          },
        );
        preparedRefs.push(tail);
      }
      for (const staged of args.stagedRefs ?? []) {
        const ref = await ctx.executePrivileged(
          Privileged.prepareStagedImage,
          {
            inboxDir: `${ctx.spaceDir}/gen-inbox`,
            uploadId: staged.uploadId,
            ext: staged.ext,
            mode: "ref",
            maxEdge: 1280,
          },
        );
        preparedRefs.push(ref);
      }
      const canonicalRefs = [...preparedRefs, ...inlineRefs].slice(0, 20);

      // External platforms keep the pre-Video-2 envelope: 5/10s,
      // ≤6 reference images, no reference video/audio. Refuse
      // loudly instead of letting a platform silently remap a 30s
      // request or drop references.
      if (args.providerId != null) {
        if (
          args.kind === "video" &&
          args.durationSec != null &&
          !(EXTERNAL_DURATIONS as readonly number[]).includes(
            args.durationSec,
          )
        ) {
          throw new Error(
            `外接平台时长只开放 5/10 秒（各平台上限不同），${args.durationSec} 秒长段请切回 Muse 内置（Video 2）生成。`,
          );
        }
        if (canonicalRefs.length > 6) {
          throw new Error(
            `外接平台参考图最多 6 张（现在连了 ${canonicalRefs.length} 张）；减到 6 张以内，或切回 Muse 内置（最多 20 张）。`,
          );
        }
        if ((args.refVideos?.length ?? 0) > 0 || (args.refAudios?.length ?? 0) > 0) {
          throw new Error(
            "参考视频/参考音频只有 Muse 内置（Video 2）能用，外接平台不支持。切回内置，或断开视频/音频连线再生成。",
          );
        }
      }

      // ---- external provider path （外接模型 API） --------------------
      // The reference pictures go to the platform as real image
      // inputs (data URLs / multipart), so no vision-description
      // fold-in is needed. The submit itself runs in the
      // background privileged runner (see advanceExternalJob):
      // synchronous image APIs take longer than an action request
      // is allowed to live.
      if (args.providerId != null) {
        const providerRow = await loadProvider(ctx, args.providerId);
        if (!providerRow) {
          throw new Error(
            "选的平台配置不存在（可能已被删除）。在生成面板里重新选一个平台，或打开「模型 API」检查配置。",
          );
        }
        const preset = presetById(providerRow.presetId);
        if (preset && args.kind === "image" && !preset.supportsImage) {
          throw new Error(`${providerRow.name} 不支持生图，换个平台或切到视频`);
        }
        if (preset && args.kind === "video" && !preset.supportsVideo) {
          throw new Error(`${providerRow.name} 不支持生视频，换个平台或切到图片`);
        }
        const cfg = providerConfig(providerRow);
        const model =
          args.kind === "image" ? cfg.imageModel : cfg.videoModel;
        await db
          .update(schema.genJobs)
          .set({ status: "cancelled", updatedAt: new Date() })
          .where(
            and(
              eq(schema.genJobs.boardId, args.boardId),
              eq(schema.genJobs.nodeId, args.nodeId),
              inArray(schema.genJobs.status, ["queued", "generating"]),
            ),
          );
        const [extJob] = await db
          .insert(schema.genJobs)
          .values({
            id: jobId,
            boardId: args.boardId,
            nodeId: args.nodeId,
            kind: args.kind,
            prompt: effective,
            aspect: args.aspect,
            resolution: args.resolution ?? "standard",
            durationSec: args.durationSec,
            status: "generating",
            providerId: providerRow.id,
            providerName: providerRow.name,
            model: model || null,
          })
          .returning();
        if (!extJob) throw new Error("无法创建生成任务");
        await patchStoredNode(ctx, args.boardId, args.nodeId, {
          genStatus: "generating",
          jobId,
          genError: null,
        });
        try {
          // Background submit, never in-action: a synchronous
          // image platform can take minutes to answer and an
          // action request is killed at 30s — that mismatch is
          // exactly what failed the user's agnes generations.
          // The runner writes its outcome to gen-inbox;
          // advanceExternalJob polls it from getJobStatuses /
          // getBoard and lands the result on the node.
          await ctx.executePrivileged(Privileged.startExternalGen, {
            inboxDir: `${ctx.spaceDir}/gen-inbox`,
            jobId,
            mode: "submit",
            cfg,
            input: {
              kind: args.kind,
              prompt: effective,
              aspect: args.aspect,
              durationSec: args.durationSec,
              resolution: args.resolution ?? "standard",
              refImages: canonicalRefs,
            },
          });
          const [pending] = await db
            .update(schema.genJobs)
            .set({
              externalTaskId: "bg-submit",
              // Backdate updatedAt so the first client poll (4s)
              // already checks the runner instead of throttling.
              updatedAt: new Date(Date.now() - 9000),
            })
            .where(
              and(
                eq(schema.genJobs.id, jobId),
                eq(schema.genJobs.status, "generating"),
              ),
            )
            .returning();
          return await jobView(ctx, pending ?? extJob);
        } catch (err) {
          const message =
            err instanceof Error ? err.message : "外部平台生成失败";
          const failed = await failJob(ctx, extJob, message);
          return await jobView(ctx, failed);
        }
      }
      // Vision can only read JPEG/PNG; describe that subset but label
      // each description with its CANONICAL number so text and files
      // stay in lockstep.
      // Describe at most the first 8 references in text — the files
      // themselves all reach the generator; describing 20 images in
      // one inference call is slow and the tail descriptions add
      // little once the pictures are attached.
      const describable = canonicalRefs
        .slice(0, 8)
        .map((r, i) => ({ ref: r, n: i + 1 }))
        .filter(
          ({ ref }) =>
            ref.mimeType === "image/jpeg" || ref.mimeType === "image/png",
        );
      if (describable.length) {
        try {
          const described = await ctx.inference.complete(
            "逐张用一两句中文描述每张参考图片的主体、风格、配色和构图，供后续生成模型作为视觉参考。描述顺序必须与图片顺序一一对应：有几张图就输出几条描述。只输出描述本身。",
            {
              schema: z.object({
                descriptions: z.array(z.string().max(400)).max(8),
              }),
              images: describable.map(({ ref, n }) => ({
                dataBase64: ref.dataBase64,
                mimeType: ref.mimeType as "image/jpeg" | "image/png",
                caption: `参考图 ${n}`,
              })),
            },
          );
          if (described.descriptions.length) {
            const labeled = described.descriptions.map(
              (d, i) => `参考图 ${describable[i]?.n ?? i + 1}：${d}`,
            );
            effective += `\n\n参考图片（来自连线节点，共 ${canonicalRefs.length} 张）：\n${labeled.join("\n")}`;
          }
        } catch {
          // Vision description is best-effort; generation proceeds without it.
        }
      }
      const tier: ResolutionTier = args.resolution ?? "standard";
      const videoTarget = videoTargetFor(args.aspect, tier);
      const imageTarget = imageTargetFor(args.aspect, tier);
      if (args.kind === "video") {
        const secs = args.durationSec ?? 5;
        effective += `\n\n画幅比例 ${args.aspect}（${videoTarget.w}×${videoTarget.h}），时长 ${secs} 秒，一条生成完成。`;
        if (secs >= 15) {
          effective += `这是长段多镜头：按提示词里的分镜时间轴在段内自然切镜（没有时间轴就按内容拆 3-6 个镜头），人物、场景、光线跨镜保持一致，不要拆成多条拼接。`;
        }
        const audio = args.audioOpts ?? ["dialogue", "ambient"];
        const audioParts: string[] = [];
        if (audio.includes("dialogue"))
          audioParts.push("对白与画面同步生成、口型对上（提示词里的台词逐句说全）");
        if (audio.includes("ambient"))
          audioParts.push("环境声与画面同步（与场景一致的雨声/门铃/脚步/市集声等）");
        if (audio.includes("music"))
          audioParts.push("配乐与画面情绪同步、不盖过对白");
        effective += audioParts.length
          ? `\n同步声音：${audioParts.join("；")}。`
          : `\n声音：无对白、无配乐，只保留必要的现场声。`;
        if (args.genMode === "extend") {
          effective += `\n延长片段：参考视频是上一段成片，从它的结尾状态（人物位置姿态、构图、光线、声音氛围）无缝继续往下演，不要重演上一段内容，不要跳切换机位开场。`;
        } else if (args.genMode === "edit") {
          effective += `\n文字改视频：参考视频是原片，按上面的文字要求修改；没要求改的人物、场景、动作、镜头和声音尽量保持原样。`;
        }
      } else if (imageTarget) {
        effective += `\n\n输出分辨率：${tier === "ultra" ? "超清 4K" : "高清 2K"}，目标尺寸 ${imageTarget.w}×${imageTarget.h} 像素，细节丰富、锐利清晰。`;
      }

      // One live job per node: a new request supersedes any still-pending
      // job for the same node. Duplicate starts used to pile up parallel
      // Muse tasks for one node (5 jobs in 5 seconds on 2026-12-03, from
      // repeated 生成 clicks while the first request was still staging
      // references): the tasks contended, one failed with a bare
      // "视频生成失败", and results landed out of order while the node
      // tracked only the last click — reading as both "总是报错" and
      // "卡住了". Cancelling the predecessors here makes the newest
      // request the only live one no matter how the request arrived;
      // a superseded task's late completeGeneration is rejected as
      // cancelled and its failGeneration is a no-op, so it can never
      // clobber the node afterwards.
      await db
        .update(schema.genJobs)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(
          and(
            eq(schema.genJobs.boardId, args.boardId),
            eq(schema.genJobs.nodeId, args.nodeId),
            inArray(schema.genJobs.status, ["queued", "generating"]),
          ),
        );

      const inserted = await db
        .insert(schema.genJobs)
        .values({
          id: jobId,
          boardId: args.boardId,
          nodeId: args.nodeId,
          kind: args.kind,
          prompt: effective,
          aspect: args.aspect,
          resolution: tier,
          durationSec: args.durationSec,
          // Only the inline image path starts out "generating"; bridged
          // jobs (all videos, images with references, high-tier
          // images) start "queued" until their Muse task is spawned
          // below.
          status:
            args.kind === "image" &&
            canonicalRefs.length === 0 &&
            tier === "standard"
              ? "generating"
              : "queued",
        })
        .returning();
      const job = inserted[0];
      if (!job) throw new Error("无法创建生成任务");
      await patchStoredNode(ctx, args.boardId, args.nodeId, {
        genStatus: "generating",
        jobId,
        genError: null,
      });

      if (
        args.kind === "image" &&
        canonicalRefs.length === 0 &&
        tier === "standard"
      ) {
        // Inline fast path — only for standard-tier images with NO
        // wired reference pictures. ctx.tool.generate_media accepts a
        // text prompt only, so the moment references are wired in, this
        // path would silently degrade them to the vision descriptions
        // folded into the prompt text （图生图没用上原图）. Referenced
        // images take the spawned-task bridge below, like videos — and
        // so do high/ultra-tier images, because the inline generator
        // returns its native ~2048px long edge no matter what the
        // prompt asks for; only the bridge can measure the result and
        // upscale it to the tier's target size.
        try {
          const media = await ctx.tool.generate_media(effective, {
            orientation: orientationFor(args.aspect),
          });
          // Status-guarded: if a newer request superseded this job while
          // the inline generation ran, the job is cancelled now and this
          // late result must not resurrect it or touch the node.
          const [updated] = await db
            .update(schema.genJobs)
            .set({
              status: "done",
              resultBlobKey: media.blobKey,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.genJobs.id, jobId),
                eq(schema.genJobs.status, "generating"),
              ),
            )
            .returning();
          if (!updated) {
            const rows = await db
              .select()
              .from(schema.genJobs)
              .where(eq(schema.genJobs.id, jobId))
              .limit(1);
            return await jobView(ctx, rows[0] ?? job);
          }
          await patchStoredNode(ctx, args.boardId, args.nodeId, {
            blobKey: media.blobKey,
            genStatus: "done",
            genError: null,
          });
          return await jobView(ctx, updated);
        } catch (err) {
          const message =
            err instanceof Error ? err.message : "图片生成失败，请重试";
          const [updated] = await db
            .update(schema.genJobs)
            .set({ status: "failed", error: message, updatedAt: new Date() })
            .where(
              and(
                eq(schema.genJobs.id, jobId),
                eq(schema.genJobs.status, "generating"),
              ),
            )
            .returning();
          if (!updated) {
            // Superseded while generating; report the job's real
            // (cancelled) state instead of this stale failure.
            const rows = await db
              .select()
              .from(schema.genJobs)
              .where(eq(schema.genJobs.id, jobId))
              .limit(1);
            return await jobView(ctx, rows[0] ?? job);
          }
          await patchStoredNodeIfTracking(
            ctx,
            args.boardId,
            args.nodeId,
            jobId,
            { genStatus: "failed", genError: message },
          );
          return await jobView(ctx, updated);
        }
      }

      // Bridge path: hand off to a Muse task that generates with the
      // agent's media tools and calls back completeGeneration /
      // failGeneration. All videos take this path; images take it when
      // reference pictures are wired in （图生图）, because only the
      // agent's media tools can receive the references as image inputs.
      // Delivery is by FILE, not by value: the task copies the finished
      // media into this Space's gen-inbox directory on the host and
      // calls completeGeneration with just the file name; a privileged
      // handler reads the bytes host-side. The previous design — pasting
      // the video's base64 into the action call — failed in production:
      // the task generated the video fine, then reported the base64 was
      // too large to pass through a tool call, and the node stuck forever.
      const inboxDir = `${ctx.spaceDir}/gen-inbox`;

      // Reference images must reach the generator as actual image
      // inputs, not only as the vision descriptions folded into the
      // prompt text above — with text alone the generator never sees
      // the wired-in picture and the result comes out unrelated to it
      // (the user's complaint, for video and image alike). Stage the
      // bytes as files in the gen-inbox (the same host directory the
      // finished media travels back on) and hand the task their paths,
      // in canonical order. If staging fails — or lands fewer files
      // than references sent — fail the job loudly instead of silently
      // generating with missing references.
      let refFilePaths: string[] = [];
      if (canonicalRefs.length) {
        try {
          // One reference at a time, each staged in small chunks with
          // per-chunk retries on transient transport errors (see
          // stageOneRefImage): the old single call shipped every
          // reference's base64 in one request and a single
          // "read ECONNRESET" killed two multi-reference video jobs in
          // a row before generation even started — and per-image calls
          // alone still left a 3.5MB single-image request to die the
          // same way, which is why staging now chunks.
          const fileNames: string[] = [];
          for (let i = 0; i < canonicalRefs.length; i++) {
            const r = canonicalRefs[i];
            if (!r) continue;
            fileNames.push(
              await stageOneRefImage(ctx, {
                inboxDir,
                jobId,
                index: i,
                dataBase64: r.dataBase64,
                ext:
                  r.mimeType === "image/png"
                    ? "png"
                    : r.mimeType === "image/webp"
                      ? "webp"
                      : "jpg",
              }),
            );
          }
          if (fileNames.length !== canonicalRefs.length) {
            throw new Error(
              `参考图只成功写入 ${fileNames.length}/${canonicalRefs.length} 张`,
            );
          }
          refFilePaths = fileNames.map((n) => `${inboxDir}/${n}`);
        } catch (err) {
          const detail =
            err instanceof Error ? err.message : "写入参考图文件失败";
          const message = isTransientPrivilegedError(err)
            ? `参考图片传输时连接中断，自动重试后仍未成功（${detail}）。点「重新生成」再试一次。`
            : `参考图片没能传给生成任务：${detail}。点「重新生成」再试一次。`;
          const [updated] = await db
            .update(schema.genJobs)
            .set({ status: "failed", error: message, updatedAt: new Date() })
            .where(
              and(
                eq(schema.genJobs.id, jobId),
                inArray(schema.genJobs.status, ["queued", "generating"]),
              ),
            )
            .returning();
          if (!updated) {
            // Superseded while staging; the newer job owns the node now.
            const rows = await db
              .select()
              .from(schema.genJobs)
              .where(eq(schema.genJobs.id, jobId))
              .limit(1);
            return await jobView(ctx, rows[0] ?? job);
          }
          await patchStoredNodeIfTracking(
            ctx,
            args.boardId,
            args.nodeId,
            jobId,
            { genStatus: "failed", genError: message },
          );
          return await jobView(ctx, updated);
        }
      }
      const isVideo = args.kind === "video";
      const toolName = isVideo ? "视频生成工具" : "图片生成工具";
      const refSection = refFilePaths.length
        ? [
            "",
            `参考图片文件（连线接入的图片节点，共 ${refFilePaths.length} 张，必须全部作为视觉参考使用）：`,
            ...refFilePaths.map((p, i) => `- 参考图 ${i + 1}：${p}`),
            `开始生成前先逐个核对上面每个文件都存在且非空（例如依次 ls -l 它们）；任何一个缺失或为空，立即调用 failGeneration 写明缺的是参考图几，不要开始生成。`,
            `调用${toolName}时，prompt 数组严格按这个顺序组装：先 1 条文本条目（上面的生成提示词），然后每张参考图各 1 条 image 条目，顺序与上面列表一致——共 ${refFilePaths.length} 条 image 条目，一条都不能少。让成品的人物、场景、构图与参考图保持一致（参考图 1 是主参考，人物/主体以它为准；其余依次是场景、风格等补充参考）。`,
            `生成后自查：你实际传入的图片条目数必须等于 ${refFilePaths.length}。只在文字里复述图片内容、不把图片本身传给生成工具，不算使用了参考图；只传其中一部分（比如只传第一张）同样不算。`,
            "如果生成工具报上游瞬时错误（HTTP 502/503/429、上游不可用、超时、队列繁忙），不要立刻放弃：等约 60 秒后用完全相同的提示词和全部参考图重试，最多重试 2 次（2026-12-14 实测 Muse 视频上游连续 502，一次失败就判死会让用户以为生成坏了）。重试仍失败、或确实无法同时使用全部参考图，不要将就着用更少的图生成——调用 failGeneration 说明原因并带上工具报错原文（比如 HTTP 状态码），让用户在画布上看到真实原因。",
          ]
        : [];

      const refMediaSection: string[] = [];
      if ((args.refVideos?.length ?? 0) > 0) {
        refMediaSection.push(
          "",
          `参考视频文件（连线接入的视频节点，共 ${args.refVideos?.length} 段，必须作为视频参考使用）：`,
          ...(args.refVideos ?? []).map(
            (v, i) => `- 参考视频 ${i + 1}：${inboxDir}/${v.uploadId}.${v.ext}`,
          ),
          args.genMode === "extend"
            ? "这是延长片段：优先用视频生成工具的延长/续生成能力接参考视频 1 的结尾往下生成；工具没有延长入口时，把参考视频作为视频输入传入并在提示词里写明从结尾无缝继续。不要只抽一帧当图片参考将就——确实传不了视频输入就调用 failGeneration 说明。"
            : args.genMode === "edit"
              ? "这是文字改视频：把参考视频 1 作为视频输入传入生成工具，按提示词的文字要求修改，未要求改的部分保持原样。确实传不了视频输入就调用 failGeneration 说明，不要只抽帧重生成冒充改视频。"
              : "调用视频生成工具时把每段参考视频作为视频输入一并传入（保持其中的人物、场景、动作或风格一致），不要只抽帧当图片参考。",
        );
      }
      if ((args.refAudios?.length ?? 0) > 0) {
        refMediaSection.push(
          "",
          `参考音频文件（连线接入的音频节点，共 ${args.refAudios?.length} 段，必须作为音频参考使用）：`,
          ...(args.refAudios ?? []).map(
            (a, i) => `- 参考音频 ${i + 1}：${inboxDir}/${a.uploadId}.${a.ext}`,
          ),
          "调用视频生成工具时把参考音频作为音频输入传入（音色/节奏/氛围以它为准，生成的声音与画面同步）。工具确实不支持音频输入时调用 failGeneration 说明，不要忽略参考音频直接生成。",
        );
      }
      const orientationText =
        orientationFor(args.aspect) === "landscape"
          ? "横版"
          : orientationFor(args.aspect) === "portrait"
            ? "竖版"
            : "方形";
      // videoTarget / imageTarget were computed once, up where the
      // effective prompt was composed (tier-aware), and are reused by
      // both task messages below and by completeGeneration's checks.
      const taskMessage = (
        isVideo
          ? [
              "你负责为「无限画布」生成一条视频，并把成片回填到画布的生成节点上。",
              `生成参数：画幅比例 ${args.aspect}，时长 ${args.durationSec ?? 5} 秒。`,
              `成片尺寸是硬性要求：最终交付的视频文件实际像素必须恰好是 ${videoTarget.w}×${videoTarget.h}（${args.aspect}）。视频生成工具没有比例参数、只看提示词文字，曾经发生过选了 16:9 却生成出 1088×816（4:3）的事，所以不能只靠提示词——交付前必须按下面第 2 步实测尺寸并修正。`,
              "生成提示词（已包含连线参考节点的内容，直接使用）：",
              effective,
              ...refSection,
              ...refMediaSection,
              "",
              "执行要求：",
              "1. 只生成这一条视频（长段在段内切镜，一条出完），不要生成多条，不要拼接，不要发任何聊天消息。",
              `2. 尺寸实测与修正（必做）：生成成功后，先用 ffprobe 读出成片的实际宽高（ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 <成片文件>）。只要不是恰好 ${videoTarget.w}×${videoTarget.h}，就用 ffmpeg 转码修正：ffmpeg -i <成片> -vf "scale=${videoTarget.w}:${videoTarget.h}:force_original_aspect_ratio=increase,crop=${videoTarget.w}:${videoTarget.h}" -c:a copy <修正文件>（等比缩放后居中裁切到目标尺寸，不拉伸变形、不加黑边），之后交付修正文件。修正后再用 ffprobe 复查一次，确认恰好 ${videoTarget.w}×${videoTarget.h} 才继续下一步；ffprobe/ffmpeg 不可用、或修正后仍对不上，就调用 failGeneration 写明成片实际尺寸与所选比例 ${args.aspect}，不要交付比例不对的成片。`,
              "3. 生成成功后，不要把视频转成 base64 回填（数据太大，工具调用传不过来，之前就是卡在这一步）。改为把成片文件复制到画布收件目录，再用文件名回填：",
              `   - 先执行 mkdir -p "${inboxDir}"，再把（已按第 2 步修正过的）成片复制为 "${inboxDir}/${jobId}.mp4"（实际格式是 webm/mov 就把扩展名换成 .webm / .mov）。`,
              `   - 文件若超过 18MB，先用 ffmpeg 压缩（保持 ${videoTarget.w}×${videoTarget.h} 尺寸不变，用 crf 28 降码率，不要改尺寸）再复制。`,
              `   - 然后调用本空间（slug: wu-xian-hua-bu）的 completeGeneration 动作回填，参数：{ jobId, fileName, mimeType, width, height }，fileName 是你复制的文件名（${jobId}.mp4），mimeType 填 video/mp4，width / height 填最终交付文件经 ffprobe 实测的宽高（应为 ${videoTarget.w} / ${videoTarget.h}）。服务端会按所选比例校验这组宽高，对不上会拒收并说明实际尺寸（拒收不会删掉收件目录里的文件）；收到拒收就回第 2 步把尺寸修正后重新回填，不要换个宽高数字蒙混。`,
              "4. 如果视频生成工具报上游瞬时错误（HTTP 502/503/429、上游不可用、超时、队列繁忙），等约 60 秒后用相同提示词（和全部参考图）重试，最多重试 2 次；重试成功就继续第 2 步。重试仍失败或无法回填，调用 failGeneration 动作，参数：{ jobId, error }，error 用一句中文写明失败原因并带上工具报错原文（如 HTTP 502），不要只写「生成失败」。",
              "5. 画布有 60 分钟超时看门狗（含重试时间），长段生成慢是正常的，不要因为等得久就放弃；如果总时长接近 60 分钟仍未完成，先调用 failGeneration 说明卡在哪一步，不要无限等待。",
              `jobId: ${jobId}`,
            ]
          : [
              refFilePaths.length
                ? "你负责为「无限画布」生成一张图片，并把成品回填到画布的生成节点上。这是一次图生图：连线接入的参考图片已经以文件形式给你（见下），必须作为图片输入传给图片生成工具，不要只靠文字描述。"
                : "你负责为「无限画布」生成一张图片，并把成品回填到画布的生成节点上。",
              `生成参数：画幅比例 ${args.aspect}（${orientationText}）${imageTarget ? `，分辨率 ${tier === "ultra" ? "超清 4K" : "高清 2K"}，目标尺寸 ${imageTarget.w}×${imageTarget.h}` : ""}。`,
              ...(imageTarget
                ? [
                    `成品尺寸是硬性要求：最终交付的图片文件实际像素必须恰好是 ${imageTarget.w}×${imageTarget.h}。图片生成工具没有尺寸参数、原生输出长边只有约 2048px，靠提示词文字要不到这个尺寸——交付前必须按下面执行要求第 2 步实测尺寸并放大修正。`,
                  ]
                : []),
              "生成提示词（已包含连线参考节点的内容，直接使用）：",
              effective,
              ...refSection,
              ...(refFilePaths.length
                ? [
                    "这是多轮编辑/图生图：参考图里的人物身份、长相、服装和场景结构保持一致，只改提示词要求改的部分；画面里若有文字，逐字写对、清晰可读，不要糊字错字。",
                  ]
                : []),
              "",
              "执行要求：",
              "1. 只生成这一张图片，不要生成多张，不要发任何聊天消息。",
              ...(imageTarget
                ? [
                    `2. 尺寸实测与放大（必做）：生成成功后，先用 ffprobe 读出成品的实际宽高（ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 <成品文件>）。只要不是恰好 ${imageTarget.w}×${imageTarget.h}，就用 ffmpeg 放大修正：ffmpeg -i <成品> -vf "scale=${imageTarget.w}:${imageTarget.h}:force_original_aspect_ratio=increase,crop=${imageTarget.w}:${imageTarget.h},unsharp=5:5:0.5:5:5:0" -q:v 2 <修正文件>.jpg（等比放大后居中裁切到目标尺寸，不拉伸变形、不加黑边；Lanczos 放大加轻微锐化；输出统一用高质量 JPEG，避免 4K PNG 体积过大），之后交付修正文件。修正后再用 ffprobe 复查一次，确认恰好 ${imageTarget.w}×${imageTarget.h} 才继续下一步；ffprobe/ffmpeg 不可用、或修正后仍对不上，就调用 failGeneration 写明成品实际尺寸，不要交付尺寸不对的成品。`,
                    "3. 把（已按第 2 步修正过的）成品文件复制到画布收件目录，再用文件名回填（不要把图片转成 base64 回填）：",
                    `   - 先执行 mkdir -p "${inboxDir}"，再把成品复制为 "${inboxDir}/${jobId}.jpg"。`,
                    `   - 然后调用本空间（slug: wu-xian-hua-bu）的 completeGeneration 动作回填，参数：{ jobId, fileName, mimeType, width, height }，fileName 是你复制的文件名（${jobId}.jpg），mimeType 填 image/jpeg，width / height 填最终交付文件经 ffprobe 实测的宽高（应为 ${imageTarget.w} / ${imageTarget.h}）。服务端会按目标尺寸校验，对不上会拒收并说明实际尺寸（拒收不会删掉收件目录里的文件）；收到拒收就回第 2 步把尺寸修正后重新回填，不要换个宽高数字蒙混。`,
                  ]
                : [
                    "2. 生成成功后，不要把图片转成 base64 回填。改为把成品文件复制到画布收件目录，再用文件名回填：",
                    `   - 先执行 mkdir -p "${inboxDir}"，再把成品复制为 "${inboxDir}/${jobId}.png"（实际格式是 jpg/webp 就把扩展名换成 .jpg / .webp）。`,
                    `   - 然后调用本空间（slug: wu-xian-hua-bu）的 completeGeneration 动作回填，参数：{ jobId, fileName, mimeType }，fileName 是你复制的文件名（${jobId}.png 或 .jpg / .webp），mimeType 按文件实际类型填 image/png 或 image/jpeg 或 image/webp。`,
                  ]),
              `${imageTarget ? "4" : "3"}. 如果生成失败或无法回填，调用 failGeneration 动作，参数：{ jobId, error }，error 用一句中文写明失败原因。`,
              `${imageTarget ? "5" : "4"}. 画布有 60 分钟超时看门狗：不要无限等待；如果卡住，先调用 failGeneration 说明卡在哪一步。`,
              `jobId: ${jobId}`,
            ]
      ).join("\n");
      const spawned = await ctx.agent.spawnTask(taskMessage, {
        expectsAction: "completeGeneration",
        dedupeKey: `gen-${args.kind}-${jobId}`,
      });
      if (!spawned.ok) {
        const message = `无法启动 Muse 生成任务：${spawned.error}`;
        const [updated] = await db
          .update(schema.genJobs)
          .set({ status: "failed", error: message, updatedAt: new Date() })
          .where(
            and(
              eq(schema.genJobs.id, jobId),
              inArray(schema.genJobs.status, ["queued", "generating"]),
            ),
          )
          .returning();
        if (updated) {
          await patchStoredNodeIfTracking(
            ctx,
            args.boardId,
            args.nodeId,
            jobId,
            { genStatus: "failed", genError: message },
          );
        }
        return await jobView(ctx, updated ?? job);
      }
      // Status-guarded like the failure paths above: a job superseded
      // while its references staged stays cancelled — the task that was
      // just spawned for it will be rejected when it tries to call back.
      const [updated] = await db
        .update(schema.genJobs)
        .set({
          taskId: spawned.taskId,
          status: "generating",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.genJobs.id, jobId),
            eq(schema.genJobs.status, "queued"),
          ),
        )
        .returning();
      if (!updated) {
        const rows = await db
          .select()
          .from(schema.genJobs)
          .where(eq(schema.genJobs.id, jobId))
          .limit(1);
        return await jobView(ctx, rows[0] ?? job);
      }
      return await jobView(ctx, updated);
    },
  }),

  completeGeneration: defineAction({
    description:
      "Called by the spawned Muse task to deliver a finished generated video or image for a queued generation job: either by fileName (the file the task copied into the Space's gen-inbox directory; read host-side via a privileged handler) or by legacy base64 payload. Stores the media as a blob and fills the gen node. Video file deliveries must report the file's real pixel width/height (ffprobe); a delivery whose ratio does not match the job's selected aspect is rejected before the file is claimed, so the task can fix the size and deliver again. High/ultra-tier image file deliveries are checked the same way against the tier's target pixel size.",
    privileged: [Privileged.claimGenFile],
    request: z.object({
      jobId: z.string().min(1).max(64),
      // File delivery (current): "<jobId>.<ext>" inside gen-inbox.
      fileName: z.string().min(1).max(120).optional(),
      // Legacy inline delivery, kept so an already-running task from
      // before the file handoff can still land its result.
      dataBase64: z.string().min(1).max(28_000_000).optional(),
      mimeType: z.string().min(1).max(100),
      // The delivered video file's real pixel size (ffprobe), required
      // for video file deliveries: the server checks it against the
      // job's selected aspect — the generator takes no aspect parameter
      // and has shipped a 4:3 file for a 16:9 job before, so an
      // unverified delivery cannot be trusted to match.
      width: z.number().int().positive().max(20000).optional(),
      height: z.number().int().positive().max(20000).optional(),
    }),
    response: z.object({ ok: z.literal(true), url: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; url: string }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.genJobs)
        .where(eq(schema.genJobs.id, args.jobId))
        .limit(1);
      const job = rows[0];
      if (!job) throw new Error("找不到这个生成任务");
      if (job.status === "done") {
        const existing = job.resultBlobKey
          ? await ctx.blobs.getUrl(job.resultBlobKey)
          : "";
        return { ok: true as const, url: existing };
      }
      if (job.status === "cancelled") {
        throw new Error("这个生成任务已经取消，不能再回填");
      }
      if (job.status === "failed" && job.error !== TIMEOUT_ERROR) {
        throw new Error("这个生成任务已经结束，不能再回填");
      }
      // A job the watchdog timed out may still deliver late: accept the
      // video below. The node is only patched if it still tracks this job
      // (the user may have retried meanwhile), checked further down.
      // The delivered media must match the job's kind: a video job
      // takes MP4/WebM/MOV, an image job （图生图 bridge) takes
      // PNG/JPEG/WebP.
      const allowed =
        job.kind === "video"
          ? ["video/mp4", "video/webm", "video/quicktime"]
          : ["image/png", "image/jpeg", "image/webp"];
      if (!allowed.includes(args.mimeType)) {
        throw new Error(
          job.kind === "video"
            ? "只支持 MP4、WebM、MOV 视频"
            : "只支持 PNG、JPG、WebP 图片",
        );
      }
      // Aspect hard check for video file deliveries, BEFORE the inbox
      // file is claimed (claiming deletes it): the task must report the
      // file's real pixel size, and it must match the aspect the user
      // selected for this job. A mismatch is rejected with the actual
      // size so the task can transcode to the canonical size and call
      // again — the file stays in the inbox for that retry. (The legacy
      // base64 path predates size reporting and is exempt.)
      if (job.kind === "video" && args.fileName) {
        if (!args.width || !args.height) {
          throw new Error(
            "回填视频必须带上成片的实际宽高（width、height，用 ffprobe 实测），服务端要按所选比例校验。文件还在收件目录里，查完重新回填即可。",
          );
        }
        const [aw, ah] = job.aspect.split(":").map(Number);
        if (aw && ah) {
          const want = aw / ah;
          const got = args.width / args.height;
          if (Math.abs(got - want) / want > 0.02) {
            const target = videoTargetFor(job.aspect, job.resolution);
            throw new Error(
              `回填的视频实际尺寸是 ${args.width}×${args.height}，比例和所选的 ${job.aspect} 对不上，已拒收。请用 ffmpeg 等比缩放+居中裁切成 ${target.w}×${target.h}（scale=${target.w}:${target.h}:force_original_aspect_ratio=increase,crop=${target.w}:${target.h}）后重新回填；实在修正不了就调用 failGeneration 说明原因。`,
            );
          }
        }
      }
      // Size hard check for high/ultra-tier IMAGE file deliveries,
      // same pattern as the video check above: the tier is a promise
      // of exact output pixels (2K / 4K), the generators cannot natively
      // reach it, and the task message already spells out the
      // measure-and-upscale step — so an undersized or wrong-ratio
      // delivery is rejected here with the actual size and the exact
      // ffmpeg fix, while the file stays in the inbox for the retry.
      // Standard-tier image jobs keep the historical no-check behavior.
      if (job.kind === "image" && args.fileName && job.resolution !== "standard") {
        const target = imageTargetFor(job.aspect, job.resolution);
        if (target) {
          if (!args.width || !args.height) {
            throw new Error(
              `回填${job.resolution === "ultra" ? "超清 4K" : "高清 2K"}图片必须带上成品的实际宽高（width、height，用 ffprobe 实测），服务端要按目标尺寸 ${target.w}×${target.h} 校验。文件还在收件目录里，查完重新回填即可。`,
            );
          }
          const want = target.w / target.h;
          const got = args.width / args.height;
          const longGot = Math.max(args.width, args.height);
          const longWant = Math.max(target.w, target.h);
          if (
            Math.abs(got - want) / want > 0.02 ||
            longGot < longWant * 0.98
          ) {
            throw new Error(
              `回填的图片实际尺寸是 ${args.width}×${args.height}，达不到所选${job.resolution === "ultra" ? "超清 4K" : "高清 2K"}的目标尺寸 ${target.w}×${target.h}，已拒收。请用 ffmpeg 放大修正：ffmpeg -i <成品> -vf "scale=${target.w}:${target.h}:force_original_aspect_ratio=increase,crop=${target.w}:${target.h},unsharp=5:5:0.5:5:5:0" -q:v 2 <修正文件>.jpg，复查确认恰好 ${target.w}×${target.h} 后重新回填；实在修正不了就调用 failGeneration 说明原因。`,
            );
          }
        }
      }
      if ((args.fileName ? 1 : 0) + (args.dataBase64 ? 1 : 0) !== 1) {
        throw new Error("回填参数不完整：fileName 和 dataBase64 必须二选一");
      }
      let bytes: Buffer;
      if (args.fileName) {
        let claimed: { dataBase64: string; bytes: number };
        try {
          claimed = await ctx.executePrivileged(Privileged.claimGenFile, {
            inboxDir: `${ctx.spaceDir}/gen-inbox`,
            fileName: args.fileName,
          });
        } catch (err) {
          throw new Error(
            err instanceof Error ? err.message : "读取回填的视频文件失败",
          );
        }
        bytes = Buffer.from(claimed.dataBase64, "base64");
      } else {
        bytes = Buffer.from(args.dataBase64 as string, "base64");
      }
      if (bytes.length === 0) throw new Error("回填数据为空");
      if (bytes.length > 20 * 1024 * 1024) {
        throw new Error("回填文件超过 20MB，请压缩后再回填");
      }
      const ext =
        args.mimeType === "video/webm"
          ? "webm"
          : args.mimeType === "video/quicktime"
            ? "mov"
            : args.mimeType === "image/png"
              ? "png"
              : args.mimeType === "image/jpeg"
                ? "jpg"
                : args.mimeType === "image/webp"
                  ? "webp"
                  : "mp4";
      const blobKey =
        job.kind === "video"
          ? `canvas-videos/gen-${job.id}.${ext}`
          : `canvas-images/gen-${job.id}.${ext}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: args.mimeType });
      await db
        .update(schema.genJobs)
        .set({
          status: "done",
          resultBlobKey: blobKey,
          error: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.genJobs.id, job.id));
      // Guarded patch: if the user retried after a timeout, the node now
      // tracks the newer job and must not be overwritten by this late
      // result (the client merge applies the same jobId guard).
      await patchStoredNodeIfTracking(ctx, job.boardId, job.nodeId, job.id, {
        blobKey,
        genStatus: "done",
        genError: null,
      });
      ctx.invalidateQueries(["warehouse"]);
      const url = await ctx.blobs.getUrl(blobKey);
      return { ok: true as const, url };
    },
  }),

  failGeneration: defineAction({
    description:
      "Called by the spawned Muse task when generation (video or referenced image) fails; marks the job and its gen node as failed with the given reason.",
    request: z.object({
      jobId: z.string().min(1).max(64),
      error: z.string().trim().min(1).max(500),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.genJobs)
        .where(eq(schema.genJobs.id, args.jobId))
        .limit(1);
      const job = rows[0];
      if (!job) throw new Error("找不到这个生成任务");
      if (job.status !== "done" && job.status !== "cancelled") {
        await db
          .update(schema.genJobs)
          .set({ status: "failed", error: args.error, updatedAt: new Date() })
          .where(eq(schema.genJobs.id, job.id));
        await patchStoredNodeIfTracking(ctx, job.boardId, job.nodeId, job.id, {
          genStatus: "failed",
          genError: args.error,
        });
      }
      return { ok: true as const };
    },
  }),

  cancelGeneration: defineAction({
    description:
      "Cancels a pending generation job from the canvas UI and resets its gen node to idle.",
    request: z.object({
      boardId: z.number().int().positive(),
      nodeId: z.string().min(1).max(64),
      jobId: z.string().min(1).max(64),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.genJobs)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(
          and(
            eq(schema.genJobs.id, args.jobId),
            inArray(schema.genJobs.status, ["queued", "generating"]),
          ),
        );
      await patchStoredNode(ctx, args.boardId, args.nodeId, {
        genStatus: "idle",
        jobId: null,
        genError: null,
      });
      return { ok: true as const };
    },
  }),

  getJobStatuses: defineAction({
    privileged: [
      Privileged.startExternalGen,
      Privileged.checkExternalGen,
      Privileged.claimGenFile,
    ],
    description:
      "Returns the current status of the given generation jobs, with a display URL for finished results. Used by the canvas to poll video generation progress.",
    request: z.object({
      jobIds: z.array(z.string().min(1).max(64)).min(1).max(50),
    }),
    response: z.object({ jobs: z.array(jobViewSchema) }),
    async handler(ctx, args): Promise<{ jobs: JobView[] }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.genJobs)
        .where(inArray(schema.genJobs.id, args.jobIds));
      // The client polls this while a video generates; settle each job
      // (task-lifecycle reconciliation + timeout watchdog) so a job whose
      // Muse task died is failed here instead of polling "generating"
      // forever.
      const fresh: GenJobRow[] = [];
      for (const row of rows) {
        fresh.push(await settleJob(ctx, row));
      }
      const jobs = await Promise.all(fresh.map((j) => jobView(ctx, j)));
      return { jobs };
    },
  }),

  listProviders: defineAction({
    description:
      "Lists every external model-API platform preset （外接模型 API: OpenAI, Gemini, fal.ai, Replicate, Runway, 火山方舟， 阿里百炼， 硅基流动， MiniMax, 可灵， 302.AI, DMXAPI, OpenRouter, custom OpenAI-compatible relay) with its official site / get-a-key links, default base URL and model ids, and the user's saved configuration for it if any (base URL, models, masked key tail — never the key itself). Muse built-in generation is the default and needs no entry here.",
    request: z.object({}),
    response: z.object({
      providers: z.array(
        z.object({
          presetId: z.string(),
          name: z.string(),
          tagline: z.string(),
          siteUrl: z.string(),
          keyUrl: z.string(),
          defaultBaseUrl: z.string(),
          defaultImageModel: z.string(),
          defaultVideoModel: z.string(),
          defaultTextModel: z.string(),
          supportsImage: z.boolean(),
          supportsVideo: z.boolean(),
          supportsText: z.boolean(),
          brand: z.object({
            bg: z.string(),
            fg: z.string(),
            mark: z.string(),
          }),
          keyHint: z.string(),
          note: z.string(),
          adaptation: z.object({
            image: z.enum([
              "verified",
              "adapted",
              "partial",
              "unverified",
              "unsupported",
            ]),
            video: z.enum([
              "verified",
              "adapted",
              "partial",
              "unverified",
              "unsupported",
            ]),
            text: z.enum([
              "verified",
              "adapted",
              "partial",
              "unverified",
              "unsupported",
            ]),
            note: z.string(),
          }),
          config: z
            .object({
              id: z.number(),
              name: z.string(),
              baseUrl: z.string(),
              imageModel: z.string(),
              videoModel: z.string(),
              textModel: z.string(),
              keyMasked: z.string(),
            })
            .nullable(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.providers)
        .orderBy(asc(schema.providers.id));
      const byPreset = new Map(rows.map((r) => [r.presetId, r]));
      return {
        providers: PROVIDER_PRESETS.map((preset) => {
          const row = byPreset.get(preset.id);
          return {
            presetId: preset.id,
            name: preset.name,
            tagline: preset.tagline,
            siteUrl: preset.siteUrl,
            keyUrl: preset.keyUrl,
            defaultBaseUrl: preset.defaultBaseUrl,
            defaultImageModel: preset.defaultImageModel,
            defaultVideoModel: preset.defaultVideoModel,
            defaultTextModel: preset.defaultTextModel,
            supportsImage: preset.supportsImage,
            supportsVideo: preset.supportsVideo,
            supportsText: preset.supportsText,
            brand: preset.brand,
            keyHint: preset.keyHint,
            note: preset.note,
            adaptation: PROVIDER_ADAPTATION[preset.id] ?? {
              image: "unverified" as const,
              video: "unverified" as const,
              text: "unverified" as const,
              note: "尚未审计适配状态。",
            },
            config: row
              ? {
                  id: row.id,
                  name: row.name,
                  baseUrl: row.baseUrl,
                  imageModel: row.imageModel,
                  videoModel: row.videoModel,
                  textModel: row.textModel,
                  keyMasked:
                    row.apiKey.length > 4
                      ? `••••${row.apiKey.slice(-4)}`
                      : "••••",
                }
              : null,
          };
        }),
      };
    },
  }),

  saveProvider: defineAction({
    description:
      "Saves (creates or updates) the user's configuration for one external model-API platform: API key, base URL, and image/video model ids. The key is stored server-side only and never returned; leaving apiKey empty on an update keeps the stored key. One configuration per platform preset.",
    request: z.object({
      presetId: z.string().min(1).max(40),
      name: z.string().trim().min(1).max(40).optional(),
      baseUrl: z.string().trim().min(1).max(500),
      apiKey: z.string().trim().max(500).optional(),
      imageModel: z.string().trim().max(60000),
      videoModel: z.string().trim().max(60000),
      textModel: z.string().trim().max(200).optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args): Promise<{ id: number }> {
      const preset = presetById(args.presetId);
      if (!preset) throw new Error("不认识这个平台");
      let parsed: URL;
      try {
        parsed = new URL(args.baseUrl);
      } catch {
        throw new Error("Base URL 不是合法地址，要以 https:// 开头");
      }
      if (parsed.protocol !== "https:") {
        throw new Error("Base URL 必须以 https:// 开头");
      }
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.providers)
        .where(eq(schema.providers.presetId, args.presetId))
        .limit(1);
      const row = existing[0];
      const apiKey = args.apiKey?.trim() || row?.apiKey || "";
      if (!apiKey) {
        throw new Error("先填 API Key：点平台 logo 去官网创建，再粘贴回来");
      }
      const values = {
        presetId: args.presetId,
        name: args.name?.trim() || preset.name,
        baseUrl: args.baseUrl.replace(/\/+$/, ""),
        apiKey,
        imageModel: args.imageModel,
        videoModel: args.videoModel,
        textModel: args.textModel ?? row?.textModel ?? "",
        updatedAt: new Date(),
      };
      if (row) {
        await db
          .update(schema.providers)
          .set(values)
          .where(eq(schema.providers.id, row.id));
        ctx.invalidateQueries(["providers"]);
        return { id: row.id };
      }
      const [inserted] = await db
        .insert(schema.providers)
        .values(values)
        .returning();
      if (!inserted) throw new Error("保存平台配置失败");
      ctx.invalidateQueries(["providers"]);
      return { id: inserted.id };
    },
  }),

  deleteProvider: defineAction({
    description:
      "Deletes one saved external provider configuration (including its stored API key). Gen nodes pointing at it fall back to needing a new selection; finished results keep their platform name.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.providers)
        .where(eq(schema.providers.id, args.id));
      ctx.invalidateQueries(["providers"]);
      return { ok: true as const };
    },
  }),

  testProvider: defineAction({
    description:
      "Checks a saved external provider configuration: calls the platform's harmless account/models endpoint where one exists and reports whether the key is accepted; platforms without a free probe report that the first generation will verify it. Never starts a paid generation.",
    privileged: [Privileged.providerHttp, Privileged.signKlingJwt],
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: boolean; message: string }> {
      const row = await loadProvider(ctx, args.id);
      if (!row) return { ok: false, message: "这个平台配置不存在" };
      return testProvider(
        providerHttpFn(ctx),
        providerConfig(row),
        signKlingFn(ctx),
      );
    },
  }),

  planStageScene: defineAction({
    description:
      "Legacy synchronous variant of stage planning: live-bridges a prompt to a large language model that plans a 3D 预演台 white-model previs from scratch (environment, scene elements, actor blocking timelines, storyboard shots with camera trajectories). The stage UI no longer uses this — it uses startStagePlan + getStagePlanJob so the slow planning call never sits inside a client request. Kept for direct/agent calls.",
    privileged: [Privileged.providerHttp],
    request: z.object({
      description: z.string().trim().min(2).max(2000),
      duration: z
        .number()
        .int()
        .refine((v) => (DURATIONS as readonly number[]).includes(v), {
          message: "预演时长只能选 5/10/15/20/30 秒",
        }),
      aspect: z.enum(ASPECTS),
      providerId: z.number().int().positive().nullable().optional(),
    }),
    response: z.object({
      scene: z.string(),
      summary: z.string(),
      engine: z.string(),
    }),
    async handler(ctx, args) {
      return planStageSceneInternal(ctx, args);
    },
  }),

  startStagePlan: defineAction({
    description:
      "Starts an asynchronous 3D 预演台 planning job: records the prompt, spawns a background task that runs the LLM scene planner (Muse built-in by default, or the external text model when providerId is set), and returns immediately with a jobId. The client polls getStagePlanJob — planning takes 30-180s and must never sit inside one client request. The finished scene or the verbatim failure reason lands on the job.",
    request: z.object({
      description: z.string().trim().min(2).max(2000),
      duration: z
        .number()
        .int()
        .refine((v) => (DURATIONS as readonly number[]).includes(v), {
          message: "预演时长只能选 5/10/15/20/30 秒",
        }),
      aspect: z.enum(ASPECTS),
      providerId: z.number().int().positive().nullable().optional(),
    }),
    response: stagePlanJobViewSchema,
    async handler(ctx, args): Promise<StagePlanJobView> {
      const db = ctx.db<typeof schema>();
      let engine = "Muse 内置";
      if (args.providerId != null) {
        const row = await loadProvider(ctx, args.providerId);
        if (!row) {
          throw new Error("选的文本平台配置不存在，去「模型 API」里重新选一个");
        }
        const preset = presetById(row.presetId);
        if (!preset?.supportsText) {
          throw new Error(
            `${row.name} 不支持文本规划，换 DeepSeek / OpenRouter / 硅基流动等文本平台，或用 Muse 内置`,
          );
        }
        engine = row.name;
      }
      const jobId = `plan-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 9)}`;
      const [job] = await db
        .insert(schema.stagePlanJobs)
        .values({
          id: jobId,
          description: args.description,
          duration: args.duration,
          aspect: args.aspect,
          providerId: args.providerId ?? null,
          engine,
          status: "queued",
        })
        .returning();
      if (!job) throw new Error("无法创建规划任务，再试一次");
      const spawned = await ctx.agent.spawnTask(
        [
          "你是无限画布 3D 预演台的后台规划执行任务。只做一件事：调用 runStagePlanJob 动作，参数 { jobId } 见下，然后立刻结束。",
          "不要自己规划场景、不要写任何文件、不要调用其他动作。runStagePlanJob 内部会调用模型规划并把结果或失败原因写回任务记录；它可能运行 1-3 分钟，这是正常的，等它返回即可。",
          "如果 runStagePlanJob 调用本身报错，再调用一次；第二次仍报错就结束并在回复里写明错误原文。",
          `jobId: ${jobId}`,
        ].join("\n"),
        {
          expectsAction: "runStagePlanJob",
          dedupeKey: `stage-plan-${jobId}`,
        },
      );
      if (!spawned.ok) {
        const [failed] = await db
          .update(schema.stagePlanJobs)
          .set({
            status: "failed",
            error: `无法启动后台规划任务：${spawned.error}。点「继续补齐」再试一次。`,
            updatedAt: new Date(),
          })
          .where(eq(schema.stagePlanJobs.id, jobId))
          .returning();
        return stagePlanJobView(failed ?? job);
      }
      const [updated] = await db
        .update(schema.stagePlanJobs)
        .set({ taskId: spawned.taskId, updatedAt: new Date() })
        .where(eq(schema.stagePlanJobs.id, jobId))
        .returning();
      return stagePlanJobView(updated ?? job);
    },
  }),

  startStageEdit: defineAction({
    description:
      "Starts an asynchronous AI incremental edit of the scene already built in the 3D 预演台： the natural-language instruction （改人物走位 / 换场景元素 / 调机位运镜 / 加减分镜） is applied to the current scene section by section in the same 4 streaming batches, unchanged pieces kept verbatim, each batch synced to the stage as it lands. Poll getStagePlanJob like a planning job; resumeStagePlan continues a failed edit.",
    request: z.object({
      instruction: z.string().trim().min(2).max(1000),
      scene: z.string().min(2).max(120000),
      duration: z
        .number()
        .int()
        .refine((v) => (DURATIONS as readonly number[]).includes(v), {
          message: "预演时长只能选 5/10/15/20/30 秒",
        }),
      aspect: z.enum(ASPECTS),
      providerId: z.number().int().positive().nullable().optional(),
    }),
    response: stagePlanJobViewSchema,
    async handler(ctx, args): Promise<StagePlanJobView> {
      const base = planStateFromScene(args.scene);
      if (!base || !base.actors?.length) {
        throw new Error("当前场景还没有人物，先让 AI 规划搭建再修改");
      }
      let prompt = "";
      try {
        const doc = JSON.parse(args.scene) as { prompt?: unknown };
        prompt = typeof doc.prompt === "string" ? doc.prompt : "";
      } catch {
        prompt = "";
      }
      const db = ctx.db<typeof schema>();
      let engine = "Muse 内置";
      if (args.providerId != null) {
        const row = await loadProvider(ctx, args.providerId);
        if (!row) {
          throw new Error("选的文本平台配置不存在，去「模型 API」里重新选一个");
        }
        const preset = presetById(row.presetId);
        if (!preset?.supportsText) {
          throw new Error(
            `${row.name} 不支持文本规划，换 DeepSeek / OpenRouter / 硅基流动等文本平台，或用 Muse 内置`,
          );
        }
        engine = row.name;
      }
      const jobId = `edit-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 9)}`;
      const [job] = await db
        .insert(schema.stagePlanJobs)
        .values({
          id: jobId,
          description: prompt || args.instruction,
          duration: args.duration,
          aspect: args.aspect,
          providerId: args.providerId ?? null,
          engine,
          status: "queued",
          stage: 0,
          planState: JSON.stringify({
            ...base,
            editInstruction: args.instruction,
          }),
          scene: args.scene,
          summary: base.summary ?? null,
        })
        .returning();
      if (!job) throw new Error("无法创建修改任务，再试一次");
      const spawned = await ctx.agent.spawnTask(
        [
          "你是无限画布 3D 预演台的后台规划执行任务。只做一件事：调用 runStagePlanJob 动作，参数 { jobId } 见下，然后立刻结束。",
          "这是对已搭好场景的增量修改，runStagePlanJob 内部会调用模型分批修改并把结果或失败原因写回任务记录；它可能运行 1-3 分钟，这是正常的，等它返回即可。不要自己规划、不要写任何文件、不要调用其他动作。",
          "如果 runStagePlanJob 调用本身报错，再调用一次；第二次仍报错就结束并在回复里写明错误原文。",
          `jobId: ${jobId}`,
        ].join("\n"),
        {
          expectsAction: "runStagePlanJob",
          dedupeKey: `stage-plan-${jobId}`,
        },
      );
      if (!spawned.ok) {
        const [failed] = await db
          .update(schema.stagePlanJobs)
          .set({
            status: "failed",
            error: `无法启动后台修改任务：${spawned.error}。点「继续补齐」再试一次。`,
            updatedAt: new Date(),
          })
          .where(eq(schema.stagePlanJobs.id, jobId))
          .returning();
        return stagePlanJobView(failed ?? job);
      }
      const [updated] = await db
        .update(schema.stagePlanJobs)
        .set({ taskId: spawned.taskId, updatedAt: new Date() })
        .where(eq(schema.stagePlanJobs.id, jobId))
        .returning();
      return stagePlanJobView(updated ?? job);
    },
  }),

  runStagePlanJob: defineAction({
    description:
      "Executes one queued 3D 预演台 planning job in 4 streaming batches （分镜骨架 -> 场景元素 -> 人物走位 -> 机位运镜）: each batch is persisted and composed into a partial scene immediately so the stage renders the set growing while the model thinks; a mid-way failure keeps completed batches for resumeStagePlan. Called by the background task startStagePlan/resumeStagePlan spawns — not by the stage UI directly.",
    privileged: [Privileged.providerHttp],
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: stagePlanJobViewSchema,
    async handler(ctx, args): Promise<StagePlanJobView> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.stagePlanJobs)
        .where(eq(schema.stagePlanJobs.id, args.jobId))
        .limit(1);
      const job = rows[0];
      if (!job) throw new Error("规划任务不存在");
      if (job.status === "done" || job.status === "failed") {
        return stagePlanJobView(job);
      }
      await db
        .update(schema.stagePlanJobs)
        .set({ status: "planning", updatedAt: new Date() })
        .where(eq(schema.stagePlanJobs.id, job.id));
      return stagePlanJobView(await runStagedPlan(ctx, job));
    },
  }),

  resumeStagePlan: defineAction({
    description:
      "Resumes a failed 3D 预演台 planning job from the batch where it stopped, keeping every already-built piece （分镜/场景元素/人物/机位） instead of restarting: flips the job back to queued and spawns the background task that calls runStagePlanJob again. The client keeps polling getStagePlanJob.",
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: stagePlanJobViewSchema,
    async handler(ctx, args): Promise<StagePlanJobView> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.stagePlanJobs)
        .where(eq(schema.stagePlanJobs.id, args.jobId))
        .limit(1);
      const job = rows[0];
      if (!job) throw new Error("规划任务不存在，可能已被清理，重新规划一次");
      if (job.status === "done") return stagePlanJobView(job);
      if (job.status === "queued" || job.status === "planning") {
        return stagePlanJobView(job);
      }
      const [queued] = await db
        .update(schema.stagePlanJobs)
        .set({ status: "queued", error: null, updatedAt: new Date() })
        .where(eq(schema.stagePlanJobs.id, job.id))
        .returning();
      const spawned = await ctx.agent.spawnTask(
        [
          "你是无限画布 3D 预演台的后台规划执行任务。只做一件事：调用 runStagePlanJob 动作，参数 { jobId } 见下，然后立刻结束。",
          "这是续跑：已完成的规划批次会保留，runStagePlanJob 会从失败的那一步接着搭。不要自己规划场景、不要写任何文件、不要调用其他动作。它可能运行 1-3 分钟，等它返回即可。",
          "如果 runStagePlanJob 调用本身报错，再调用一次；第二次仍报错就结束并在回复里写明错误原文。",
          `jobId: ${job.id}`,
        ].join("\n"),
        {
          expectsAction: "runStagePlanJob",
          dedupeKey: `stage-plan-resume-${job.id}-${Date.now()}`,
        },
      );
      if (!spawned.ok) {
        const [failed] = await db
          .update(schema.stagePlanJobs)
          .set({
            status: "failed",
            error: `无法启动后台规划任务：${spawned.error}。已搭好的 ${job.stage}/4 步保留，点「继续补齐」再试。`,
            updatedAt: new Date(),
          })
          .where(eq(schema.stagePlanJobs.id, job.id))
          .returning();
        return stagePlanJobView(failed ?? queued ?? job);
      }
      const [updated] = await db
        .update(schema.stagePlanJobs)
        .set({ taskId: spawned.taskId, updatedAt: new Date() })
        .where(eq(schema.stagePlanJobs.id, job.id))
        .returning();
      return stagePlanJobView(updated ?? queued ?? job);
    },
  }),

  getStagePlanJob: defineAction({
    description:
      "Polls one 3D 预演台 planning job: returns queued/planning while the background planner runs, done with the planned scene JSON and summary, or failed with the verbatim failure reason. Also runs the watchdog that fails jobs whose background task died or that ran past 10 minutes.",
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: stagePlanJobViewSchema,
    async handler(ctx, args): Promise<StagePlanJobView> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.stagePlanJobs)
        .where(eq(schema.stagePlanJobs.id, args.jobId))
        .limit(1);
      const job = rows[0];
      if (!job) throw new Error("规划任务不存在，可能已被清理，点「重试规划」再试一次");
      return stagePlanJobView(await settleStagePlanJob(ctx, job));
    },
  }),

  getLatestStagePlanJob: defineAction({
    description:
      "Returns the most recent 3D 预演台 planning job (with its prompt, partial/final scene and completed batches) plus the 素材库 project already saved from that prompt, if any. The client calls this on open for crash recovery: a job that finished planning but never reached the library (the stage crashed or the page reloaded at the end of building), or one still unfinished, is reopened in the stage with its built pieces intact instead of being lost.",
    request: z.object({}),
    response: z.object({
      job: stagePlanJobViewSchema
        .extend({
          description: z.string(),
          instruction: z.string().nullable(),
          providerId: z.number().nullable(),
          updatedAt: z.number(),
        })
        .nullable(),
      savedProjectId: z.number().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.stagePlanJobs)
        .orderBy(desc(schema.stagePlanJobs.createdAt))
        .limit(1);
      const job = rows[0];
      if (!job) return { job: null, savedProjectId: null };
      const settled = await settleStagePlanJob(ctx, job);
      const saved = await db
        .select({ id: schema.stageProjects.id })
        .from(schema.stageProjects)
        .where(eq(schema.stageProjects.prompt, settled.description))
        .orderBy(desc(schema.stageProjects.updatedAt))
        .limit(1);
      let instruction: string | null = null;
      try {
        const ps = JSON.parse(settled.planState ?? "{}") as {
          editInstruction?: unknown;
        };
        instruction =
          typeof ps.editInstruction === "string" ? ps.editInstruction : null;
      } catch {
        instruction = null;
      }
      return {
        job: {
          ...stagePlanJobView(settled),
          description: settled.description,
          instruction,
          providerId: settled.providerId,
          updatedAt: settled.updatedAt.getTime(),
        },
        savedProjectId: saved[0]?.id ?? null,
      };
    },
  }),

  listStageProjects: defineAction({
    description:
      "Lists the 3D 预演台 projects saved in the asset library （素材库 · 预演动画）, most recently updated first: name, prompt and cover frame only — the scene document is NOT included (fetch it with getStageProject when opening or importing one), so the home wall and library stay light. A previs lives here by default; importing to a canvas is a separate explicit choice.",
    request: z.object({
      limit: z.number().int().min(1).max(100).optional(),
    }),
    response: z.object({
      projects: z.array(stageProjectListItemSchema),
    }),
    async handler(ctx, args): Promise<{ projects: StageProjectListItem[] }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.stageProjects)
        .orderBy(desc(schema.stageProjects.updatedAt))
        .limit(args.limit ?? 100);
      return {
        projects: await Promise.all(
          rows.map((r) => stageProjectListItem(ctx, r)),
        ),
      };
    },
  }),

  getStageProject: defineAction({
    description:
      "Returns one saved 3D 预演台 project WITH its full scene document, for reopening it in the stage or importing it to a canvas. The list action omits scenes to keep boot light; this is the on-open fetch.",
    request: z.object({ id: z.number().int().positive() }),
    response: stageProjectViewSchema,
    async handler(ctx, args): Promise<StageProjectView> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.stageProjects)
        .where(eq(schema.stageProjects.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("找不到这个预演动画，可能已被删除");
      return stageProjectView(ctx, row);
    },
  }),

  saveStageProject: defineAction({
    description:
      "Saves a 3D 预演台 animation into the asset library （素材库 · 预演动画） — the default home for a finished previs, with no canvas node created. Pass id to update the project already open in the stage, omit it for a new one; an optional camera-frame cover image is stored alongside the scene document.",
    request: z.object({
      id: z.number().int().positive().nullable().optional(),
      name: z.string().trim().min(1).max(60),
      prompt: z.string().max(2000).optional(),
      scene: z.string().min(2).max(120000),
      coverDataBase64: z.string().min(1).max(8_000_000).optional(),
      coverMimeType: z
        .enum(["image/png", "image/jpeg", "image/webp"])
        .optional(),
    }),
    response: stageProjectViewSchema,
    async handler(ctx, args): Promise<StageProjectView> {
      // The scene must be a real stage document, never an arbitrary
      // string parked in the library.
      let parsed: unknown;
      try {
        parsed = JSON.parse(args.scene);
      } catch {
        throw new Error("预演场景数据不完整，保存到素材库失败");
      }
      const doc = parsed as {
        actors?: unknown;
        props?: unknown;
        cameras?: unknown;
      } | null;
      if (
        !doc ||
        !Array.isArray(doc.actors) ||
        !Array.isArray(doc.props) ||
        !Array.isArray(doc.cameras) ||
        !doc.cameras.length
      ) {
        throw new Error("预演场景数据不完整，保存到素材库失败");
      }
      const db = ctx.db<typeof schema>();
      let coverBlobKey: string | null = null;
      if (args.coverDataBase64) {
        const bytes = Buffer.from(args.coverDataBase64, "base64");
        if (!bytes.length || bytes.length > 6 * 1024 * 1024) {
          throw new Error("预演封面图不完整，保存到素材库失败");
        }
        const mime = args.coverMimeType ?? "image/png";
        const ext =
          mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
        coverBlobKey = `library/stage-cover-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 10)}.${ext}`;
        await ctx.blobs.put(coverBlobKey, bytes, { contentType: mime });
      }
      const now = new Date();
      if (args.id != null) {
        const existing = await db
          .select()
          .from(schema.stageProjects)
          .where(eq(schema.stageProjects.id, args.id))
          .limit(1);
        if (existing.length) {
          const updated = await db
            .update(schema.stageProjects)
            .set({
              name: args.name,
              prompt: args.prompt ?? existing[0]?.prompt ?? "",
              scene: args.scene,
              coverBlobKey: coverBlobKey ?? existing[0]?.coverBlobKey ?? null,
              updatedAt: now,
            })
            .where(eq(schema.stageProjects.id, args.id))
            .returning();
          const row = updated[0];
          if (!row) throw new Error("保存到素材库失败");
          ctx.invalidateQueries(["stage-projects"]);
          return stageProjectView(ctx, row);
        }
      }
      const inserted = await db
        .insert(schema.stageProjects)
        .values({
          name: args.name,
          prompt: args.prompt ?? "",
          scene: args.scene,
          coverBlobKey,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("保存到素材库失败");
      ctx.invalidateQueries(["stage-projects"]);
      return stageProjectView(ctx, row);
    },
  }),

  deleteStageProject: defineAction({
    description:
      "Removes one 3D 预演台 project from the asset library （素材库 · 预演动画）. Only the library entry goes away; anything already imported to a canvas keeps working.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.stageProjects)
        .where(eq(schema.stageProjects.id, args.id));
      ctx.invalidateQueries(["stage-projects"]);
      return { ok: true as const };
    },
  }),

  listWarehouse: defineAction({
    description:
      "Lists every finished generation result across all boards (newest first, up to 300) for the top-left 仓库 (warehouse) panel: each generated image or video with a fresh display URL, the prompt that produced it, its aspect/duration, and the name of the board it was generated on. Source of truth is the gen_jobs table — only jobs that completed with a stored result appear; placing an entry on a board creates an ordinary media node pointing at the same blob.",
    request: z.object({
      // The home wall renders 12; it must not pull the full 300-row
      // warehouse (URLs + prompts) into the WebView heap at boot.
      // The warehouse panel passes no limit and gets everything.
      limit: z.number().int().min(1).max(300).optional(),
    }),
    response: z.object({ items: z.array(warehouseItemSchema) }),
    async handler(ctx, args): Promise<{ items: WarehouseItem[] }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.genJobs)
        .where(
          and(
            eq(schema.genJobs.status, "done"),
            isNotNull(schema.genJobs.resultBlobKey),
          ),
        )
        .orderBy(desc(schema.genJobs.createdAt))
        .limit(args.limit ?? 300);
      const boardRows = await db
        .select({ id: schema.boards.id, name: schema.boards.name })
        .from(schema.boards);
      const boardName = new Map(boardRows.map((b) => [b.id, b.name]));
      const items = await Promise.all(
        rows.map(async (j): Promise<WarehouseItem> => {
          const key = j.resultBlobKey as string;
          return {
            jobId: j.id,
            kind: j.kind,
            blobKey: key,
            url: await ctx.blobs.getUrl(key),
            thumbUrl: j.thumbBlobKey
              ? await ctx.blobs.getUrl(j.thumbBlobKey)
              : null,
            prompt:
              j.prompt.length > 200
                ? `${j.prompt.slice(0, 200)}…`
                : j.prompt,
            aspect: j.aspect,
            durationSec: j.durationSec,
            boardId: j.boardId,
            boardName: boardName.get(j.boardId) ?? "已删除的画布",
            providerName: j.providerName,
            model: j.model,
            createdAt: j.createdAt.getTime(),
          };
        }),
      );
      return { items };
    },
  }),

  listAssets: defineAction({
    description:
      "Lists every entry in the asset library （素材库）, oldest first, each with a fresh display URL for its picture and its collection: the user's own material (mine) plus the three imported hongye007 reference groups kept separate from it and from each other (pose 动作 / costume 衣服 / character 人物）.",
    request: z.object({
      // Optional narrowing so the home wall can fetch just the
      // user's own recent material instead of all 200+ entries
      // (three imported reference groups included) at boot. The
      // library panel passes nothing and gets every collection.
      collection: z.enum(["mine", "pose", "costume", "character"]).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    response: z.object({ assets: z.array(assetViewSchema) }),
    async handler(ctx, args): Promise<{ assets: AssetView[] }> {
      const db = ctx.db<typeof schema>();
      const base = db.select().from(schema.assets);
      const filtered = args.collection
        ? base.where(eq(schema.assets.collection, args.collection))
        : base;
      const rows = await filtered
        .orderBy(asc(schema.assets.id))
        .limit(args.limit ?? 500);
      return { assets: await Promise.all(rows.map((r) => assetView(ctx, r))) };
    },
  }),

  addAsset: defineAction({
    description:
      "Adds one character to the asset library: either a fresh picture upload (dataBase64 + mimeType, same limits as canvas image uploads) or a reference to an image blob already in storage (blobKey + mimeType — e.g. saving a canvas image or a generated result as a reusable character without re-uploading its bytes).",
    request: z.object({
      name: z.string().trim().min(1).max(40),
      dataBase64: z.string().min(1).max(14_000_000).optional(),
      blobKey: z.string().min(1).max(300).optional(),
      mimeType: z.string().min(1).max(100),
    }),
    response: assetViewSchema,
    async handler(ctx, args): Promise<AssetView> {
      const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
      if (!allowed.includes(args.mimeType)) {
        throw new Error("只支持 JPG、PNG、WebP、GIF 图片");
      }
      if ((args.dataBase64 ? 1 : 0) + (args.blobKey ? 1 : 0) !== 1) {
        throw new Error("参数不完整：上传图片和引用已有图片必须二选一");
      }
      const db = ctx.db<typeof schema>();
      let blobKey = args.blobKey ?? "";
      if (args.dataBase64) {
        const bytes = Buffer.from(args.dataBase64, "base64");
        if (bytes.length === 0) throw new Error("图片数据为空");
        if (bytes.length > 10 * 1024 * 1024) {
          throw new Error("图片超过 10MB，请压缩后再上传");
        }
        const ext =
          args.mimeType === "image/png"
            ? "png"
            : args.mimeType === "image/webp"
              ? "webp"
              : args.mimeType === "image/gif"
                ? "gif"
                : "jpg";
        blobKey = `library/${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 10)}.${ext}`;
        await ctx.blobs.put(blobKey, bytes, { contentType: args.mimeType });
      } else {
        // Referencing an existing blob: it must be one of this Space's
        // own media keys (canvas uploads, generation results, library
        // uploads) — never an arbitrary key.
        if (
          !/^(canvas-images|canvas-videos|library)\//.test(blobKey) ||
          !(await ctx.blobs.head(blobKey))
        ) {
          throw new Error("找不到要存入素材库的图片");
        }
      }
      const inserted = await db
        .insert(schema.assets)
        .values({ name: args.name, blobKey, mimeType: args.mimeType })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("存入素材库失败");
      ctx.invalidateQueries(["assets"]);
      return assetView(ctx, row);
    },
  }),

  renameAsset: defineAction({
    description: "Renames one character in the asset library.",
    request: z.object({
      assetId: z.number().int().positive(),
      name: z.string().trim().min(1).max(40),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.assets)
        .set({ name: args.name })
        .where(eq(schema.assets.id, args.assetId));
      ctx.invalidateQueries(["assets"]);
      return { ok: true as const };
    },
  }),

  deleteAsset: defineAction({
    description:
      "Removes one character from the asset library. Only the library row goes away: the picture blob is kept, so image nodes already placed on boards from this character keep displaying.",
    request: z.object({ assetId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.assets)
        .where(eq(schema.assets.id, args.assetId));
      ctx.invalidateQueries(["assets"]);
      return { ok: true as const };
    },
  }),

  seedCharacters: defineAction({
    description:
      "One-time starter import for the asset library: when the library is completely empty, imports the user's two established recurring characters — 鲸鱼娘 (the whale maid, Q-version character sheet the user finalized) and 鲸鱼娘的爸爸 (his three-view character sheet) — from the seed image files shipped in the Space's library-seeds directory, so they are reusable as generation references without re-uploading. A no-op once the library holds anything.",
    privileged: [Privileged.readLibrarySeed],
    request: z.object({}),
    response: z.object({ seeded: z.number() }),
    async handler(ctx): Promise<{ seeded: number }> {
      const db = ctx.db<typeof schema>();
      // Only the user's own collection gates the seeding: the imported
      // hongye007 groups (pose/costume/character) live in the same table
      // but must not suppress — or be resurrected by — this starter set.
      const existing = await db
        .select({ id: schema.assets.id })
        .from(schema.assets)
        .where(eq(schema.assets.collection, "mine"))
        .limit(1);
      if (existing.length) return { seeded: 0 };
      const seeds: {
        fileName: "whale-maid.jpg" | "whale-dad.jpg";
        name: string;
        blobKey: string;
      }[] = [
        {
          fileName: "whale-maid.jpg",
          name: "鲸鱼娘",
          blobKey: "library/seed-whale-maid.jpg",
        },
        {
          fileName: "whale-dad.jpg",
          name: "鲸鱼娘的爸爸",
          blobKey: "library/seed-whale-dad.jpg",
        },
      ];
      let seeded = 0;
      for (const s of seeds) {
        const file = await ctx.executePrivileged(Privileged.readLibrarySeed, {
          seedsDir: `${ctx.spaceDir}/library-seeds`,
          fileName: s.fileName,
        });
        const bytes = Buffer.from(file.dataBase64, "base64");
        if (!bytes.length) continue;
        await ctx.blobs.put(s.blobKey, bytes, {
          contentType: "image/jpeg",
        });
        await db.insert(schema.assets).values({
          name: s.name,
          blobKey: s.blobKey,
          mimeType: "image/jpeg",
        });
        seeded++;
      }
      if (seeded) ctx.invalidateQueries(["assets"]);
      return { seeded };
    },
  }),

  importPoseLibrary: defineAction({
    description:
      "Imports the curated pose-reference set into the asset library's separate 动作 (pose) collection — never mixed into the user's own material: 102 everyday-pose line drawings the user selected from the hongye007/open-pose-costume GitHub repository (pose/originals, front views only; the full_sexy and pair series and every chest-focused or backbend pose were filtered out by title and then by eye, and the costume collection was never touched), shipped as JPEGs in the Space's pose-seeds directory. Each pose becomes a library entry named 姿势·<中文姿势名> in the pose collection that can be placed on any board or wired into a generation node as a pose reference. Idempotent: poses are keyed by their deterministic blob key (library/pose-NNN.jpg), so re-running imports only the missing ones and never duplicates or resurrects entries the user deleted under a different key.",
    privileged: [Privileged.readPoseSeedBatch],
    request: z.object({}),
    response: z.object({
      imported: z.number(),
      skipped: z.number(),
      total: z.number(),
    }),
    async handler(
      ctx,
    ): Promise<{ imported: number; skipped: number; total: number }> {
      const db = ctx.db<typeof schema>();
      const BATCH = 10;
      let imported = 0;
      let skipped = 0;
      let total = 0;
      for (let offset = 0; ; offset += BATCH) {
        const batch = await ctx.executePrivileged(
          Privileged.readPoseSeedBatch,
          {
            seedsDir: `${ctx.spaceDir}/pose-seeds`,
            offset,
            limit: BATCH,
          },
        );
        total = batch.total;
        if (!batch.entries.length) break;
        for (const entry of batch.entries) {
          const blobKey = `library/${entry.fileName}`;
          const existing = await db
            .select({ id: schema.assets.id })
            .from(schema.assets)
            .where(eq(schema.assets.blobKey, blobKey))
            .limit(1);
          if (existing.length) {
            skipped++;
            continue;
          }
          const bytes = Buffer.from(entry.dataBase64, "base64");
          if (!bytes.length) {
            skipped++;
            continue;
          }
          await ctx.blobs.put(blobKey, bytes, {
            contentType: "image/jpeg",
          });
          await db.insert(schema.assets).values({
            name: entry.name.slice(0, 40),
            blobKey,
            mimeType: "image/jpeg",
            collection: "pose",
          });
          imported++;
        }
        if (offset + BATCH >= total) break;
      }
      if (imported) ctx.invalidateQueries(["assets"]);
      return { imported, skipped, total };
    },
  }),

  importSeedLibraries: defineAction({
    description:
      "Imports the other two curated hongye007/open-pose-costume reference groups into the asset library as their own separate collections, alongside the pose group: 衣服 (costume — everyday outfit sets from the repo's self-built costume set with its Chinese titles plus keyword-filtered seasonal outfits from the main costume catalog; the lingerie/sexy/swim series were excluded wholesale and every kept outfit was visually checked) and 人物 (character — head-and-shoulders character portraits from the repo's self-built character set plus CC0 portrait-gallery faces, visually checked, bare or suggestive framings dropped). Each group ships as JPEGs + manifest in the Space's costume-seeds / character-seeds directories and lands under its own collection, never mixed into the user's own material or into each other. Idempotent: entries are keyed by deterministic blob keys (library/costume-NNN.jpg, library/character-NNN.jpg), so re-running imports only the missing ones and never duplicates or resurrects deleted entries.",
    privileged: [Privileged.readSeedBatch],
    request: z.object({}),
    response: z.object({
      costume: z.object({
        imported: z.number(),
        skipped: z.number(),
        total: z.number(),
      }),
      character: z.object({
        imported: z.number(),
        skipped: z.number(),
        total: z.number(),
      }),
    }),
    async handler(
      ctx,
    ): Promise<{
      costume: { imported: number; skipped: number; total: number };
      character: { imported: number; skipped: number; total: number };
    }> {
      const costume = await importSeedGroup(ctx, "costume");
      const character = await importSeedGroup(ctx, "character");
      if (costume.imported || character.imported) ctx.invalidateQueries(["assets"]);
      return { costume, character };
    },
  }),
  startAiPlan: defineAction({
    description:
      "Starts an asynchronous AI planning job for 剧情短剧 (kind=drama: logline or uploaded script -> outline, episodes, character anchors （人物四视图： close-up face + headless three-view), scenes, shot script with keyframe/video prompts, planned under the 短剧连贯编排 Skill — every segment 10s with 35-50 chars of dialogue, motivated pauses only, one causal plot line advanced a step per segment with hook-to-hook continuity, hard-cut stitching with no black/fade, checker + one repair pass on violations; the client then produces step by step in a dialog and directly concatenates each episode into one finished video) or the 画布 Agent (kind=agent: one instruction -> a small text/image/video node graph). Returns immediately with a jobId; poll getAiPlanJob. Muse built-in inference by default, or the external text model when providerId is set.",
    request: z.object({
      kind: z.enum(["drama", "agent"]),
      payload: z.string().min(2).max(90000),
      providerId: z.number().int().positive().nullable().optional(),
    }),
    response: aiPlanJobViewSchema,
    async handler(ctx, args): Promise<AiPlanJobView> {
      const db = ctx.db<typeof schema>();
      let engine = "Muse 内置";
      if (args.providerId != null) {
        const row = await loadProvider(ctx, args.providerId);
        if (!row) {
          throw new Error("选的文本平台配置不存在，去「模型 API」里重新选一个");
        }
        const preset = presetById(row.presetId);
        if (!preset?.supportsText) {
          throw new Error(
            `${row.name} 不支持文本规划，换 DeepSeek / OpenRouter / 硅基流动等文本平台，或用 Muse 内置`,
          );
        }
        engine = row.name;
      }
      const jobId = `aiplan-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 9)}`;
      const [job] = await db
        .insert(schema.aiPlanJobs)
        .values({
          id: jobId,
          kind: args.kind,
          payload: args.payload,
          providerId: args.providerId ?? null,
          engine,
          status: "queued",
        })
        .returning();
      if (!job) throw new Error("无法创建规划任务，再试一次");
      const spawned = await ctx.agent.spawnTask(
        [
          "你是无限画布的后台规划执行任务。只做一件事：调用 runAiPlanJob 动作，参数 { jobId } 见下，然后立刻结束。",
          "不要自己规划、不要写任何文件、不要调用其他动作。runAiPlanJob 内部会调用模型规划并把结果或失败原因写回任务记录；它可能运行 1-4 分钟，这是正常的，等它返回即可。",
          "如果 runAiPlanJob 调用本身报错，再调用一次；第二次仍报错就结束并在回复里写明错误原文。",
          `jobId: ${jobId}`,
        ].join("\n"),
        {
          expectsAction: "runAiPlanJob",
          dedupeKey: `ai-plan-${jobId}`,
        },
      );
      if (!spawned.ok) {
        const [failed] = await db
          .update(schema.aiPlanJobs)
          .set({
            status: "failed",
            error: `无法启动后台规划任务：${spawned.error}。重新发起一次。`,
            updatedAt: new Date(),
          })
          .where(eq(schema.aiPlanJobs.id, jobId))
          .returning();
        return aiPlanJobView(failed ?? job);
      }
      const [updated] = await db
        .update(schema.aiPlanJobs)
        .set({ taskId: spawned.taskId, updatedAt: new Date() })
        .where(eq(schema.aiPlanJobs.id, jobId))
        .returning();
      return aiPlanJobView(updated ?? job);
    },
  }),

  runAiPlanJob: defineAction({
    description:
      "Executes one queued AI planning job （剧情短剧大纲/分镜拆解 or 画布 Agent 节点规划）: runs the LLM call (Muse built-in or external text model) and writes the structured plan JSON, or the verbatim failure reason, back to the job row. Called by the background task startAiPlan spawns — not by the UI directly.",
    privileged: [Privileged.providerHttp],
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: aiPlanJobViewSchema,
    async handler(ctx, args): Promise<AiPlanJobView> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.aiPlanJobs)
        .where(eq(schema.aiPlanJobs.id, args.jobId))
        .limit(1);
      const job = rows[0];
      if (!job) throw new Error("规划任务不存在");
      if (job.status === "done") return aiPlanJobView(job);
      if (
        job.status === "failed" &&
        !(job.error ?? "").startsWith("规划超过")
      ) {
        return aiPlanJobView(job);
      }
      await db
        .update(schema.aiPlanJobs)
        .set({ status: "planning", updatedAt: new Date() })
        .where(eq(schema.aiPlanJobs.id, job.id));
      try {
        const result = await runAiPlanInternal(ctx, job);
        const [done] = await db
          .update(schema.aiPlanJobs)
          .set({ status: "done", result, error: null, updatedAt: new Date() })
          .where(eq(schema.aiPlanJobs.id, job.id))
          .returning();
        return aiPlanJobView(done ?? job);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const [failed] = await db
          .update(schema.aiPlanJobs)
          .set({
            status: "failed",
            error: message.slice(0, 900),
            updatedAt: new Date(),
          })
          .where(eq(schema.aiPlanJobs.id, job.id))
          .returning();
        return aiPlanJobView(failed ?? job);
      }
    },
  }),

  getAiPlanJob: defineAction({
    description:
      "Polls one AI planning job （剧情短剧 / 画布 Agent): queued/planning while the background planner runs, done with the structured plan JSON, or failed with the verbatim reason. Fails jobs whose background task died, or that ran past 30 minutes with no live task.",
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: aiPlanJobViewSchema,
    async handler(ctx, args): Promise<AiPlanJobView> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.aiPlanJobs)
        .where(eq(schema.aiPlanJobs.id, args.jobId))
        .limit(1);
      const job = rows[0];
      if (!job) throw new Error("规划任务不存在，可能已被清理，重新发起一次");
      return aiPlanJobView(await settleAiPlanJob(ctx, job));
    },
  }),

  // ------------------------------------------------ drama sessions ----
  // Crash-proof 短剧 Agent workspace persistence. The client saves the
  // whole workspace (script, plan edits, production step, per-item
  // job ids/results, finals) continuously; reopening 短剧 restores it
  // exactly, and in-flight background jobs are re-polled, never
  // re-run or cleaned up. Sessions accumulate — a new drama is a new
  // row — and only deleteDramaSession (explicit user action) removes
  // one.
  saveDramaSession: defineAction({
    description:
      "Saves (upserts) one 剧情短剧 Agent workspace session — script, outline/plan edits, production-dialog step, per-item generation job ids and results, and finals — so closing or crashing mid-generation and reopening 短剧 restores the exact interface and resumes polling background jobs instead of losing or re-running work. Sessions are never auto-deleted.",
    request: z.object({
      id: z.string().min(1).max(64),
      title: z.string().max(200),
      summary: z.string().max(200),
      state: z.string().min(2).max(1_500_000),
    }),
    response: z.object({ ok: z.literal(true), updatedAt: z.number() }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; updatedAt: number }> {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await db
        .insert(schema.dramaSessions)
        .values({
          id: args.id,
          title: args.title,
          summary: args.summary,
          state: args.state,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.dramaSessions.id,
          set: {
            title: args.title,
            summary: args.summary,
            state: args.state,
            updatedAt: now,
          },
        });
      return { ok: true, updatedAt: now.getTime() };
    },
  }),

  listDramaSessions: defineAction({
    description:
      "Lists saved 剧情短剧 Agent sessions (newest first) for the 短剧库 (drama library) and resume entry: title, progress summary, genre/style, aspect, episode/character/scene/shot counts, production progress, finished-episode count and a cover thumbnail derived from the saved workspace. Does not return the full state; opening one uses getDramaSession.",
    request: z.object({}),
    response: z.object({
      sessions: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          summary: z.string(),
          updatedAt: z.number(),
          genre: z.string(),
          aspect: z.string(),
          episodes: z.number(),
          characters: z.number(),
          scenes: z.number(),
          shots: z.number(),
          itemsDone: z.number(),
          itemsTotal: z.number(),
          finalsDone: z.number(),
          finalsTotal: z.number(),
          coverUrl: z.string().nullable(),
          sourcePreview: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          id: schema.dramaSessions.id,
          title: schema.dramaSessions.title,
          summary: schema.dramaSessions.summary,
          state: schema.dramaSessions.state,
          updatedAt: schema.dramaSessions.updatedAt,
        })
        .from(schema.dramaSessions)
        .where(ne(schema.dramaSessions.summary, "__recovered_deleted__"))
        .orderBy(desc(schema.dramaSessions.updatedAt))
        .limit(50);
      // Derive library-card metadata from each saved workspace.
      // Defensive throughout: a session saved by an older build (or
      // a half-written state) still lists with empty metadata
      // instead of breaking the whole library.
      const num = (v: unknown): number =>
        typeof v === "number" && Number.isFinite(v) ? v : 0;
      const str = (v: unknown): string => (typeof v === "string" ? v : "");
      const arr = (v: unknown): Record<string, unknown>[] =>
        Array.isArray(v)
          ? v.filter(
              (x): x is Record<string, unknown> =>
                typeof x === "object" && x !== null,
            )
          : [];
      const obj = (v: unknown): Record<string, unknown> =>
        typeof v === "object" && v !== null
          ? (v as Record<string, unknown>)
          : {};
      const sessions = await Promise.all(
        rows.map(async (r) => {
          // Overlay live job states: the saved workspace may lag
          // jobs that finished after the last client save (crash),
          // and the library/home must show the real progress.
          const reconciled = await reconcileDramaWorkspace(ctx, r.state);
          const w: Record<string, unknown> = reconciled?.workspace ?? {};
          const title =
            typeof obj(w.plan).title === "string" &&
            (obj(w.plan).title as string).trim()
              ? (obj(w.plan).title as string)
              : r.title;
          const plan = obj(w.plan);
          const produce = obj(w.produce);
          const items = arr(produce.items);
          const finals = arr(produce.finals);
          // Cover: a finished scene first (it reads as the drama's
          // world), then a character sheet, then a segment thumb.
          // blob: URLs die with the page that made them — skip.
          const coverOf = (step: string): string | null => {
            for (const i of items) {
              if (i.step !== step || i.status !== "done") continue;
              for (const u of [i.thumbUrl, i.url]) {
                if (typeof u === "string" && u && !u.startsWith("blob:")) {
                  return u;
                }
              }
            }
            return null;
          };
          // Blank workspaces saved by older builds (opened 短剧,
          // typed nothing) are not dramas — keep them out of the
          // library instead of showing 未命名短剧 junk entries.
          const blank =
            !str(w.source).trim() &&
            !plan.title &&
            items.length === 0 &&
            !w.planning;
          if (blank) return null;
          return {
            id: r.id,
            title,
            summary: reconciled?.summary ?? r.summary,
            updatedAt: Math.max(
              r.updatedAt.getTime(),
              reconciled?.lastJobAt ?? 0,
            ),
            genre: str(w.style),
            aspect: str(w.aspect),
            episodes: num(w.episodes) || arr(plan.episodes).length,
            characters: arr(plan.characters).length,
            scenes: arr(plan.scenes).length,
            shots: arr(plan.shots).length,
            itemsDone:
              reconciled?.itemsDone ??
              items.filter(
                (i) => i.status === "done" || i.status === "skipped",
              ).length,
            itemsTotal: reconciled?.itemsTotal ?? items.length,
            finalsDone:
              reconciled?.finalsDone ??
              finals.filter((f) => f.status === "done").length,
            finalsTotal: reconciled?.finalsTotal ?? finals.length,
            coverUrl:
              coverOf("scenes") ?? coverOf("characters") ?? coverOf("videos"),
            sourcePreview: str(w.source).trim().slice(0, 80),
          };
        }),
      );
      return {
        sessions: sessions.filter(
          (x): x is NonNullable<typeof x> => x !== null,
        ),
      };
    },
  }),

  getDramaSession: defineAction({
    description:
      "Returns one saved 剧情短剧 Agent session's full workspace state JSON (or the most recently updated session when id is omitted), for restoring the exact production dialog after a close or crash. Null when none exists.",
    request: z.object({ id: z.string().min(1).max(64).optional() }),
    response: z.object({
      session: z
        .object({
          id: z.string(),
          title: z.string(),
          summary: z.string(),
          state: z.string(),
          updatedAt: z.number(),
        })
        .nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = args.id
        ? await db
            .select()
            .from(schema.dramaSessions)
            .where(eq(schema.dramaSessions.id, args.id))
            .limit(1)
        : await db
            .select()
            .from(schema.dramaSessions)
            .where(ne(schema.dramaSessions.summary, "__recovered_deleted__"))
            .orderBy(desc(schema.dramaSessions.updatedAt))
            .limit(1);
      const row = rows[0];
      if (!row) return { session: null };
      // Overlay live job states (jobs that finished after the last
      // client save — crash — must come back done, not generating),
      // and write the reconciled workspace back so every later read
      // (home, library, another device) sees the same truth. The
      // updatedAt guard keeps a concurrent newer client save from
      // being clobbered.
      const reconciled = await reconcileDramaWorkspace(ctx, row.state);
      if (!reconciled) {
        return {
          session: {
            id: row.id,
            title: row.title,
            summary: row.summary,
            state: row.state,
            updatedAt: row.updatedAt.getTime(),
          },
        };
      }
      const state = JSON.stringify(reconciled.workspace);
      const updatedAt = Math.max(
        row.updatedAt.getTime(),
        reconciled.lastJobAt,
      );
      if (reconciled.changed) {
        await db
          .update(schema.dramaSessions)
          .set({
            summary: reconciled.summary,
            state,
            updatedAt: new Date(updatedAt),
          })
          .where(
            and(
              eq(schema.dramaSessions.id, row.id),
              eq(schema.dramaSessions.updatedAt, row.updatedAt),
            ),
          );
      }
      return {
        session: {
          id: row.id,
          title: row.title,
          summary: reconciled.summary,
          state,
          updatedAt,
        },
      };
    },
  }),

  deleteDramaSession: defineAction({
    description:
      "Deletes one saved 剧情短剧 Agent session. Only ever called from the user's explicit delete in the history list — sessions are otherwise kept indefinitely.",
    request: z.object({ id: z.string().min(1).max(64) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.dramaSessions)
        .where(eq(schema.dramaSessions.id, args.id));
      if (args.id.startsWith("recovered-")) {
        // A recovered workspace is reconstructed from the plan +
        // generation jobs, which outlive the session row: leave a
        // tombstone so deleting it is final, not resurrected on the
        // next open. Tombstones are filtered out of list/get.
        await db
          .insert(schema.dramaSessions)
          .values({
            id: `recovered-deleted-${args.id.slice("recovered-".length)}`,
            title: "",
            summary: "__recovered_deleted__",
            state: "{}",
            updatedAt: new Date(),
          })
          .onConflictDoNothing();
      }
      return { ok: true };
    },
  }),

  getLatestDramaPlan: defineAction({
    description:
      "Returns the most recent finished 剧情短剧 planning result (outline/characters/scenes/shots JSON) and its source payload, so a production session saved before workspace persistence existed can be re-attached to its plan after a crash. Null when no drama plan has finished.",
    request: z.object({}),
    response: z.object({
      plan: z.string().nullable(),
      payload: z.string().nullable(),
      jobId: z.string().nullable(),
      updatedAt: z.number().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.aiPlanJobs)
        .where(
          and(
            eq(schema.aiPlanJobs.kind, "drama"),
            eq(schema.aiPlanJobs.status, "done"),
            isNotNull(schema.aiPlanJobs.result),
          ),
        )
        .orderBy(desc(schema.aiPlanJobs.updatedAt))
        .limit(1);
      const row = rows[0];
      return {
        plan: row?.result ?? null,
        payload: row?.payload ?? null,
        jobId: row?.id ?? null,
        updatedAt: row ? row.updatedAt.getTime() : null,
      };
    },
  }),

  recoverDramaWork: defineAction({
    description:
      "Finds a half-finished 剧情短剧 that has no saved workspace session (made before workspace persistence existed, or the page crashed before the first save landed, or local storage was lost) and returns everything needed to rebuild it exactly: the finished plan, its source payload, and the latest generation job per production item （人物四视图/场景图/逐镜视频） with result URLs. Null when there is nothing orphaned to recover — work a saved session already references is owned by the normal resume path (never re-paired with another plan), the plan must match the assets by character/scene names in the generation prompts, and a recovered session the user deleted stays deleted.",
    request: z.object({}),
    response: z.object({
      recovery: z
        .object({
          planJobId: z.string(),
          plan: z.string(),
          payload: z.string(),
          sessionId: z.string(),
          title: z.string(),
          summary: z.string(),
          lastActivityAt: z.number(),
          jobs: z.array(
            z.object({
              key: z.string(),
              jobId: z.string(),
              status: z.enum([
                "queued",
                "generating",
                "done",
                "failed",
                "cancelled",
              ]),
              resultBlobKey: z.string().nullable(),
              resultUrl: z.string().nullable(),
              error: z.string().nullable(),
              progressNote: z.string().nullable(),
              createdAt: z.number(),
            }),
          ),
        })
        .nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const plans = await db
        .select()
        .from(schema.aiPlanJobs)
        .where(
          and(
            eq(schema.aiPlanJobs.kind, "drama"),
            eq(schema.aiPlanJobs.status, "done"),
            isNotNull(schema.aiPlanJobs.result),
          ),
        )
        .orderBy(desc(schema.aiPlanJobs.createdAt))
        .limit(10);
      if (!plans.length) return { recovery: null };
      const sessions = await db
        .select({
          id: schema.dramaSessions.id,
          summary: schema.dramaSessions.summary,
          state: schema.dramaSessions.state,
          updatedAt: schema.dramaSessions.updatedAt,
        })
        .from(schema.dramaSessions);
      const sessionIds = new Set(sessions.map((s) => s.id));
      // What saved sessions already represent: their produce
      // session ids and every job id they reference. A production
      // group a saved session points at is NOT orphaned — the
      // normal resume path (with server reconcile) owns it. The old
      // logic only compared timestamps, so a job finishing after
      // the last save (镜1 done 13:53:37, session saved 13:52:34)
      // made the SAME work look orphaned and paired it with the
      // newest plan by time window — a different drama's plan
      // （陈小宇） over this drama's assets （林小凡）, which is why
      // home promised 找回《外卖员重生修仙界》7/15 and clicking it
      // did not restore that work.
      const representedProduceIds = new Set<string>();
      const referencedJobIds = new Set<string>();
      for (const s of sessions) {
        if (s.summary === "__recovered_deleted__") continue;
        try {
          const w = dramaObj(JSON.parse(s.state));
          const produce = dramaObj(w.produce);
          if (typeof produce.sessionId === "string") {
            representedProduceIds.add(produce.sessionId);
          }
          for (const item of dramaArr(produce.items)) {
            if (typeof item.jobId === "string") {
              referencedJobIds.add(item.jobId);
            }
          }
        } catch {
          // Unparseable session represents nothing.
        }
      }
      // Production jobs ride the canvas pipeline under synthetic
      // node ids drama-{sessionId}-{itemKey}; group them back into
      // production sessions. Only current-flow item keys count
      // (char-N-set / scene-N / shot-N).
      const dramaJobs = (
        await db
          .select()
          .from(schema.genJobs)
          .orderBy(desc(schema.genJobs.createdAt))
          .limit(1000)
      ).filter((j) => j.nodeId.startsWith("drama-"));
      const itemKeyRe = /^(char-\d+-set|scene-\d+|shot-\d+)$/;
      const groups = new Map<
        string,
        { lastAt: number; byKey: Map<string, GenJobRow> }
      >();
      for (const job of dramaJobs) {
        const m = job.nodeId.match(/^drama-([^-]+)-(.+)$/);
        const sessionId = m?.[1];
        const key = m?.[2];
        if (!sessionId || !key || !itemKeyRe.test(key)) continue;
        let group = groups.get(sessionId);
        if (!group) {
          group = { lastAt: 0, byKey: new Map() };
          groups.set(sessionId, group);
        }
        group.lastAt = Math.max(group.lastAt, job.updatedAt.getTime());
        const prev = group.byKey.get(key);
        if (
          !prev ||
          job.createdAt.getTime() > prev.createdAt.getTime() ||
          (job.createdAt.getTime() === prev.createdAt.getTime() &&
            job.updatedAt.getTime() > prev.updatedAt.getTime())
        ) {
          group.byKey.set(key, job);
        }
      }
      // Orphan groups only, newest activity first.
      const orphans = [...groups.entries()]
        .filter(
          ([sessionId, group]) =>
            !representedProduceIds.has(sessionId) &&
            [...group.byKey.values()].some(
              (j) => !referencedJobIds.has(j.id),
            ),
        )
        .sort((a, b) => b[1].lastAt - a[1].lastAt);
      for (const [sessionId, group] of orphans) {
        // Pair the group with the plan its assets actually belong
        // to: character/scene names from the plan must appear in
        // the generation prompts. Time-window pairing alone paired
        // one drama's assets with another drama's plan; a group no
        // plan matches is left alone rather than mis-rebuilt.
        let bestPlan: (typeof plans)[number] | null = null;
        let bestScore = 0;
        for (const planJob of plans) {
          if (!planJob.result) continue;
          if (
            sessionIds.has(`recovered-${planJob.id}`) ||
            sessionIds.has(`recovered-deleted-${planJob.id}`)
          ) {
            continue;
          }
          let score = 0;
          try {
            const plan = dramaObj(JSON.parse(planJob.result));
            const names = [
              ...dramaArr(plan.characters).map((c) => c.name),
              ...dramaArr(plan.scenes).map((c) => c.name),
            ].filter(
              (n): n is string => typeof n === "string" && n.length >= 2,
            );
            const prompts = [...group.byKey.values()]
              .map((j) => j.prompt)
              .join("\n");
            for (const name of names) {
              if (prompts.includes(name)) score++;
            }
          } catch {
            score = 0;
          }
          if (score > bestScore) {
            bestScore = score;
            bestPlan = planJob;
          }
        }
        if (!bestPlan?.result || bestScore === 0) continue;
        const planJob = bestPlan;
        const planResult: string = bestPlan.result;
        let title = "未命名短剧";
        let total = group.byKey.size;
        let stepLabel = "逐镜视频";
        try {
          const plan = JSON.parse(planResult) as {
            title?: string;
            characters?: unknown[];
            scenes?: unknown[];
            shots?: unknown[];
          };
          title = plan.title?.trim() || title;
          const counts: [string, string, number][] = [
            ["人物四视图", "char-", plan.characters?.length ?? 0],
            ["场景图", "scene-", plan.scenes?.length ?? 0],
            ["逐镜视频", "shot-", plan.shots?.length ?? 0],
          ];
          total = counts.reduce((n, [, , c]) => n + c, 0) || total;
          for (const [label, prefix, count] of counts) {
            const done = [...group.byKey.entries()].filter(
              ([k, j]) => k.startsWith(prefix) && j.status === "done",
            ).length;
            if (done < count) {
              stepLabel = label;
              break;
            }
            stepLabel = "拼接成片";
          }
        } catch {
          // Malformed plan JSON: still return it; the client
          // validates before adopting.
        }
        const doneCount = [...group.byKey.values()].filter(
          (j) => j.status === "done",
        ).length;
        const jobs = await Promise.all(
          [...group.byKey.entries()].map(async ([key, job]) => ({
            key,
            jobId: job.id,
            status: job.status,
            resultBlobKey: job.resultBlobKey,
            resultUrl: job.resultBlobKey
              ? await ctx.blobs.getUrl(job.resultBlobKey)
              : null,
            error: job.error,
            progressNote: job.progressNote,
            createdAt: job.createdAt.getTime(),
          })),
        );
        return {
          recovery: {
            planJobId: planJob.id,
            plan: planResult,
            payload: planJob.payload,
            sessionId,
            title,
            summary: `${stepLabel} · ${doneCount}/${total} 项已生成`,
            lastActivityAt: group.lastAt,
            jobs,
          },
        };
      }
      return { recovery: null };
    },
  }),

  importMediaFromUrl: defineAction({
    description:
      "Flow bridge import: fetches one public https image/video URL server-side (SSRF-guarded, no cookies or login session ever forwarded — only links that work without login, e.g. a Flow result media link copied by the bridge bookmarklet) and stores it as owned canvas media, returning its blob key and display URL so the client can place it on the canvas.",
    request: z.object({
      url: z.string().trim().min(1).max(4000),
    }),
    response: z.object({
      blobKey: z.string(),
      url: z.string(),
      kind: z.enum(["image", "video"]),
      mimeType: z.string(),
      sizeBytes: z.number(),
    }),
    privileged: [Privileged.providerHttp],
    async handler(ctx, args) {
      const raw = args.url.trim();
      if (/^(blob|data|javascript):/i.test(raw)) {
        throw new Error(
          "这是浏览器内部链接（blob:/data: 开头），离开 Flow 页面就失效，导不进来。改在 Flow 里点下载，再用「选文件/拖拽/粘贴」带回；或复制成品的分享/媒体链接再粘贴。",
        );
      }
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        throw new Error("这不是一个完整链接。粘贴 https:// 开头的图片或视频链接。");
      }
      if (parsed.protocol !== "https:") {
        throw new Error("只支持 https:// 链接。");
      }
      const res = await providerHttpFn(ctx)({
        url: parsed.toString(),
        method: "GET",
        timeoutMs: 25_000,
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "image/*,video/*,*/*;q=0.5",
        },
      });
      if (res.status >= 400) {
        throw new Error(
          `链接打开失败（${res.status}）：可能已过期，或需要登录才能看——带登录的链接服务器拿不到（也不会拿你的登录会话）。改在 Flow 里下载成品后选文件/拖拽/粘贴带回。`,
        );
      }
      const mimeType = (res.contentType.split(";")[0] ?? "")
        .trim()
        .toLowerCase();
      const imageExt: Record<string, string> = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
        "image/gif": "gif",
      };
      const videoExt: Record<string, string> = {
        "video/mp4": "mp4",
        "video/webm": "webm",
        "video/quicktime": "mov",
      };
      const kind = imageExt[mimeType]
        ? ("image" as const)
        : videoExt[mimeType]
          ? ("video" as const)
          : null;
      if (!kind) {
        throw new Error(
          `这个链接返回的不是图片/视频（${mimeType || "未知类型"}），可能是网页或分享页。打开它找到成品图/视频，复制媒体链接，或下载后选文件带回。`,
        );
      }
      const bytes = Buffer.from(res.dataBase64, "base64");
      if (bytes.length === 0) throw new Error("链接返回的文件是空的。");
      const ext = (kind === "image" ? imageExt : videoExt)[mimeType]!;
      const blobKey = `${
        kind === "image" ? "canvas-images" : "canvas-videos"
      }/import-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: mimeType });
      return {
        blobKey,
        url: await ctx.blobs.getUrl(blobKey),
        kind,
        mimeType,
        sizeBytes: bytes.length,
      };
    },
  }),

  startFlowBridge: defineAction({
    description:
      "Starts the cloud-browser bridge: spawns a Muse task that opens Google Flow's image/video creation page in the cloud browser and relays a screenshot frame + page status back every ~20 seconds (reportBridgeFrame), so the panel shows the browser's quasi-realtime state. If a bridge session is already active it is returned (an optional instruction is queued as a command instead of spawning a duplicate). The task never enters credentials — a login wall reports waiting_login for the user to take over.",
    request: z.object({
      instruction: z.string().trim().max(2000).optional(),
    }),
    response: bridgeViewSchema,
    async handler(ctx, args): Promise<BridgeView> {
      const db = ctx.db<typeof schema>();
      const active = await latestBridgeSession(ctx);
      if (
        active &&
        ["starting", "live", "waiting_login", "working"].includes(
          active.status,
        )
      ) {
        if (args.instruction) {
          await db.insert(schema.bridgeCommands).values({
            sessionId: active.id,
            text: args.instruction,
            status: "pending",
          });
        }
        return bridgeView(ctx, active);
      }
      const stamp = Date.now().toString(36);
      const rand = Math.random().toString(36).slice(2, 8);
      const sessionId = `bridge-${stamp}-${rand}`;
      const frameToken = `br${stamp}${rand}`.replace(/[^a-z0-9]/g, "");
      const inboxDir = `${ctx.spaceDir}/gen-inbox`;
      const [row] = await db
        .insert(schema.bridgeSessions)
        .values({
          id: sessionId,
          status: "starting",
          frameToken,
          note: "正在启动云端浏览器桥接…",
        })
        .returning();
      if (!row) throw new Error("桥接会话创建失败");
      if (args.instruction) {
        await db.insert(schema.bridgeCommands).values({
          sessionId,
          text: args.instruction,
          status: "pending",
        });
      }
      const taskMessage = [
        "你负责「无限画布」的云端浏览器桥接：让用户在空间面板里实时看到云端浏览器打开 Google Flow 的情况，并按用户在面板里发的指令操作。不要发任何聊天消息，只通过本空间（slug: wu-xian-hua-bu）的动作回报。",
        "",
        "第一步：用你的云端浏览器工具打开 Google Flow 生成图片/视频创作页 https://flow.google.com/project/new（直达新建项目创作页，不要停在 Flow 首页）。如果浏览器里已经开着 Flow 创作页，就用现有的，不要新开一堆标签页，也不要关闭任何标签页。",
        "登录红线：绝不输入、索要或代填任何账号密码/验证码。如果页面停在 Google 登录/选择账号页，状态报 waiting_login，note 写「等你在聊天里接管云端浏览器登录（登完回到创作页我继续）」，然后保持心跳等登录完成；登录成功进到创作页后状态改 live。",
        "",
        "心跳回传（核心，循环执行，最长 45 分钟）：每约 10 秒一轮——",
        `1. 给云端浏览器当前页面截图，把截图文件复制到画布收件目录：先 mkdir -p "${inboxDir}"，复制为 "${inboxDir}/job-${frameToken}-f<序号>.jpg"（序号从 1 递增，每帧换新序号；截图若是 png 就用 .png 扩展名。文件超过 2MB 先用 ffmpeg 缩到宽 1280、质量 q:v 5 再复制）。`,
        `2. 调用 reportBridgeFrame 动作，参数：{ sessionId: "${sessionId}", status, pageUrl: 当前页面完整 URL, pageTitle: 页面标题, note: 一句中文说明现在在干什么/页面什么状态, frameFileName: "job-${frameToken}-f<序号>.jpg", frameMimeType: "image/jpeg" }。status 取值：live（在创作页待命）/ waiting_login（等用户登录）/ working（正在执行指令或生成中）/ error（出错，note 写清原因）/ stopped（收到停止或到时限，最后一次回报）。截不到图时可以不带 frameFileName 只报状态，但要尽量带图——用户要看的就是画面。`,
        "3. 看 reportBridgeFrame 的返回值：{ stop, commands }。stop 为 true 时，回报一次 status=stopped 后结束任务（不要关浏览器/标签页）。commands 是用户在面板新发的指令（每条有 id 和 text）：逐条在云端浏览器里执行（比如在 Flow 创作页选图片/视频、画幅、填提示词、点生成、下载成品）。执行中每轮心跳 status 报 working 并说明进度；一条指令做完，在下一轮 reportBridgeFrame 里带 completed: [{ id, ok: true, result: 一句结果说明 }]；做不到就 ok: false 并写清卡在哪。没有新指令就继续心跳待命，不要自己乱点、不要擅自生成（生成会扣用户 Flow 积分，只有指令明确要求生成时才点生成）。",
        "4. 两轮心跳之间等约 10 秒（可用 exec sleep 10）。生成进行中也保持心跳截图，让用户看到进度。",
        "",
        "成品回存：指令生成的图片/视频完成后，在 Flow 里下载成品文件，复制到收件目录为 " +
          `"${inboxDir}/job-${frameToken}-r<序号>.mp4"（图片用 .jpg/.png，序号递增），再调用 saveBridgeResult 动作，参数：{ sessionId: "${sessionId}", fileName, mimeType, name: 用提示词前 40 字作名字 }。图片会存进素材库（我的素材），视频存为画布媒体。存完在心跳 note 和指令 result 里说明「成品已存素材库」。`,
        "",
        "异常处理：云端浏览器工具不可用、Flow 打不开、或连续 3 轮截不到图时，reportBridgeFrame 报 status=error，note 带上真实原因原文，然后结束任务，不要假装在运行。45 分钟到时回报 stopped 并结束，用户可再点连接。",
        `sessionId: ${sessionId}`,
      ].join("\n");
      const spawned = await ctx.agent.spawnTask(taskMessage, {
        expectsAction: "reportBridgeFrame",
        dedupeKey: `flow-bridge-${sessionId}`,
      });
      if (!spawned.ok) {
        const [failed] = await db
          .update(schema.bridgeSessions)
          .set({
            status: "error",
            note: `桥接任务启动失败：${spawned.error}`,
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeSessions.id, sessionId))
          .returning();
        return bridgeView(ctx, failed ?? row);
      }
      const [updated] = await db
        .update(schema.bridgeSessions)
        .set({ taskId: spawned.taskId, updatedAt: new Date() })
        .where(eq(schema.bridgeSessions.id, sessionId))
        .returning();
      return bridgeView(ctx, updated ?? row);
    },
  }),

  getFlowBridge: defineAction({
    description:
      "Returns the latest cloud-browser bridge session for the panel's quasi-realtime viewport: status, current page url/title, the newest screenshot frame URL and its age, heartbeat time, and the recent user commands with their states. Reconciles a dead bridge task into an honest error/stopped state instead of showing a frozen frame as live.",
    request: z.object({}),
    response: bridgeViewSchema,
    async handler(ctx): Promise<BridgeView> {
      const row = await latestBridgeSession(ctx);
      if (!row) return emptyBridgeView();
      return bridgeView(ctx, await reconcileBridgeSession(ctx, row));
    },
  }),

  sendBridgeCommand: defineAction({
    description:
      "Queues one user instruction typed in the panel for the cloud-browser bridge task (e.g. generate a video with a prompt in Flow); the task picks it up on its next ~20s heartbeat report and executes it in the cloud browser, reporting progress and the result back through the bridge state.",
    request: z.object({
      sessionId: z.string().min(1).max(64),
      text: z.string().trim().min(1).max(2000),
    }),
    response: bridgeViewSchema,
    async handler(ctx, args): Promise<BridgeView> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.bridgeSessions)
        .where(eq(schema.bridgeSessions.id, args.sessionId))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("桥接会话不存在，先点「连接云端浏览器」");
      if (!["starting", "live", "waiting_login", "working"].includes(row.status)) {
        throw new Error("桥接没在运行，先点「连接云端浏览器」再发指令");
      }
      await db.insert(schema.bridgeCommands).values({
        sessionId: args.sessionId,
        text: args.text,
        status: "pending",
      });
      return bridgeView(ctx, row);
    },
  }),

  stopFlowBridge: defineAction({
    description:
      "Stops the cloud-browser bridge: the bridge task sees the stop flag on its next heartbeat report, reports stopped, and ends (the cloud browser and its Flow page stay open). If the task is already gone the session settles to stopped immediately.",
    request: z.object({ sessionId: z.string().min(1).max(64) }),
    response: bridgeViewSchema,
    async handler(ctx, args): Promise<BridgeView> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.bridgeSessions)
        .where(eq(schema.bridgeSessions.id, args.sessionId))
        .limit(1);
      const row = rows[0];
      if (!row) return emptyBridgeView();
      if (["stopped", "error"].includes(row.status)) {
        return bridgeView(ctx, row);
      }
      const heartbeatStale =
        !row.heartbeatAt ||
        Date.now() - row.heartbeatAt.getTime() > 60_000;
      const [updated] = await db
        .update(schema.bridgeSessions)
        .set({
          status: heartbeatStale ? "stopped" : "stopping",
          note: heartbeatStale
            ? "桥接已停止（心跳已断，直接结束）"
            : "正在停止桥接…",
          updatedAt: new Date(),
        })
        .where(eq(schema.bridgeSessions.id, args.sessionId))
        .returning();
      return bridgeView(ctx, updated ?? row);
    },
  }),

  reportBridgeFrame: defineAction({
    description:
      "Called by the spawned bridge task every ~20 seconds: reports the cloud browser's current page (url/title/status/note) and optionally a screenshot frame file copied into the gen-inbox (claimed host-side and stored as the session's latest frame for the panel viewport), plus completions of user commands. Returns the stop flag and any pending user commands for the task to execute next.",
    privileged: [Privileged.claimGenFile],
    request: z.object({
      sessionId: z.string().min(1).max(64),
      status: z.enum(["live", "waiting_login", "working", "error", "stopped"]),
      pageUrl: z.string().max(2000).optional(),
      pageTitle: z.string().max(300).optional(),
      note: z.string().max(500).optional(),
      frameFileName: z.string().min(1).max(120).optional(),
      frameMimeType: z.string().min(1).max(100).optional(),
      completed: z
        .array(
          z.object({
            id: z.number().int().positive(),
            ok: z.boolean(),
            result: z.string().max(500),
          }),
        )
        .max(5)
        .optional(),
    }),
    response: z.object({
      stop: z.boolean(),
      commands: z.array(
        z.object({ id: z.number(), text: z.string() }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.bridgeSessions)
        .where(eq(schema.bridgeSessions.id, args.sessionId))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("桥接会话不存在");
      const now = new Date();
      let frameBlobKey = row.frameBlobKey;
      let frameSeq = row.frameSeq;
      let frameAt = row.frameAt;
      if (args.frameFileName) {
        const claimed = await ctx.executePrivileged(Privileged.claimGenFile, {
          inboxDir: `${ctx.spaceDir}/gen-inbox`,
          fileName: args.frameFileName,
        });
        const mimeType =
          args.frameMimeType === "image/png" ? "image/png" : "image/jpeg";
        const ext = mimeType === "image/png" ? "png" : "jpg";
        frameSeq = row.frameSeq + 1;
        frameBlobKey = `bridge-frames/${row.id}/f${frameSeq}.${ext}`;
        await ctx.blobs.put(
          frameBlobKey,
          Buffer.from(claimed.dataBase64, "base64"),
          { contentType: mimeType },
        );
        frameAt = now;
      }
      for (const done of args.completed ?? []) {
        await db
          .update(schema.bridgeCommands)
          .set({
            status: done.ok ? "done" : "failed",
            result: done.result,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.bridgeCommands.id, done.id),
              eq(schema.bridgeCommands.sessionId, args.sessionId),
            ),
          );
      }
      const stopRequested = row.status === "stopping";
      const nextStatus =
        stopRequested && args.status !== "stopped"
          ? "stopping"
          : args.status;
      await db
        .update(schema.bridgeSessions)
        .set({
          status: nextStatus,
          pageUrl: args.pageUrl ?? row.pageUrl,
          pageTitle: args.pageTitle ?? row.pageTitle,
          note: args.note ?? row.note,
          frameBlobKey,
          frameSeq,
          frameAt,
          heartbeatAt: now,
          updatedAt: now,
        })
        .where(eq(schema.bridgeSessions.id, args.sessionId));
      if (stopRequested || args.status === "stopped" || args.status === "error") {
        return { stop: true, commands: [] };
      }
      const pending = await db
        .select()
        .from(schema.bridgeCommands)
        .where(
          and(
            eq(schema.bridgeCommands.sessionId, args.sessionId),
            eq(schema.bridgeCommands.status, "pending"),
          ),
        )
        .orderBy(asc(schema.bridgeCommands.id))
        .limit(5);
      for (const cmd of pending) {
        await db
          .update(schema.bridgeCommands)
          .set({ status: "running", updatedAt: now })
          .where(eq(schema.bridgeCommands.id, cmd.id));
      }
      return {
        stop: false,
        commands: pending.map((c) => ({ id: c.id, text: c.text })),
      };
    },
  }),

  saveBridgeResult: defineAction({
    description:
      "Called by the spawned bridge task to deliver a finished Flow result it downloaded in the cloud browser (file copied into the gen-inbox, claimed host-side): images are saved into the asset library （素材库 · 我的素材）, videos are stored as canvas media. Updates the bridge session note so the panel shows the save landed.",
    privileged: [Privileged.claimGenFile],
    request: z.object({
      sessionId: z.string().min(1).max(64),
      fileName: z.string().min(1).max(120),
      mimeType: z.string().min(1).max(100),
      name: z.string().trim().min(1).max(40),
    }),
    response: z.object({
      ok: z.literal(true),
      kind: z.enum(["image", "video"]),
      url: z.string(),
    }),
    async handler(ctx, args): Promise<{ ok: true; kind: "image" | "video"; url: string }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.bridgeSessions)
        .where(eq(schema.bridgeSessions.id, args.sessionId))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("桥接会话不存在");
      const imageExt: Record<string, string> = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
        "image/gif": "gif",
      };
      const videoExt: Record<string, string> = {
        "video/mp4": "mp4",
        "video/webm": "webm",
        "video/quicktime": "mov",
      };
      const kind = imageExt[args.mimeType]
        ? ("image" as const)
        : videoExt[args.mimeType]
          ? ("video" as const)
          : null;
      if (!kind) {
        throw new Error(`成品格式不支持：${args.mimeType}（只收 JPG/PNG/WebP/GIF 图片和 MP4/WebM/MOV 视频）`);
      }
      const claimed = await ctx.executePrivileged(Privileged.claimGenFile, {
        inboxDir: `${ctx.spaceDir}/gen-inbox`,
        fileName: args.fileName,
      });
      const ext = (kind === "image" ? imageExt : videoExt)[args.mimeType]!;
      const blobKey =
        kind === "image"
          ? `library/bridge-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`
          : `canvas-videos/bridge-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
      await ctx.blobs.put(blobKey, Buffer.from(claimed.dataBase64, "base64"), {
        contentType: args.mimeType,
      });
      if (kind === "image") {
        await db.insert(schema.assets).values({
          name: args.name,
          blobKey,
          mimeType: args.mimeType,
        });
        ctx.invalidateQueries(["assets"]);
      }
      const now = new Date();
      await db
        .update(schema.bridgeSessions)
        .set({
          note:
            kind === "image"
              ? `成品「${args.name}」已存进素材库（我的素材）`
              : `成品视频「${args.name}」已存为画布媒体（仓库里能找到）`,
          lastResultAt: now,
          heartbeatAt: now,
          updatedAt: now,
        })
        .where(eq(schema.bridgeSessions.id, args.sessionId));
      return { ok: true as const, kind, url: await ctx.blobs.getUrl(blobKey) };
    },
  }),

  browseWeb: defineAction({
    description:
      "In-space browser fetch: given keywords it returns parsed search results (Bing/Baidu/DuckDuckGo, with automatic fallback when an engine blocks the server, e.g. Baidu's captcha); given a URL it fetches the public page server-side and returns a reader document (title, text blocks, proxied images, clickable links). No cookies or login sessions are ever forwarded — login-walled sites stay on the split-window launch.",
    request: z.object({
      input: z.string().trim().min(1).max(2000),
      engine: z.enum(["bing", "baidu", "ddg"]).default("bing"),
    }),
    response: z.object({
      kind: z.enum(["search", "page", "error"]),
      title: z.string(),
      url: z.string(),
      engineUsed: z.string(),
      note: z.string(),
      results: z.array(
        z.object({
          title: z.string(),
          url: z.string(),
          host: z.string(),
          snippet: z.string(),
        }),
      ),
      blocks: z.array(
        z.object({
          kind: z.enum(["h", "p", "li", "quote", "img"]),
          text: z.string(),
          src: z.string(),
        }),
      ),
      links: z.array(
        z.object({ text: z.string(), url: z.string(), host: z.string() }),
      ),
    }),
    privileged: [Privileged.providerHttp],
    async handler(ctx, args) {
      const empty = {
        title: "",
        url: "",
        engineUsed: "",
        note: "",
        results: [] as SearchResult[],
        blocks: [] as ReaderBlock[],
        links: [] as { text: string; url: string; host: string }[],
      };
      const input = args.input.trim();
      const domainLike =
        /^https?:\/\//i.test(input) ||
        (!/\s/.test(input) && /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(input));

      if (!domainLike) {
        // Search, with honest fallback: Baidu captchas datacenter
        // IPs and any engine can hiccup — never return a dead end
        // when another engine can answer.
        const order: BrowseEngine[] = [
          args.engine,
          ...(["bing", "ddg", "baidu"] as BrowseEngine[]).filter(
            (e) => e !== args.engine,
          ),
        ];
        let lastError = "";
        for (const engine of order) {
          try {
            const res = await browseFetch(
              ctx,
              BROWSE_SEARCH_URL[engine](input),
            );
            if (res.status >= 400) {
              lastError = `${BROWSE_ENGINE_NAMES[engine]}返回 ${res.status}`;
              continue;
            }
            const results = BROWSE_PARSERS[engine](res.text);
            if (!results.length) {
              lastError =
                engine === "baidu"
                  ? "百度对服务器弹了验证码"
                  : `${BROWSE_ENGINE_NAMES[engine]}没返回结果`;
              continue;
            }
            return {
              ...empty,
              kind: "search" as const,
              title: `${input} · ${BROWSE_ENGINE_NAMES[engine]}搜索`,
              url: BROWSE_SEARCH_URL[engine](input),
              engineUsed: engine,
              note:
                engine === args.engine
                  ? ""
                  : `${lastError}，已自动改用${BROWSE_ENGINE_NAMES[engine]}。`,
              results,
            };
          } catch (err) {
            lastError =
              err instanceof Error ? err.message : String(err);
          }
        }
        return {
          ...empty,
          kind: "error" as const,
          title: input,
          note: `搜索失败：${lastError.slice(0, 200)}。换个关键词或稍后再试。`,
        };
      }

      // Page fetch. The channel is https-only; upgrade http:// and
      // say so rather than failing.
      let target = /^https?:\/\//i.test(input) ? input : `https://${input}`;
      let note = "";
      if (/^http:\/\//i.test(target)) {
        target = target.replace(/^http:\/\//i, "https://");
        note = "已自动升级为 https 打开。";
      }
      try {
        const res = await browseFetch(ctx, target);
        if (res.status >= 400) {
          return {
            ...empty,
            kind: "error" as const,
            title: target,
            url: res.finalUrl,
            note: `这个页面返回了 ${res.status}（可能需要登录、被站点拦截，或地址不对）。可以点右上角在新窗口打开，自己登录查看。`,
          };
        }
        const type = res.contentType.toLowerCase();
        if (type.startsWith("image/")) {
          const proxied = await proxyBrowserImage(ctx, res.finalUrl);
          return {
            ...empty,
            kind: "page" as const,
            title: res.finalUrl,
            url: res.finalUrl,
            note,
            blocks: proxied
              ? [{ kind: "img" as const, text: "", src: proxied }]
              : [],
          };
        }
        if (
          type &&
          !type.includes("html") &&
          !type.includes("text") &&
          !type.includes("xml")
        ) {
          return {
            ...empty,
            kind: "error" as const,
            title: target,
            url: res.finalUrl,
            note: `这不是网页（${type.split(";")[0]}），阅读模式打不开。可以点右上角在新窗口打开。`,
          };
        }
        const page = parseReaderPage(res.text, res.finalUrl);
        const blocks = await proxyReaderImages(ctx, page.blocks);
        if (!blocks.length) {
          return {
            ...empty,
            kind: "error" as const,
            title: page.title || target,
            url: res.finalUrl,
            note: "页面抓到了，但正文是脚本动态渲染的，阅读模式提取不到内容。可以点右上角在新窗口打开原网页。",
            links: page.links,
          };
        }
        return {
          ...empty,
          kind: "page" as const,
          title: page.title || res.finalUrl,
          url: res.finalUrl,
          note,
          blocks,
          links: page.links,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ...empty,
          kind: "error" as const,
          title: target,
          url: target,
          note: `打不开：${msg.slice(0, 220)}。检查网址，或点右上角在新窗口打开。`,
        };
      }
    },
  }),
} satisfies ActionsModule;
