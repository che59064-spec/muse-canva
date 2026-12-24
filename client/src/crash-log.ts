// Crash forensics for the "频繁闪退重新加载" reports.
//
// A WebView that gets killed by the OS (memory pressure) never runs
// pagehide/unload, and the next load is a fresh JS context with no
// memory of why. So this module keeps a tiny heartbeat record in
// localStorage: started-at, last-heartbeat, current surface/step,
// JS heap, last error. A clean pagehide flips `clean` to true; if
// the next launch finds the previous record with clean=false, the
// previous session died without a clean close (killed / crashed /
// force-reloaded) and the home screen shows what it was doing.
//
// Everything here is deliberately small and synchronous-safe: one
// JSON record (~500 bytes), written at most every few seconds, all
// storage access wrapped so a quota/private-mode failure can never
// break the app.

import { api } from "./api";

const KEY = "wu-xian-hua-bu-crash-log-v1";
const HISTORY_KEY = "wu-xian-hua-bu-crash-history-v1";
const MAX_HISTORY = 5;
const HEARTBEAT_MS = 4000;
// Server heartbeat cadence. The localStorage record above produced
// zero server crash reports across many real crashes (storage not
// surviving relaunches, or pagehide firing during shell teardown),
// so the death point now also lives server-side: sessionStart on
// boot, sessionHeartbeat every 15s, sessionEnd beacon on pagehide.
const SERVER_HEARTBEAT_MS = 15_000;

export interface CrashRecord {
  startedAt: number;
  heartbeatAt: number;
  clean: boolean;
  /** home | canvas | drama | stage | unknown */
  surface: string;
  /** Free-form step detail, e.g. drama step + item being generated. */
  detail: string;
  /** JS heap used/limit in MB when performance.memory exists. */
  heapUsedMB: number | null;
  heapLimitMB: number | null;
  deviceMemoryGB: number | null;
  hardwareConcurrency: number | null;
  viewport: string;
  dpr: number;
  visibility: string;
  lastError: string | null;
  lastErrorAt: number | null;
  longTaskCount: number;
  longTaskMaxMs: number;
  /** Decoded-media estimate at heartbeat time: sum of mounted
   * images' natural pixels x 4 bytes (RGBA), in MB. This is the
   * memory JS heap does NOT show — a zoomed-out board decoding
   * 20 full-res images holds ~250MB here while heap reads ~20MB —
   * so it is the number that separates "JS heap OOM" from
   * "media decode / GPU pressure" in a crash record. */
  mediaDecodedMB?: number | null;
  /** Mounted <video> elements (each holds decoder buffers). */
  videoCount?: number | null;
  /** performance.navigation type of this launch (reload etc.). */
  navType: string;
}

let current: CrashRecord | null = null;
let previousCrash: CrashRecord | null = null;
let installed = false;
let sessionId: string | null = null;
let serverSessionStarted = false;
let lastServerBeatAt = 0;

function sendServerHeartbeat() {
  if (!sessionId || !current || !serverSessionStarted) return;
  lastServerBeatAt = Date.now();
  refreshRuntimeFields();
  void api
    .sessionHeartbeat({
      sessionId,
      surface: current.surface.slice(0, 40),
      detail: current.detail.slice(0, 200),
      heapUsedMB: current.heapUsedMB,
      record: JSON.stringify(current).slice(0, 4000),
    })
    .catch(() => {
      // Offline/transient: next beat retries; forensics never
      // breaks the app.
    });
}

/**
 * Register this page load with the server and learn whether the
 * previous session died abnormally. Called once from App; the
 * callback receives the previous crash record (server copy) for
 * the home banner. Heartbeats then run on their own timer.
 */
export function startServerSession(
  onPreviousCrash: (record: CrashRecord) => void,
) {
  if (!sessionId || !current || serverSessionStarted) return;
  serverSessionStarted = true;
  const id = sessionId;
  void api
    .sessionStart({
      sessionId: id,
      startedAt: current.startedAt,
      surface: current.surface.slice(0, 40),
      detail: current.detail.slice(0, 200),
      record: JSON.stringify(current).slice(0, 4000),
    })
    .then((res) => {
      if (!res.previousCrash) return;
      try {
        const parsed = JSON.parse(res.previousCrash.record) as CrashRecord;
        if (parsed && typeof parsed.startedAt === "number") {
          onPreviousCrash(parsed);
          return;
        }
      } catch {
        // Fall through to the summary fields.
      }
      onPreviousCrash({
        startedAt: res.previousCrash.startedAt,
        heartbeatAt: res.previousCrash.heartbeatAt,
        clean: false,
        surface: res.previousCrash.surface,
        detail: res.previousCrash.detail,
        heapUsedMB: null,
        heapLimitMB: null,
        deviceMemoryGB: null,
        hardwareConcurrency: null,
        viewport: "",
        dpr: 1,
        visibility: "",
        lastError: null,
        lastErrorAt: null,
        longTaskCount: 0,
        longTaskMaxMs: 0,
        navType: "unknown",
      });
    })
    .catch(() => {
      // Server unreachable at boot: local log still covers what it can.
    });
  window.setInterval(sendServerHeartbeat, SERVER_HEARTBEAT_MS);
}

