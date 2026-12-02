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

// One row per Muse generation request made from a gen node. Images finish
// inside the requestGeneration action; videos are produced by a spawned
// Muse task that calls back into completeGeneration / failGeneration.
export const genJobs = sqliteTable("gen_jobs", {
  id: text("id").primaryKey(),
  boardId: integer("board_id").notNull(),
  nodeId: text("node_id").notNull(),
  kind: text("kind", { enum: ["image", "video"] }).notNull(),
  prompt: text("prompt").notNull(),
  aspect: text("aspect").notNull(),
  durationSec: integer("duration_sec"),
  status: text("status", {
    enum: ["queued", "generating", "done", "failed", "cancelled"],
  }).notNull(),
  taskId: text("task_id"),
  resultBlobKey: text("result_blob_key"),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
