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
import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm";
import * as schema from "./schema";

const ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4"] as const;
const DURATIONS = [5, 10] as const;

// Watchdog: video generation runs in a spawned Muse task that calls back
// when done. If that task dies silently, the job would sit in
// queued/generating forever and the canvas would show "生成中" for good.
// Any pending job older than this is treated as lost: getBoard and
// getJobStatuses expire it to failed (and flip its node to failed) so the
// user can retry. A callback that still arrives afterwards for a job that
// only ever timed out is accepted (see completeGeneration).
const GEN_TIMEOUT_MS = 15 * 60 * 1000;
const TIMEOUT_ERROR =
  "生成超时：超过 15 分钟没有等到结果，已自动结束。点「重新生成」再试一次。";

const nodeSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.enum(["image", "video", "gen"]),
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
  genStatus: z
    .enum(["idle", "generating", "done", "failed"])
    .nullable()
    .optional(),
  jobId: z.string().max(64).nullable().optional(),
  genError: z.string().max(500).nullable().optional(),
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
  error: z.string().nullable(),
  // Epoch ms; the client shows "已等待约 N 分钟" for pending jobs.
  createdAt: z.number(),
});

const boardViewSchema = z.object({
  id: z.number(),
  name: z.string(),
  nodes: z.array(nodeSchema),
  edges: z.array(edgeSchema),
  imageUrls: z.record(z.string(), z.string()),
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
  prompt: z.string(),
  aspect: z.string(),
  durationSec: z.number().nullable(),
  boardId: z.number(),
  boardName: z.string(),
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
    error: job.error,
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
    .set({ status: "failed", error, updatedAt: new Date() })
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
 * fail it so the canvas stops showing "生成中" forever.
 */
async function expireJobIfStale(ctx: Ctx, job: GenJobRow): Promise<GenJobRow> {
  if (job.status !== "queued" && job.status !== "generating") return job;
  if (Date.now() - job.createdAt.getTime() <= GEN_TIMEOUT_MS) return job;
  return failJob(ctx, job, TIMEOUT_ERROR);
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
): Promise<GenJobRow> {
  if (job.status !== "queued" && job.status !== "generating") return job;
  if (!job.taskId) return job;
  let st: Awaited<ReturnType<typeof ctx.agent.status>>;
  try {
    st = await ctx.agent.status(job.taskId);
  } catch {
    // Status is best-effort; the timeout watchdog remains the backstop.
    return job;
  }
  const reason = (st.failureReason ?? st.finalResponse ?? "")
    .trim()
    .slice(0, 200);
  if (st.status === "failed") {
    return failJob(
      ctx,
      job,
      reason
        ? `后台生成任务失败：${reason}。点「重新生成」再试一次。`
        : "后台生成任务失败，没有回填结果。点「重新生成」再试一次。",
    );
  }
  if (st.status === "completed" && st.returnContractStatus === "unsatisfied") {
    // The raw reason for this case is an internal code
    // ("expected_return_action_missing"); show the user what it means
    // instead of leaking the code into the node.
    const friendly =
      reason === "expected_return_action_missing" ? "" : reason;
    return failJob(
      ctx,
      job,
      friendly
        ? `后台生成任务已结束，但没有回填结果：${friendly}。点「重新生成」再试一次。`
        : "后台生成任务已结束，但没有回填结果。点「重新生成」再试一次。",
    );
  }
  if (
    st.status === "not_found" &&
    Date.now() - job.createdAt.getTime() > 5 * 60 * 1000
  ) {
    // Status is an in-memory registry; give a fresh task a grace period
    // before concluding its handle is really gone.
    return failJob(
      ctx,
      job,
      "后台生成任务已丢失（可能服务重启过），没有回填结果。点「重新生成」再试一次。",
    );
  }
  return job;
}

/** Settle one job row for display: task reconciliation, then the timeout. */
async function settleJob(ctx: Ctx, job: GenJobRow): Promise<GenJobRow> {
  return expireJobIfStale(ctx, await reconcileJobWithTask(ctx, job));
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

/**
 * Stage ONE reference image into the gen-inbox via the privileged
 * handler, retrying transient transport failures (up to 3 attempts with
 * a short backoff). One image per call keeps each payload small — the
 * production failure was a ~6MB two-reference request reset mid-flight —
 * and a reset then only ever costs that one image a retry, not the job.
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
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const staged = await ctx.executePrivileged(
        Privileged.stageGenRefImages,
        {
          inboxDir: args.inboxDir,
          jobId: args.jobId,
          startIndex: args.index,
          images: [{ dataBase64: args.dataBase64, ext: args.ext }],
        },
      );
      const name = staged.fileNames[0];
      if (!name) throw new Error("参考图写入后没有返回文件名");
      return name;
    } catch (err) {
      lastErr = err;
      if (!isTransientPrivilegedError(err) || attempt === 2) throw err;
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("参考图写入失败");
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
};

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
  const jobs = await Promise.all(jobRows.map((j) => jobView(ctx, j)));
  return {
    id: board.id,
    name: board.name,
    nodes: doc.nodes,
    edges: doc.edges ?? [],
    imageUrls,
    viewport: doc.viewport,
    jobs,
  };
}

// ---- Source-package ZIP （开源源码包） --------------------------------------
// Minimal stored (no compression) ZIP writer: the package is source
// text plus three already-compressed WebP illustrations, so stored
// entries keep the archive valid in every unzip tool with no zip
// dependency. CRC-32 is computed per entry as the format requires.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i] ?? 0;
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries: { name: string; data: Buffer }[]): Buffer {
  const now = new Date();
  const dosTime =
    (now.getHours() << 11) |
    (now.getMinutes() << 5) |
    Math.floor(now.getSeconds() / 2);
  const dosDate =
    ((now.getFullYear() - 1980) << 9) |
    ((now.getMonth() + 1) << 5) |
    now.getDate();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 file names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, entry.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + entry.data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

// ---- Open-source package texts （开源包文本） --------------------------------
// Server-side copies of the three files the GitHub panel generates
// (README.md / LICENSE / .gitignore). The panel keeps its own copies
// for preview / copy / download and passes them to buildSourcePackage,
// so the ZIP always matches what the panel shows; these copies exist
// so listSourceFiles / getSourceFile can serve the SAME package files
// to a caller that only knows the owner + repo (the user handing
// files over one by one). Keep the two copies in sync when editing.
const PACKAGE_DEFAULT_OWNER = "che59064-spec";
const PACKAGE_DEFAULT_REPO = "muse-canva";
const PACKAGE_IMAGE_NAMES = [
  "github-hero.webp",
  "github-workflow.webp",
  "github-library.webp",
] as const;

function sanitizePackageRepo(raw: string): string {
  return raw.trim().replace(/[^A-Za-z0-9._-]/g, "-") || PACKAGE_DEFAULT_REPO;
}

function buildPackageReadme(owner: string, repo: string): string {
  const o = owner.trim() || PACKAGE_DEFAULT_OWNER;
  const r = repo.trim() || PACKAGE_DEFAULT_REPO;
  return [
    "# muse-canva",
    "",
    "无限画布 · Infinite Canvas — 把图片、视频和 AI 生成节点铺在一张无限画布上：拖拽、连线、把参考图喂给生成节点，一条创作流水线就在画布上跑完。",
    "",
    "![无限画布封面](docs/images/github-hero.webp)",
    "",
    "## 功能",
    "",
    "- **无限画布** — 平移 / 缩放 / 小地图 / 框选 / 多选，节点自由拖放，窗口尺寸跟随素材真实比例",
    "- **多画布** — 新建、命名、切换、删除多张画布，每张独立保存",
    "- **AI 生图 / 生视频** — 生成节点写提示词即可出图出片；参考图连线接入，图生图、多图参考、比例与时长可选",
    "- **素材库** — 角色 / 动作 / 衣服 / 人物分组保存，一点放到任意画布复用",
    "- **仓库** — 全部生成成品按时间收拢，随时放回画布，不用重新生成",
    "- **黑 / 白双主题** — 毛玻璃界面 + macOS 式弹出动画，深色浅色一键切换",
    "",
    "![节点连线工作流](docs/images/github-workflow.webp)",
    "",
    "## 工作流",
    "",
    "1. 上传一张参考图，或从素材库点一张图放到画布",
    "2. 从图片两侧圆点拖一条线，连到生成节点",
    "3. 在生成面板写提示词、选比例，点生成 — 成品自动进仓库",
    "",
    "![素材库与仓库](docs/images/github-library.webp)",
    "",
    "## 技术栈",
    "",
    "- React + TypeScript + Tailwind CSS v4（前端）",
    "- 服务端 Actions + SQLite / Drizzle（画布文档、素材库、生成任务）",
    "- 图片 / 视频生成经 Muse 工具链桥接（生成任务状态机 + 看门狗）",
    "",
    "## 本地运行",
    "",
    "```bash",
    "bun install",
    "bun run dev",
    "```",
    "",
    "> 本仓库只包含代码与文档配图，不包含任何个人画布数据、生成图片 / 视频与素材库图片。",
    "",
    "## 仓库",
    "",
    "`https://github.com/" + o + "/" + r + "`",
    "",
    "## License",
    "",
    "MIT — 见 [LICENSE](LICENSE)。素材库导入的第三方参考图各自遵循其来源许可，不在本仓库 MIT 授权范围内，仓库中亦不包含这些图片。",
    "",
  ].join("\n");
}

const PACKAGE_LICENSE = [
  "MIT License",
  "",
  "Copyright (c) 2026 jerry (che59064-spec)",
  "",
  "Permission is hereby granted, free of charge, to any person obtaining a copy",
  'of this software and associated documentation files (the "Software"), to deal',
  "in the Software without restriction, including without limitation the rights",
  "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
  "copies of the Software, and to permit persons to whom the Software is",
  "furnished to do so, subject to the following conditions:",
  "",
  "The above copyright notice and this permission notice shall be included in all",
  "copies or substantial portions of the Software.",
  "",
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
  "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
  "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
  "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
  "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
  "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
  "SOFTWARE.",
  "",
].join("\n");

const PACKAGE_GITIGNORE = [
  "node_modules/",
  "dist/",
  ".space-build/",
  "",
  "# 用户数据 — 绝不开源",
  "app.db",
  "app.db-*",
  "gen-inbox/",
  "*-seeds/",
  "*.local",
  ".env",
  ".env.*",
  "",
].join("\n");

// Extensions whose package files are plain text: getSourceFile returns
// their content inline. Anything else (the WebP illustrations) is
// handed back as a blob download URL instead of inline bytes.
const PACKAGE_TEXT_EXTS = new Set([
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
  ".txt",
]);

function packageFileKind(
  path: string,
): "text" | "binary" {
  if (path === "LICENSE" || path === ".gitignore") return "text";
  const dot = path.lastIndexOf(".");
  const ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  return PACKAGE_TEXT_EXTS.has(ext) ? "text" : "binary";
}

export const Actions = {
  getBoard: defineAction({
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
      ctx.invalidateQueries();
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
      ctx.invalidateQueries();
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
      ctx.invalidateQueries();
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

  requestGeneration: defineAction({
    description:
      "Starts Muse generation for one gen node: composes the prompt from the node plus its wired-in reference nodes. Images without wired references generate inline; videos, and images with wired reference pictures （图生图）, are queued to a spawned Muse task that receives the reference image files as real image inputs and calls back completeGeneration.",
    privileged: [Privileged.stageGenRefImages],
    request: z.object({
      boardId: z.number().int().positive(),
      nodeId: z.string().min(1).max(64),
      kind: z.enum(["image", "video"]),
      prompt: z.string().trim().min(1).max(4000),
      aspect: z.enum(ASPECTS),
      durationSec: z
        .number()
        .int()
        .refine((v) => (DURATIONS as readonly number[]).includes(v), {
          message: "时长只能选 5 秒或 10 秒",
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
        .max(6),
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
      const canonicalRefs = args.refImages.filter(
        (r) =>
          r.mimeType === "image/jpeg" ||
          r.mimeType === "image/png" ||
          r.mimeType === "image/webp",
      );
      if (canonicalRefs.length !== args.refImages.length) {
        throw new Error(
          "有一张连线参考图的格式不受支持（只支持 JPG、PNG、WebP），已停止生成。换一张图再试。",
        );
      }
      // Vision can only read JPEG/PNG; describe that subset but label
      // each description with its CANONICAL number so text and files
      // stay in lockstep.
      const describable = canonicalRefs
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
                descriptions: z.array(z.string().max(400)).max(6),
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
      if (args.kind === "video") {
        const target = VIDEO_TARGET_SIZE[args.aspect];
        effective += `\n\n画幅比例 ${args.aspect}${target ? `（${target.w}×${target.h}）` : ""}，时长 ${args.durationSec ?? 5} 秒。`;
      }

      const inserted = await db
        .insert(schema.genJobs)
        .values({
          id: jobId,
          boardId: args.boardId,
          nodeId: args.nodeId,
          kind: args.kind,
          prompt: effective,
          aspect: args.aspect,
          durationSec: args.durationSec,
          // Only the inline image path starts out "generating"; bridged
          // jobs (all videos, images with references) start "queued"
          // until their Muse task is spawned below.
          status:
            args.kind === "image" && canonicalRefs.length === 0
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

      if (args.kind === "image" && canonicalRefs.length === 0) {
        // Inline fast path — only for images with NO wired reference
        // pictures. ctx.tool.generate_media accepts a text prompt only,
        // so the moment references are wired in, this path would
        // silently degrade them to the vision descriptions folded into
        // the prompt text （图生图没用上原图）. Referenced images take
        // the spawned-task bridge below, like videos.
        try {
          const media = await ctx.tool.generate_media(effective, {
            orientation: orientationFor(args.aspect),
          });
          const [updated] = await db
            .update(schema.genJobs)
            .set({
              status: "done",
              resultBlobKey: media.blobKey,
              updatedAt: new Date(),
            })
            .where(eq(schema.genJobs.id, jobId))
            .returning();
          await patchStoredNode(ctx, args.boardId, args.nodeId, {
            blobKey: media.blobKey,
            genStatus: "done",
            genError: null,
          });
          ctx.invalidateQueries();
          return await jobView(ctx, updated ?? job);
        } catch (err) {
          const message =
            err instanceof Error ? err.message : "图片生成失败，请重试";
          const [updated] = await db
            .update(schema.genJobs)
            .set({ status: "failed", error: message, updatedAt: new Date() })
            .where(eq(schema.genJobs.id, jobId))
            .returning();
          await patchStoredNode(ctx, args.boardId, args.nodeId, {
            genStatus: "failed",
            genError: message,
          });
          ctx.invalidateQueries();
          return await jobView(ctx, updated ?? job);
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
          // One privileged call per reference, each retried on transient
          // transport errors (see stageOneRefImage): the old single call
          // shipped every reference's base64 in one request and a single
          // "read ECONNRESET" killed two multi-reference video jobs in a
          // row before generation even started.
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
            .where(eq(schema.genJobs.id, jobId))
            .returning();
          await patchStoredNode(ctx, args.boardId, args.nodeId, {
            genStatus: "failed",
            genError: message,
          });
          ctx.invalidateQueries();
          return await jobView(ctx, updated ?? job);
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
            "如果生成工具报错、或确实无法同时使用全部参考图，不要将就着用更少的图生成——直接调用 failGeneration 说明原因（比如工具只接受几张图），让用户在画布上看到真实原因。",
          ]
        : [];

      const orientationText =
        orientationFor(args.aspect) === "landscape"
          ? "横版"
          : orientationFor(args.aspect) === "portrait"
            ? "竖版"
            : "方形";
      const videoTarget = VIDEO_TARGET_SIZE[args.aspect] ?? {
        w: 1280,
        h: 720,
      };
      const taskMessage = (
        isVideo
          ? [
              "你负责为「无限画布」生成一条视频，并把成片回填到画布的生成节点上。",
              `生成参数：画幅比例 ${args.aspect}，时长 ${args.durationSec ?? 5} 秒。`,
              `成片尺寸是硬性要求：最终交付的视频文件实际像素必须恰好是 ${videoTarget.w}×${videoTarget.h}（${args.aspect}）。视频生成工具没有比例参数、只看提示词文字，曾经发生过选了 16:9 却生成出 1088×816（4:3）的事，所以不能只靠提示词——交付前必须按下面第 2 步实测尺寸并修正。`,
              "生成提示词（已包含连线参考节点的内容，直接使用）：",
              effective,
              ...refSection,
              "",
              "执行要求：",
              "1. 只生成这一条视频，不要生成多条，不要发任何聊天消息。",
              `2. 尺寸实测与修正（必做）：生成成功后，先用 ffprobe 读出成片的实际宽高（ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 <成片文件>）。只要不是恰好 ${videoTarget.w}×${videoTarget.h}，就用 ffmpeg 转码修正：ffmpeg -i <成片> -vf "scale=${videoTarget.w}:${videoTarget.h}:force_original_aspect_ratio=increase,crop=${videoTarget.w}:${videoTarget.h}" -c:a copy <修正文件>（等比缩放后居中裁切到目标尺寸，不拉伸变形、不加黑边），之后交付修正文件。修正后再用 ffprobe 复查一次，确认恰好 ${videoTarget.w}×${videoTarget.h} 才继续下一步；ffprobe/ffmpeg 不可用、或修正后仍对不上，就调用 failGeneration 写明成片实际尺寸与所选比例 ${args.aspect}，不要交付比例不对的成片。`,
              "3. 生成成功后，不要把视频转成 base64 回填（数据太大，工具调用传不过来，之前就是卡在这一步）。改为把成片文件复制到画布收件目录，再用文件名回填：",
              `   - 先执行 mkdir -p "${inboxDir}"，再把（已按第 2 步修正过的）成片复制为 "${inboxDir}/${jobId}.mp4"（实际格式是 webm/mov 就把扩展名换成 .webm / .mov）。`,
              `   - 文件若超过 18MB，先用 ffmpeg 压缩（保持 ${videoTarget.w}×${videoTarget.h} 尺寸不变，用 crf 28 降码率，不要改尺寸）再复制。`,
              `   - 然后调用本空间（slug: wu-xian-hua-bu）的 completeGeneration 动作回填，参数：{ jobId, fileName, mimeType, width, height }，fileName 是你复制的文件名（${jobId}.mp4 或 .webm / .mov），mimeType 按文件实际类型填 video/mp4 或 video/webm 或 video/quicktime，width / height 填最终交付文件经 ffprobe 实测的宽高（应为 ${videoTarget.w} / ${videoTarget.h}）。服务端会按所选比例校验这组宽高，对不上会拒收并说明实际尺寸（拒收不会删掉收件目录里的文件）；收到拒收就回第 2 步把尺寸修正后重新回填，不要换个宽高数字蒙混。`,
              "4. 如果生成失败或无法回填，调用 failGeneration 动作，参数：{ jobId, error }，error 用一句中文写明失败原因。",
              "5. 画布有 15 分钟超时看门狗：开始生成后每隔几分钟自查一次进度；如果总时长接近 15 分钟仍未完成，先调用 failGeneration 说明卡在哪一步，不要无限等待。",
              `jobId: ${jobId}`,
            ]
          : [
              "你负责为「无限画布」生成一张图片，并把成品回填到画布的生成节点上。这是一次图生图：连线接入的参考图片已经以文件形式给你（见下），必须作为图片输入传给图片生成工具，不要只靠文字描述。",
              `生成参数：画幅比例 ${args.aspect}（${orientationText}）。`,
              "生成提示词（已包含连线参考节点的内容，直接使用）：",
              effective,
              ...refSection,
              "",
              "执行要求：",
              "1. 只生成这一张图片，不要生成多张，不要发任何聊天消息。",
              "2. 生成成功后，不要把图片转成 base64 回填。改为把成品文件复制到画布收件目录，再用文件名回填：",
              `   - 先执行 mkdir -p "${inboxDir}"，再把成品复制为 "${inboxDir}/${jobId}.png"（实际格式是 jpg/webp 就把扩展名换成 .jpg / .webp）。`,
              `   - 然后调用本空间（slug: wu-xian-hua-bu）的 completeGeneration 动作回填，参数：{ jobId, fileName, mimeType }，fileName 是你复制的文件名（${jobId}.png 或 .jpg / .webp），mimeType 按文件实际类型填 image/png 或 image/jpeg 或 image/webp。`,
              "3. 如果生成失败或无法回填，调用 failGeneration 动作，参数：{ jobId, error }，error 用一句中文写明失败原因。",
              "4. 画布有 15 分钟超时看门狗：不要无限等待；如果卡住，先调用 failGeneration 说明卡在哪一步。",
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
          .where(eq(schema.genJobs.id, jobId))
          .returning();
        await patchStoredNode(ctx, args.boardId, args.nodeId, {
          genStatus: "failed",
          genError: message,
        });
        ctx.invalidateQueries();
        return await jobView(ctx, updated ?? job);
      }
      const [updated] = await db
        .update(schema.genJobs)
        .set({
          taskId: spawned.taskId,
          status: "generating",
          updatedAt: new Date(),
        })
        .where(eq(schema.genJobs.id, jobId))
        .returning();
      ctx.invalidateQueries();
      return await jobView(ctx, updated ?? job);
    },
  }),

  completeGeneration: defineAction({
    description:
      "Called by the spawned Muse task to deliver a finished generated video or image for a queued generation job: either by fileName (the file the task copied into the Space's gen-inbox directory; read host-side via a privileged handler) or by legacy base64 payload. Stores the media as a blob and fills the gen node. Video file deliveries must report the file's real pixel width/height (ffprobe); a delivery whose ratio does not match the job's selected aspect is rejected before the file is claimed, so the task can fix the size and deliver again.",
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
            const target = VIDEO_TARGET_SIZE[job.aspect];
            throw new Error(
              `回填的视频实际尺寸是 ${args.width}×${args.height}，比例和所选的 ${job.aspect} 对不上，已拒收。${
                target
                  ? `请用 ffmpeg 等比缩放+居中裁切成 ${target.w}×${target.h}（scale=${target.w}:${target.h}:force_original_aspect_ratio=increase,crop=${target.w}:${target.h}）后重新回填；`
                  : "请先把尺寸修正为所选比例后重新回填；"
              }实在修正不了就调用 failGeneration 说明原因。`,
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
      ctx.invalidateQueries();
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
      ctx.invalidateQueries();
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
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  getJobStatuses: defineAction({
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

  listWarehouse: defineAction({
    description:
      "Lists every finished generation result across all boards (newest first, up to 300) for the top-left 仓库 (warehouse) panel: each generated image or video with a fresh display URL, the prompt that produced it, its aspect/duration, and the name of the board it was generated on. Source of truth is the gen_jobs table — only jobs that completed with a stored result appear; placing an entry on a board creates an ordinary media node pointing at the same blob.",
    request: z.object({}),
    response: z.object({ items: z.array(warehouseItemSchema) }),
    async handler(ctx): Promise<{ items: WarehouseItem[] }> {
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
        .limit(300);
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
            prompt:
              j.prompt.length > 200
                ? `${j.prompt.slice(0, 200)}…`
                : j.prompt,
            aspect: j.aspect,
            durationSec: j.durationSec,
            boardId: j.boardId,
            boardName: boardName.get(j.boardId) ?? "已删除的画布",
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
    request: z.object({}),
    response: z.object({ assets: z.array(assetViewSchema) }),
    async handler(ctx): Promise<{ assets: AssetView[] }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.assets)
        .orderBy(asc(schema.assets.id));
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
      ctx.invalidateQueries();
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
      ctx.invalidateQueries();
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
      ctx.invalidateQueries();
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
      if (seeded) ctx.invalidateQueries();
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
      if (imported) ctx.invalidateQueries();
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
      if (costume.imported || character.imported) ctx.invalidateQueries();
      return { costume, character };
    },
  }),

  buildSourcePackage: defineAction({
    description:
      "Builds the complete open-source ZIP for the GitHub panel: reads the artifact's own source files from the host through the privileged readSourceFiles whitelist (root config files + client/ server/ drizzle/ trees; build output, app.db, gen-inbox and seed images are never included), adds the panel-generated README.md, LICENSE and .gitignore plus the three README illustrations under docs/images/, zips everything under a <repo>/ folder, stores the archive as a blob and returns its download URL with the file count and byte size.",
    privileged: [Privileged.readSourceFiles],
    request: z.object({
      owner: z.string().min(1).max(39),
      repo: z.string().min(1).max(100),
      readme: z.string().min(1).max(60_000),
      license: z.string().min(1).max(10_000),
      gitignore: z.string().min(1).max(10_000),
    }),
    response: z.object({
      url: z.string(),
      fileName: z.string(),
      fileCount: z.number(),
      bytes: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      url: string;
      fileName: string;
      fileCount: number;
      bytes: number;
    }> {
      const repo = sanitizePackageRepo(args.repo);
      const { files } = await ctx.executePrivileged(Privileged.readSourceFiles, {
        spaceDir: ctx.spaceDir,
      });
      const prefix = `${repo}/`;
      const entries: { name: string; data: Buffer }[] = [
        { name: `${prefix}README.md`, data: Buffer.from(args.readme, "utf8") },
        { name: `${prefix}LICENSE`, data: Buffer.from(args.license, "utf8") },
        {
          name: `${prefix}.gitignore`,
          data: Buffer.from(args.gitignore, "utf8"),
        },
      ];
      for (const f of files) {
        entries.push({
          name: prefix + f.path,
          data: Buffer.from(f.dataBase64, "base64"),
        });
      }
      // The README references its illustrations at docs/images/ — ship
      // the same three pictures there as well as in the client assets.
      for (const img of PACKAGE_IMAGE_NAMES) {
        const src = files.find((f) => f.path === `client/src/assets/${img}`);
        if (src) {
          entries.push({
            name: `${prefix}docs/images/${img}`,
            data: Buffer.from(src.dataBase64, "base64"),
          });
        }
      }
      const zip = buildZip(entries);
      const blobKey = `open-source/${repo}-source.zip`;
      await ctx.blobs.put(blobKey, zip, { contentType: "application/zip" });
      const url = await ctx.blobs.getUrl(blobKey);
      return {
        url,
        fileName: `${repo}-source.zip`,
        fileCount: entries.length,
        bytes: zip.length,
      };
    },
  }),

  listSourceFiles: defineAction({
    description:
      "Lists every file in the muse-canva open-source package (the same set buildSourcePackage zips): the generated README.md / LICENSE / .gitignore, the three README illustrations under docs/images/, and every whitelisted source file, each with its path inside the repo and its byte size. Pair with getSourceFile to retrieve the files one by one.",
    privileged: [Privileged.readSourceFiles],
    request: z.object({
      owner: z.string().max(39).optional(),
      repo: z.string().max(100).optional(),
    }),
    response: z.object({
      repo: z.string(),
      files: z.array(
        z.object({
          path: z.string(),
          bytes: z.number(),
          kind: z.enum(["text", "binary"]),
        }),
      ),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      repo: string;
      files: { path: string; bytes: number; kind: "text" | "binary" }[];
    }> {
      const owner = args.owner?.trim() || PACKAGE_DEFAULT_OWNER;
      const repo = sanitizePackageRepo(args.repo ?? "");
      const { files } = await ctx.executePrivileged(
        Privileged.readSourceFiles,
        { spaceDir: ctx.spaceDir, mode: "list" },
      );
      const out: { path: string; bytes: number; kind: "text" | "binary" }[] =
        [
          {
            path: "README.md",
            bytes: Buffer.byteLength(buildPackageReadme(owner, repo), "utf8"),
            kind: "text",
          },
          {
            path: "LICENSE",
            bytes: Buffer.byteLength(PACKAGE_LICENSE, "utf8"),
            kind: "text",
          },
          {
            path: ".gitignore",
            bytes: Buffer.byteLength(PACKAGE_GITIGNORE, "utf8"),
            kind: "text",
          },
        ];
      for (const img of PACKAGE_IMAGE_NAMES) {
        const src = files.find((f) => f.path === `client/src/assets/${img}`);
        if (src) {
          out.push({
            path: `docs/images/${img}`,
            bytes: src.bytes,
            kind: "binary",
          });
        }
      }
      for (const f of files) {
        out.push({
          path: f.path,
          bytes: f.bytes,
          kind: packageFileKind(f.path),
        });
      }
      return { repo, files: out };
    },
  }),

  getSourceFile: defineAction({
    description:
      "Returns ONE file from the muse-canva open-source package, addressed by the path listSourceFiles reports (repo-relative, e.g. client/src/App.tsx, README.md or docs/images/github-hero.webp). Text files come back as inline content; binary files (the WebP illustrations) come back as a download URL for the stored bytes.",
    privileged: [Privileged.readSourceFiles],
    request: z.object({
      owner: z.string().max(39).optional(),
      repo: z.string().max(100).optional(),
      path: z.string().min(1).max(300),
    }),
    response: z.object({
      path: z.string(),
      kind: z.enum(["text", "binary"]),
      bytes: z.number(),
      content: z.string().nullable(),
      downloadUrl: z.string().nullable(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      path: string;
      kind: "text" | "binary";
      bytes: number;
      content: string | null;
      downloadUrl: string | null;
    }> {
      const owner = args.owner?.trim() || PACKAGE_DEFAULT_OWNER;
      const repo = sanitizePackageRepo(args.repo ?? "");
      const path = args.path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      // The three panel-generated files are served from the same
      // server-side builders the manifest sizes came from.
      const generated: Record<string, string> = {
        "README.md": buildPackageReadme(owner, repo),
        LICENSE: PACKAGE_LICENSE,
        ".gitignore": PACKAGE_GITIGNORE,
      };
      const text = generated[path];
      if (text != null) {
        return {
          path,
          kind: "text",
          bytes: Buffer.byteLength(text, "utf8"),
          content: text,
          downloadUrl: null,
        };
      }
      // README illustrations live in the package at docs/images/ but
      // on disk under client/src/assets/.
      let diskPath = path;
      if (path.startsWith("docs/images/")) {
        const name = path.slice("docs/images/".length);
        if (!(PACKAGE_IMAGE_NAMES as readonly string[]).includes(name)) {
          throw new Error("源码包里没有这个文件");
        }
        diskPath = `client/src/assets/${name}`;
      }
      const { files } = await ctx.executePrivileged(
        Privileged.readSourceFiles,
        { spaceDir: ctx.spaceDir, mode: "one", path: diskPath },
      );
      const file = files[0];
      if (!file) throw new Error("源码包里没有这个文件");
      const kind = packageFileKind(path);
      if (kind === "text") {
        return {
          path,
          kind,
          bytes: file.bytes,
          content: Buffer.from(file.dataBase64, "base64").toString("utf8"),
          downloadUrl: null,
        };
      }
      const blobKey = `open-source/files/${path}`;
      await ctx.blobs.put(blobKey, Buffer.from(file.dataBase64, "base64"), {
        contentType: "image/webp",
      });
      return {
        path,
        kind,
        bytes: file.bytes,
        content: null,
        downloadUrl: await ctx.blobs.getUrl(blobKey),
      };
    },
  }),
} satisfies ActionsModule;
