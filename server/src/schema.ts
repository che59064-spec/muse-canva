// Drizzle schema for the infinite canvas.
//
// Multiple boards per install: each row is one canvas the user can switch
// between (listBoards / createBoard / deleteBoard in actions.ts); the
// client opens the first board by default and any board by id. The whole
// canvas document — nodes plus viewport — is stored as JSON in
// `boards.doc` and replaced wholesale on each autosave; node payloads are
// small and a single board stays well within one row.

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const boards = sqliteTable("boards", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  doc: text("doc").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// The reusable-asset library （素材库）: one row per saved entry. The
// picture bytes live in ctx.blobs under the row's blobKey (same store
// as canvas uploads); placing an entry on a board creates an ordinary
// image node pointing at that blobKey, so a library entry survives being
// used on any number of boards and deleting the entry never breaks nodes
// already placed.
//
// `collection` keeps the library split into independent groups the user
// treats as separate libraries: "mine" is the user's own saved material
// (their characters, uploads, saved results); "pose" / "costume" /
// "character" are the three separately-imported groups from the
// hongye007/open-pose-costume reference library （动作 / 衣服 / 人物）.
// The panel shows one tab per collection and the groups never mix.
export const assets = sqliteTable("assets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  blobKey: text("blob_key").notNull(),
  mimeType: text("mime_type").notNull(),
  collection: text("collection", {
    enum: ["mine", "pose", "costume", "character"],
  })
    .notNull()
    .default("mine"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 3D 预演台 projects （素材库 · 预演动画）: a previs lives here by
// default, NOT on a canvas. Entering a prompt opens the stage itself;
// the planned scene (actors/props/cameras/shots JSON, same document a
// stage node carries) is saved here when planning finishes and on
// close, with a camera-frame cover. Importing to a canvas is an
// explicit later choice from inside the stage or from this library
// entry. coverBlobKey points at the cover frame in ctx.blobs.
export const stageProjects = sqliteTable("stage_projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  prompt: text("prompt").notNull().default(""),
  scene: text("scene").notNull(),
  coverBlobKey: text("cover_blob_key"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// External model-API providers （外接模型 API）: one row per platform the
// user has plugged a key into (presetId matches PROVIDER_PRESETS in
// server/src/providers.ts; "custom" is any OpenAI-compatible relay).
// The API key lives ONLY here, server-side: listProviders returns a
// masked tail, never the key itself, and generation reads it inside
// the action. baseUrl / model ids start from the preset defaults and
// stay user-editable because platforms rename models constantly.
export const providers = sqliteTable("providers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  presetId: text("preset_id").notNull(),
  name: text("name").notNull(),
  baseUrl: text("base_url").notNull(),
  apiKey: text("api_key").notNull(),
  imageModel: text("image_model").notNull().default(""),
  videoModel: text("video_model").notNull().default(""),
  // Text/LLM model for the 3D 预演台 scene planner (chat completions).
  textModel: text("text_model").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per generation request made from a gen node. Muse built-in
// images finish inside the requestGeneration action; Muse videos are
// produced by a spawned Muse task that calls back into
// completeGeneration / failGeneration. External-provider jobs carry
// providerId + externalTaskId and are advanced by polling the
// platform from getJobStatuses / getBoard (see providers.ts).
export const genJobs = sqliteTable("gen_jobs", {
  id: text("id").primaryKey(),
  boardId: integer("board_id").notNull(),
  nodeId: text("node_id").notNull(),
  kind: text("kind", { enum: ["image", "video"] }).notNull(),
  prompt: text("prompt").notNull(),
  aspect: text("aspect").notNull(),
  // Resolution tier the user picked for this job ("standard" = the
  // generator's native output; "high" / "ultra" = enforced target
  // pixel sizes — 2K / 4K long edge for images, 1080p-class for
  // videos). completeGeneration validates delivered files against it,
  // so it has to live on the job row, not only in the task message.
  resolution: text("resolution", {
    enum: ["standard", "high", "ultra"],
  })
    .notNull()
    .default("standard"),
  durationSec: integer("duration_sec"),
  status: text("status", {
    enum: ["queued", "generating", "done", "failed", "cancelled"],
  }).notNull(),
  taskId: text("task_id"),
  // External provider routing: null providerId = Muse built-in.
  // providerName/model are denormalized so the warehouse and node
  // badges still say who made a result after the provider row is
  // edited or deleted. externalTaskId is the platform's own task
  // handle (for fal it is a JSON pair of status/result URLs).
  providerId: integer("provider_id"),
  providerName: text("provider_name"),
  model: text("model"),
  externalTaskId: text("external_task_id"),
  resultBlobKey: text("result_blob_key"),
  error: text("error"),
  // Live progress line for a pending job (external platform queue
  // retries etc.), shown on the node while generating so a long
  // platform queue never reads as a silent hang. Null when there is
  // nothing specific to report; cleared on done/failed.
  progressNote: text("progress_note"),
  // Server-made ≤480px JPEG preview of the result (ffmpeg on the
  // host, see makeMediaThumb): lists/dialogs render ONLY this, so
  // the phone never decodes full-res originals for thumbnails.
  thumbBlobKey: text("thumb_blob_key"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Crash forensics reports: the client's heartbeat record (surface,
// step detail, JS heap, last error — see client/src/crash-log.ts)
// uploaded on the next launch when the previous session ended
// without a clean close. The record used to live only in the
// phone's localStorage, so nobody could see where it died; now it
// lands here and getCrashReports reads it back.
export const crashReports = sqliteTable("crash_reports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  startedAt: integer("started_at").notNull(),
  heartbeatAt: integer("heartbeat_at").notNull(),
  surface: text("surface").notNull().default(""),
  detail: text("detail").notNull().default(""),
  record: text("record").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 3D 预演台 planning jobs: scene planning is a slow LLM call
// (routinely 30-180s). It must NOT run inside the client's action
// request — a single long-held request dies on the daemon's 30s
// wall-clock budget / mobile gateway timeouts, which is exactly how
// the user's real builds kept failing while short sandbox calls
// passed. startStagePlan creates a row here and spawns a background
// task that calls runStagePlanJob (the actual inference); the
// client polls getStagePlanJob with short requests. The finished
// scene, or the verbatim failure reason, lands on this row so the
// UI can show the real cause instead of a bare「搭建失败」.
export const stagePlanJobs = sqliteTable("stage_plan_jobs", {
  id: text("id").primaryKey(),
  description: text("description").notNull(),
  duration: integer("duration").notNull(),
  aspect: text("aspect").notNull(),
  providerId: integer("provider_id"),
  engine: text("engine").notNull().default(""),
  status: text("status", {
    enum: ["queued", "planning", "done", "failed"],
  }).notNull(),
  taskId: text("task_id"),
  // Streaming build: planning runs in 4 stages （分镜骨架 -> 场景
  // 元素 -> 人物走位 -> 机位运镜）; `stage` counts completed
  // stages, `planState` is the accumulated plan JSON, and `scene`
  // always holds the partial scene composed so far so the client
  // renders each batch as it lands and a mid-way failure keeps
  // what was already built (resume continues from `stage`).
  stage: integer("stage").notNull().default(0),
  planState: text("plan_state"),
  scene: text("scene"),
  summary: text("summary"),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 剧情短剧 Agent sessions: the whole workspace state (source script,
// outline/plan edits, production-dialog step, per-item job ids and
// results, finals) as one JSON document, saved continuously by the
// client. This is the crash-recovery record: the page can die or be
// closed mid-generation and reopening 短剧 restores the exact dialog
// and step, with in-flight background jobs re-polled instead of
// re-run. Rows are NEVER auto-cleaned — only the user's explicit
// delete removes one; starting a new drama adds a row, it does not
// overwrite the previous session.
export const dramaSessions = sqliteTable("drama_sessions", {
  id: text("id").primaryKey(),
  title: text("title").notNull().default(""),
  // Short human progress line for the resume entry / history list
  // (e.g. "逐镜视频 · 5/12 已生成"), computed by the client.
  summary: text("summary").notNull().default(""),
  state: text("state").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// AI planning jobs for 剧情短剧 (kind="drama") and 画布 Agent
// (kind="agent"): same reason as stage_plan_jobs — the LLM call is
// slow and must not sit inside a client request. startAiPlan creates
// a row + spawns a background task that calls runAiPlanJob; the
// client polls getAiPlanJob. `payload` is the request JSON (logline/
// script + style/aspect/episodes, or agent instruction + canvas
// context); `result` is the structured plan JSON the client turns
// into editable cards / canvas nodes.
export const aiPlanJobs = sqliteTable("ai_plan_jobs", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: ["drama", "agent"] }).notNull(),
  payload: text("payload").notNull(),
  providerId: integer("provider_id"),
  engine: text("engine").notNull().default(""),
  status: text("status", {
    enum: ["queued", "planning", "done", "failed"],
  }).notNull(),
  taskId: text("task_id"),
  result: text("result"),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 云端浏览器桥接 (Flow bridge, 2026-12-17): the user wants to SEE the
// cloud browser's live state inside the space. No platform channel
// streams that browser into a Space, and Flow forbids framing, so
// the bridge is a screenshot relay: startFlowBridge spawns a Muse
// task that operates the cloud browser on Flow's creation page and
// reports back here every ~20s with a screenshot frame (file claimed
// host-side like generation deliveries, stored as a blob) plus page
// url/title/status; the panel polls getFlowBridge and shows the
// latest frame — quasi-realtime (~10s/frame), honestly labeled, not
// a video stream. User instructions typed in the panel queue in
// bridge_commands; each reportBridgeFrame response hands the task
// the pending commands and the stop flag, so the same heartbeat is
// the control channel. The task never enters credentials: a login
// wall reports waiting_login and the user takes over the cloud
// browser himself. Finished media comes back via saveBridgeResult
// into 素材库 (images) / canvas blobs (videos).
export const bridgeSessions = sqliteTable("bridge_sessions", {
  id: text("id").primaryKey(),
  status: text("status", {
    enum: [
      "starting",
      "live",
      "waiting_login",
      "working",
      "stopping",
      "stopped",
      "error",
    ],
  }).notNull(),
  taskId: text("task_id"),
  // Frame/result files land in gen-inbox as job-<frameToken>-<seq>.<ext>
  // so the existing claimGenFile name validation applies unchanged.
  frameToken: text("frame_token").notNull(),
  pageUrl: text("page_url").notNull().default(""),
  pageTitle: text("page_title").notNull().default(""),
  note: text("note").notNull().default(""),
  frameBlobKey: text("frame_blob_key"),
  frameSeq: integer("frame_seq").notNull().default(0),
  frameAt: integer("frame_at", { mode: "timestamp_ms" }),
  heartbeatAt: integer("heartbeat_at", { mode: "timestamp_ms" }),
  lastResultAt: integer("last_result_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Client session heartbeats (2026-12-17 闪退取证）: the localStorage
// crash log produced ZERO server reports across many real crashes —
// either the WebView storage does not survive relaunches on the
// user's device, or pagehide fires during the shell's teardown and
// marks the session clean. Either way the death point was
// unknowable. So the client now heartbeats to the server instead:
// one row per page load, updated every ~15s with surface/step/heap,
// flipped clean only by an explicit pagehide beacon. On boot,
// sessionStart flags any previous session that stopped heartbeating
// without the clean signal and copies it into crash_reports —
// evidence that survives whatever the WebView does to local storage.
export const clientSessions = sqliteTable("client_sessions", {
  id: text("id").primaryKey(),
  startedAt: integer("started_at").notNull(),
  heartbeatAt: integer("heartbeat_at").notNull(),
  clean: integer("clean").notNull().default(0),
  surface: text("surface").notNull().default(""),
  detail: text("detail").notNull().default(""),
  heapUsedMB: integer("heap_used_mb"),
  record: text("record").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const bridgeCommands = sqliteTable("bridge_commands", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: text("session_id").notNull(),
  text: text("text").notNull(),
  status: text("status", {
    enum: ["pending", "running", "done", "failed"],
  }).notNull(),
  result: text("result").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