function readRecord(): CrashRecord | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CrashRecord;
    return parsed && typeof parsed.startedAt === "number" ? parsed : null;
  } catch {
    return null;
  }
}

function persist() {
  if (!current) return;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Storage full/blocked: forensics must never break the app.
  }
}

function heapMB(): { used: number | null; limit: number | null } {
  const mem = (
    performance as Performance & {
      memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
    }
  ).memory;
  if (!mem) return { used: null, limit: null };
  return {
    used: Math.round(mem.usedJSHeapSize / 1048576),
    limit: Math.round(mem.jsHeapSizeLimit / 1048576),
  };
}

function refreshRuntimeFields() {
  if (!current) return;
  const heap = heapMB();
  current.heartbeatAt = Date.now();
  current.heapUsedMB = heap.used;
  current.heapLimitMB = heap.limit;
  current.viewport = `${window.innerWidth}x${window.innerHeight}`;
  current.dpr = window.devicePixelRatio || 1;
  current.visibility = document.visibilityState;
  try {
    let pixels = 0;
    document.querySelectorAll("img").forEach((img) => {
      if (img.naturalWidth > 0) pixels += img.naturalWidth * img.naturalHeight;
    });
    current.mediaDecodedMB = Math.round((pixels * 4) / 1048576);
    current.videoCount = document.querySelectorAll("video").length;
  } catch {
    current.mediaDecodedMB = null;
    current.videoCount = null;
  }
}

/** Append a finished abnormal session to the small history list. */
function archive(record: CrashRecord) {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    const list = raw ? (JSON.parse(raw) as CrashRecord[]) : [];
    list.unshift(record);
    window.localStorage.setItem(
      HISTORY_KEY,
      JSON.stringify(list.slice(0, MAX_HISTORY)),
    );
  } catch {
    // ignore
  }
}

