// 剧情短剧 Agent 工作区持久化：闪退/关页面后点回原来的界面。
//
// The whole drama workspace — source script, style/aspect choices,
// planning job id, the (possibly edited) plan, whether the production
// dialog was open, and the production session itself (step, per-item
// job ids/results, finals) — is one JSON document saved continuously
// to BOTH:
//   - localStorage, synchronously-ish (debounced 250ms + flushed on
//     pagehide/visibilitychange): survives a WebView crash on this
//     device even if the last server save never landed;
//   - the server (drama_sessions table, debounced): survives cleared
//     storage / another device, and keeps every past session — a new
//     drama is a new row, nothing is auto-cleaned, only the user's
//     explicit delete in the history list removes one.
// Background generation jobs themselves live server-side (gen_jobs /
// ai_plan_jobs) and keep running with the page closed; restoring the
// workspace re-polls them by job id instead of re-running anything.

import { api } from "./api";
import type { DramaPlan } from "./DramaStudio";
import type { DramaProduceSession } from "./DramaProduce";

export interface DramaWorkspace {
  v: 2;
  id: string;
  updatedAt: number;
  source: string;
  isScript: boolean;
  style: string;
  aspect: string;
  episodes: number;
  shotsPerEpisode: number;
  planProviderId: number | null;
  planJobId: string | null;
  planning: boolean;
  plan: DramaPlan | null;
  produceOpen: boolean;
  produce: DramaProduceSession | null;
}

const LOCAL_KEY = "wu-xian-hua-bu-drama-workspace-v2";
/** Pre-workspace production session (plan-hash keyed, single slot). */
const LEGACY_PRODUCE_KEY = "wu-xian-hua-bu-drama-produce-v1";

export function newDramaWorkspaceId(): string {
  return `drama-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

export function loadLocalWorkspace(): DramaWorkspace | null {
  try {
    const raw = window.localStorage.getItem(LOCAL_KEY);
    if (!raw) return null;
    const w = JSON.parse(raw) as DramaWorkspace;
    if (w.v !== 2 || !w.id) return null;
    return w;
  } catch {
    return null;
  }
}

export function saveLocalWorkspace(w: DramaWorkspace): void {
  try {
    window.localStorage.setItem(LOCAL_KEY, JSON.stringify(w));
  } catch {
    // Quota/private mode: the server copy still carries recovery.
  }
}

export function clearLocalWorkspaceIf(id: string): void {
  try {
    const cur = loadLocalWorkspace();
    if (cur?.id === id) window.localStorage.removeItem(LOCAL_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** The production session saved by the old single-slot localStorage
 * flow, if any — used once to re-attach an in-progress production
 * (the user's crashed session) to its plan from the server. */
export function loadLegacyProduceSession(): DramaProduceSession | null {
  try {
    const raw = window.localStorage.getItem(LEGACY_PRODUCE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as DramaProduceSession;
    if (s.v !== 1 || !Array.isArray(s.items) || !s.items.length) return null;
    return s;
  } catch {
    return null;
  }
}

const STEP_LABEL: Record<string, string> = {
  characters: "人物四视图",
  scenes: "场景图",
  videos: "逐镜视频",
  final: "拼接成片",
};

/** Title + one-line progress for the resume entry / history list. */
export function workspaceTitle(w: DramaWorkspace): string {
  return (
    w.plan?.title?.trim() ||
    w.source.trim().slice(0, 24) ||
    "未命名短剧"
  );
}

export function workspaceSummary(w: DramaWorkspace): string {
  if (w.planning) return "正在拆大纲和分镜…";
  const p = w.produce;
  if (p && p.items.length) {
    const done = p.items.filter(
      (i) => i.status === "done" || i.status === "skipped",
    ).length;
    const finalsDone = p.finals.filter((f) => f.status === "done").length;
    if (p.step === "final" && finalsDone >= p.finals.length && p.finals.length) {
      return `成片已拼好（${finalsDone} 集）`;
    }
    return `${STEP_LABEL[p.step] ?? p.step} · ${done}/${p.items.length} 项已完成`;
  }
  if (w.plan) return "大纲分镜已拆好，待生成";
  if (w.source.trim()) return "梗概/剧本已保存，待拆分";
  return "刚开始";
}

let serverTimer: number | null = null;
let pendingServerSave: DramaWorkspace | null = null;

// Save state is VISIBLE now: a silently swallowed save failure is
// how progress looked saved but wasn't (the session lagged the
// finished jobs). The studio shows 保存失败·重试中 until a save
// lands; retries run on a timer and on the next change.
export type DramaSaveState = "idle" | "saving" | "saved" | "failed";
let saveState: DramaSaveState = "idle";
let saveError: string | null = null;
const saveListeners = new Set<
  (state: DramaSaveState, error: string | null) => void
>();

function setSaveState(state: DramaSaveState, error: string | null = null) {
  saveState = state;
  saveError = error;
  for (const fn of saveListeners) fn(state, error);
}

export function subscribeDramaSaveState(
  fn: (state: DramaSaveState, error: string | null) => void,
): () => void {
  saveListeners.add(fn);
  fn(saveState, saveError);
  return () => saveListeners.delete(fn);
}

let retryTimer: number | null = null;

async function flushServerSave(): Promise<void> {
  const w = pendingServerSave;
  pendingServerSave = null;
  if (!w) return;
  setSaveState("saving");
  try {
    await api.saveDramaSession({
      id: w.id,
      title: workspaceTitle(w),
      summary: workspaceSummary(w),
      state: JSON.stringify(w),
    });
    setSaveState("saved");
  } catch (err) {
    // Keep the workspace pending and retry: localStorage mirror
    // holds it meanwhile, but the user must SEE that the server
    // copy is behind instead of trusting a silent failure.
    if (!pendingServerSave) pendingServerSave = w;
    setSaveState(
      "failed",
      err instanceof Error ? err.message : "保存到服务端失败",
    );
    if (retryTimer != null) window.clearTimeout(retryTimer);
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void flushServerSave();
    }, 5000);
  }
}

/** Manual retry from the studio's save-failed chip. */
export function retryDramaSave(): void {
  if (retryTimer != null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
  void flushServerSave();
}

/** Persist everywhere: local mirror now, server debounced. */
export function persistWorkspace(w: DramaWorkspace): void {
  saveLocalWorkspace(w);
  pendingServerSave = w;
  if (serverTimer != null) window.clearTimeout(serverTimer);
  serverTimer = window.setTimeout(() => {
    serverTimer = null;
    void flushServerSave();
  }, 1200);
}

/** Immediate server save (page hiding, dialog closing). */
export function persistWorkspaceNow(w: DramaWorkspace): void {
  saveLocalWorkspace(w);
  pendingServerSave = w;
  if (serverTimer != null) {
    window.clearTimeout(serverTimer);
    serverTimer = null;
  }
  void flushServerSave();
}