export function readCrashHistory(): CrashRecord[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    const list = raw ? (JSON.parse(raw) as CrashRecord[]) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function clearCrashHistory() {
  previousCrash = null;
  try {
    window.localStorage.removeItem(HISTORY_KEY);
  } catch {
    // ignore
  }
}

/**
 * The previous session's record if it ended without a clean close,
 * else null. Consumed by the home-screen banner.
 */
export function getPreviousCrash(): CrashRecord | null {
  return previousCrash;
}

/** Update what the user is doing right now (surface + step detail). */
export function setCrashContext(surface: string, detail = "") {
  if (!current) return;
  if (current.surface === surface && current.detail === detail) return;
  current.surface = surface;
  current.detail = detail.slice(0, 160);
  refreshRuntimeFields();
  persist();
  // Surface changes are exactly where a crash's location matters;
  // push them server-side promptly (throttled to one per 5s).
  if (Date.now() - lastServerBeatAt > 5000) sendServerHeartbeat();
}

/** Record a caught error (ErrorBoundary, WebGL context loss, ...). */
export function recordCrashError(message: string) {
  if (!current) return;
  current.lastError = message.slice(0, 300);
  current.lastErrorAt = Date.now();
  refreshRuntimeFields();
  persist();
}

/**
 * Install once at app start (main.tsx, before React renders) so even
 * a crash during first render leaves a trace.
 */
export function installCrashLog() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  sessionId = `sess-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;

  const prev = readRecord();
  if (prev && !prev.clean) {
    // Previous launch never saw pagehide: killed/crashed/force
    // reloaded. Keep it for the banner + history.
    previousCrash = prev;
    archive(prev);
  }

  const nav = performance.getEntriesByType?.("navigation")?.[0] as
    | PerformanceNavigationTiming
    | undefined;
  const navWithMemory = navigator as Navigator & { deviceMemory?: number };
  current = {
    startedAt: Date.now(),
    heartbeatAt: Date.now(),
    clean: false,
    surface: "boot",
    detail: "",
    heapUsedMB: null,
    heapLimitMB: null,
    deviceMemoryGB: navWithMemory.deviceMemory ?? null,
    hardwareConcurrency: navigator.hardwareConcurrency ?? null,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    dpr: window.devicePixelRatio || 1,
    visibility: document.visibilityState,
    lastError: null,
    lastErrorAt: null,
    longTaskCount: 0,
    longTaskMaxMs: 0,
    navType: nav?.type ?? "unknown",
  };
  refreshRuntimeFields();
  persist();

  window.setInterval(() => {
    refreshRuntimeFields();
    persist();
  }, HEARTBEAT_MS);

  // Clean close: pagehide fires for normal navigation/reload and
  // when the OS backgrounds then discards the page gracefully. A
  // hard kill skips it, which is exactly the signal we want.
  window.addEventListener("pagehide", () => {
    if (!current) return;
    current.clean = true;
    refreshRuntimeFields();
    persist();
    // Clean-close signal for the server session. sendBeacon is the
    // only transport guaranteed to leave during teardown; if it is
    // unavailable the session simply looks unclean next boot and is
    // judged then (recorded, never silently lost).
    if (sessionId && serverSessionStarted) {
      // fetch(keepalive) FIRST: it passes through the shell's fetch
      // wrapper (auth/origin handling) exactly like every action
      // call. sendBeacon bypasses that wrapper, and as of
      // 2026-12-17 ZERO sessions had ever arrived clean=1 — every
      // normal close was being judged a crash. Beacon stays as a
      // fallback only when fetch itself throws synchronously.
      const body = JSON.stringify({
        action: "sessionEnd",
        args: { sessionId },
      });
      try {
        void fetch("./actions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          keepalive: true,
        }).catch(() => {
          try {
            navigator.sendBeacon?.(
              "./actions",
              new Blob([body], { type: "application/json" }),
            );
          } catch {
            // ignore
          }
        });
      } catch {
        try {
          navigator.sendBeacon?.(
            "./actions",
            new Blob([body], { type: "application/json" }),
          );
        } catch {
          // ignore
        }
      }
    }
  });
  // BFCache restore after pagehide: the session is alive again.
  window.addEventListener("pageshow", (event) => {
    if (!current || !event.persisted) return;
    current.clean = false;
    refreshRuntimeFields();
    persist();
  });
  document.addEventListener("visibilitychange", () => {
    refreshRuntimeFields();
    persist();
    // Backgrounding is when the OS is likeliest to kill the
    // WebView: make sure the server's last heartbeat is fresh.
    if (document.visibilityState === "hidden") sendServerHeartbeat();
  });

  window.addEventListener("error", (event) => {
    recordCrashError(
      `error: ${event.message || "unknown"} @ ${event.filename || "?"}:${event.lineno || 0}`,
    );
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason as { message?: string } | string | null;
    const text =
      typeof reason === "string"
        ? reason
        : (reason?.message ?? String(reason ?? "unknown"));
    recordCrashError(`unhandledrejection: ${text}`);
  });

  // Long tasks are the main-thread jank / near-freeze signal; keep
  // only count + max so the record stays tiny.
  try {
    const observer = new PerformanceObserver((list) => {
      if (!current) return;
      for (const entry of list.getEntries()) {
        current.longTaskCount += 1;
        current.longTaskMaxMs = Math.max(
          current.longTaskMaxMs,
          Math.round(entry.duration),
        );
      }
    });
    observer.observe({ entryTypes: ["longtask"] });
  } catch {
    // longtask unsupported (Safari): fields stay 0.
  }
}

export function formatCrashRecord(record: CrashRecord): string {
  const when = new Date(record.heartbeatAt).toLocaleString("zh-CN", {
    hour12: false,
  });
  const ranSec = Math.max(
    0,
    Math.round((record.heartbeatAt - record.startedAt) / 1000),
  );
  const heap =
    record.heapUsedMB != null
      ? `JS堆 ${record.heapUsedMB}/${record.heapLimitMB ?? "?"}MB${
          record.heapLimitMB
            ? `（${((record.heapUsedMB / record.heapLimitMB) * 100).toFixed(1)}%）`
            : ""
        }`
      : "JS堆未知";
  const media =
    record.mediaDecodedMB != null
      ? `已解码图片约 ${record.mediaDecodedMB}MB${record.videoCount ? ` · 视频元素 ${record.videoCount} 个` : ""}`
      : null;
  const parts = [
    `最后活跃 ${when}（运行约 ${ranSec} 秒后中断）`,
    `当时界面：${record.surface}${record.detail ? ` · ${record.detail}` : ""}`,
    heap,
    media,
    record.deviceMemoryGB ? `设备内存约 ${record.deviceMemoryGB}GB` : null,
    `视口 ${record.viewport} @${record.dpr}x`,
    record.longTaskCount
      ? `长任务 ${record.longTaskCount} 次（最长 ${record.longTaskMaxMs}ms）`
      : null,
    record.lastError ? `最近错误：${record.lastError}` : null,
  ].filter(Boolean);
  return parts.join("；");
}
