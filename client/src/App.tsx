import {
useCallback,
useEffect,
useLayoutEffect,
useMemo,
useReducer,
useRef,
useState,
} from "react";
import type * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fileToBase64 } from "@hatch/space-sdk/client";
import {
AlertCircle,
AudioLines,
Bot,
Boxes,
BringToFront,
Check,
ChevronDown,
Clapperboard,
Copy,
Download,
Globe,
GripHorizontal,
Hand,
ImagePlus,
KeyRound,
LibraryBig,
Link2,
Loader2,
Map as MapIcon,
Maximize,
Minus,
Moon,
MousePointer2,
Pencil,
Plus,
Redo2,
SendToBack,
Scissors,
Sparkles,
Sun,
Type,
Wand2,
Trash2,
Undo2,
Warehouse,
X,
} from "lucide-react";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import {
ASPECTS,
EXTERNAL_VIDEO_DURATIONS,
MAX_EXTERNAL_REF_IMAGES,
MAX_REF_AUDIOS,
MAX_REF_IMAGES,
MAX_REF_VIDEOS,
RESOLUTION_TIERS,
VIDEO_DURATIONS,
aspectRatio,
clamp,
edgePath,
fitToLongEdge,
formatWait,
nodeAabb,
nodeCenter,
nodeInPort,
nodeOutPort,
nodeResolution,
ratioMismatch,
refitBoxToRatio,
resolutionLabel,
sizeForAspect,
typicalLongEdge,
uid,
type Aspect,
type CanvasEdge,
type CanvasNode,
type GenJob,
type ResolutionTier,
type Viewport,
} from "./canvas";
import { CanvasImage, CanvasVideoThumb, NodeView } from "./NodeView";
import {
ProviderLogo,
logoForProvider,
logoForProviderName,
} from "./providerLogos";
import { Minimap } from "./Minimap";
import {
Stage3D,
StageErrorBoundary,
clearStageRecovery,
dismissStageRecovery,
emptyStageScene,
describeStageTimeline,
stageKeyframeTimes,
isStageRecoveryDismissed,
parseStageScene,
readStageRecovery,
type StageExportKind,
type StageRecovery,
type StageScene,
} from "./Stage3D";
import { ProvidersPanel, type ProviderEntry } from "./ProvidersPanel";
import { BrowserPanel } from "./BrowserPanel";
import { Home, type HomeSubmit } from "./Home";
import { DramaStudio } from "./DramaStudio";
import { ErrorBoundary } from "./ErrorBoundary";
import {
clearCrashHistory,
getPreviousCrash,
setCrashContext,
startServerSession,
type CrashRecord,
} from "./crash-log";
import { loadLocalWorkspace, workspaceSummary, workspaceTitle } from "./drama-store";
import { mediaStagedExt, streamUploadToHost } from "./stream-upload";
import { uploadVideoAsMp4 } from "./mp4";
import {
  DownloadCenterButton,
  DownloadOverlay,
  startDownload,
} from "./download-manager";
import {
AgentPanel,
SkillPanel,
concatVideos,
extractAudio,
extractFrame,
extractFrames,
trimVideo,
type AgentPlan,
type Skill,
} from "./CanvasTools";
import {
Item,
PillTab,
Rise,
Stagger,
} from "./motion-ui";

type LibraryAsset = ApiResponse<typeof api, "listAssets">["assets"][number];
type WarehouseItem =
  ApiResponse<typeof api, "listWarehouse">["items"][number];
type StageProject =
  ApiResponse<typeof api, "listStageProjects">["projects"][number];

/**
 * One open 3D 预演台 session. The stage is its own workspace, not a
 * canvas node: a prompt opens this directly, the finished animation
 * is saved to the 素材库 (projectId) by default, and only an
 * explicit import puts anything on a canvas. nodeId is set only
 * when the session was opened from a stage node already on a
 * canvas (imported earlier), so edits also write back to that node.
 * returnTo is where closing lands — home stays home, never canvas.
 */
interface StageSession {
  key: string;
  projectId: number | null;
  nodeId: string | null;
  scene: StageScene;
  description?: string;
  providerId?: number | null;
  /** Crash/reload recovery payload, when reopened from a saved build. */
  resume?: StageRecovery | null;
  returnTo: "home" | "canvas";
}

const FIELDS = actionFields<typeof Actions>();

type Gesture =
  | {
      kind: "pan";
      startSX: number;
      startSY: number;
      startVp: Viewport;
    }
  | {
      kind: "drag";
      startSX: number;
      startSY: number;
      origins: Map<string, { x: number; y: number }>;
      moved: boolean;
    }
  | {
      kind: "marquee";
      startSX: number;
      startSY: number;
      baseSel: string[];
    }
  | {
      kind: "rotate";
      id: string;
      cx: number;
      cy: number;
      startAngle: number;
      startRot: number;
      moved: boolean;
    }
  | {
      kind: "pinch";
      startDist: number;
      startZoom: number;
      worldPt: { x: number; y: number };
    }
  | {
      kind: "connect";
      fromId: string;
      fromSide: "out" | "in";
    };

interface Snapshot {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4;

// Canvas theme （主题）: "dark" is the original black canvas, "light" the
// white one. It is a per-device DISPLAY preference only — persisted in
// localStorage, applied by flipping the CSS tokens in theme.css via a
// data-theme attribute on <html>, and deliberately never written into
// the board document, so toggling it cannot dirty or rewrite a board.
type CanvasTheme = "dark" | "light";
const THEME_STORAGE_KEY = "wu-xian-hua-bu-theme";

function readStoredTheme(): CanvasTheme {
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === "light"
      ? "light"
      : "dark";
  } catch {
    return "dark";
  }
}

// Reference caps (Video 2 / Image 2) live in canvas.ts:
// 20 images / 5 videos / 5 audio clips built-in, 6 images external.

// Panel pop （macOS 式弹出窗口）: panels open the way macOS popovers
// and menus do — the window itself scales up out of the clicked
// icon's position with a soft fade and a barely-there overshoot,
// then settles. No separate overlay layer and no liquid: the whole
// animation is one CSS keyframe run on the panel itself (transform
// + opacity only, so it stays on the compositor and never hitches),
// with the transform-origin set to the anchor — the icon's
// bottom-center — expressed in panel-local coordinates and clamped
// to the panel's rect, so the window visibly grows out of the icon
// (see .pop-in in theme.css). `target` scopes one pop to the one
// panel it belongs to, so a panel that merely stays open while
// another opens never re-animates.
type PopTarget = "library" | "warehouse" | "boards" | "gen";
interface PopOrigin {
  x: number;
  y: number;
  id: number;
  target: PopTarget;
}

// Play the pop on the panel this ref lands on whenever a fresh
// origin for it arrives. The anchor is converted into the panel's
// own coordinate space in a layout effect — the panel mounts in the
// same commit as the origin, so its rect is already final — and the
// CSS animation then runs on transform/opacity alone: no layout, no
// per-frame JS, which is what keeps it at a steady frame rate.
function usePopReveal(origin: PopOrigin | null) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !origin) return;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      const ox = Math.min(Math.max(origin.x - r.left, 0), r.width);
      const oy = Math.min(Math.max(origin.y - r.top, 0), r.height);
      el.style.transformOrigin = `${ox}px ${oy}px`;
    }
    el.classList.remove("pop-in");
    // Restart cleanly if a previous pop is somehow still attached.
    void el.offsetWidth;
    el.classList.add("pop-in");
    const t = window.setTimeout(() => el.classList.remove("pop-in"), 500);
    return () => {
      window.clearTimeout(t);
      el.classList.remove("pop-in");
    };
  }, [origin]);
  return ref;
}

/**
 * Encode one wired-in reference image for the generation request.
 * Small JPEG/PNG images pass through untouched. Everything else —
 * WebP, GIF, oversized photos — is re-encoded as a downscaled JPEG
 * instead of being dropped or passed through in a mixed format:
 * - silently skipping a reference the user wired in is how multi-image
 *   references used to break (the video came out using only the images
 *   that happened to be small enough);
 * - the server's vision describer only accepts JPEG/PNG, so a WebP
 *   reference got no text description, and in a mixed set the
 *   descriptions' numbering diverged from the staged files' numbering —
 *   "参考图 1" in the prompt then described a different picture than
 *   参考图 1 the file, and the generator anchored on the wrong image.
 * Normalizing every reference to JPEG/PNG keeps descriptions and files
 * in one numbering. Returns null only when the bytes genuinely cannot
 * be read or decoded.
 *
 * Size discipline matters as much as format — but the balance has
 * shifted twice. Originally references were crushed small because the
 * server staged them onto disk through a channel that reset
 * mid-request on every multi-MB payload (a 2.6MB generated PNG passed
 * through untouched failed three video jobs in a row). Staging is
 * chunked now (600K-char pieces, per-chunk retries), so that channel
 * carries large files fine, and the user explicitly wants
 * high-resolution images usable as references — a generated 2K/4K
 * result chained into a video job must arrive with its pixels
 * intact, not pre-shrunk to a 1600px JPEG. So originals up to
 * ~3.5MB pass through untouched (their base64 stays under the
 * request schema's 6M-char cap), and larger files re-encode as JPEG
 * starting at a 2560px long edge, stepping down only until the
 * base64 fits a ~4.6M-char budget. The remaining hops (the action
 * request itself, the vision describer) have all carried multi-MB
 * payloads reliably; only the old staging channel ever reset, and
 * it is chunked now.
 */
async function encodeRefImage(
  blob: Blob,
): Promise<{ dataBase64: string; mimeType: string } | null> {
  const passthrough = ["image/jpeg", "image/png"];
  if (passthrough.includes(blob.type) && blob.size <= 3_500_000) {
    return fileToBase64(new File([blob], "reference", { type: blob.type }));
  }
  try {
    const bitmap = await createImageBitmap(blob);
    // (max edge, JPEG quality) attempts, largest first; the first one
    // whose base64 fits the budget wins. The last attempt is returned
    // even if it is still over budget — the server's chunked staging
    // remains as the second line of defense.
    const attempts: { edge: number; quality: number }[] = [
      { edge: 2560, quality: 0.88 },
      { edge: 2048, quality: 0.82 },
      { edge: 1600, quality: 0.75 },
    ];
    const BASE64_BUDGET = 4_600_000;
    let best: string | null = null;
    for (const { edge, quality } of attempts) {
      const scale = Math.min(
        1,
        edge / Math.max(bitmap.width, bitmap.height),
      );
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const g = canvas.getContext("2d");
      if (!g) return null;
      g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      const dataBase64 = dataUrl.split(",")[1];
      if (!dataBase64) return null;
      best = dataBase64;
      if (dataBase64.length <= BASE64_BUDGET) break;
    }
    if (!best) return null;
    return { dataBase64: best, mimeType: "image/jpeg" };
  } catch {
    return null;
  }
}

/**
 * Extract one frame from a wired-in video node as a reference image.
 * Video nodes used to be skipped entirely by reference collection —
 * a wired previs video therefore never reached the generator, which
 * read exactly like "生成不按预演来". The frame at ~0.1s anchors the
 * opening composition; motion itself is carried by the prompt's
 * timeline instructions.
 */
async function encodeVideoFrame(
  blob: Blob,
): Promise<{ dataBase64: string; mimeType: string } | null> {
  const url = URL.createObjectURL(blob);
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(
        () => reject(new Error("视频参考读取超时")),
        8000,
      );
      video.onloadeddata = () => {
        window.clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error("视频参考读取失败"));
      };
    });
    video.currentTime = Math.min(0.1, (video.duration || 1) / 2);
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, 3000);
      video.onseeked = () => {
        window.clearTimeout(timer);
        resolve();
      };
    });
    const scale = Math.min(
      1,
      1600 / Math.max(video.videoWidth || 1, video.videoHeight || 1),
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round((video.videoWidth || 640) * scale));
    canvas.height = Math.max(
      1,
      Math.round((video.videoHeight || 360) * scale),
    );
    const g = canvas.getContext("2d");
    if (!g) return null;
    g.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataBase64 = canvas.toDataURL("image/jpeg", 0.88).split(",")[1];
    if (!dataBase64) return null;
    return { dataBase64, mimeType: "image/jpeg" };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function App() {
  // Which board is open. null = the default (first) board; switching sets
  // the id and the query reloads that board's document.
  const [requestedBoardId, setRequestedBoardId] = useState<number | null>(
    null,
  );
  // Query calm-down （闪退根因之一）: defaults refetch every active
  // query on window focus / reconnect, and these queries are heavy
  // (board settles every gen job; assets/warehouse/stage-projects
  // are hundreds of rows). A phone WebView focus-flaps constantly
  // (keyboard, notifications, backgrounding), so each flap used to
  // refetch + re-render the whole app. Lists below only change via
  // targeted server invalidation or explicit refetch, so they can
  // stay fresh for minutes; the board document is applied once per
  // board id anyway (loadedBoardIdRef), refetching it is pure waste.
  const calmQuery = {
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  } as const;
  const boardQuery = useQuery({
    queryKey: ["board", requestedBoardId],
    queryFn: () =>
      api.getBoard(
        requestedBoardId != null ? { boardId: requestedBoardId } : {},
      ),
    staleTime: Infinity,
    ...calmQuery,
  });
  const boardsQuery = useQuery({
    queryKey: ["boards"],
    queryFn: () => api.listBoards({}),
    staleTime: 10 * 60_000,
    ...calmQuery,
  });
  // Surface state first: the heavy list queries below gate on which
  // surface is actually open, so boot fetches only what the home
  // screen renders. Previously every list loaded at boot — warehouse
  // 300 rows, assets 200+, stage projects with full scene JSON —
  // and sat in the WebView heap for the whole session （闪退降负）.
  const [dramaOpen, setDramaOpen] = useState(false);
  const [dramaSeed, setDramaSeed] = useState("");
  const [dramaView, setDramaView] = useState<"resume" | "library" | "new">(
    "resume",
  );
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [addingAsset, setAddingAsset] = useState(false);
  const queryClient = useQueryClient();
  const [warehouseOpen, setWarehouseOpen] = useState(false);
  const [homeOpen, setHomeOpen] = useState(true);
  const [homeWallTab, setHomeWallTab] = useState<
    "boards" | "warehouse" | "assets"
  >("warehouse");
  const [stageSession, setStageSessionState] =
    useState<StageSession | null>(null);
  const stageSessionRef = useRef<StageSession | null>(null);
  const setStageSession = useCallback((next: StageSession | null) => {
    stageSessionRef.current = next;
    setStageSessionState(next);
  }, []);
  // The reusable-character library （素材库）: global to the install, not
  // per-board — a character saved once can be dropped onto any board.
  // Full list (all collections) only while the library panel or the
  // stage character picker can actually show it.
  const assetsQuery = useQuery({
    queryKey: ["assets", "full"],
    queryFn: () => api.listAssets({}),
    enabled: !dramaOpen && (libraryOpen || !!stageSession),
    staleTime: 10 * 60_000,
    gcTime: 60_000,
    ...calmQuery,
  });
  // Home wall 素材库 tab: just the user's own material, capped.
  const homeAssetsQuery = useQuery({
    queryKey: ["assets", "home"],
    queryFn: () => api.listAssets({ collection: "mine", limit: 24 }),
    enabled: homeOpen && !dramaOpen && homeWallTab === "assets",
    staleTime: 10 * 60_000,
    gcTime: 60_000,
    ...calmQuery,
  });
  // 3D 预演台 projects in the 素材库 （预演动画）: cover/name list only
  // (scene fetched on open), and only while a surface shows them.
  const stageProjectsQuery = useQuery({
    queryKey: ["stage-projects"],
    queryFn: () => api.listStageProjects({}),
    enabled:
      !dramaOpen &&
      (libraryOpen || (homeOpen && homeWallTab === "assets")),
    staleTime: 10 * 60_000,
    gcTime: 60_000,
    ...calmQuery,
  });
  // The warehouse （仓库）: home wall renders 12, so boot fetches 24;
  // the full 300-row list loads only while its panel is open. Both
  // share the ["warehouse"] invalidation prefix (applyJob).
  const homeWarehouseQuery = useQuery({
    queryKey: ["warehouse", "home"],
    queryFn: () => api.listWarehouse({ limit: 24 }),
    enabled: homeOpen && !dramaOpen,
    staleTime: 10 * 60_000,
    gcTime: 60_000,
    ...calmQuery,
  });
  const warehouseQuery = useQuery({
    queryKey: ["warehouse", "panel"],
    queryFn: () => api.listWarehouse({}),
    enabled: warehouseOpen,
    staleTime: 10 * 60_000,
    gcTime: 60_000,
    ...calmQuery,
  });
  // External model-API platforms （模型 API): presets + the user's saved
  // configs (masked keys only). Always loaded — the generation panel's
  // engine selector needs the configured list even when the panel is
  // closed.
  const providersQuery = useQuery({
    queryKey: ["providers"],
    queryFn: () => api.listProviders({}),
    staleTime: 10 * 60_000,
    ...calmQuery,
  });
  const [providersOpen, setProvidersOpen] = useState(false);
  // Which platform card the 模型 API panel opens expanded (the Flow
  // panel's 「填 Gemini Key」 lands straight on the Gemini card).
  const [providersExpandId, setProvidersExpandId] = useState<string | null>(
    null,
  );
  // 空间内浏览器 (Google Flow 入口): once opened it stays mounted
  // (hidden) so the page and the user's own login session persist
  // across closing the panel.
  const [browserOpen, setBrowserOpen] = useState(false);
  const browserOpenRef = useRef(false);
  browserOpenRef.current = browserOpen;
  const [browserMounted, setBrowserMounted] = useState(false);
  const openBrowser = useCallback(() => {
    setBrowserMounted(true);
    setBrowserOpen(true);
  }, []);
  // Latest saved 短剧 session for the home resume entry: reopening
  // after a crash/close offers one tap back into the exact dialog.
  // Server list + local mirror (whichever is newer) — the local one
  // covers a crash before the last server save landed.
  const dramaSessionsQuery = useQuery({
    queryKey: ["drama-sessions"],
    queryFn: () => api.listDramaSessions({}),
    enabled: homeOpen && !dramaOpen,
    staleTime: 30_000,
    ...calmQuery,
  });
  // Half-finished 短剧 with no saved workspace at all (crash before
  // the first save / local storage lost): the plan and generation
  // jobs still live on the server, so home offers to rebuild it
  // instead of the work looking lost.
  const dramaRecoveryQuery = useQuery({
    queryKey: ["drama-recovery"],
    queryFn: () => api.recoverDramaWork({}),
    enabled: homeOpen && !dramaOpen,
    staleTime: 60_000,
    ...calmQuery,
  });
  const dramaResume = useMemo(() => {
    const server = dramaSessionsQuery.data?.sessions.find(
      (x) => x.summary !== "刚开始",
    );
    const local = homeOpen && !dramaOpen ? loadLocalWorkspace() : null;
    const localMeaningful = Boolean(
      local && (local.plan || local.produce || local.planning),
    );
    const recovery = dramaRecoveryQuery.data?.recovery;
    // Same comparison DramaStudio hydration makes: orphaned work
    // is the resume target only when its last activity is newer
    // than BOTH the saved server session and the local mirror.
    // (Comparing against local only promised 找回《外卖员重生修仙界》
    // while the studio restored 《超时了》 — home and reality must
    // name the same drama.)
    if (
      recovery &&
      recovery.lastActivityAt >
        Math.max(server?.updatedAt ?? 0, local?.updatedAt ?? 0)
    ) {
      return {
        title: recovery.title,
        summary: recovery.summary,
        recovered: true,
      };
    }
    if (local && localMeaningful && (!server || local.updatedAt >= server.updatedAt)) {
      return {
        title: workspaceTitle(local),
        summary: workspaceSummary(local),
        recovered: false,
      };
    }
    return server
      ? { title: server.title, summary: server.summary, recovered: false }
      : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dramaSessionsQuery.data, dramaRecoveryQuery.data, homeOpen, dramaOpen]);
  const [agentOpen, setAgentOpen] = useState(false);
  const [skillOpen, setSkillOpen] = useState(false);
  const [videoToolBusy, setVideoToolBusy] = useState<string | null>(null);
  // Pavo-style home screen is the landing view; the canvas lives
  // behind it and 「进入画布」 (or any creation submit) drops into it.
  // (stageSession / homeWallTab state lives above the list queries
  // so those queries can gate on the open surface.)
  // Previous session ended without a clean close: surface the
  // crash-log heartbeat on home until dismissed. The server session
  // heartbeat (startServerSession below) is the reliable source;
  // the local record is only a fallback.
  const [previousCrash, setPreviousCrash] = useState<CrashRecord | null>(
    () => getPreviousCrash(),
  );
  const homeAssets = homeAssetsQuery.data?.assets ?? [];
  useEffect(() => {
    if (stageSession) setCrashContext("stage", "3D 预演台");
    else if (dramaOpen) setCrashContext("drama", "剧情短剧工作台");
    else if (homeOpen) setCrashContext("home", "首页");
    else setCrashContext("canvas", "无限画布");
  }, [stageSession, dramaOpen, homeOpen]);

  // Server session heartbeat: register this load, learn if the
  // previous one died abnormally (and where), then heartbeat every
  // 15s from crash-log. This replaces reliance on localStorage,
  // which never produced a single report from the real device.
  useEffect(() => {
    startServerSession((record) => {
      setPreviousCrash((prev) =>
        !prev || record.heartbeatAt > prev.heartbeatAt ? record : prev,
      );
    });
  }, []);

  // Upload the previous session's crash heartbeat to the server
  // once, so where it died (surface/step/heap/error) is readable
  // evidence instead of living only in this phone's localStorage.
  useEffect(() => {
    if (!previousCrash) return;
    const key = "wu-xian-hua-bu-crash-reported-v1";
    try {
      if (window.localStorage.getItem(key) === String(previousCrash.heartbeatAt))
        return;
    } catch {
      // Storage blocked: still try the upload; server dedupes.
    }
    void api
      .reportCrash({
        startedAt: previousCrash.startedAt,
        heartbeatAt: previousCrash.heartbeatAt,
        surface: previousCrash.surface,
        detail: previousCrash.detail,
        record: JSON.stringify(previousCrash).slice(0, 4000),
      })
      .then(() => {
        try {
          window.localStorage.setItem(key, String(previousCrash.heartbeatAt));
        } catch {
          // ignore
        }
      })
      .catch(() => {
        // Next launch retries.
      });
    // Once per previous-crash record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previousCrash?.heartbeatAt]);

  // Entering 短剧 production: drop the heavy home/canvas list
  // caches (warehouse 300 rows, assets 200+, stage projects with
  // full scene JSON) so their data does not sit in the WebView
  // heap through production. They refetch when home reopens.
  useEffect(() => {
    if (!dramaOpen) return;
    for (const queryKey of [
      ["warehouse"],
      ["assets"],
      ["stage-projects"],
      ["drama-sessions"],
      ["drama-recovery"],
    ]) {
      queryClient.removeQueries({ queryKey });
    }
  }, [dramaOpen, queryClient]);

  // Warehouse thumbnail backfill （闪退降负）: most finished jobs have
  // NO server thumbnail (only drama-dialog items got one), so the
  // home wall / warehouse panel decoded full-res originals and
  // mounted a <video> decoder per video card. Backfill strictly
  // one at a time in the background: stream the original up in
  // slices (never decoded on the phone), ffmpeg makes the ≤480px
  // preview, recorded on the job for every future list. Paused
  // while drama/stage is open or the page is hidden; capped per
  // session so it never becomes a background storm.
  const thumbBackfillBusy = useRef(false);
  const thumbBackfillFailed = useRef<Set<string>>(new Set());
  const thumbBackfillCount = useRef(0);
  const thumbBackfillStartAt = useRef(Date.now() + 90_000);
  const [thumbBackfillTick, setThumbBackfillTick] = useState(0);
  useEffect(() => {
    if (
      thumbBackfillBusy.current ||
      dramaOpen ||
      stageSession ||
      thumbBackfillCount.current >= 30
    ) {
      return;
    }
    // Idle delay: never compete with boot/first interaction (and
    // never stream originals during the first minute on home).
    const waitMs = thumbBackfillStartAt.current - Date.now();
    if (waitMs > 0) {
      const t = window.setTimeout(
        () => setThumbBackfillTick((n) => n + 1),
        waitMs,
      );
      return () => window.clearTimeout(t);
    }
    if (document.hidden) {
      const t = window.setTimeout(
        () => setThumbBackfillTick((n) => n + 1),
        8000,
      );
      return () => window.clearTimeout(t);
    }
    const items = [
      ...(homeWarehouseQuery.data?.items ?? []),
      ...(warehouseQuery.data?.items ?? []),
    ];
    const item = items.find(
      (i) => !i.thumbUrl && !thumbBackfillFailed.current.has(i.jobId),
    );
    if (!item) return;
    thumbBackfillBusy.current = true;
    void (async () => {
      try {
        const staged = await streamUploadToHost(
          item.url,
          item.blobKey,
          item.kind === "video" ? "mp4" : "jpg",
        );
        await api.makeMediaThumb({
          uploadId: staged.uploadId,
          ext: mediaStagedExt(staged.ext, item.kind === "video" ? "mp4" : "jpg"),
          jobId: item.jobId,
        });
        thumbBackfillCount.current += 1;
        void queryClient.invalidateQueries({ queryKey: ["warehouse"] });
      } catch {
        thumbBackfillFailed.current.add(item.jobId);
      } finally {
        thumbBackfillBusy.current = false;
        window.setTimeout(() => setThumbBackfillTick((n) => n + 1), 600);
      }
    })();
  }, [
    homeWarehouseQuery.data,
    warehouseQuery.data,
    dramaOpen,
    stageSession,
    thumbBackfillTick,
    queryClient,
  ]);

  const [boardId, setBoardId] = useState<number | null>(null);
  const [boardMenuOpen, setBoardMenuOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [boardName, setBoardName] = useState("");
  // Board naming in the switcher: which row is being renamed inline, the
  // draft text for it, and the name typed ahead of creating a new board.
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [newBoardName, setNewBoardName] = useState("");
  const [nodes, setNodes] = useState<CanvasNode[]>([]);
  const [edges, setEdges] = useState<CanvasEdge[]>([]);
  const [jobs, setJobs] = useState<GenJob[]>([]);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [connectDrag, setConnectDrag] = useState<{
    fromId: string;
    fromSide: "out" | "in";
    wx: number;
    wy: number;
  } | null>(null);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, zoom: 1 });
  const [selection, setSelection] = useState<string[]>([]);
  const [tool, setTool] = useState<"select" | "hand">("select");
  const [spaceDown, setSpaceDown] = useState(false);
  const [marquee, setMarquee] = useState<{
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  } | null>(null);
  const [saveStatus, setSaveStatus] = useState<
    "saved" | "saving" | "dirty" | "error"
  >("saved");
  const [showMinimap, setShowMinimap] = useState(
    () => typeof window === "undefined" || window.innerWidth > 640,
  );
  // Generation panel position in px from the top-left of the screen root.
  // null = default dock (right side, vertically centered); dragging the
  // panel header sets an explicit position that survives node switches.
  const [genPanelPos, setGenPanelPos] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [theme, setTheme] = useState<CanvasTheme>(() =>
    typeof window === "undefined" ? "dark" : readStoredTheme(),
  );

  // Apply + persist the theme. Setting the attribute on <html> is what
  // theme.css keys its light token set off; localStorage is the only
  // store — no board save is scheduled from here.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Storage unavailable (private mode): the theme still applies
      // for this session, it just won't survive a reload.
    }
  }, [theme]);

  // Panel pop state: the latest pop origin (anchor in viewport
  // coords + which panel it feeds). Icon click handlers spawn it
  // from the icon itself; the generation panel's pop is spawned from
  // the last pointer position instead (see the layout effect below),
  // because that panel opens from canvas gestures and toolbar
  // buttons alike. The origin is consumed once by the panel's
  // usePopReveal at mount; nothing renders from this state, so it
  // simply stays until the next spawn replaces it.
  const [pop, setPop] = useState<PopOrigin | null>(null);
  const popSeqRef = useRef(0);
  const lastPointerRef = useRef<{ x: number; y: number; t: number } | null>(
    null,
  );
  const spawnPop = useCallback(
    (clientX: number, clientY: number, target: PopTarget) => {
      popSeqRef.current += 1;
      setPop({
        x: clientX,
        y: clientY,
        id: popSeqRef.current,
        target,
      });
    },
    [],
  );
  // The window grows out of the clicked icon, so the anchor is the
  // icon's BOTTOM-center: panels sit below their icons and scale up
  // from that edge, the way a macOS popover grows out of its anchor.
  // Aim at the button's svg when it has one, else at the button
  // itself.
  const spawnPopFrom = useCallback(
    (el: HTMLElement, target: PopTarget) => {
      const icon = el.querySelector("svg");
      const r = (icon ?? el).getBoundingClientRect();
      spawnPop(r.left + r.width / 2, r.bottom - 2, target);
    },
    [spawnPop],
  );
  const boardMenuRevealRef = usePopReveal(
    pop && pop.target === "boards" ? pop : null,
  );
  // The generation panel gets the pop too: when it opens (nothing
  // selected → a gen node), the window scales up from the pointer
  // position that caused it — the toolbar 生图/生视频 button, the
  // node itself on the canvas, or the selection bar's 去生成
  // button. A layout effect so the pop state lands before the panel
  // paints.
  // Switching straight from one gen node to another does not re-run it.
  // Declared here, with the other hooks: the render body's loading
  // early-returns sit before the singleGenNode computation, and hooks
  // after a conditional return would break the hook order.
  const genPanelNodeId =
    selection.length === 1
      ? (nodes.find((n) => n.id === selection[0] && n.type === "gen")
          ?.id ?? null)
      : null;
  const prevGenNodeIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (genPanelNodeId && !prevGenNodeIdRef.current) {
      const p = lastPointerRef.current;
      if (p && Date.now() - p.t < 1500) spawnPop(p.x, p.y, "gen");
    }
    prevGenNodeIdRef.current = genPanelNodeId;
  }, [genPanelNodeId, spawnPop]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const libraryFileRef = useRef<HTMLInputElement | null>(null);
  // Id of the board whose document is currently loaded into local state.
  // Refetches of the SAME board (invalidations from generation callbacks)
  // must not clobber the live canvas; a DIFFERENT id means the user
  // switched boards and the new document takes over.
  const loadedBoardIdRef = useRef<number | null>(null);

  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  // Node ids with a startGeneration call in flight right now (reference
  // fetch/encode + the request itself). Generation used to flip the node
  // to "generating" only AFTER the references were fetched, so for those
  // seconds the panel still showed an enabled 生成 button — and every
  // extra click started ANOTHER full generation for the same node (one
  // node accumulated 5 jobs in 5 seconds; the parallel tasks then raced
  // delivery, one failed outright, and the node looked stuck). The lock
  // plus the immediate optimistic flip below close that window.
  const genInFlightRef = useRef<Set<string>>(new Set());
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const imageUrlsRef = useRef(imageUrls);
  imageUrlsRef.current = imageUrls;
  const viewportRef = useRef(viewport);
  // True while a pan/pinch/drag/wheel gesture is live: theme.css
  // drops chrome backdrop-blur + decorative animations for the
  // duration, and the edge particles' SMIL clock pauses (below).
  const [gesturing, setGesturing] = useState(false);
  const gesturingRef = useRef(false);
  const setGesturingBoth = useCallback((v: boolean) => {
    if (gesturingRef.current === v) return;
    gesturingRef.current = v;
    setGesturing(v);
  }, []);
  const edgesSvgRef = useRef<SVGSVGElement | null>(null);
  useEffect(() => {
    const svg = edgesSvgRef.current;
    if (!svg) return;
    if (gesturing) svg.pauseAnimations();
    else svg.unpauseAnimations();
  }, [gesturing]);
  // Pointer/wheel events can fire faster than the display refresh;
  // coalesce viewport commits to one React render per frame. The
  // ref updates immediately so hit-testing math stays exact.
  const pendingVpRef = useRef<Viewport | null>(null);
  const vpRafRef = useRef(0);
  const scheduleViewport = useCallback((vp: Viewport) => {
    viewportRef.current = vp;
    pendingVpRef.current = vp;
    if (vpRafRef.current) return;
    vpRafRef.current = requestAnimationFrame(() => {
      vpRafRef.current = 0;
      const next = pendingVpRef.current;
      pendingVpRef.current = null;
      if (next) setViewport(next);
    });
  }, []);
  const wheelIdleRef = useRef(0);
  // Keep the ref in sync with committed state, except while a
  // coalesced gesture commit is pending (the ref is ahead then).
  if (!pendingVpRef.current) viewportRef.current = viewport;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const boardIdRef = useRef(boardId);
  boardIdRef.current = boardId;
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const undoStack = useRef<Snapshot[]>([]);
  const redoStack = useRef<Snapshot[]>([]);
  // Undo snapshots are full structuredClones of every node — a
  // stage node alone carries up to 120KB of scene JSON, so 100
  // snapshots could pin tens of MB in the WebView heap （闪退降负）.
  // Cap by estimated serialized size as well as count: keep at
  // most ~6MB of history, oldest dropped first.
  const snapshotBytes = useRef(new WeakMap<Snapshot, number>());
  const trimHistory = useCallback((stack: Snapshot[]) => {
    let total = 0;
    for (const snap of stack) {
      let bytes = snapshotBytes.current.get(snap);
      if (bytes == null) {
        try {
          bytes = JSON.stringify(snap).length;
        } catch {
          bytes = 0;
        }
        snapshotBytes.current.set(snap, bytes);
      }
      total += bytes;
    }
    while (stack.length > 1 && (stack.length > 40 || total > 6_000_000)) {
      const dropped = stack.shift();
      if (dropped) total -= snapshotBytes.current.get(dropped) ?? 0;
    }
  }, []);
  const [, bumpHistory] = useReducer((x: number) => x + 1, 0);
  const lastNudgePush = useRef(0);

  const gestureRef = useRef<Gesture | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());

  // ---- board load / switch --------------------------------------------------
  useEffect(() => {
    const d = boardQuery.data;
    if (d && loadedBoardIdRef.current !== d.id) {
      loadedBoardIdRef.current = d.id;
      setBoardId(d.id);
      setBoardName(d.name);
      setNodes(d.nodes);
      setEdges(d.edges);
      setJobs(d.jobs);
      setImageUrls(d.imageUrls);
      setViewport(d.viewport);
      // Per-board transient state starts clean on the new board.
      setSelection([]);
      setSelectedEdgeId(null);
      setConnectDrag(null);
      setMarquee(null);
      undoStack.current = [];
      redoStack.current = [];
      bumpHistory();
      setSaveStatus("saved");
    }
  }, [boardQuery.data]);

  // ---- container size -----------------------------------------------------
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setSize({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [boardQuery.isPending]);

  // ---- notice auto-dismiss -------------------------------------------------
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 4500);
    return () => window.clearTimeout(t);
  }, [notice]);

  // ---- saving ---------------------------------------------------------------
  const doSave = useCallback(async () => {
    const id = boardIdRef.current;
    if (id == null) return;
    setSaveStatus("saving");
    try {
      await api.saveBoard({
        boardId: id,
        nodes: nodesRef.current,
        edges: edgesRef.current,
        viewport: viewportRef.current,
      });
      setSaveStatus("saved");
    } catch {
      setSaveStatus("error");
    }
  }, []);

  const saveTimer = useRef<number | undefined>(undefined);
  const scheduleSave = useCallback(() => {
    setSaveStatus("dirty");
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      void doSave();
    }, 600);
  }, [doSave]);
  const scheduleSaveRef = useRef(scheduleSave);
  scheduleSaveRef.current = scheduleSave;

  // ---- history --------------------------------------------------------------
  const pushHistory = useCallback(() => {
    undoStack.current.push(
      structuredClone({ nodes: nodesRef.current, edges: edgesRef.current }),
    );
    trimHistory(undoStack.current);
    redoStack.current = [];
    bumpHistory();
  }, [trimHistory]);

  const commitNodes = useCallback(
    (next: CanvasNode[]) => {
      pushHistory();
      setNodes(next);
      scheduleSave();
    },
    [pushHistory, scheduleSave],
  );

  const undo = useCallback(() => {
    const prev = undoStack.current.pop();
    if (!prev) return;
    redoStack.current.push(
      structuredClone({ nodes: nodesRef.current, edges: edgesRef.current }),
    );
    trimHistory(redoStack.current);
    setNodes(prev.nodes);
    setEdges(prev.edges);
    setSelection((sel) =>
      sel.filter((id) => prev.nodes.some((n) => n.id === id)),
    );
    setSelectedEdgeId(null);
    scheduleSave();
    bumpHistory();
  }, [scheduleSave, trimHistory]);

  const redo = useCallback(() => {
    const next = redoStack.current.pop();
    if (!next) return;
    undoStack.current.push(
      structuredClone({ nodes: nodesRef.current, edges: edgesRef.current }),
    );
    trimHistory(undoStack.current);
    setNodes(next.nodes);
    setEdges(next.edges);
    setSelection((sel) =>
      sel.filter((id) => next.nodes.some((n) => n.id === id)),
    );
    setSelectedEdgeId(null);
    scheduleSave();
    bumpHistory();
  }, [scheduleSave, trimHistory]);

  // ---- coordinate helpers ---------------------------------------------------
  const getLocal = (clientX: number, clientY: number) => {
    const r = containerRef.current?.getBoundingClientRect();
    return { x: clientX - (r?.left ?? 0), y: clientY - (r?.top ?? 0) };
  };
  const toWorld = useCallback((sx: number, sy: number) => {
    const vp = viewportRef.current;
    return { x: (sx - vp.x) / vp.zoom, y: (sy - vp.y) / vp.zoom };
  }, []);
  const centerWorld = useCallback(() => {
    const s = sizeRef.current;
    return toWorld(s.w / 2, s.h / 2);
  }, [toWorld]);

  const setViewportBoth = useCallback((vp: Viewport) => {
    viewportRef.current = vp;
    setViewport(vp);
  }, []);

  const nextZ = useCallback(() => {
    return nodesRef.current.reduce((m, n) => Math.max(m, n.z), 0) + 1;
  }, []);

  // ---- node operations --------------------------------------------------------
  // Prompt text of a gen node (edited in the generation panel below the
  // canvas; the node's `text` field is its prompt).
  const handleTextChange = useCallback(
    (id: string, text: string) => {
      setNodes((prev) =>
        prev.map((n) => (n.id === id ? { ...n, text } : n)),
      );
      scheduleSave();
    },
    [scheduleSave],
  );

  // Node sizing is button-driven (see the corner button in NodeView):
  // each tap scales the node around its center by a fixed step. There is
  // no drag-to-resize handle anywhere.
  const resizeNodeStep = useCallback(
    (id: string, factor: number) => {
      const node = nodesRef.current.find((n) => n.id === id);
      if (!node) return;
      // Clamp the FACTOR, not each axis separately: per-axis clamps
      // distort the box's aspect ratio at the limits, which used to make
      // media nodes crop their picture. One shared factor keeps the
      // node's aspect (and therefore the whole picture) intact.
      const lo = Math.max(24 / node.w, 24 / node.h);
      const hi = Math.min(4000 / node.w, 4000 / node.h);
      const f = clamp(factor, lo, hi);
      const nw = Math.round(node.w * f);
      const nh = Math.round(node.h * f);
      if (nw === node.w && nh === node.h) return;
      pushHistory();
      setNodes((prev) =>
        prev.map((n) =>
          n.id === id
            ? {
                ...n,
                x: n.x + (n.w - nw) / 2,
                y: n.y + (n.h - nh) / 2,
                w: nw,
                h: nh,
              }
            : n,
        ),
      );
      scheduleSave();
    },
    [pushHistory, scheduleSave],
  );

  // A media element that just loaded reports its natural size, and
  // the window follows the media actually in it: if the box's ratio
  // differs from the media's own ratio by more than the tolerance,
  // refit the box to the media's ratio, preserving the center and the
  // long edge. This heals leftovers from before the window followed
  // the media (a 9:16 result sitting in a landscape window with black
  // bars on both sides) and covers generated results whose real ratio
  // differs from the selected aspect — the generator only approximates
  // the requested ratio for images, so the window tracks the delivered
  // file, not the request. (For videos the server already enforces
  // the selected ratio on delivery, so this is a no-op there.)
  const handleMediaSize = useCallback(
    (id: string, mw: number, mh: number) => {
      if (!mw || !mh) return;
      const node = nodesRef.current.find((n) => n.id === id);
      if (!node) return;
      const mediaRatio = mw / mh;
      const boxRatio = node.w / node.h;
      if (!ratioMismatch(boxRatio, mediaRatio)) return;
      const { w, h } = refitBoxToRatio(node, mediaRatio);
      if (w === node.w && h === node.h) return;
      setNodes((prev) =>
        prev.map((n) =>
          n.id === id
            ? {
                ...n,
                x: n.x + (n.w - w) / 2,
                y: n.y + (n.h - h) / 2,
                w,
                h,
              }
            : n,
        ),
      );
      scheduleSave();
    },
    [scheduleSave],
  );

  const deleteSelected = useCallback(() => {
    const sel = new Set(selectionRef.current);
    if (!sel.size) return;
    commitNodes(nodesRef.current.filter((n) => !sel.has(n.id)));
    setEdges((prev) =>
      prev.filter((e) => !sel.has(e.fromId) && !sel.has(e.toId)),
    );
    setSelection([]);
    setSelectedEdgeId(null);
  }, [commitNodes]);

  const duplicateSelected = useCallback(() => {
    const sel = new Set(selectionRef.current);
    if (!sel.size) return;
    let z = nextZ();
    const clones: CanvasNode[] = [];
    const idMap = new Map<string, string>();
    for (const n of nodesRef.current) {
      if (!sel.has(n.id)) continue;
      const clone: CanvasNode = {
        ...n,
        id: uid(),
        x: n.x + 24,
        y: n.y + 24,
        z: z++,
        genStatus:
          n.type === "gen" && n.genStatus === "generating"
            ? "idle"
            : n.genStatus,
        jobId: null,
        genError: null,
      };
      idMap.set(n.id, clone.id);
      clones.push(clone);
    }
    if (!clones.length) return;
    commitNodes([...nodesRef.current, ...clones]);
    const clonedEdges: CanvasEdge[] = [];
    for (const e of edgesRef.current) {
      const from = idMap.get(e.fromId);
      const to = idMap.get(e.toId);
      if (from && to) clonedEdges.push({ id: uid(), fromId: from, toId: to });
    }
    if (clonedEdges.length) {
      setEdges((prev) => [...prev, ...clonedEdges]);
    }
    setSelection(clones.map((c) => c.id));
  }, [commitNodes, nextZ]);

  const addGenNode = useCallback(
    (kind: "image" | "video", providerId?: number | null) => {
      const c = centerWorld();
      const aspect: Aspect = "16:9";
      const { w, h } = sizeForAspect(aspect);
      const jitter = (nodesRef.current.length % 5) * 14;
      const node: CanvasNode = {
        id: uid(),
        type: "gen",
        x: c.x - w / 2 + jitter,
        y: c.y - h / 2 + jitter,
        w,
        h,
        rotation: 0,
        z: nextZ(),
        text: "",
        blobKey: null,
        color: null,
        genKind: kind,
        aspect,
        durationSec: 5,
        // New image nodes default to 高清 2K — the user asked for
        // high-resolution generation outright; the panel's 分辨率
        // chips can drop a node back to 标准 or push it to 超清 4K.
        // Videos default to 标准 (their "high" is the 1080p table).
        resolution: kind === "image" ? "high" : "standard",
        // Flow panel creates nodes pre-pointed at the Gemini config.
        providerId: providerId ?? null,
        genStatus: "idle",
        jobId: null,
        genError: null,
      };
      pushHistory();
      setNodes([...nodesRef.current, node]);
      setSelection([node.id]);
      setSelectedEdgeId(null);
      scheduleSave();
    },
    [centerWorld, nextZ, pushHistory, scheduleSave],
  );

  // 延长片段 / 文字改视频 (Video 2): spawn a new video gen node wired
  // from the source clip. The source travels as a reference VIDEO
  // (startGeneration streams it to the host; the server task passes
  // it as a video input), genMode tells the prompt composer which
  // continuation/edit instruction to attach. The original node and
  // its result are untouched.
  const deriveVideoNode = useCallback(
    (source: CanvasNode, mode: "extend" | "edit") => {
      const aspect = (source.aspect ?? "16:9") as Aspect;
      const { w, h } = sizeForAspect(aspect);
      const node: CanvasNode = {
        id: uid(),
        type: "gen",
        x: source.x + source.w + 64,
        y: source.y,
        w,
        h,
        rotation: 0,
        z: nextZ(),
        text:
          mode === "extend"
            ? "延长上一段视频：从上一段结尾无缝继续，接下来发生——（在这里写后续剧情/动作/台词）"
            : "按文字修改上一段视频：保留人物、场景和镜头，把——（在这里写要改什么，如：换成雨夜、台词改成…、结尾加一个回头）",
        blobKey: null,
        color: null,
        genKind: "video",
        aspect,
        durationSec:
          mode === "extend"
            ? 20
            : (VIDEO_DURATIONS as readonly number[]).includes(
                  source.durationSec ?? 10,
                )
              ? (source.durationSec ?? 10)
              : 10,
        resolution: "standard",
        providerId: null,
        audioOpts: source.audioOpts ?? ["dialogue", "ambient"],
        genMode: mode,
        genStatus: "idle",
        jobId: null,
        genError: null,
      };
      pushHistory();
      setNodes([...nodesRef.current, node]);
      setEdges([
        ...edgesRef.current,
        { id: uid(), fromId: source.id, toId: node.id },
      ]);
      setSelection([node.id]);
      setSelectedEdgeId(null);
      scheduleSave();
      setNotice(
        mode === "extend"
          ? "已建延长节点：原片作参考视频连入，写好后续剧情点生成"
          : "已建改视频节点：原片作参考视频连入，写好要改什么点生成",
      );
    },
    [nextZ, pushHistory, scheduleSave],
  );

  // ---- 3D 预演台 ------------------------------------------------------------
  // The stage is its own workspace, separate from the canvas:
  // entering a prompt opens the stage itself (no canvas node is
  // created, the canvas is never shown), the finished animation is
  // saved to the 素材库 （预演动画） by default, and importing it to
  // a canvas is an explicit choice afterwards (exportStage below,
  // or 导入画布 on a library entry). A stage NODE only exists after
  // such an import; opening one re-enters the same stage and edits
  // write back to both the node and the library entry.
  const openStageSession = useCallback(
    (session: Omit<StageSession, "key">) => {
      setHomeOpen(false);
      setLibraryOpen(false);
      setStageSession({ ...session, key: uid() });
    },
    [setStageSession],
  );

  // Save the open animation into the 素材库. Empty stages save
  // nothing (no junk entries); a real scene updates its existing
  // library entry in place instead of piling up copies.
  const saveStageToLibrary = useCallback(
    async (scene: StageScene, coverBlob: Blob | null) => {
      if (!scene.actors.length && !scene.props.length) return;
      const session = stageSessionRef.current;
      let coverDataBase64: string | undefined;
      let coverMimeType: "image/png" | "image/jpeg" | "image/webp" | undefined;
      if (coverBlob) {
        const file = new File([coverBlob], "stage-cover.png", {
          type: coverBlob.type || "image/png",
        });
        const encoded = await fileToBase64(file);
        coverDataBase64 = encoded.dataBase64;
        coverMimeType =
          encoded.mimeType === "image/jpeg" ||
          encoded.mimeType === "image/webp"
            ? encoded.mimeType
            : "image/png";
      }
      const name = (
        scene.prompt?.trim() ||
        scene.summary?.trim() ||
        "3D 预演动画"
      ).slice(0, 40);
      const saved = await api.saveStageProject({
        id: session?.projectId ?? null,
        name,
        prompt: scene.prompt ?? "",
        scene: JSON.stringify(scene),
        coverDataBase64,
        coverMimeType,
      });
      if (stageSessionRef.current) {
        stageSessionRef.current = {
          ...stageSessionRef.current,
          projectId: saved.id,
        };
      }
      clearStageRecovery();
      void queryClient.invalidateQueries({ queryKey: ["stage-projects"] });
    },
    [queryClient],
  );

  // Canvas toolbar / home entrances with no prompt: enter the stage
  // directly. From home it reopens the most recent library previs
  // (so the built animation is still there) and closing returns
  // home; from the canvas toolbar it starts a fresh stage and
  // closing returns to the canvas. Neither creates a canvas node.
  const openStageFromHome = useCallback(async () => {
    // The list query is gated off at boot; fetch the latest project
    // (and its scene) on demand instead of holding every scene in
    // memory from page load.
    try {
      const { projects } = await api.listStageProjects({ limit: 1 });
      const latest = projects[0];
      if (latest) {
        const full = await api.getStageProject({ id: latest.id });
        openStageSession({
          projectId: full.id,
          nodeId: null,
          scene: parseStageScene(full.scene),
          returnTo: "home",
        });
        return;
      }
    } catch {
      // Fall through to a fresh stage; the library entry is still
      // reachable from home if the fetch was transient.
    }
    openStageSession({
      projectId: null,
      nodeId: null,
      scene: emptyStageScene(),
      returnTo: "home",
    });
  }, [openStageSession]);

  const openFreshStageFromCanvas = useCallback(() => {
    openStageSession({
      projectId: null,
      nodeId: null,
      scene: emptyStageScene(),
      returnTo: "canvas",
    });
  }, [openStageSession]);

  // Reopen a library previs inside the stage (home 素材库 wall /
  // library panel 预演动画 tab) — replay and keep editing there;
  // it does not land on the canvas unless imported.
  const openStageProject = useCallback(
    async (project: StageProject, returnTo: "home" | "canvas") => {
      try {
        const full = await api.getStageProject({ id: project.id });
        openStageSession({
          projectId: full.id,
          nodeId: null,
          scene: parseStageScene(full.scene),
          returnTo,
        });
      } catch (err) {
        setNotice(
          err instanceof Error ? err.message : "打开预演动画失败，再试一次",
        );
      }
    },
    [openStageSession],
  );

  // Open a stage node already imported onto this canvas.
  const openStageNode = useCallback(
    (nodeId: string) => {
      const node = nodesRef.current.find(
        (n) => n.id === nodeId && n.type === "stage",
      );
      if (!node) return;
      openStageSession({
        projectId: null,
        nodeId: node.id,
        scene: parseStageScene(node.stageData),
        returnTo: "canvas",
      });
    },
    [openStageSession],
  );

  // Import a library previs to the canvas as a stage node — the
  // explicit choice, from the library entry. The library copy
  // stays; the node carries the same scene + cover as its face.
  const importStageProjectToCanvas = useCallback(
    async (project: StageProject) => {
      let full: Awaited<ReturnType<typeof api.getStageProject>>;
      try {
        full = await api.getStageProject({ id: project.id });
      } catch (err) {
        setNotice(
          err instanceof Error ? err.message : "导入预演动画失败，再试一次",
        );
        return;
      }
      const scene = parseStageScene(full.scene);
      const aspect = (
        ASPECTS.includes(scene.aspect as Aspect) ? scene.aspect : "16:9"
      ) as Aspect;
      const base = sizeForAspect(aspect);
      const long = typicalLongEdge(nodesRef.current);
      const scale = long / Math.max(base.w, base.h);
      const w = Math.round(base.w * scale);
      const h = Math.round(base.h * scale);
      const c = centerWorld();
      const node: CanvasNode = {
        id: uid(),
        type: "stage",
        x: c.x - w / 2,
        y: c.y - h / 2,
        w,
        h,
        rotation: 0,
        z: nextZ(),
        text: null,
        blobKey: project.coverBlobKey,
        color: null,
        stageData: full.scene,
      };
      if (project.coverBlobKey && project.coverUrl) {
        setImageUrls((prev) => ({
          ...prev,
          [project.coverBlobKey as string]: project.coverUrl as string,
        }));
      }
      pushHistory();
      setNodes([...nodesRef.current, node]);
      setSelection([node.id]);
      setSelectedEdgeId(null);
      setLibraryOpen(false);
      setHomeOpen(false);
      scheduleSave();
      setNotice("预演台已导入画布，素材库里也保留了一份");
    },
    [centerWorld, nextZ, pushHistory, scheduleSave],
  );

  const deleteStageProject = useCallback(
    async (project: StageProject) => {
      try {
        await api.deleteStageProject({ id: project.id });
        void queryClient.invalidateQueries({ queryKey: ["stage-projects"] });
        setNotice(`已从素材库删除预演动画「${project.name}」`);
      } catch (err) {
        setNotice(
          err instanceof Error ? err.message : "删除预演动画失败，再试一次",
        );
      }
    },
    [queryClient],
  );

  const closeStage = useCallback(
    (scene: StageScene) => {
      const session = stageSessionRef.current;
      // Intentional close: never auto-reopen this build on reload.
      dismissStageRecovery(
        session?.resume?.jobId ?? readStageRecovery()?.jobId ?? null,
      );
      clearStageRecovery();
      setStageSession(null);
      if (!session) return;
      // Default: the animation stays in the 素材库, not the canvas.
      const hasScene = scene.actors.length > 0 || scene.props.length > 0;
      if (hasScene) {
        // saveStageToLibrary reads the session ref for the project
        // id; restore it for this final save, then clear.
        stageSessionRef.current = session;
        void saveStageToLibrary(scene, null)
          .then(() => {
            if (stageSessionRef.current === session) {
              stageSessionRef.current = null;
            }
            setNotice("预演动画已存入素材库，未导入画布");
          })
          .catch(() => {
            if (stageSessionRef.current === session) {
              stageSessionRef.current = null;
            }
            setNotice("预演动画存入素材库失败，再打开预演台点保存重试");
          });
      }
      if (session.nodeId) {
        const id = session.nodeId;
        setNodes((prev) =>
          prev.map((n) =>
            n.id === id ? { ...n, stageData: JSON.stringify(scene) } : n,
          ),
        );
        scheduleSave();
      }
      if (session.returnTo === "home") {
        setHomeWallTab("assets");
        setHomeOpen(true);
      }
    },
    [saveStageToLibrary, scheduleSave, setStageSession],
  );

  // Crash/reload recovery, once on open: if the last build never
  // reached the 素材库 (page died near the end of building — the
  // reported 闪退）, reopen the stage with everything already built
  // and resume/save it instead of losing it. Local marker first
  // (written per batch), then the server's latest planning job
  // (covers a cleared marker / another device). A build the user
  // closed or saved on purpose is dismissed and never resurrects.
  const stageRecoveryCheckedRef = useRef(false);
  useEffect(() => {
    if (stageRecoveryCheckedRef.current) return;
    stageRecoveryCheckedRef.current = true;
    const WEEK = 7 * 24 * 60 * 60 * 1000;
    const reopen = (recovery: StageRecovery) => {
      if (stageSessionRef.current) return;
      openStageSession({
        projectId: null,
        nodeId: null,
        scene: parseStageScene(recovery.scene),
        description: recovery.description,
        providerId: recovery.providerId,
        resume: recovery,
        returnTo: "home",
      });
      setNotice(
        recovery.status === "done"
          ? "已恢复上次搭建完成的动画，正在播放并存入素材库"
          : `已恢复上次搭建进度（${recovery.stage}/4 步），接着搭`,
      );
    };
    const marker = readStageRecovery();
    if (
      marker &&
      Date.now() - marker.updatedAt < WEEK &&
      !isStageRecoveryDismissed(marker.jobId)
    ) {
      reopen(marker);
      return;
    }
    if (marker) clearStageRecovery();
    void (async () => {
      try {
        const { job, savedProjectId } = await api.getLatestStagePlanJob({});
        if (!job || stageSessionRef.current) return;
        if (Date.now() - job.updatedAt > WEEK) return;
        if (isStageRecoveryDismissed(job.jobId)) return;
        // Finished + already in the library = nothing to recover.
        if (job.status === "done" && savedProjectId != null) return;
        reopen({
          jobId: job.jobId,
          description: job.description,
          providerId: job.providerId,
          stage: job.stage,
          status: job.status,
          scene: job.scene,
          updatedAt: job.updatedAt,
        });
      } catch {
        // Recovery is best-effort; the stage still opens normally.
      }
    })();
    // Mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Import from the previs stage to the canvas （导入到画布） — the
  // OPTIONAL step, only when the user picks it; by default the
  // animation just stays in the 素材库. Kinds: stage (the previs
  // itself as a stage node), video (recorded camera view), image
  // (camera frame), shots (one frame per storyboard shot), gen
  // (previs video + optional character reference + original prompt
  // auto-built into a wired gen-video node). Importing also keeps
  // the library entry, closes the stage, lands on the canvas with
  // the new node(s) selected and centered.
  const exportStage = useCallback(
    async (
      kind: StageExportKind,
      scene: StageScene,
      blobs: Blob[],
      character?: { blobKey: string; url: string; name: string } | null,
    ) => {
      const session = stageSessionRef.current;
      const stageNode = session?.nodeId
        ? nodesRef.current.find((n) => n.id === session.nodeId)
        : undefined;
      if (!blobs.length) return;
      try {
        const aspect = (
          ASPECTS.includes(scene.aspect as Aspect) ? scene.aspect : "16:9"
        ) as Aspect;
        const base = sizeForAspect(aspect);
        const long = typicalLongEdge(nodesRef.current);
        const scale = long / Math.max(base.w, base.h);
        const mediaW = Math.round(base.w * scale);
        const mediaH = Math.round(base.h * scale);
        // Import landing spot: beside the stage node when the
        // session came from one, else the canvas center.
        const center = centerWorld();
        const anchorX = stageNode
          ? stageNode.x + stageNode.w + 48
          : center.x - mediaW / 2;
        const anchorY = stageNode ? stageNode.y : center.y - mediaH / 2;
        let z = nextZ();
        const created: CanvasNode[] = [];
        const newEdges: { id: string; fromId: string; toId: string }[] = [];
        let faceBlobKey: string | null = null;
        let notice = "";
        let selectId = "";

        const upload = async (blob: Blob, name: string) => {
          const isVideo = blob.type.startsWith("video");
          // Previs video lands as MP4: recorded MP4 chunk-uploads
          // as-is, WebM fallback transcodes on the server (mp4.ts).
          const res = isVideo
            ? await uploadVideoAsMp4(blob, (label) => setNotice(label))
            : await (async () => {
                const file = new File([blob], name, {
                  type: blob.type || "image/png",
                });
                const { dataBase64, mimeType } = await fileToBase64(file);
                return api.uploadImage({ dataBase64, mimeType });
              })();
          setImageUrls((prev) => ({ ...prev, [res.blobKey]: res.url }));
          return res;
        };
        const mediaNode = (
          type: "image" | "video",
          blobKey: string,
          x: number,
          y: number,
          text: string | null = null,
        ): CanvasNode => ({
          id: uid(),
          type,
          x,
          y,
          w: mediaW,
          h: mediaH,
          rotation: 0,
          z: z++,
          text,
          blobKey,
          color: null,
        });

        if (kind === "shots") {
          const shots = scene.shots ?? [];
          for (let i = 0; i < blobs.length; i++) {
            const blob = blobs[i];
            if (!blob) continue;
            const res = await upload(blob, `previs-shot-${i + 1}.png`);
            if (i === 0) faceBlobKey = res.blobKey;
            const shot = shots[i];
            created.push(
              mediaNode(
                "image",
                res.blobKey,
                anchorX + i * (mediaW + 32),
                anchorY,
                shot ? `镜${i + 1}「${shot.title}」` : `分镜 ${i + 1}`,
              ),
            );
          }
          selectId = created[0]?.id ?? "";
          notice = `已导入 ${created.length} 张分镜图到画布，可连到生成节点作构图参考`;
        } else if (kind === "gen") {
          const blob = blobs[0];
          if (!blob) return;
          const res = await upload(blob, "previs.mp4");
          const previsNode = mediaNode(
            "video",
            res.blobKey,
            anchorX,
            anchorY,
            "3D 预演视频（运镜与构图参考，非风格参考）",
          );
          created.push(previsNode);
          // Keyframe stills （镜N首帧/尾帧） captured by the stage:
          // references reach the generator as images, so these are
          // the visual anchor. Edge order below defines the
          // 参考图 numbering the prompt describes: keyframes first,
          // then character, previs video last.
          const frameTimes = stageKeyframeTimes(scene);
          const keyframeBlobs = blobs.slice(1, 1 + frameTimes.length);
          const keyframeLabels: string[] = [];
          const keyframeNodes: CanvasNode[] = [];
          const kfW = Math.round(mediaW * 0.62);
          const kfH = Math.round(mediaH * 0.62);
          for (let i = 0; i < keyframeBlobs.length; i++) {
            const kfBlob = keyframeBlobs[i];
            const frame = frameTimes[i];
            if (!kfBlob || !frame) continue;
            const kfRes = await upload(kfBlob, `previs-keyframe-${i + 1}.jpg`);
            keyframeLabels.push(frame.label);
            keyframeNodes.push({
              ...mediaNode(
                "image",
                kfRes.blobKey,
                anchorX + i * (kfW + 24),
                anchorY + mediaH + 40,
                `预演关键帧 · ${frame.label}（构图参考）`,
              ),
              w: kfW,
              h: kfH,
            });
          }
          created.push(...keyframeNodes);
          let characterNode: CanvasNode | null = null;
          if (character) {
            setImageUrls((prev) => ({
              ...prev,
              [character.blobKey]: character.url,
            }));
            characterNode = mediaNode(
              "image",
              character.blobKey,
              anchorX,
              anchorY + mediaH + 40 + (keyframeNodes.length ? kfH + 40 : 0),
              `角色参考：${character.name}`,
            );
            created.push(characterNode);
          }
          const promptParts = [
            scene.prompt
              ? `画面内容：${scene.prompt}`
              : "画面内容：（在这里写主体是谁、在什么场景、什么风格）",
            describeStageTimeline(scene, keyframeLabels),
            character
              ? `人物外观以参考图 ${keyframeLabels.length + 1}（角色参考图）为准，保持一致；关键帧只管构图与走位，不管人物长相。`
              : "",
          ].filter(Boolean);
          const genNode: CanvasNode = {
            id: uid(),
            type: "gen",
            x: previsNode.x + mediaW + 64,
            y: anchorY,
            w: mediaW,
            h: mediaH,
            rotation: 0,
            z: z++,
            text: promptParts.join("\n"),
            blobKey: null,
            color: null,
            genKind: "video",
            aspect,
            durationSec: (VIDEO_DURATIONS as readonly number[]).includes(scene.duration) ? scene.duration : 5,
            resolution: "standard",
            genStatus: "idle",
            jobId: null,
            genError: null,
            providerId: null,
          };
          created.push(genNode);
          // Edge order = reference numbering in the prompt:
          // keyframes, character, previs video last.
          for (const kfNode of keyframeNodes) {
            newEdges.push({ id: uid(), fromId: kfNode.id, toId: genNode.id });
          }
          if (characterNode) {
            newEdges.push({
              id: uid(),
              fromId: characterNode.id,
              toId: genNode.id,
            });
          }
          newEdges.push({ id: uid(), fromId: previsNode.id, toId: genNode.id });
          selectId = genNode.id;
          notice = `已建好生视频节点：${keyframeNodes.length} 张分镜关键帧 + 预演视频（运镜与构图参考）${character ? " + 角色参考图" : ""}已连线，时间轴指令已写入提示词，点生成即可。视频模型对参考的遵循是概率性的，不能保证逐帧一致。`;
        } else if (kind === "stage") {
          const blob = blobs[0];
          if (!blob) return;
          const res = await upload(blob, "previs-cover.png");
          faceBlobKey = res.blobKey;
          const node: CanvasNode = {
            id: uid(),
            type: "stage",
            x: anchorX,
            y: anchorY,
            w: mediaW,
            h: mediaH,
            rotation: 0,
            z: z++,
            text: null,
            blobKey: res.blobKey,
            color: null,
            stageData: JSON.stringify(scene),
          };
          created.push(node);
          selectId = node.id;
          notice = "预演台已导入画布，素材库里也保留了一份";
        } else {
          const blob = blobs[0];
          if (!blob) return;
          const isVideo = kind === "video";
          const res = await upload(
            blob,
            isVideo ? "previs.mp4" : "previs.png",
          );
          if (!isVideo) faceBlobKey = res.blobKey;
          const node = mediaNode(
            isVideo ? "video" : "image",
            res.blobKey,
            anchorX,
            anchorY,
            isVideo ? "3D 预演视频" : kind === "depth" ? "3D 预演深度参考帧" : "3D 预演机位图",
          );
          created.push(node);
          selectId = node.id;
          notice = isVideo
            ? "预演视频已导入画布，可连到生视频节点作运镜参考"
            : kind === "depth"
              ? "深度参考帧已导入画布，可连到支持深度/运动参考的生成节点"
              : "机位截图已导入画布，可连到生成节点作构图参考";
        }

        // The library entry stays regardless of the import.
        try {
          await saveStageToLibrary(
            scene,
            kind === "video" || kind === "gen" ? null : (blobs[0] ?? null),
          );
        } catch {
          // Import still proceeds; the stage autosave already ran
          // when planning finished in the common path.
        }
        pushHistory();
        setNodes([
          ...nodesRef.current.map((n) =>
            stageNode && n.id === stageNode.id
              ? {
                  ...n,
                  stageData: JSON.stringify(scene),
                  blobKey: faceBlobKey ?? n.blobKey,
                }
              : n,
          ),
          ...created,
        ]);
        if (newEdges.length) {
          setEdges([...edgesRef.current, ...newEdges]);
        }
        setSelection(selectId ? [selectId] : []);
        setSelectedEdgeId(null);
        // Back to the canvas, centered on what was just created.
        setHomeOpen(false);
        setStageSession(null);
        if (created.length) {
          const minX = Math.min(...created.map((n) => n.x));
          const minY = Math.min(...created.map((n) => n.y));
          const maxX = Math.max(...created.map((n) => n.x + n.w));
          const maxY = Math.max(...created.map((n) => n.y + n.h));
          const size = sizeRef.current;
          if (size.w && size.h) {
            const zoom = clamp(
              Math.min(
                size.w / (maxX - minX + 160),
                size.h / (maxY - minY + 160),
              ),
              MIN_ZOOM,
              1.2,
            );
            setViewportBoth({
              x: size.w / 2 - ((minX + maxX) / 2) * zoom,
              y: size.h / 2 - ((minY + maxY) / 2) * zoom,
              zoom,
            });
          }
        }
        scheduleSave();
        setNotice(notice);
      } catch (err) {
        setNotice(
          err instanceof Error ? err.message : "导入画布失败，再试一次",
        );
      }
    },
    [centerWorld, nextZ, pushHistory, saveStageToLibrary, scheduleSave, setStageSession, setViewportBoth],
  );

  // ---- home screen submits --------------------------------------------------
  // 3D 预演台 tab: the prompt goes straight INTO the stage — it
  // opens the 预演台 itself and plans there. No canvas node is
  // created and the canvas is never shown; the finished animation
  // lands in the 素材库 by default, and closing returns home.
  const homeStageSubmit = useCallback(
    (submit: HomeSubmit) => {
      const scene = emptyStageScene();
      scene.aspect = ASPECTS.includes(submit.aspect as Aspect)
        ? submit.aspect
        : "16:9";
      scene.duration = (VIDEO_DURATIONS as readonly number[]).includes(submit.duration) ? submit.duration : 5;
      openStageSession({
        projectId: null,
        nodeId: null,
        scene,
        description: submit.description,
        providerId: submit.providerId,
        returnTo: "home",
      });
    },
    [openStageSession],
  );

  // 自由创作 tab: lay out a keyframe-image → video node chain with the
  // description as both prompts, ready to generate / rework per node.
  const homeFreeSubmit = useCallback(
    (submit: HomeSubmit) => {
      const c = centerWorld();
      const aspect = (
        ASPECTS.includes(submit.aspect as Aspect) ? submit.aspect : "16:9"
      ) as Aspect;
      const { w, h } = sizeForAspect(aspect);
      let z = nextZ();
      const imageNode: CanvasNode = {
        id: uid(),
        type: "gen",
        x: c.x - w - 40,
        y: c.y - h / 2,
        w,
        h,
        rotation: 0,
        z: z++,
        text: `关键帧画面：${submit.description}`,
        blobKey: null,
        color: null,
        genKind: "image",
        aspect,
        durationSec: 5,
        resolution: "high",
        genStatus: "idle",
        jobId: null,
        genError: null,
        providerId: null,
      };
      const videoNode: CanvasNode = {
        ...imageNode,
        id: uid(),
        x: c.x + 40,
        z: z++,
        text: submit.description,
        genKind: "video",
        durationSec: (VIDEO_DURATIONS as readonly number[]).includes(submit.duration) ? submit.duration : 5,
        resolution: "standard",
      };
      pushHistory();
      setNodes([...nodesRef.current, imageNode, videoNode]);
      setEdges([
        ...edgesRef.current,
        { id: uid(), fromId: imageNode.id, toId: videoNode.id },
      ]);
      setSelection([videoNode.id]);
      setSelectedEdgeId(null);
      scheduleSave();
      setHomeOpen(false);
      setNotice("已摆好关键帧 → 视频节点链，先生成关键帧，再生成视频");
    },
    [centerWorld, nextZ, pushHistory, scheduleSave],
  );

  // 剧情短剧 card: opens the drama studio （梗概/剧本 -> 大纲/分镜 ->
  // 对话框一条龙生成人物四视图套图/场景图/逐镜视频 -> 拼接成片）; the
  // typed text seeds it.
  const homeDramaSubmit = useCallback((description: string) => {
    setDramaSeed(description);
    setDramaView("resume");
    setDramaOpen(true);
  }, []);

  // 画布 Agent: lay its planned node graph out in columns by depth.
  const applyAgentPlan = useCallback(
    (plan: AgentPlan) => {
      const c = centerWorld();
      let z = nextZ();
      const depth = new Map<string, number>();
      const depthOf = (key: string, seen: Set<string>): number => {
        if (depth.has(key)) return depth.get(key) ?? 0;
        if (seen.has(key)) return 0;
        seen.add(key);
        const ins = plan.edges.filter((e) => e.to === key);
        const d = ins.length
          ? Math.max(...ins.map((e) => depthOf(e.from, seen))) + 1
          : 0;
        depth.set(key, d);
        return d;
      };
      const rows = new Map<number, number>();
      const idByKey = new Map<string, string>();
      const created: CanvasNode[] = plan.nodes.map((n) => {
        const d = depthOf(n.key, new Set());
        const row = rows.get(d) ?? 0;
        rows.set(d, row + 1);
        const aspect = (
          ASPECTS.includes(n.aspect as Aspect) ? n.aspect : "16:9"
        ) as Aspect;
        const { w, h } =
          n.kind === "text" ? { w: 320, h: 200 } : sizeForAspect(aspect);
        const node: CanvasNode =
          n.kind === "text"
            ? {
                id: uid(),
                type: "text",
                x: c.x + d * (w + 80) - 340,
                y: c.y + row * (h + 46) - 200,
                w,
                h,
                rotation: 0,
                z: z++,
                text: `${n.label}\n${n.prompt}`.slice(0, 6000),
                blobKey: null,
                color: null,
              }
            : {
                id: uid(),
                type: "gen",
                x: c.x + d * (w + 80) - 340,
                y: c.y + row * (h + 46) - 200,
                w,
                h,
                rotation: 0,
                z: z++,
                text: n.prompt.slice(0, 6000),
                blobKey: null,
                color: null,
                genKind: n.kind,
                aspect,
                durationSec: 5,
                resolution: n.kind === "image" ? "high" : "standard",
                genStatus: "idle",
                jobId: null,
                genError: null,
                providerId: null,
              };
        idByKey.set(n.key, node.id);
        return node;
      });
      const newEdges: CanvasEdge[] = plan.edges
        .map((e) => {
          const fromId = idByKey.get(e.from);
          const toId = idByKey.get(e.to);
          return fromId && toId ? { id: uid(), fromId, toId } : null;
        })
        .filter((e): e is CanvasEdge => !!e);
      pushHistory();
      setNodes([...nodesRef.current, ...created]);
      setEdges([...edgesRef.current, ...newEdges]);
      setSelection(created.length ? [created[created.length - 1]?.id ?? ""] : []);
      setSelectedEdgeId(null);
      scheduleSave();
      setNotice(`Agent 已摆好 ${created.length} 个节点：${plan.reply}`);
    },
    [centerWorld, nextZ, pushHistory, scheduleSave],
  );

  const addTextNode = useCallback(() => {
    const c = centerWorld();
    const node: CanvasNode = {
      id: uid(),
      type: "text",
      x: c.x - 160,
      y: c.y - 100,
      w: 320,
      h: 200,
      rotation: 0,
      z: nextZ(),
      text: "",
      blobKey: null,
      color: null,
    };
    pushHistory();
    setNodes([...nodesRef.current, node]);
    setSelection([node.id]);
    setSelectedEdgeId(null);
    scheduleSave();
  }, [centerWorld, nextZ, pushHistory, scheduleSave]);

  const addEdge = useCallback(
    (fromId: string, toId: string) => {
      if (fromId === toId) return;
      if (
        edgesRef.current.some((e) => e.fromId === fromId && e.toId === toId)
      ) {
        return;
      }
      pushHistory();
      setEdges([...edgesRef.current, { id: uid(), fromId, toId }]);
      scheduleSave();
    },
    [pushHistory, scheduleSave],
  );

  const deleteEdge = useCallback(
    (edgeId: string) => {
      if (!edgesRef.current.some((e) => e.id === edgeId)) return;
      pushHistory();
      setEdges(edgesRef.current.filter((e) => e.id !== edgeId));
      setSelectedEdgeId((cur) => (cur === edgeId ? null : cur));
      scheduleSave();
    },
    [pushHistory, scheduleSave],
  );

  const patchGenNode = useCallback(
    (id: string, patch: Partial<CanvasNode>, commit = true) => {
      if (commit) pushHistory();
      setNodes((prev) =>
        prev.map((n) => (n.id === id ? { ...n, ...patch } : n)),
      );
      scheduleSave();
    },
    [pushHistory, scheduleSave],
  );

  const reorderSelected = useCallback(
    (dir: "front" | "back") => {
      const sel = new Set(selectionRef.current);
      if (!sel.size) return;
      const sorted = [...nodesRef.current].sort((a, b) => a.z - b.z);
      const picked = sorted.filter((n) => sel.has(n.id));
      const rest = sorted.filter((n) => !sel.has(n.id));
      const ordered = dir === "front" ? [...rest, ...picked] : [...picked, ...rest];
      const zMap = new Map(ordered.map((n, i) => [n.id, i + 1]));
      commitNodes(
        nodesRef.current.map((n) => ({ ...n, z: zMap.get(n.id) ?? n.z })),
      );
    },
    [commitNodes],
  );

  // ---- generation -------------------------------------------------------------
  const applyJob = useCallback(
    (job: GenJob) => {
      setJobs((prev) => [...prev.filter((j) => j.id !== job.id), job]);
      if (job.status === "done") {
        // A finished result belongs in the warehouse too.
        void queryClient.invalidateQueries({ queryKey: ["warehouse"] });
      }
      if (job.resultBlobKey && job.resultUrl) {
        const key = job.resultBlobKey;
        const url = job.resultUrl;
        setImageUrls((prev) => ({ ...prev, [key]: url }));
      }
      setNodes((prev) =>
        prev.map((n) => {
          if (n.id !== job.nodeId) return n;
          // Ignore results for jobs this node no longer tracks (e.g. the
          // user cancelled and started over, or duplicated the node).
          if (n.jobId && n.jobId !== job.id) return n;
          if (!n.jobId && n.genStatus !== "generating") return n;
          if (job.status === "done") {
            return {
              ...n,
              blobKey: job.resultBlobKey ?? n.blobKey,
              genStatus: "done" as const,
              genError: null,
              jobId: job.id,
            };
          }
          if (job.status === "failed") {
            return {
              ...n,
              genStatus: "failed" as const,
              genError: job.error ?? "生成失败，请重试",
              jobId: job.id,
            };
          }
          if (job.status === "cancelled") {
            return { ...n, genStatus: "idle" as const, jobId: null, genError: null };
          }
          return {
            ...n,
            genStatus: "generating" as const,
            jobId: job.id,
            genError: null,
          };
        }),
      );
      scheduleSave();
    },
    [scheduleSave, queryClient],
  );

  const startGeneration = useCallback(
    async (node: CanvasNode) => {
      const boardId = boardIdRef.current;
      if (boardId == null) return;
      const prompt = (node.text ?? "").trim();
      if (!prompt) {
        setNotice("先写提示词再生成");
        return;
      }
      // One generation per node at a time. A second click while this
      // call is still preparing (or while the node's job is pending on
      // the server) must not start a parallel generation: the server
      // now supersedes the old job, but preventing the duplicate here
      // is what stops the wasted parallel tasks — and the confusing
      // out-of-order failures they caused — in the first place.
      const fresh = nodesRef.current.find((n) => n.id === node.id) ?? node;
      const alreadyRunning =
        genInFlightRef.current.has(node.id) ||
        (fresh.genStatus === "generating" &&
          jobsRef.current.some(
            (j) =>
              j.nodeId === node.id &&
              (j.status === "queued" || j.status === "generating"),
          ));
      if (alreadyRunning) {
        setNotice("这个节点正在生成中，等它完成再点生成");
        return;
      }
      genInFlightRef.current.add(node.id);
      // Enter "generating" IMMEDIATELY, before the reference fetch
      // below (which can take seconds for large images): the node and
      // the panel flip to their generating state on the first click,
      // so there is no window where a second click looks harmless.
      // Dropping the previous jobId matters just as much: keeping it
      // wedged retries, because applyJob's stale-result guard then
      // refused the NEW job's results (the node still pointed at the
      // old, already-finished job), leaving the node in "generating"
      // forever. With jobId cleared, the guard adopts the new job as
      // soon as its first result arrives.
      setNodes((prev) =>
        prev.map((n) =>
          n.id === node.id
            ? {
                ...n,
                genStatus: "generating" as const,
                genError: null,
                jobId: null,
              }
            : n,
        ),
      );
      const kind = node.genKind ?? "image";
      const aspect = (node.aspect ?? "16:9") as Aspect;
      const durationSec = kind === "video" ? (node.durationSec ?? 5) : null;
      const resolution = nodeResolution(node, kind);

      const refNodes = edgesRef.current
        .filter((e) => e.toId === node.id)
        .map((e) => nodesRef.current.find((n) => n.id === e.fromId))
        .filter((n): n is CanvasNode => !!n);
      // Wired-in text nodes contribute their text as prompt reference
      // （大纲/台词/说明连到生成节点即生效）.
      const refTexts: string[] = refNodes
        .filter((rn) => rn.type === "text" && (rn.text ?? "").trim())
        .map((rn) => (rn.text ?? "").trim().slice(0, 4000));
      // Collect every wired-in image as a reference (up to the cap).
      // A wired image that cannot be delivered must stop the generation
      // with a visible reason — proceeding without it silently produces
      // a result that ignores the user's reference, which reads exactly
      // like "the reference didn't work".
      // Reference split (Video 2 / Image 2): wired images/stage
      // screenshots/gen-images are reference pictures (≤20); wired
      // videos are reference VIDEOS (≤5, streamed to the host and
      // passed as video inputs — 延长/文字改视频/预演录像都走这条);
      // wired audio nodes are reference audio (≤5). For IMAGE
      // generation a wired video still contributes an extracted
      // frame, as before. External platforms cap images at 6 and
      // take no video/audio refs — the server refuses loudly.
      const isVideoRef = (rn: CanvasNode) =>
        !!rn.blobKey &&
        (rn.type === "video" ||
          (rn.type === "gen" && (rn.genKind ?? "image") === "video"));
      const videoRefNodes =
        kind === "video" ? refNodes.filter(isVideoRef) : [];
      const audioRefNodes =
        kind === "video"
          ? refNodes.filter((rn) => rn.type === "audio" && !!rn.blobKey)
          : [];
      const imageRefNodes = refNodes.filter(
        (rn) =>
          !!rn.blobKey &&
          !videoRefNodes.includes(rn) &&
          !audioRefNodes.includes(rn) &&
          (rn.type === "image" ||
            rn.type === "stage" ||
            rn.type === "video" ||
            rn.type === "gen"),
      );
      const refImageCap =
        fresh.providerId != null ? MAX_EXTERNAL_REF_IMAGES : MAX_REF_IMAGES;
      if (imageRefNodes.length > refImageCap) {
        setNotice(
          `参考图最多用 ${refImageCap} 张，已按连线顺序取前 ${refImageCap} 张`,
        );
      }
      if (videoRefNodes.length > MAX_REF_VIDEOS) {
        setNotice(
          `参考视频最多用 ${MAX_REF_VIDEOS} 段，已按连线顺序取前 ${MAX_REF_VIDEOS} 段`,
        );
      }
      if (audioRefNodes.length > MAX_REF_AUDIOS) {
        setNotice(
          `参考音频最多用 ${MAX_REF_AUDIOS} 段，已按连线顺序取前 ${MAX_REF_AUDIOS} 段`,
        );
      }
      const refImages: { dataBase64: string; mimeType: string }[] = [];
      let refFailed = 0;
      for (const rn of imageRefNodes.slice(0, refImageCap)) {
        const url = rn.blobKey
          ? imageUrlsRef.current[rn.blobKey]
          : undefined;
        if (!url) {
          refFailed++;
          continue;
        }
        try {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error("读取参考图失败");
          const blob = await resp.blob();
          const encoded = blob.type.startsWith("video")
            ? await encodeVideoFrame(blob)
            : await encodeRefImage(blob);
          if (encoded) refImages.push(encoded);
          else refFailed++;
        } catch {
          refFailed++;
        }
      }
      if (refFailed > 0) {
        const message = `有 ${refFailed} 张连线参考图没能读取，已停止生成。检查参考图节点后点「重新生成」再试。`;
        setNodes((prev) =>
          prev.map((n) =>
            n.id === node.id
              ? {
                  ...n,
                  genStatus: "failed" as const,
                  genError: message,
                  jobId: null,
                }
              : n,
          ),
        );
        scheduleSave();
        setNotice(message);
        genInFlightRef.current.delete(node.id);
        return;
      }

      // Stream reference videos/audio to the host in slices (never
      // decoded or held whole on the phone — same crash-avoidance
      // path drama production uses). A failed stream stops the
      // generation loudly, like a failed reference image.
      const refVideos: { uploadId: string; ext: "webm" | "mp4" | "mov" }[] =
        [];
      const refAudios: { uploadId: string; ext: "mp3" | "wav" | "m4a" }[] =
        [];
      try {
        for (const rn of videoRefNodes.slice(0, MAX_REF_VIDEOS)) {
          const url = rn.blobKey
            ? imageUrlsRef.current[rn.blobKey]
            : undefined;
          if (!url) throw new Error("有一段连线参考视频没能读取");
          const staged = await streamUploadToHost(url, rn.blobKey, "mp4");
          if (
            staged.ext !== "mp4" &&
            staged.ext !== "webm" &&
            staged.ext !== "mov"
          ) {
            throw new Error("连线参考不是视频文件");
          }
          refVideos.push({ uploadId: staged.uploadId, ext: staged.ext });
        }
        for (const rn of audioRefNodes.slice(0, MAX_REF_AUDIOS)) {
          const url = rn.blobKey
            ? imageUrlsRef.current[rn.blobKey]
            : undefined;
          if (!url) throw new Error("有一段连线参考音频没能读取");
          const staged = await streamUploadToHost(url, rn.blobKey, "mp3");
          if (
            staged.ext !== "mp3" &&
            staged.ext !== "wav" &&
            staged.ext !== "m4a"
          ) {
            throw new Error("连线参考不是音频文件（只支持 MP3/WAV/M4A）");
          }
          refAudios.push({ uploadId: staged.uploadId, ext: staged.ext });
        }
      } catch (err) {
        const message =
          err instanceof Error
            ? `${err.message}，已停止生成。检查连线节点后点「重新生成」再试。`
            : "参考视频/音频没能传给生成任务，已停止生成。";
        setNodes((prev) =>
          prev.map((n) =>
            n.id === node.id
              ? {
                  ...n,
                  genStatus: "failed" as const,
                  genError: message,
                  jobId: null,
                }
              : n,
          ),
        );
        scheduleSave();
        setNotice(message);
        genInFlightRef.current.delete(node.id);
        return;
      }

      try {
        const job = await api.requestGeneration({
          boardId,
          nodeId: node.id,
          kind,
          prompt,
          aspect,
          resolution,
          durationSec,
          refTexts,
          refImages,
          audioOpts:
            kind === "video"
              ? (fresh.audioOpts ?? ["dialogue", "ambient"])
              : null,
          genMode: fresh.genMode ?? "normal",
          refVideos,
          refAudios,
          // null = Muse built-in (the default); a saved external
          // platform config id routes the job to that platform.
          providerId: fresh.providerId ?? null,
        });
        applyJob(job);
        if (job.status === "failed") {
          setNotice(job.error ?? "生成失败");
        }
      } catch (err) {
        setNodes((prev) =>
          prev.map((n) =>
            n.id === node.id
              ? {
                  ...n,
                  genStatus: "failed" as const,
                  genError:
                    err instanceof Error ? err.message : "生成请求失败",
                }
              : n,
          ),
        );
        scheduleSave();
      }
      genInFlightRef.current.delete(node.id);
    },
    [applyJob, scheduleSave],
  );

  const cancelGen = useCallback(
    async (node: CanvasNode) => {
      const boardId = boardIdRef.current;
      if (boardId == null || !node.jobId) return;
      const jobId = node.jobId;
      try {
        await api.cancelGeneration({ boardId, nodeId: node.id, jobId });
      } catch {
        // Local reset below still applies; the server job stays queued but
        // its callback will be rejected as cancelled/ended only if it was
        // actually cancelled — otherwise the poll merge ignores stale jobs
        // because the node no longer references them.
      }
      setJobs((prev) =>
        prev.map((j) => (j.id === jobId ? { ...j, status: "cancelled" } : j)),
      );
      setNodes((prev) =>
        prev.map((n) =>
          n.id === node.id
            ? { ...n, genStatus: "idle" as const, jobId: null, genError: null }
            : n,
        ),
      );
      scheduleSave();
    },
    [scheduleSave],
  );

  // Retry entry point on a failed gen node's body: re-runs generation with
  // the node's current prompt and parameters.
  const retryGen = useCallback(
    (id: string) => {
      const node = nodesRef.current.find((n) => n.id === id);
      if (node && node.type === "gen") void startGeneration(node);
    },
    [startGeneration],
  );

  // Poll pending jobs (video generation finishes asynchronously).
  const pendingJobIds = jobs
    .filter(
      (j) =>
        (j.status === "queued" || j.status === "generating") &&
        // 短剧 production jobs share this board but have no canvas
        // node; the production dialog polls them itself. Polling
        // them here too doubled requests and triggered warehouse
        // refetches + board saves under the dialog.
        !j.nodeId.startsWith("drama-"),
    )
    .map((j) => j.id)
    .sort()
    .join(",");
  useEffect(() => {
    if (!pendingJobIds) return;
    const ids = pendingJobIds.split(",");
    let stop = false;
    const tick = async () => {
      try {
        const res = await api.getJobStatuses({ jobIds: ids });
        if (stop) return;
        for (const job of res.jobs) {
          if (job.status !== "queued" && job.status !== "generating") {
            applyJob(job);
          }
        }
      } catch {
        // Next tick retries.
      }
    };
    const t = window.setInterval(() => void tick(), 4000);
    void tick();
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [pendingJobIds, applyJob]);

  // ---- uploads ------------------------------------------------------------------
  const uploadFiles = useCallback(
    async (files: File[], worldPoint?: { x: number; y: number }) => {
      const media = files.filter(
        (f) =>
          f.type.startsWith("image/") ||
          f.type.startsWith("video/") ||
          f.type.startsWith("audio/"),
      );
      if (!media.length) return [];
      const created: CanvasNode[] = [];
      let z = nextZ();
      let i = 0;
      for (const f of media) {
        const isVideo = f.type.startsWith("video/");
        const isAudio = f.type.startsWith("audio/");
        try {
          // Videos land as MP4 (合成导出 / 片段截取 / 预演 / 用户上传
          // 的 WebM·MOV 都在服务端转码），分片流式上传，手机不整段
          // 驻内存；图片/音频走原来的整文件上传。
          const res = isVideo
            ? await uploadVideoAsMp4(f, (label) => setNotice(label))
            : await (async () => {
                const { dataBase64, mimeType } = await fileToBase64(f);
                return isAudio
                  ? api.uploadAudio({ dataBase64, mimeType })
                  : api.uploadImage({ dataBase64, mimeType });
              })();
          const dims = await new Promise<{ w: number; h: number }>(
            (resolve) => {
              if (isAudio) {
                resolve({ w: 320, h: 120 });
              } else if (isVideo) {
                const v = document.createElement("video");
                v.preload = "metadata";
                v.onloadedmetadata = () =>
                  resolve({ w: v.videoWidth || 320, h: v.videoHeight || 180 });
                v.onerror = () => resolve({ w: 320, h: 180 });
                v.src = res.url;
              } else {
                const img = new Image();
                img.onload = () =>
                  resolve({ w: img.naturalWidth, h: img.naturalHeight });
                img.onerror = () => resolve({ w: 320, h: 240 });
                img.src = res.url;
              }
            },
          );
          // The window keeps the media's own aspect ratio, but its
          // SIZE follows the board: the long edge is the typical node
          // size already on the canvas (typicalLongEdge), not the
          // file's raw pixel count — landing at native pixels made a
          // 2000px picture dwarf every existing node. One uniform
          // scale keeps the aspect exact; the minimum size below is
          // likewise a uniform upscale, never independent per-axis
          // clamps, which would squash the box and force the renderer
          // to crop or letterbox the picture.
          let { w, h } = fitToLongEdge(
            dims,
            typicalLongEdge(nodesRef.current),
          );
          if (w < 40 || h < 30) {
            const up = Math.max(40 / w, 30 / h);
            w *= up;
            h *= up;
          }
          const nodeW = Math.round(w);
          const nodeH = Math.round(h);
          const base = worldPoint ?? centerWorld();
          created.push({
            id: uid(),
            type: isAudio ? "audio" : isVideo ? "video" : "image",
            x: base.x - nodeW / 2 + i * 28,
            y: base.y - nodeH / 2 + i * 28,
            w: nodeW,
            h: nodeH,
            rotation: 0,
            z: z++,
            text: isAudio ? f.name.replace(/\.[^.]+$/, "") : null,
            blobKey: res.blobKey,
            color: null,
          });
          setImageUrls((prev) => ({ ...prev, [res.blobKey]: res.url }));
        } catch (err) {
          setNotice(
            err instanceof Error
              ? err.message
              : isAudio
                ? "音频上传失败"
                : isVideo
                  ? "视频上传失败"
                  : "图片上传失败",
          );
        }
        i++;
      }
      if (created.length) {
        commitNodes([...nodesRef.current, ...created]);
        setSelection(created.map((c) => c.id));
      }
      return created;
    },
    [centerWorld, commitNodes, nextZ],
  );

  // Place already-stored media (生成台 result / 素材库 entry / Flow
  // link import) on the canvas without re-uploading its bytes.
  const placeImportedMedia = useCallback(
    async (media: {
      blobKey: string;
      url: string;
      kind: "image" | "video";
    }) => {
      const dims = await new Promise<{ w: number; h: number }>((resolve) => {
        if (media.kind === "video") {
          const v = document.createElement("video");
          v.preload = "metadata";
          v.onloadedmetadata = () =>
            resolve({ w: v.videoWidth || 320, h: v.videoHeight || 180 });
          v.onerror = () => resolve({ w: 320, h: 180 });
          v.src = media.url;
        } else {
          const img = new Image();
          img.onload = () =>
            resolve({ w: img.naturalWidth, h: img.naturalHeight });
          img.onerror = () => resolve({ w: 320, h: 240 });
          img.src = media.url;
        }
      });
      let { w, h } = fitToLongEdge(dims, typicalLongEdge(nodesRef.current));
      if (w < 40 || h < 30) {
        const up = Math.max(40 / w, 30 / h);
        w *= up;
        h *= up;
      }
      const nodeW = Math.round(w);
      const nodeH = Math.round(h);
      const c = centerWorld();
      const jitter = (nodesRef.current.length % 5) * 14;
      const node: CanvasNode = {
        id: uid(),
        type: media.kind,
        x: c.x - nodeW / 2 + jitter,
        y: c.y - nodeH / 2 + jitter,
        w: nodeW,
        h: nodeH,
        rotation: 0,
        z: nextZ(),
        text: null,
        blobKey: media.blobKey,
        color: null,
      };
      setImageUrls((prev) => ({ ...prev, [media.blobKey]: media.url }));
      commitNodes([...nodesRef.current, node]);
      setSelection([node.id]);
      setNotice("已放到画布上，关掉面板就能看到，可连线继续生成。");
    },
    [centerWorld, commitNodes, nextZ],
  );

  // ---- 视频节点工具 / 合成导出 ----------------------------------------------
  // Client-side media surgery on a selected video node （抽帧 / 逐帧拉片 /
  // 片段截取 / 音视频分离） and sequential concat of selected videos.
  // Results land back on the canvas through the normal upload path.
  const runVideoTool = useCallback(
    async (
      label: string,
      work: () => Promise<File[]>,
      doneNotice: string,
      afterUpload?: (created: CanvasNode[]) => void,
    ) => {
      if (videoToolBusy) return;
      setVideoToolBusy(label);
      setNotice(`${label}中…`);
      try {
        const files = await work();
        const created = files.length ? await uploadFiles(files) : [];
        setNotice(doneNotice);
        afterUpload?.(created);
      } catch (err) {
        setNotice(
          `${label}失败：${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        setVideoToolBusy(null);
      }
    },
    [uploadFiles, videoToolBusy],
  );

  const useSkill = useCallback(
    (skill: Skill) => {
      setSkillOpen(false);
      setHomeOpen(false);
      const c = centerWorld();
      const { w, h } = sizeForAspect("16:9");
      const imageNode: CanvasNode = {
        id: uid(),
        type: "gen",
        x: c.x - w - 40,
        y: c.y - h / 2,
        w,
        h,
        rotation: 0,
        z: nextZ(),
        text: `关键帧画面：${skill.prompt}`,
        blobKey: null,
        color: null,
        genKind: "image",
        aspect: "16:9",
        durationSec: 5,
        resolution: "high",
        genStatus: "idle",
        jobId: null,
        genError: null,
        providerId: null,
      };
      const videoNode: CanvasNode = {
        ...imageNode,
        id: uid(),
        x: c.x + 40,
        z: imageNode.z + 1,
        text: skill.prompt,
        genKind: "video",
        resolution: "standard",
      };
      pushHistory();
      setNodes([...nodesRef.current, imageNode, videoNode]);
      setEdges([
        ...edgesRef.current,
        { id: uid(), fromId: imageNode.id, toId: videoNode.id },
      ]);
      setSelection([imageNode.id]);
      setSelectedEdgeId(null);
      scheduleSave();
      setNotice(`Skill「${skill.name}」已摆好关键帧 → 视频节点，改提示词后逐个生成`);
    },
    [centerWorld, nextZ, pushHistory, scheduleSave],
  );

  // ---- asset library （素材库） --------------------------------------------------
  // Place a library character on the current board as an ordinary image
  // node (same sizing rule as uploads: the media's own aspect ratio at
  // the board's typical node size). When a gen node
  // is passed as target, the new node is ALSO wired into it, so the
  // character becomes a generation reference in one tap — the whole
  // point of the library is skipping the re-upload + drag-a-line ritual.
  const placeAsset = useCallback(
    async (asset: LibraryAsset, targetGen?: CanvasNode) => {
      const dims = await new Promise<{ w: number; h: number }>(
        (resolve) => {
          const img = new Image();
          img.onload = () =>
            resolve({ w: img.naturalWidth || 320, h: img.naturalHeight || 320 });
          img.onerror = () => resolve({ w: 320, h: 320 });
          img.src = asset.url;
        },
      );
      let { w, h } = fitToLongEdge(dims, typicalLongEdge(nodesRef.current));
      if (w < 40 || h < 30) {
        const up = Math.max(40 / w, 30 / h);
        w *= up;
        h *= up;
      }
      const nodeW = Math.round(w);
      const nodeH = Math.round(h);
      const c = centerWorld();
      const node: CanvasNode = {
        id: uid(),
        type: "image",
        x: c.x - nodeW / 2,
        y: c.y - nodeH / 2,
        w: nodeW,
        h: nodeH,
        rotation: 0,
        z: nextZ(),
        text: null,
        blobKey: asset.blobKey,
        color: null,
      };
      setImageUrls((prev) => ({ ...prev, [asset.blobKey]: asset.url }));
      pushHistory();
      setNodes([...nodesRef.current, node]);
      if (targetGen) {
        setEdges([
          ...edgesRef.current,
          { id: uid(), fromId: node.id, toId: targetGen.id },
        ]);
        setSelection([targetGen.id]);
        setNotice(`「${asset.name}」已放到画布并连作参考`);
      } else {
        setSelection([node.id]);
        setNotice(`「${asset.name}」已放到画布`);
      }
      setSelectedEdgeId(null);
      scheduleSave();
    },
    [centerWorld, nextZ, pushHistory, scheduleSave],
  );

  // ---- warehouse （仓库） -------------------------------------------------------
  // Place one finished generation result from the warehouse onto the
  // current board as an ordinary image/video node pointing at the same
  // stored blob — the same sizing rule as uploads and library placements
  // (the media's own aspect ratio at the board's typical node size). The
  // warehouse entry itself is just the job record, so the same result
  // can be placed any number of times, on any board.
  const placeWarehouseItem = useCallback(
    async (item: WarehouseItem) => {
      const dims = await new Promise<{ w: number; h: number }>(
        (resolve) => {
          if (item.kind === "video") {
            const v = document.createElement("video");
            v.preload = "metadata";
            v.onloadedmetadata = () =>
              resolve({
                w: v.videoWidth || 320,
                h: v.videoHeight || 180,
              });
            v.onerror = () => resolve({ w: 320, h: 180 });
            v.src = item.url;
          } else {
            const img = new Image();
            img.onload = () =>
              resolve({
                w: img.naturalWidth || 320,
                h: img.naturalHeight || 320,
              });
            img.onerror = () => resolve({ w: 320, h: 320 });
            img.src = item.url;
          }
        },
      );
      let { w, h } = fitToLongEdge(dims, typicalLongEdge(nodesRef.current));
      if (w < 40 || h < 30) {
        const up = Math.max(40 / w, 30 / h);
        w *= up;
        h *= up;
      }
      const nodeW = Math.round(w);
      const nodeH = Math.round(h);
      const c = centerWorld();
      const node: CanvasNode = {
        id: uid(),
        type: item.kind === "video" ? "video" : "image",
        x: c.x - nodeW / 2,
        y: c.y - nodeH / 2,
        w: nodeW,
        h: nodeH,
        rotation: 0,
        z: nextZ(),
        text: null,
        blobKey: item.blobKey,
        color: null,
      };
      setImageUrls((prev) => ({ ...prev, [item.blobKey]: item.url }));
      pushHistory();
      setNodes([...nodesRef.current, node]);
      setSelection([node.id]);
      setSelectedEdgeId(null);
      setNotice(
        item.kind === "video"
          ? "视频已从仓库放到画布"
          : "图片已从仓库放到画布",
      );
      scheduleSave();
    },
    [centerWorld, nextZ, pushHistory, scheduleSave],
  );

  // Next 「人物 N」 placeholder name. The full assets list is gated
  // off unless the library/stage is open, so count on demand
  // instead of reading a query that may not have loaded.
  const nextMineName = useCallback(async () => {
    try {
      const { assets } = await api.listAssets({ collection: "mine" });
      return `人物 ${assets.length + 1}`;
    } catch {
      return `人物 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
    }
  }, []);

  // Upload new character pictures into the library. The name starts as
  // the file's name (or a 人物 N placeholder) and stays renameable in
  // the panel, so adding a character is one file pick, no form.
  const addAssetFiles = useCallback(
    async (files: File[]) => {
      const images = files.filter((f) => f.type.startsWith("image/"));
      if (!images.length || addingAsset) return;
      setAddingAsset(true);
      try {
        for (const f of images) {
          const base = f.name.replace(/\.[^.]+$/, "").trim();
          const name = base || (await nextMineName());
          const { dataBase64, mimeType } = await fileToBase64(f);
          await api.addAsset({ name, dataBase64, mimeType });
        }
        void queryClient.invalidateQueries({ queryKey: ["assets"] });
        setNotice("已加入素材库");
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "加入素材库失败");
      } finally {
        setAddingAsset(false);
      }
    },
    [addingAsset, nextMineName, queryClient],
  );

  // Save a picture already on the canvas (an upload, or a generated
  // image result) into the library by blob reference — no re-upload.
  const saveNodeToLibrary = useCallback(
    async (node: CanvasNode) => {
      if (!node.blobKey) return;
      const key = node.blobKey;
      const mimeType = key.endsWith(".png")
        ? "image/png"
        : key.endsWith(".webp")
          ? "image/webp"
          : key.endsWith(".gif")
            ? "image/gif"
            : "image/jpeg";
      try {
        await api.addAsset({
          name: await nextMineName(),
          blobKey: key,
          mimeType,
        });
        void queryClient.invalidateQueries({ queryKey: ["assets"] });
        setNotice("已存入素材库，在素材库里点名字旁的铅笔可以改名");
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "存入素材库失败");
      }
    },
    [nextMineName, queryClient],
  );

  // Download the media a node holds (an upload, or a generation
  // result) to the device, through the unified download manager:
  // immediate 准备中 feedback, save-location picker where the
  // environment allows it, transcode shown separately from the
  // download progress, and a persistent record in the 下载中心.
  // Videos always save as MP4 (WebM/MOV transcodes on the server).
  const downloadNode = useCallback((node: CanvasNode) => {
    if (!node.blobKey) return;
    const isVideo =
      node.type === "video" ||
      (node.type === "gen" && (node.genKind ?? "image") === "video");
    const isAudio = node.type === "audio";
    const base =
      node.type === "gen"
        ? isVideo
          ? "生成视频"
          : "生成图片"
        : isVideo
          ? "视频"
          : isAudio
            ? "音频"
            : "图片";
    void startDownload({
      fileName: isVideo
        ? `${base}-${node.id.slice(0, 8)}.mp4`
        : `${base}-${node.id.slice(0, 8)}.${extFromKey(node.blobKey, isAudio ? "mp3" : "jpg")}`,
      kind: isVideo ? "video" : isAudio ? "audio" : "image",
      blobKey: node.blobKey,
      url: imageUrlsRef.current[node.blobKey] ?? null,
      convertToMp4: isVideo,
    }).catch(() => {
      // The download toast/center carries status, reason and retry.
    });
  }, []);

  const renameAsset = useCallback(
    async (assetId: number, name: string) => {
      try {
        await api.renameAsset({ assetId, name });
        void queryClient.invalidateQueries({ queryKey: ["assets"] });
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "改名失败");
      }
    },
    [queryClient],
  );

  const deleteAsset = useCallback(
    async (assetId: number) => {
      try {
        await api.deleteAsset({ assetId });
        void queryClient.invalidateQueries({ queryKey: ["assets"] });
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "删除失败");
      }
    },
    [queryClient],
  );

  // ---- view operations ---------------------------------------------------------
  const zoomAtScreenCenter = useCallback(
    (factor: number) => {
      const s = sizeRef.current;
      const vp = viewportRef.current;
      const zoom = clamp(vp.zoom * factor, MIN_ZOOM, MAX_ZOOM);
      const wpt = toWorld(s.w / 2, s.h / 2);
      setViewportBoth({
        x: s.w / 2 - wpt.x * zoom,
        y: s.h / 2 - wpt.y * zoom,
        zoom,
      });
      scheduleSave();
    },
    [setViewportBoth, scheduleSave, toWorld],
  );

  const resetZoom = useCallback(() => {
    const s = sizeRef.current;
    const vp = viewportRef.current;
    const wpt = toWorld(s.w / 2, s.h / 2);
    setViewportBoth({ x: s.w / 2 - wpt.x, y: s.h / 2 - wpt.y, zoom: 1 });
    void vp;
    scheduleSave();
  }, [setViewportBoth, scheduleSave, toWorld]);

  const fitView = useCallback(() => {
    const s = sizeRef.current;
    const ns = nodesRef.current;
    if (!ns.length || !s.w) {
      setViewportBoth({ x: s.w / 2, y: s.h / 2, zoom: 1 });
      scheduleSave();
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of ns) {
      const b = nodeAabb(n);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }
    const pad = 70;
    const zoom = clamp(
      Math.min(s.w / (maxX - minX + pad * 2), s.h / (maxY - minY + pad * 2)),
      MIN_ZOOM,
      2,
    );
    setViewportBoth({
      x: s.w / 2 - ((minX + maxX) / 2) * zoom,
      y: s.h / 2 - ((minY + maxY) / 2) * zoom,
      zoom,
    });
    scheduleSave();
  }, [setViewportBoth, scheduleSave]);

  const jumpTo = useCallback(
    (wx: number, wy: number) => {
      const s = sizeRef.current;
      const vp = viewportRef.current;
      setViewportBoth({
        x: s.w / 2 - wx * vp.zoom,
        y: s.h / 2 - wy * vp.zoom,
        zoom: vp.zoom,
      });
      scheduleSave();
    },
    [setViewportBoth, scheduleSave],
  );

  const renameMutation = useMutation({
    mutationFn: async (name: string) => {
      if (boardIdRef.current == null) return;
      await api.renameBoard({ boardId: boardIdRef.current, name });
    },
    onError: (err) =>
      setNotice(err instanceof Error ? err.message : "改名失败"),
  });

  // ---- board switching ------------------------------------------------------
  // Flush the current board's pending autosave before leaving it, so a
  // switch never loses the last edits; the load effect then hydrates the
  // newly fetched board and resets per-board transient state.
  const switchBoard = useCallback(
    async (id: number) => {
      setBoardMenuOpen(false);
      setConfirmDeleteId(null);
      setRenamingId(null);
      if (id === boardIdRef.current) return;
      window.clearTimeout(saveTimer.current);
      await doSave();
      setRequestedBoardId(id);
    },
    [doSave],
  );

  const handleCreateBoard = useCallback(async () => {
    if (creatingBoard) return;
    setCreatingBoard(true);
    try {
      // A name typed in the switcher footer is used as-is; blank falls
      // back to the server's automatic 「画布 N」.
      const name = newBoardName.trim();
      const res = await api.createBoard(name ? { name } : {});
      setNewBoardName("");
      await switchBoard(res.id);
      void boardsQuery.refetch();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "新建画布失败，请重试");
    } finally {
      setCreatingBoard(false);
    }
  }, [creatingBoard, switchBoard, boardsQuery, newBoardName]);

  // Rename any board from the switcher list (not just the open one).
  // Renaming the open board also updates the name chip's text.
  const handleRenameBoard = useCallback(
    async (id: number, rawName: string) => {
      const name = rawName.trim();
      setRenamingId(null);
      if (!name) return;
      const current = (boardsQuery.data?.boards ?? []).find(
        (b) => b.id === id,
      );
      if (current && current.name === name) return;
      try {
        await api.renameBoard({ boardId: id, name });
        if (id === boardIdRef.current) setBoardName(name);
        void boardsQuery.refetch();
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "改名失败，请重试");
      }
    },
    [boardsQuery],
  );

  const handleDeleteBoard = useCallback(
    async (id: number) => {
      try {
        await api.deleteBoard({ boardId: id });
        setConfirmDeleteId(null);
        if (id === boardIdRef.current) {
          // The open board is gone: fall back to the first remaining one.
          setBoardMenuOpen(false);
          const rest = (boardsQuery.data?.boards ?? []).filter(
            (b) => b.id !== id,
          );
          if (rest[0]) setRequestedBoardId(rest[0].id);
        }
        void boardsQuery.refetch();
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "删除画布失败");
      }
    },
    [boardsQuery],
  );

  // ---- pointer gestures ---------------------------------------------------------
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button === 2) return;
    const local = getLocal(e.clientX, e.clientY);
    pointersRef.current.set(e.pointerId, local);

    if (pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const a = pts[0] ?? local;
      const b = pts[1] ?? local;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      gestureRef.current = {
        kind: "pinch",
        startDist: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)),
        startZoom: viewportRef.current.zoom,
        worldPt: toWorld(mid.x, mid.y),
      };
      setMarquee(null);
      return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);
    const target = e.target as HTMLElement;

    // Hand tool / space / middle button: pan from anywhere.
    if (tool === "hand" || spaceDown || e.button === 1) {
      gestureRef.current = {
        kind: "pan",
        startSX: local.x,
        startSY: local.y,
        startVp: viewportRef.current,
      };
      return;
    }

    const rotateEl = target.closest<HTMLElement>("[data-rotate]");
    const portEl = target.closest<HTMLElement>("[data-port]");
    const rootEl = target.closest<HTMLElement>("[data-node-root]");

    if (portEl && rootEl) {
      const id = rootEl.dataset.nodeRoot ?? "";
      const side = (portEl.dataset.port ?? "out") as "out" | "in";
      const w = toWorld(local.x, local.y);
      gestureRef.current = { kind: "connect", fromId: id, fromSide: side };
      setConnectDrag({ fromId: id, fromSide: side, wx: w.x, wy: w.y });
      setSelection([id]);
      setSelectedEdgeId(null);
      return;
    }

    if (rotateEl && rootEl) {
      const id = rootEl.dataset.nodeRoot ?? "";
      const node = nodesRef.current.find((n) => n.id === id);
      if (node) {
        const c = nodeCenter(node);
        const w = toWorld(local.x, local.y);
        gestureRef.current = {
          kind: "rotate",
          id,
          cx: c.x,
          cy: c.y,
          startAngle: Math.atan2(w.y - c.y, w.x - c.x),
          startRot: node.rotation,
          moved: false,
        };
        return;
      }
    }

    if (rootEl) {
      const id = rootEl.dataset.nodeRoot ?? "";
      setSelectedEdgeId(null);
      let sel = selectionRef.current;
      if (e.shiftKey) {
        sel = sel.includes(id) ? sel.filter((s) => s !== id) : [...sel, id];
        setSelection(sel);
        if (!sel.includes(id)) return;
      } else if (!sel.includes(id)) {
        sel = [id];
        setSelection(sel);
      }
      const origins = new Map<string, { x: number; y: number }>();
      for (const n of nodesRef.current) {
        if (sel.includes(n.id)) origins.set(n.id, { x: n.x, y: n.y });
      }
      gestureRef.current = {
        kind: "drag",
        startSX: local.x,
        startSY: local.y,
        origins,
        moved: false,
      };
      return;
    }

    // Background.
    if (e.pointerType === "touch") {
      gestureRef.current = {
        kind: "pan",
        startSX: local.x,
        startSY: local.y,
        startVp: viewportRef.current,
      };
      return;
    }
    gestureRef.current = {
      kind: "marquee",
      startSX: local.x,
      startSY: local.y,
      baseSel: e.shiftKey ? [...selectionRef.current] : [],
    };
    if (!e.shiftKey) {
      setSelection([]);
      setSelectedEdgeId(null);
    }
    setMarquee({ x0: local.x, y0: local.y, x1: local.x, y1: local.y });
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const local = getLocal(e.clientX, e.clientY);
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, local);
    }
    const g = gestureRef.current;
    if (!g) return;
    setGesturingBoth(true);
    const vp = viewportRef.current;

    switch (g.kind) {
      case "connect": {
        const w = toWorld(local.x, local.y);
        setConnectDrag({
          fromId: g.fromId,
          fromSide: g.fromSide,
          wx: w.x,
          wy: w.y,
        });
        return;
      }
      case "pinch": {
        const pts = [...pointersRef.current.values()];
        if (pts.length < 2) return;
        const a = pts[0];
        const b = pts[1];
        if (!a || !b) return;
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const dist = Math.max(10, Math.hypot(a.x - b.x, a.y - b.y));
        const zoom = clamp(g.startZoom * (dist / g.startDist), MIN_ZOOM, MAX_ZOOM);
        scheduleViewport({
          x: mid.x - g.worldPt.x * zoom,
          y: mid.y - g.worldPt.y * zoom,
          zoom,
        });
        return;
      }
      case "pan": {
        scheduleViewport({
          ...g.startVp,
          x: g.startVp.x + (local.x - g.startSX),
          y: g.startVp.y + (local.y - g.startSY),
        });
        return;
      }
      case "drag": {
        const dxs = local.x - g.startSX;
        const dys = local.y - g.startSY;
        if (!g.moved && Math.hypot(dxs, dys) < 4) return;
        if (!g.moved) {
          g.moved = true;
          pushHistory();
        }
        const dwx = dxs / vp.zoom;
        const dwy = dys / vp.zoom;
        setNodes((prev) =>
          prev.map((n) => {
            const o = g.origins.get(n.id);
            return o ? { ...n, x: o.x + dwx, y: o.y + dwy } : n;
          }),
        );
        return;
      }
      case "marquee": {
        setMarquee({ x0: g.startSX, y0: g.startSY, x1: local.x, y1: local.y });
        const w0 = toWorld(Math.min(g.startSX, local.x), Math.min(g.startSY, local.y));
        const w1 = toWorld(Math.max(g.startSX, local.x), Math.max(g.startSY, local.y));
        const hits: string[] = [];
        for (const n of nodesRef.current) {
          const b = nodeAabb(n);
          if (b.maxX >= w0.x && b.minX <= w1.x && b.maxY >= w0.y && b.minY <= w1.y) {
            hits.push(n.id);
          }
        }
        setSelection([...new Set([...g.baseSel, ...hits])]);
        return;
      }
      case "rotate": {
        if (!g.moved) {
          g.moved = true;
          pushHistory();
        }
        const wpt = toWorld(local.x, local.y);
        const ang = Math.atan2(wpt.y - g.cy, wpt.x - g.cx);
        let deg = g.startRot + ((ang - g.startAngle) * 180) / Math.PI;
        if (e.shiftKey) deg = Math.round(deg / 15) * 15;
        deg = ((deg + 180) % 360 + 360) % 360 - 180;
        const rounded = Math.round(deg * 10) / 10;
        setNodes((prev) =>
          prev.map((m) => (m.id === g.id ? { ...m, rotation: rounded } : m)),
        );
        return;
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    setGesturingBoth(false);
    pointersRef.current.delete(e.pointerId);
    const g = gestureRef.current;
    if (!g) return;
    if (g.kind === "connect") {
      gestureRef.current = null;
      setConnectDrag(null);
      // Hit-test the drop through the WHOLE element stack at the
      // pointer, not just the topmost element: the edges SVG layer sits
      // above the nodes and an existing edge's invisible 16px hit path
      // can be the topmost element over a node — elementFromPoint then
      // returned the path, its closest node root was null, and the drop
      // silently ate the connection (a real cause of "图片连不上节点"
      // once a canvas already has edges crossing nodes).
      let targetId: string | undefined;
      for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
        const root = el.closest<HTMLElement>("[data-node-root]");
        if (root?.dataset.nodeRoot) {
          targetId = root.dataset.nodeRoot;
          break;
        }
      }
      if (!targetId) {
        // Forgiving fallback: a touch drop often lands a few px off the
        // node, and before this existed such a drop silently ate the
        // connection. First accept any node whose body — padded by a
        // thumb-sized margin (screen px, so convert by zoom) — contains
        // the drop point, nearest center first; then snap to the
        // nearest node's port within that same margin.
        const local = getLocal(e.clientX, e.clientY);
        const wpt = toWorld(local.x, local.y);
        const pad = 30 / viewportRef.current.zoom;
        let best = Infinity;
        for (const n of nodesRef.current) {
          if (n.id === g.fromId) continue;
          const b = nodeAabb(n);
          if (
            wpt.x >= b.minX - pad &&
            wpt.x <= b.maxX + pad &&
            wpt.y >= b.minY - pad &&
            wpt.y <= b.maxY + pad
          ) {
            const c = nodeCenter(n);
            const d = Math.hypot(c.x - wpt.x, c.y - wpt.y);
            if (d < best) {
              best = d;
              targetId = n.id;
            }
          }
        }
        if (!targetId) {
          best = Infinity;
          for (const n of nodesRef.current) {
            if (n.id === g.fromId) continue;
            for (const p of [nodeInPort(n), nodeOutPort(n)]) {
              const d = Math.hypot(p.x - wpt.x, p.y - wpt.y);
              if (d < pad && d < best) {
                best = d;
                targetId = n.id;
              }
            }
          }
        }
      }
      if (targetId && targetId !== g.fromId) {
        let fromId = g.fromSide === "out" ? g.fromId : targetId;
        let toId = g.fromSide === "out" ? targetId : g.fromId;
        const fromNode = nodesRef.current.find((n) => n.id === fromId);
        const toNode = nodesRef.current.find((n) => n.id === toId);
        // References point INTO a gen node: if exactly one end is a gen
        // node, orient the edge so the gen node is the target.
        if (fromNode?.type === "gen" && toNode?.type !== "gen") {
          const tmp = fromId;
          fromId = toId;
          toId = tmp;
        }
        if (
          edgesRef.current.some(
            (ed) => ed.fromId === fromId && ed.toId === toId,
          )
        ) {
          setNotice("这两个节点已经连上了");
        } else {
          addEdge(fromId, toId);
        }
        setSelection([toId]);
      } else if (!targetId) {
        // Never fail silently: an unnoticed miss reads as "连不上".
        setNotice("没连上：把连线拖到目标节点身上再松手");
      }
      return;
    }
    if (g.kind === "pinch") {
      if (pointersRef.current.size === 1) {
        const rest = [...pointersRef.current.values()][0];
        if (rest) {
          gestureRef.current = {
            kind: "pan",
            startSX: rest.x,
            startSY: rest.y,
            startVp: viewportRef.current,
          };
        } else {
          gestureRef.current = null;
        }
      } else {
        gestureRef.current = null;
      }
      scheduleSave();
      return;
    }
    gestureRef.current = null;
    if (g.kind === "marquee") setMarquee(null);
    if ((g.kind === "drag" || g.kind === "rotate") && g.moved) {
      scheduleSave();
    }
    if (g.kind === "pan") scheduleSave();
  };

  // ---- wheel zoom / pan ----------------------------------------------------------
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const handler = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const vp = viewportRef.current;
      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * 0.01);
        const zoom = clamp(vp.zoom * factor, MIN_ZOOM, MAX_ZOOM);
        const wx = (sx - vp.x) / vp.zoom;
        const wy = (sy - vp.y) / vp.zoom;
        scheduleViewport({ x: sx - wx * zoom, y: sy - wy * zoom, zoom });
      } else {
        const dx = e.shiftKey ? e.deltaY : e.deltaX;
        const dy = e.shiftKey ? 0 : e.deltaY;
        scheduleViewport({ ...vp, x: vp.x - dx, y: vp.y - dy });
      }
      setGesturingBoth(true);
      window.clearTimeout(wheelIdleRef.current);
      wheelIdleRef.current = window.setTimeout(
        () => setGesturingBoth(false),
        160,
      );
      scheduleSaveRef.current();
    };
    el.addEventListener("wheel", handler, { passive: false });
    return () => el.removeEventListener("wheel", handler);
  }, [boardQuery.isPending, scheduleViewport, setGesturingBoth]);

  // ---- keyboard ---------------------------------------------------------------------
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const inField =
        t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable;
      if (e.code === "Space" && !inField) {
        e.preventDefault();
        setSpaceDown(true);
        return;
      }
      if (inField) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && key === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && key === "y") {
        e.preventDefault();
        redo();
      } else if (mod && key === "d") {
        e.preventDefault();
        duplicateSelected();
      } else if (mod && key === "a") {
        e.preventDefault();
        setSelection(nodesRef.current.map((n) => n.id));
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        if (selectionRef.current.length) deleteSelected();
        else if (selectedEdgeId) deleteEdge(selectedEdgeId);
      } else if (e.key === "Escape") {
        setSelection([]);
        setSelectedEdgeId(null);
      } else if (key === "v") {
        setTool("select");
      } else if (key === "h") {
        setTool("hand");
      } else if (e.key.startsWith("Arrow")) {
        if (!selectionRef.current.length) return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
        const now = Date.now();
        if (now - lastNudgePush.current > 800) {
          pushHistory();
          lastNudgePush.current = now;
        }
        const sel = new Set(selectionRef.current);
        setNodes((prev) =>
          prev.map((n) => (sel.has(n.id) ? { ...n, x: n.x + dx, y: n.y + dy } : n)),
        );
        scheduleSave();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpaceDown(false);
    };
    const onBlur = () => setSpaceDown(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [
    undo,
    redo,
    duplicateSelected,
    deleteSelected,
    deleteEdge,
    selectedEdgeId,
    pushHistory,
    scheduleSave,
  ]);

  // ---- paste images ------------------------------------------------------------------
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      // While the 云端 Flow panel is open it owns paste (成品同步素材库);
      // uploading here too would double-place behind the panel.
      if (browserOpenRef.current) return;
      const t = e.target as HTMLElement;
      if (t.tagName === "TEXTAREA" || t.tagName === "INPUT") {
        return;
      }
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length) void uploadFiles(files);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [uploadFiles]);

  // ---- render ---------------------------------------------------------------------------
  if (boardQuery.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--bg)] text-[var(--dim)]">
        <Loader2 className="mr-2 animate-spin" size={18} />
        <span className="text-sm">正在打开画布…</span>
      </div>
    );
  }
  if (boardQuery.isError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[var(--bg)] px-6 text-center">
        <AlertCircle className="text-[var(--danger)]" size={22} />
        <p className="text-sm text-[var(--text)]">画布打开失败，网络可能不稳定。</p>
        <button
          type="button"
          onClick={() => void boardQuery.refetch()}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-ink)]"
        >
          重新打开
        </button>
      </div>
    );
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const selectionSet = new Set(selection);
  const providerById = new Map(
    (providersQuery.data?.providers ?? [])
      .filter((p) => p.config)
      .map((p) => [p.config?.id, p] as const),
  );
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  // The home screen and the drama sheet are opaque overlays: while
  // either covers the canvas (or the stage is open), unmount the
  // node layer + edges instead of decoding media and animating
  // edge particles underneath. Canvas state lives here, so nodes
  // return exactly as they were.
  const canvasCovered = homeOpen || dramaOpen || !!stageSession;
  // Viewport culling: only mount nodes intersecting the screen
  // (plus a generous margin so a pan doesn't pop media in late).
  // Off-screen image/video nodes were the memory + decode load on
  // a full board; selected / connecting nodes always stay mounted.
  const cullMargin = 600;
  const visibleNodes =
    size.w > 0 && size.h > 0
      ? nodes.filter((n) => {
          if (selectionSet.has(n.id) || connectDrag?.fromId === n.id) {
            return true;
          }
          const b = nodeAabb(n);
          const x0 = b.minX * viewport.zoom + viewport.x;
          const x1 = b.maxX * viewport.zoom + viewport.x;
          const y0 = b.minY * viewport.zoom + viewport.y;
          const y1 = b.maxY * viewport.zoom + viewport.y;
          return (
            x1 >= -cullMargin &&
            x0 <= size.w + cullMargin &&
            y1 >= -cullMargin &&
            y0 <= size.h + cullMargin
          );
        })
      : nodes;
  const toScreen = (p: { x: number; y: number }) => ({
    x: p.x * viewport.zoom + viewport.x,
    y: p.y * viewport.zoom + viewport.y,
  });
  const singleGenNode =
    selection.length === 1
      ? nodes.find((n) => n.id === selection[0] && n.type === "gen")
      : undefined;
  // (The generation panel's own pop origin is spawned up with the pop
  // state — it must live before this component's loading early-returns
  // to keep the hook order stable.)
  // One-tap wiring for the common case the user kept hitting: a single
  // externally added image selected, exactly one gen node on the board.
  // Dragging a port-to-port line is precise work on a phone; this button
  // creates the same edge and jumps straight to the gen node's panel so
  // the chain 上传 → 连线 → 生成 never depends on drag accuracy.
  const singleImageNode =
    selection.length === 1
      ? nodes.find((n) => n.id === selection[0] && n.type === "image")
      : undefined;
  const singleStageNode =
    selection.length === 1
      ? nodes.find((n) => n.id === selection[0] && n.type === "stage")
      : undefined;
  const genNodes = nodes.filter((n) => n.type === "gen");
  const linkTarget =
    singleImageNode && genNodes.length === 1 ? genNodes[0] : undefined;
  const linkExists =
    !!singleImageNode &&
    !!linkTarget &&
    edges.some(
      (e) => e.fromId === singleImageNode.id && e.toId === linkTarget.id,
    );
  const connectImageToGen = () => {
    if (!singleImageNode || !linkTarget) return;
    if (!linkExists) addEdge(singleImageNode.id, linkTarget.id);
    setSelection([linkTarget.id]);
    setSelectedEdgeId(null);
  };
  // A single selected picture (an upload or a generated image) can be
  // saved into the library straight from the selection bar.
  const saveableNode =
    selection.length === 1
      ? nodes.find(
          (n) =>
            n.id === selection[0] &&
            !!n.blobKey &&
            (n.type === "image" ||
              (n.type === "gen" && (n.genKind ?? "image") === "image")),
        )
      : undefined;
  // A single selected node holding media (an uploaded picture/video
  // or a finished generation result) can be downloaded straight from
  // the selection bar; a selected gen node gets the same action in
  // its panel header instead (the bar hides while that panel is up).
  const downloadableNode =
    selection.length === 1
      ? nodes.find(
          (n) =>
            n.id === selection[0] &&
            !!n.blobKey &&
            (n.type === "image" ||
              n.type === "video" ||
              n.type === "audio" ||
              n.type === "gen"),
        )
      : undefined;
  const singleVideoNode =
    selection.length === 1
      ? nodes.find(
          (n) =>
            n.id === selection[0] &&
            !!n.blobKey &&
            (n.type === "video" ||
              (n.type === "gen" && (n.genKind ?? "image") === "video")),
        )
      : undefined;
  const singleTextNode =
    selection.length === 1
      ? nodes.find((n) => n.id === selection[0] && n.type === "text")
      : undefined;
  const selectedVideoNodes = nodes.filter(
    (n) =>
      selection.includes(n.id) &&
      !!n.blobKey &&
      (n.type === "video" ||
        (n.type === "gen" && (n.genKind ?? "image") === "video")),
  );
  const selectedEdge = selectedEdgeId
    ? edges.find((e) => e.id === selectedEdgeId)
    : undefined;
  const handMode = tool === "hand" || spaceDown;
  const containerCursor = gestureRef.current?.kind === "pan" ? "grabbing" : handMode ? "grab" : "default";

  return (
    <div
      data-theme={theme}
      className={`fixed inset-0 overflow-hidden bg-[var(--bg)] text-[var(--text)]${gesturing ? " canvas-gesturing" : ""}${dramaOpen ? " drama-open" : ""}`}
      onPointerDownCapture={(e) => {
        lastPointerRef.current = {
          x: e.clientX,
          y: e.clientY,
          t: Date.now(),
        };
      }}
    >
      <div
        ref={containerRef}
        className="canvas-grid absolute inset-0 touch-none select-none"
        style={{
          backgroundSize: `${26 * viewport.zoom}px ${26 * viewport.zoom}px`,
          backgroundPosition: `${viewport.x}px ${viewport.y}px`,
          cursor: containerCursor,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={(e) => e.preventDefault()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const local = getLocal(e.clientX, e.clientY);
          void uploadFiles(
            Array.from(e.dataTransfer.files),
            toWorld(local.x, local.y),
          );
        }}
      >
        <div
          className="absolute left-0 top-0 h-0 w-0"
          style={{
            transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
            transformOrigin: "0 0",
          }}
        >
          {/* While an opaque overlay covers the canvas (home /
              drama / 3D stage), unmount canvas media nodes: dozens
              of decoded images/videos sitting underneath starved
              the WebView of memory and kept animating unseen. */}
          {!canvasCovered &&
            visibleNodes.map((n) => (
            <NodeView
              key={n.id}
              node={n}
              imageUrl={n.blobKey ? imageUrls[n.blobKey] : undefined}
              selected={selectionSet.has(n.id)}
              singleSelected={selection.length === 1 && selection[0] === n.id}
              handMode={handMode}
              zoom={viewport.zoom}
              showPorts={selectionSet.has(n.id) || !!connectDrag}
              onResizeStep={resizeNodeStep}
              onRetryGen={retryGen}
              onOpenStage={openStageNode}
              onMediaSize={handleMediaSize}
              engineName={
                n.type === "gen" && n.providerId != null
                  ? (providerById.get(n.providerId)?.config?.name ??
                    "外接平台")
                  : null
              }
              engineLogo={
                n.type === "gen" && n.providerId != null
                  ? logoForProvider(providerById.get(n.providerId))
                  : undefined
              }
              progressNote={
                n.jobId
                  ? (jobById.get(n.jobId)?.progressNote ?? null)
                  : null
              }
            />
          ))}
        </div>

        {/* edges (screen space) */}
        {!canvasCovered && (
        <svg
          ref={edgesSvgRef}
          aria-hidden
          className="pointer-events-none absolute inset-0 z-[6] h-full w-full"
        >
          <defs>
            <marker
              id="edge-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 9 5 L 0 9 z" fill="var(--accent)" />
            </marker>
          </defs>
          {edges.map((edge) => {
            const from = nodeById.get(edge.fromId);
            const to = nodeById.get(edge.toId);
            if (!from || !to) return null;
            const a = toScreen(nodeOutPort(from));
            const b = toScreen(nodeInPort(to));
            // Cull edges whose whole bbox is off-screen (selected
            // edge always renders); each live edge carries SMIL
            // particles that repaint every frame.
            if (
              edge.id !== selectedEdgeId &&
              size.w > 0 &&
              (Math.max(a.x, b.x) < -240 ||
                Math.min(a.x, b.x) > size.w + 240 ||
                Math.max(a.y, b.y) < -240 ||
                Math.min(a.y, b.y) > size.h + 240)
            ) {
              return null;
            }
            const d = edgePath(a, b);
            const sel = edge.id === selectedEdgeId;
            return (
              <g key={edge.id}>
                <path
                  d={d}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={16}
                  style={{ pointerEvents: "stroke", cursor: "pointer" }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    setSelectedEdgeId(edge.id);
                    setSelection([]);
                  }}
                />
                <path
                  d={d}
                  fill="none"
                  stroke={sel ? "var(--accent)" : "var(--edge)"}
                  strokeWidth={sel ? 2.6 : 1.8}
                  markerEnd="url(#edge-arrow)"
                  className="pointer-events-none"
                />
                {/* Current flow （电流特效）: a dashed blue underlay whose
                    dash offset animates in CSS (keeps flowing while the
                    canvas pans/zooms), plus small blue particles that
                    drift slowly inside the line from the source node to
                    the target node.
                    animateMotion takes the same `d`, so the particles
                    always track the live curve; the staggered negative
                    begins spread them along the wire and keep their
                    phase when `d` changes mid-drag. */}
                <path
                  d={d}
                  fill="none"
                  stroke="var(--edge-flow)"
                  strokeOpacity={sel ? 0.6 : 0.35}
                  strokeWidth={sel ? 2.6 : 1.8}
                  strokeDasharray="1.5 10.5"
                  className="edge-current pointer-events-none"
                />
                {/* Two particles per wire (was three halo+core
                    pairs = 6 SMIL animations per edge repainting
                    every frame, even idle). */}
                {[0, 1].map((i) => (
                  <circle
                    key={i}
                    r={sel ? 1.9 : 1.6}
                    fill="var(--edge-flow)"
                    opacity={0.85}
                    className="pointer-events-none"
                  >
                    <animateMotion
                      dur="7s"
                      begin={`${(-i * 3.5).toFixed(2)}s`}
                      repeatCount="indefinite"
                      path={d}
                    />
                  </circle>
                ))}
              </g>
            );
          })}
          {connectDrag &&
            (() => {
              const src = nodeById.get(connectDrag.fromId);
              if (!src) return null;
              const anchor = toScreen(
                connectDrag.fromSide === "out"
                  ? nodeOutPort(src)
                  : nodeInPort(src),
              );
              const ptr = toScreen({ x: connectDrag.wx, y: connectDrag.wy });
              const d =
                connectDrag.fromSide === "out"
                  ? edgePath(anchor, ptr)
                  : edgePath(ptr, anchor);
              return (
                <path
                  d={d}
                  fill="none"
                  stroke="var(--accent)"
                  strokeWidth={2}
                  strokeDasharray="6 5"
                  markerEnd="url(#edge-arrow)"
                  className="pointer-events-none"
                />
              );
            })()}
        </svg>
        )}

        {nodes.length === 0 && (
          <Rise
            delay={0.25}
            className="pointer-events-none absolute inset-0 flex items-center justify-center px-8"
          >
            <p className="max-w-xs text-center text-sm leading-relaxed text-[var(--dim)]">
              把图片、视频拖进来，或用下方「生图 / 生视频」写提示词让 Muse 生成；「3D预演台」写一句提示词，模型现场拆分镜、搭白模场景排走位和运镜。
              <br />
              选中节点后从两侧圆点拖出连线，把图片连到生成节点作参考。左上角「模型 API」可外接其他平台的模型。
            </p>
          </Rise>
        )}

        {marquee && (
          <div
            className="pointer-events-none absolute z-[999] border border-[var(--accent)] bg-[var(--accent)]/10"
            style={{
              left: Math.min(marquee.x0, marquee.x1),
              top: Math.min(marquee.y0, marquee.y1),
              width: Math.abs(marquee.x1 - marquee.x0),
              height: Math.abs(marquee.y1 - marquee.y0),
            }}
          />
        )}
      </div>

      {/* top-left: board name + save status + board switcher + library + warehouse */}
      <Rise
        y={-14}
        className="absolute left-3 z-20 flex max-w-[calc(100vw-24px)] flex-wrap items-start gap-2"
        style={{ top: "max(12px, env(safe-area-inset-top))" }}
      >
        <div className="flex items-center gap-2 glass rounded-xl py-1.5 pl-3 pr-2">
          <button
            type="button"
            aria-label="切换画布"
            aria-expanded={boardMenuOpen}
            onClick={(e) => {
              if (!boardMenuOpen)
                spawnPopFrom(e.currentTarget, "boards");
              setBoardMenuOpen((v) => !v);
              setConfirmDeleteId(null);
              setRenamingId(null);
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
          >
            <ChevronDown
              size={16}
              className={boardMenuOpen ? "rotate-180 transition-transform" : "transition-transform"}
            />
          </button>
          <input
            {...FIELDS.renameBoard.name}
            aria-label="画布名称"
            title="点击修改画布名称"
            value={boardName}
            onChange={(e) => setBoardName(e.target.value)}
            onBlur={() => {
              const name = boardName.trim();
              if (name && boardQuery.data && name !== boardQuery.data.name) {
                renameMutation.mutate(name);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            className="w-28 bg-transparent text-sm font-semibold text-[var(--text)] outline-none"
          />
          <span className="flex items-center gap-1 text-xs text-[var(--dim)]">
            {saveStatus === "saving" && (
              <>
                <Loader2 size={12} className="animate-spin" /> 保存中
              </>
            )}
            {saveStatus === "dirty" && <>未保存</>}
            {saveStatus === "saved" && (
              <>
                <Check size={12} className="text-[var(--accent)]" /> 已保存
              </>
            )}
            {saveStatus === "error" && (
              <button
                type="button"
                onClick={() => void doSave()}
                className="flex items-center gap-1 font-medium text-[var(--danger)]"
              >
                <AlertCircle size={12} /> 保存失败，重试
              </button>
            )}
          </span>
        </div>

        <button
          type="button"
          aria-label="回到首页"
          onClick={() => setHomeOpen(true)}
          className="glass flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-medium text-[var(--text)]"
        >
          <span className="flex h-8 items-center gap-1.5">首页</span>
        </button>

        <button
          type="button"
          aria-label="素材库"
          aria-expanded={libraryOpen}
          onClick={(e) => {
            if (!libraryOpen) spawnPopFrom(e.currentTarget, "library");
            setLibraryOpen((v) => !v);
            setWarehouseOpen(false);
            setProvidersOpen(false);
          }}
          className={`flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-medium ${
            libraryOpen
              ? "border border-transparent bg-[var(--accent)] text-[var(--accent-ink)] shadow-[0_12px_32px_var(--panel-shadow)]"
              : "glass text-[var(--text)]"
          }`}
        >
          <span className="flex h-8 items-center gap-1.5">
            <LibraryBig size={17} /> 素材库
          </span>
        </button>

        <button
          type="button"
          aria-label="仓库"
          aria-expanded={warehouseOpen}
          onClick={(e) => {
            if (!warehouseOpen)
              spawnPopFrom(e.currentTarget, "warehouse");
            setWarehouseOpen((v) => !v);
            setLibraryOpen(false);
            setProvidersOpen(false);
          }}
          className={`flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-medium ${
            warehouseOpen
              ? "border border-transparent bg-[var(--accent)] text-[var(--accent-ink)] shadow-[0_12px_32px_var(--panel-shadow)]"
              : "glass text-[var(--text)]"
          }`}
        >
          <span className="flex h-8 items-center gap-1.5">
            <Warehouse size={17} /> 仓库
          </span>
        </button>

        <DownloadCenterButton />

        <button
          type="button"
          aria-label="模型 API"
          aria-expanded={providersOpen}
          onClick={() => {
            setProvidersOpen((v) => !v);
            setLibraryOpen(false);
            setWarehouseOpen(false);
          }}
          className={`flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-medium ${
            providersOpen
              ? "border border-transparent bg-[var(--accent)] text-[var(--on-accent)] shadow-[0_12px_32px_var(--panel-shadow)]"
              : "glass text-[var(--text)]"
          }`}
        >
          <span className="flex h-8 items-center gap-1.5">
            <KeyRound size={17} /> 模型 API
          </span>
        </button>

        <button
          type="button"
          aria-label="云端 Flow"
          aria-expanded={browserOpen}
          title="云端浏览器打开 Flow 发指令操作、成品同步素材库，或在生成台面板内直接生成"
          onClick={openBrowser}
          className={`flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-medium ${
            browserOpen
              ? "border border-transparent bg-[var(--accent)] text-[var(--on-accent)] shadow-[0_12px_32px_var(--panel-shadow)]"
              : "glass text-[var(--text)]"
          }`}
        >
          <span className="flex h-8 items-center gap-1.5">
            <Globe size={17} /> 云端 Flow
          </span>
        </button>

        <button
          type="button"
          aria-label={
            theme === "dark"
              ? "切换画布主题为白色"
              : "切换画布主题为黑色"
          }
          aria-pressed={theme === "light"}
          title={theme === "dark" ? "换成白色画布" : "换回黑色画布"}
          onClick={() =>
            setTheme((t) => (t === "dark" ? "light" : "dark"))
          }
          className={`flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-medium ${
            theme === "light"
              ? "border border-transparent bg-[var(--accent)] text-[var(--accent-ink)] shadow-[0_12px_32px_var(--panel-shadow)]"
              : "glass text-[var(--text)]"
          }`}
        >
          <span className="flex h-8 items-center gap-1.5">
            {theme === "dark" ? (
              <>
                <Sun size={17} /> 白色
              </>
            ) : (
              <>
                <Moon size={17} /> 黑色
              </>
            )}
          </span>
        </button>

        {boardMenuOpen && (
          <>
            <div
              className="fixed inset-0"
              aria-hidden="true"
              onClick={() => {
                setBoardMenuOpen(false);
                setConfirmDeleteId(null);
                setRenamingId(null);
              }}
            />
            <div
              ref={boardMenuRevealRef}
              className="absolute left-0 top-full z-10 mt-2 w-72 max-w-[calc(100vw-24px)] glass rounded-xl"
            >
              <div className="flex items-center justify-between px-3 pb-1 pt-2.5">
                <span className="text-xs font-medium text-[var(--dim)]">
                  全部画布
                  {boardsQuery.data
                    ? ` · ${boardsQuery.data.boards.length} 个`
                    : ""}
                </span>
              </div>
              <div className="max-h-64 overflow-y-auto px-1.5 pb-1.5">
                {(boardsQuery.data?.boards ?? []).map((b) => {
                  const isCurrent = b.id === boardId;
                  const confirming = confirmDeleteId === b.id;
                  const renaming = renamingId === b.id;
                  return (
                    <div
                      key={b.id}
                      className={`flex items-center gap-1 rounded-lg px-1.5 py-1 ${
                        isCurrent ? "bg-[var(--glass-fill)]" : ""
                      }`}
                    >
                      {renaming ? (
                        <span className="flex min-w-0 flex-1 items-center gap-1 px-0.5 py-0.5">
                          <input
                            {...FIELDS.renameBoard.name}
                            aria-label={`给画布「${b.name}」改名`}
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleRenameBoard(b.id, renameDraft);
                              }
                              if (e.key === "Escape") setRenamingId(null);
                            }}
                            onBlur={() =>
                              void handleRenameBoard(b.id, renameDraft)
                            }
                            className="min-w-0 flex-1 rounded-md bg-[var(--input-bg)] px-2 py-1 text-sm text-[var(--text)] outline-none ring-1 ring-[var(--input-border)]"
                          />
                          <button
                            type="button"
                            aria-label="保存画布名称"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() =>
                              void handleRenameBoard(b.id, renameDraft)
                            }
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[var(--accent)] text-[var(--accent-ink)]"
                          >
                            <Check size={14} />
                          </button>
                          <button
                            type="button"
                            aria-label="取消改名"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => setRenamingId(null)}
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill)]"
                          >
                            <X size={14} />
                          </button>
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            aria-label={`打开画布「${b.name}」`}
                            onClick={() => void switchBoard(b.id)}
                            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-[var(--glass-fill)]"
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm font-medium text-[var(--text)]">
                                {b.name}
                              </span>
                              <span className="block text-xs text-[var(--dim)]">
                                {b.nodeCount} 个节点 ·{" "}
                                {new Date(b.updatedAt).toLocaleDateString(
                                  "zh-CN",
                                  { month: "numeric", day: "numeric" },
                                )}
                                更新
                              </span>
                            </span>
                            {isCurrent && (
                              <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--accent)]">
                                <Check size={13} /> 当前
                              </span>
                            )}
                          </button>
                          {confirming ? (
                            <span className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                aria-label={`确认删除画布「${b.name}」`}
                                onClick={() => void handleDeleteBoard(b.id)}
                                className="flex h-8 items-center rounded-md bg-[var(--danger)] px-2 text-xs font-semibold text-white"
                              >
                                删除
                              </button>
                              <button
                                type="button"
                                aria-label="取消删除"
                                onClick={() => setConfirmDeleteId(null)}
                                className="flex h-8 w-8 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill)]"
                              >
                                <X size={14} />
                              </button>
                            </span>
                          ) : (
                            <span className="flex shrink-0 items-center">
                              <button
                                type="button"
                                aria-label={`重命名画布「${b.name}」`}
                                onClick={() => {
                                  setConfirmDeleteId(null);
                                  setRenameDraft(b.name);
                                  setRenamingId(b.id);
                                }}
                                className="flex h-8 w-8 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
                              >
                                <Pencil size={14} />
                              </button>
                              {(boardsQuery.data?.boards.length ?? 0) >
                                1 && (
                                <button
                                  type="button"
                                  aria-label={`删除画布「${b.name}」`}
                                  onClick={() => setConfirmDeleteId(b.id)}
                                  className="flex h-8 w-8 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--danger)]"
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  );
                })}
                {boardsQuery.isPending && (
                  <p className="flex items-center gap-2 px-3 py-2 text-xs text-[var(--dim)]">
                    <Loader2 size={12} className="animate-spin" /> 正在读取画布列表…
                  </p>
                )}
              </div>
              <div className="border-t border-[var(--divider)] p-1.5">
                <input
                  {...FIELDS.createBoard.name}
                  aria-label="新画布名称"
                  placeholder="给新画布起名（可留空）"
                  value={newBoardName}
                  onChange={(e) => setNewBoardName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleCreateBoard();
                    }
                  }}
                  className="mb-1.5 w-full rounded-lg bg-[var(--input-bg)] px-3 py-2 text-sm text-[var(--text)] outline-none ring-1 ring-[var(--input-border)] placeholder:text-[var(--dim)]"
                />
                <button
                  type="button"
                  aria-label="新建画布"
                  disabled={creatingBoard}
                  onClick={() => void handleCreateBoard()}
                  className="flex h-10 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--accent-ink)] disabled:opacity-60"
                >
                  {creatingBoard ? (
                    <Loader2 size={15} className="animate-spin" />
                  ) : (
                    <Plus size={15} />
                  )}
                  新建画布
                </button>
              </div>
            </div>
          </>
        )}
      </Rise>

      {/* top-right: view controls. On narrow screens the top-left row
          wraps to two rows (name + library, then warehouse + theme),
          so the pill drops below both rows; from 560px up the header
          fits on one row and the pill returns to the top-right. */}
      <Rise
        y={-14}
        delay={0.07}
        className="absolute right-3 z-20 top-[calc(max(12px,env(safe-area-inset-top))_+_116px)] min-[560px]:top-[max(12px,env(safe-area-inset-top))]"
      >
        <div className="flex items-center gap-0.5 glass rounded-xl p-1">
          <ToolBtn
            label="适应画布"
            onClick={fitView}
          >
            <Maximize size={16} />
          </ToolBtn>
          <ToolBtn
            label={showMinimap ? "隐藏小地图" : "显示小地图"}
            active={showMinimap}
            onClick={() => setShowMinimap((v) => !v)}
          >
            <MapIcon size={16} />
          </ToolBtn>
          <div className="mx-0.5 h-5 w-px bg-[var(--divider)]" />
          <ToolBtn label="缩小" onClick={() => zoomAtScreenCenter(1 / 1.25)}>
            <Minus size={16} />
          </ToolBtn>
          <button
            type="button"
            aria-label="恢复 100% 缩放"
            title="恢复 100%"
            onClick={resetZoom}
            className="h-10 w-12 rounded-lg text-center text-xs font-medium tabular-nums text-[var(--text)] hover:bg-[var(--glass-fill)]"
          >
            {Math.round(viewport.zoom * 100)}%
          </button>
          <ToolBtn label="放大" onClick={() => zoomAtScreenCenter(1.25)}>
            <Plus size={16} />
          </ToolBtn>
        </div>
      </Rise>

      {/* generation panel for a single selected gen node */}
      {singleGenNode && (
        <GenPanel
          revealOrigin={pop && pop.target === "gen" ? pop : null}
          node={singleGenNode}
          job={jobs.find((j) => j.id === singleGenNode.jobId)}
          refs={edges
            .filter((e) => e.toId === singleGenNode.id)
            .map((e) => ({ edge: e, node: nodeById.get(e.fromId) }))
            .filter(
              (r): r is { edge: CanvasEdge; node: CanvasNode } => !!r.node,
            )}
          addableRefs={nodes.filter(
            (n) =>
              n.id !== singleGenNode.id &&
              ((n.type === "image" && !!n.blobKey) ||
                (n.type === "stage" && !!n.blobKey) ||
                (n.type === "video" && !!n.blobKey) ||
                (n.type === "audio" && !!n.blobKey) ||
                (n.type === "gen" && !!n.blobKey)) &&
              !edges.some(
                (e) => e.fromId === n.id && e.toId === singleGenNode.id,
              ),
          )}
          providers={providersQuery.data?.providers ?? []}
          onOpenProviders={() => setProvidersOpen(true)}
          onAddRef={(fromId) => addEdge(fromId, singleGenNode.id)}
          onPatch={patchGenNode}
          onPromptChange={handleTextChange}
          onRemoveRef={(edgeId) => deleteEdge(edgeId)}
          pos={genPanelPos}
          onPosChange={setGenPanelPos}
          onDeriveVideo={(mode) => deriveVideoNode(singleGenNode, mode)}
          onGenerate={() => void startGeneration(singleGenNode)}
          onCancel={() => void cancelGen(singleGenNode)}
          onDownload={() => downloadNode(singleGenNode)}
          onDuplicate={duplicateSelected}
          onDelete={deleteSelected}
        />
      )}

      {/* edge selection bar */}
      {!singleGenNode && selection.length === 0 && selectedEdge && (
        <div
          className="absolute inset-x-0 z-20 flex justify-center px-3"
          style={{
            bottom: "calc(max(12px, env(safe-area-inset-bottom)) + 62px)",
          }}
        >
          <Rise y={12} className="flex items-center gap-1 glass rounded-xl px-2 py-1.5">
            <span className="px-1 text-xs text-[var(--dim)]">已选连线</span>
            <ToolBtn
              label="删除连线"
              danger
              onClick={() => deleteEdge(selectedEdge.id)}
            >
              <Trash2 size={16} />
            </ToolBtn>
          </Rise>
        </div>
      )}

      {/* text node editor */}
      {!singleGenNode && singleTextNode && (
        <div
          className="absolute inset-x-0 z-20 flex justify-center px-3"
          style={{
            bottom: "calc(max(12px, env(safe-area-inset-bottom)) + 124px)",
          }}
        >
          <Rise y={12} className="glass w-full max-w-xl rounded-2xl p-3">
            <label
              htmlFor="text-node-editor"
              className="mb-1.5 block text-xs font-semibold text-[var(--dim)]"
            >
              文本节点（连到生成节点作提示词参考）
            </label>
            <textarea
              id="text-node-editor"
              aria-label="编辑文本节点"
              value={singleTextNode.text ?? ""}
              rows={4}
              onChange={(e) =>
                handleTextChange(singleTextNode.id, e.target.value)
              }
              placeholder="写大纲、台词、说明…"
              className="w-full resize-y rounded-lg bg-[var(--input-bg)] px-3 py-2 text-sm leading-relaxed text-[var(--text)] outline-none ring-1 ring-[var(--input-border)] placeholder:text-[var(--dim)]"
            />
          </Rise>
        </div>
      )}

      {/* selection bar */}
      {!singleGenNode && selection.length > 0 && (
        <div
          className="absolute inset-x-0 z-20 flex justify-center px-3"
          style={{
            bottom: "calc(max(12px, env(safe-area-inset-bottom)) + 62px)",
          }}
        >
          <Rise y={12} className="flex max-w-full flex-wrap items-center justify-center gap-1 glass rounded-xl px-2 py-1.5">
            <span className="px-1 text-xs text-[var(--dim)]">
              已选 {selection.length} 个
            </span>
            {linkTarget && (
              <button
                type="button"
                aria-label={
                  linkExists
                    ? "已连到生成节点，打开生成面板"
                    : "把这张图片连到生成节点作参考"
                }
                onClick={connectImageToGen}
                className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--accent-ink)]"
              >
                <Link2 size={15} />
                {linkExists ? "已作参考 · 去生成" : "连到生成节点"}
              </button>
            )}
            {singleStageNode && (
              <button
                type="button"
                aria-label="打开预演台编辑走位和运镜"
                onClick={() => openStageNode(singleStageNode.id)}
                className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)]"
              >
                <Boxes size={15} />
                打开预演台
              </button>
            )}
            {saveableNode && (
              <button
                type="button"
                aria-label="把这张图片存入素材库，反复使用"
                onClick={() => void saveNodeToLibrary(saveableNode)}
                className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--glass-fill)] px-3 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
              >
                <LibraryBig size={15} />
                存入素材库
              </button>
            )}
            {downloadableNode && (
              <button
                type="button"
                aria-label={`下载这个${
                  downloadableNode.type === "video" ||
                  (downloadableNode.type === "gen" &&
                    (downloadableNode.genKind ?? "image") === "video")
                    ? "视频"
                    : downloadableNode.type === "audio"
                      ? "音频"
                      : "图片"
                }到本机`}
                onClick={() => downloadNode(downloadableNode)}
                className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--glass-fill)] px-3 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
              >
                <Download size={15} />
                下载
              </button>
            )}
            {singleVideoNode?.blobKey && (
              <>
                <button
                  type="button"
                  aria-label="抽取一帧为图片节点"
                  disabled={!!videoToolBusy}
                  onClick={() => {
                    const url = imageUrls[singleVideoNode.blobKey ?? ""];
                    if (!url) return;
                    void runVideoTool(
                      "抽帧",
                      async () => [await extractFrame(url)],
                      "已抽一帧放到画布，可连到生成节点作参考",
                    );
                  }}
                  className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--glass-fill)] px-3 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-50"
                >
                  抽帧
                </button>
                <button
                  type="button"
                  aria-label="逐帧拉片抽取六帧"
                  disabled={!!videoToolBusy}
                  onClick={() => {
                    const url = imageUrls[singleVideoNode.blobKey ?? ""];
                    if (!url) return;
                    void runVideoTool(
                      "逐帧拉片",
                      () => extractFrames(url, 6),
                      "已抽 6 帧放到画布，可逐帧看构图/连作参考",
                    );
                  }}
                  className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--glass-fill)] px-3 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-50"
                >
                  拉片
                </button>
                <button
                  type="button"
                  aria-label="截取前五秒片段"
                  disabled={!!videoToolBusy}
                  onClick={() => {
                    const url = imageUrls[singleVideoNode.blobKey ?? ""];
                    if (!url) return;
                    void runVideoTool(
                      "片段截取",
                      async () => [
                        await trimVideo(url, 0, 5, (label) =>
                          setNotice(`片段截取${label}`),
                        ),
                      ],
                      "已截取前 5 秒放到画布（MP4）",
                    );
                  }}
                  className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--glass-fill)] px-3 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-50"
                >
                  <Scissors size={15} /> 截取5秒
                </button>
                <button
                  type="button"
                  aria-label="分离音频为音频节点"
                  disabled={!!videoToolBusy}
                  onClick={() => {
                    const url = imageUrls[singleVideoNode.blobKey ?? ""];
                    if (!url) return;
                    void runVideoTool(
                      "音视频分离",
                      async () => [
                        await extractAudio(url, (label) =>
                          setNotice(`音视频分离${label}`),
                        ),
                      ],
                      "音频已分离成音频节点放到画布",
                    );
                  }}
                  className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--glass-fill)] px-3 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-50"
                >
                  <AudioLines size={15} /> 分离音频
                </button>
              </>
            )}
            {selectedVideoNodes.length >= 2 && (
              <button
                type="button"
                aria-label="顺序合成选中的视频并导出"
                disabled={!!videoToolBusy}
                onClick={() => {
                  const urls = selectedVideoNodes
                    .map((n) => (n.blobKey ? imageUrls[n.blobKey] : undefined))
                    .filter((u): u is string => !!u);
                  void runVideoTool(
                    "合成导出",
                    async () => [
                      await concatVideos(urls, (label) => setNotice(label)),
                    ],
                    "合成视频已放到画布（MP4），并已开始下载，进度看下载提示/下载中心",
                    (created) => {
                      const node = created[0];
                      if (!node?.blobKey) return;
                      void startDownload({
                        fileName: `合成导出-${node.id.slice(0, 8)}.mp4`,
                        kind: "video",
                        blobKey: node.blobKey,
                        url: imageUrlsRef.current[node.blobKey] ?? null,
                        convertToMp4: true,
                      }).catch(() => {});
                    },
                  );
                }}
                className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
              >
                合成导出（{selectedVideoNodes.length} 段）
              </button>
            )}
            <ToolBtn label="置顶" onClick={() => reorderSelected("front")}>
              <BringToFront size={16} />
            </ToolBtn>
            <ToolBtn label="置底" onClick={() => reorderSelected("back")}>
              <SendToBack size={16} />
            </ToolBtn>
            <ToolBtn label="复制" onClick={duplicateSelected}>
              <Copy size={16} />
            </ToolBtn>
            <ToolBtn label="删除" danger onClick={deleteSelected}>
              <Trash2 size={16} />
            </ToolBtn>
          </Rise>
        </div>
      )}

      {/* bottom toolbar */}
      <Rise
        y={16}
        delay={0.1}
        className="absolute inset-x-0 z-20 flex justify-center px-3"
        style={{ bottom: "max(12px, env(safe-area-inset-bottom))" }}
      >
        <div className="scroll-slim flex items-center gap-1 overflow-x-auto glass rounded-2xl px-2 py-1.5">
          <ToolBtn
            label="选择工具 (V)"
            active={tool === "select" && !spaceDown}
            onClick={() => setTool("select")}
          >
            <MousePointer2 size={17} />
          </ToolBtn>
          <ToolBtn
            label="抓手工具 (H)"
            active={tool === "hand" || spaceDown}
            onClick={() => setTool("hand")}
          >
            <Hand size={17} />
          </ToolBtn>
          <div className="mx-0.5 h-6 w-px shrink-0 bg-[var(--divider)]" />
          <button
            type="button"
            aria-label="上传图片、视频或音频"
            onClick={() => fileInputRef.current?.click()}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
          >
            <ImagePlus size={17} /> 上传
          </button>
          <div className="mx-0.5 h-6 w-px shrink-0 bg-[var(--divider)]" />
          <button
            type="button"
            aria-label="添加生成图片节点"
            onClick={() => addGenNode("image")}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
          >
            <Sparkles size={17} /> 生图
          </button>
          <button
            type="button"
            aria-label="添加生成视频节点"
            onClick={() => addGenNode("video")}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
          >
            <Clapperboard size={17} /> 生视频
          </button>
          <button
            type="button"
            aria-label="打开 3D 预演台"
            onClick={openFreshStageFromCanvas}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
          >
            <Boxes size={17} /> 3D预演台
          </button>
          <button
            type="button"
            aria-label="打开剧情短剧工作台"
            onClick={() => {
              setDramaSeed("");
              setDramaView("library");
              setDramaOpen(true);
            }}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
          >
            <Clapperboard size={17} /> 短剧
          </button>
          <button
            type="button"
            aria-label="打开画布 Agent"
            onClick={() => setAgentOpen(true)}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
          >
            <Bot size={17} /> Agent
          </button>
          <button
            type="button"
            aria-label="打开 Skill 广场"
            onClick={() => setSkillOpen(true)}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
          >
            <Wand2 size={17} /> Skill
          </button>
          <button
            type="button"
            aria-label="添加文本节点"
            onClick={addTextNode}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
          >
            <Type size={17} /> 文本
          </button>
          <div className="mx-0.5 h-6 w-px shrink-0 bg-[var(--divider)]" />
          <ToolBtn
            label="撤销"
            disabled={!undoStack.current.length}
            onClick={undo}
          >
            <Undo2 size={17} />
          </ToolBtn>
          <ToolBtn
            label="重做"
            disabled={!redoStack.current.length}
            onClick={redo}
          >
            <Redo2 size={17} />
          </ToolBtn>
        </div>
      </Rise>

      {/* minimap */}
      {showMinimap && !canvasCovered && (
        <Rise
          y={12}
          delay={0.16}
          className="absolute right-3 z-10 hidden sm:block"
          style={{
            bottom: "calc(max(12px, env(safe-area-inset-bottom)) + 62px)",
          }}
        >
          <Minimap
            nodes={nodes}
            viewport={viewport}
            size={size}
            onJump={jumpTo}
          />
        </Rise>
      )}

      {/* asset library panel */}
      {libraryOpen && (
        <LibraryPanel
          revealOrigin={
            pop && pop.target === "library" ? pop : null
          }
          assets={assetsQuery.data?.assets ?? []}
          loading={assetsQuery.isPending}
          adding={addingAsset}
          onClose={() => setLibraryOpen(false)}
          onUse={(asset) => void placeAsset(asset)}
          onDownload={(asset) => {
            void startDownload({
              fileName: `${sanitizeFileName(asset.name)}.${extFromKey(asset.blobKey, "jpg")}`,
              kind: "image",
              blobKey: asset.blobKey,
              url: asset.url,
            }).catch(() => {});
          }}
          onAddClick={() => libraryFileRef.current?.click()}
          onRename={(id, name) => void renameAsset(id, name)}
          onDelete={(id) => void deleteAsset(id)}
          stageProjects={stageProjectsQuery.data?.projects ?? []}
          onOpenStageProject={(project) =>
            openStageProject(project, "canvas")
          }
          onImportStageProject={importStageProjectToCanvas}
          onDeleteStageProject={(project) =>
            void deleteStageProject(project)
          }
        />
      )}

      {/* warehouse panel */}
      {warehouseOpen && (
        <WarehousePanel
          revealOrigin={
            pop && pop.target === "warehouse" ? pop : null
          }
          items={warehouseQuery.data?.items ?? []}
          loading={warehouseQuery.isPending}
          onClose={() => setWarehouseOpen(false)}
          onUse={(item) => void placeWarehouseItem(item)}
          onDownload={(item) => {
            void startDownload({
              fileName:
                item.kind === "video"
                  ? `生成视频-${item.jobId.slice(-6)}.mp4`
                  : `生成图片-${item.jobId.slice(-6)}.${extFromKey(item.blobKey, "jpg")}`,
              kind: item.kind,
              blobKey: item.blobKey,
              url: item.url,
              convertToMp4: item.kind === "video",
            }).catch(() => {});
          }}
        />
      )}

      {/* Pavo-style home screen. Unmounted while the drama studio is
          open: the GradientASCII WebGL loop + warehouse media wall
          sitting under the glass sheet starved the WebView and
          crashed it mid-production. homeOpen state is kept, so
          closing 短剧 lands back home. */}
      {homeOpen && !dramaOpen && (
        <Home
          boards={boardsQuery.data?.boards ?? []}
          currentBoardId={boardId}
          warehouse={homeWarehouseQuery.data?.items ?? []}
          assets={homeAssets}
          stageProjects={stageProjectsQuery.data?.projects ?? []}
          wallTab={homeWallTab}
          onWallTabChange={setHomeWallTab}
          onOpenStageProject={(project) =>
            openStageProject(project, "home")
          }
          providers={providersQuery.data?.providers ?? []}
          onEnterCanvas={() => setHomeOpen(false)}
          onOpenBoard={(id) => {
            void switchBoard(id);
            setHomeOpen(false);
          }}
          onStageSubmit={homeStageSubmit}
          onOpenStage={openStageFromHome}
          onFreeSubmit={homeFreeSubmit}
          onDramaSubmit={homeDramaSubmit}
          dramaResume={dramaResume}
          previousCrash={previousCrash}
          onDismissCrash={() => {
            clearCrashHistory();
            setPreviousCrash(null);
          }}
          onResumeDrama={() => {
            setDramaSeed("");
            setDramaView("resume");
            setDramaOpen(true);
          }}
          onOpenDramaLibrary={() => {
            setDramaSeed("");
            setDramaView("library");
            setDramaOpen(true);
          }}
          onNewDramaGenre={() => {
            setDramaSeed("");
            setDramaView("new");
            setDramaOpen(true);
          }}
          onOpenProviders={() => setProvidersOpen(true)}
          onOpenBrowser={openBrowser}
          onOpenLibrary={() => {
            setHomeOpen(false);
            setLibraryOpen(true);
          }}
          onOpenWarehouse={() => {
            setHomeOpen(false);
            setWarehouseOpen(true);
          }}
          onPlaceWarehouse={(item) => {
            setHomeOpen(false);
            void placeWarehouseItem(item);
          }}
          onPlaceAsset={(asset) => {
            setHomeOpen(false);
            void placeAsset(asset);
          }}
          onAttach={(files) => {
            setHomeOpen(false);
            void uploadFiles(files);
          }}
        />
      )}

      {dramaOpen && (
        <ErrorBoundary label="剧情短剧工作台">
          <DramaStudio
            key={dramaView}
            initialSource={dramaSeed}
            initialView={dramaView}
            providers={providersQuery.data?.providers ?? []}
            boardId={boardId}
            onOpenProviders={() => setProvidersOpen(true)}
            onClose={() => {
              setDramaOpen(false);
              void dramaSessionsQuery.refetch();
            }}
          />
        </ErrorBoundary>
      )}

      {agentOpen && (
        <AgentPanel
          providers={providersQuery.data?.providers ?? []}
          context={nodes
            .slice(0, 30)
            .map(
              (n) =>
                `- ${n.type}${n.type === "gen" ? `/${n.genKind ?? "image"}` : ""}: ${(n.text ?? "").slice(0, 80)}`,
            )
            .join("\n")}
          onClose={() => setAgentOpen(false)}
          onApply={(plan) => {
            applyAgentPlan(plan);
            setAgentOpen(false);
          }}
        />
      )}

      {skillOpen && (
        <SkillPanel
          onClose={() => setSkillOpen(false)}
          onUse={useSkill}
          hasGenSelected={!!singleGenNode}
          onStyle={(style) => {
            if (!singleGenNode) return;
            const cur = (singleGenNode.text ?? "").trim();
            handleTextChange(
              singleGenNode.id,
              cur ? `${cur}。风格：${style.prompt}` : `风格：${style.prompt}`,
            );
            setSkillOpen(false);
            setNotice(`已把「${style.name}」风格追加到生成节点提示词`);
          }}
        />
      )}

      {/* external model-API platforms （模型 API) */}
      {providersOpen && (
        <ProvidersPanel
          providers={providersQuery.data?.providers ?? []}
          loading={providersQuery.isPending}
          initialExpandedId={providersExpandId}
          onClose={() => {
            setProvidersOpen(false);
            setProvidersExpandId(null);
          }}
          onChanged={() => void providersQuery.refetch()}
        />
      )}

      {/* 空间内浏览器 + Google Flow: stays mounted once opened so
          the page and the user's login session persist. */}
      {browserMounted && (
        <BrowserPanel
          hidden={!browserOpen}
          providers={providersQuery.data?.providers ?? []}
          boardId={boardId}
          onPlaceMedia={(media) => void placeImportedMedia(media)}
          onClose={() => setBrowserOpen(false)}
          onOpenGeminiConfig={() => {
            setBrowserOpen(false);
            setProvidersExpandId("gemini");
            setProvidersOpen(true);
          }}
          onCreateGenNode={(kind) => {
            const gemini = (providersQuery.data?.providers ?? []).find(
              (p) => p.presetId === "gemini",
            );
            setBrowserOpen(false);
            setHomeOpen(false);
            addGenNode(kind, gemini?.config?.id ?? null);
            setNotice(
              gemini?.config
                ? `已新建${kind === "image" ? "生图" : "生视频"}节点，引擎已选 ${gemini.config.name}，写提示词点生成即可`
                : "已新建节点。还没填 Gemini Key，点左上角「模型 API」填好后在节点引擎里选它",
            );
          }}
          onImportFiles={(files) => {
            // Flow credits loop: finished media downloaded from
            // Flow lands straight on the canvas via the normal
            // upload path (image node / MP4 video node).
            setBrowserOpen(false);
            setHomeOpen(false);
            setNotice(`正在把 ${files.length} 个成品导入画布…`);
            void uploadFiles(files);
          }}
        />
      )}

      {/* 3D 预演台： its own workspace over everything — entering a
          prompt lands here, not on the canvas. */}
      {stageSession && (
        <StageErrorBoundary
          key={stageSession.key}
          onRecover={() => {
            const marker = readStageRecovery();
            openStageSession({
              projectId: stageSession.projectId,
              nodeId: stageSession.nodeId,
              scene: marker?.scene
                ? parseStageScene(marker.scene)
                : stageSession.scene,
              description: marker?.description ?? stageSession.description,
              providerId: marker?.providerId ?? stageSession.providerId,
              resume: marker ?? stageSession.resume ?? null,
              returnTo: stageSession.returnTo,
            });
          }}
          onClose={() => {
            dismissStageRecovery(
              stageSession.resume?.jobId ??
                readStageRecovery()?.jobId ??
                null,
            );
            clearStageRecovery();
            setStageSession(null);
            setHomeOpen(true);
          }}
        >
          <Stage3D
            key={stageSession.key}
            initialScene={stageSession.scene}
            assets={assetsQuery.data?.assets ?? []}
            providers={providersQuery.data?.providers ?? []}
            initialDescription={stageSession.description}
            initialProviderId={stageSession.providerId}
            initialResume={stageSession.resume ?? null}
            onClose={closeStage}
            onSaveToLibrary={saveStageToLibrary}
            onExport={(kind, scene, blobs, character) =>
              void exportStage(kind, scene, blobs, character)
            }
          />
        </StageErrorBoundary>
      )}

      {/* notice */}
      {notice && (
        <div
          key={notice}
          className="toast-in pointer-events-none absolute inset-x-0 z-30 flex justify-center px-4"
          style={{ top: "calc(max(12px, env(safe-area-inset-top)) + 52px)" }}
        >
          <div className="flex items-center gap-2 rounded-xl border border-[var(--danger)]/50 bg-[var(--notice-bg)] px-3 py-2 text-sm text-[var(--notice-text)] shadow-xl backdrop-blur-xl">
            <AlertCircle size={15} />
            {notice}
          </div>
        </div>
      )}

      {/* unified download toasts + 下载中心 (above home/drama) */}
      <DownloadOverlay />

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/mp4,video/webm,video/quicktime,audio/*"
        multiple
        aria-label="选择要上传的图片或视频"
        className="hidden"
        onChange={(e) => {
          void uploadFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <input
        ref={libraryFileRef}
        type="file"
        accept="image/*"
        multiple
        aria-label="选择要加入素材库的人物图片"
        className="hidden"
        onChange={(e) => {
          void addAssetFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
    </div>
  );
}

type AssetCollection = LibraryAsset["collection"];

/** File extension carried by a blob key ("….png" → "png"), else fallback. */
function extFromKey(key: string | null | undefined, fallback: string): string {
  const m = key?.match(/\.([a-z0-9]{2,5})$/i);
  return m?.[1] ? m[1].toLowerCase() : fallback;
}

/** Make a user-facing name safe to use as a download file name. */
function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return cleaned || "图片";
}

// The library is split into independent groups shown as tabs: the
// user's own material first, then the three imported hongye007
// reference groups （动作 / 衣服 / 人物）, which never mix with the
// user's own entries or with each other.
const COLLECTION_TABS: { key: AssetCollection; label: string }[] = [
  { key: "mine", label: "我的素材" },
  { key: "pose", label: "动作" },
  { key: "costume", label: "衣服" },
  { key: "character", label: "人物" },
];

function LibraryPanel({
  revealOrigin,
  assets,
  loading,
  adding,
  onClose,
  onUse,
  onDownload,
  onAddClick,
  onRename,
  onDelete,
  stageProjects,
  onOpenStageProject,
  onImportStageProject,
  onDeleteStageProject,
}: {
  revealOrigin: PopOrigin | null;
  assets: LibraryAsset[];
  loading: boolean;
  adding: boolean;
  onClose: () => void;
  onUse: (asset: LibraryAsset) => void;
  onDownload: (asset: LibraryAsset) => void;
  onAddClick: () => void;
  onRename: (assetId: number, name: string) => void;
  onDelete: (assetId: number) => void;
  /** 3D 预演台 animations: saved here by default, not on a canvas. */
  stageProjects: StageProject[];
  onOpenStageProject: (project: StageProject) => void;
  onImportStageProject: (project: StageProject) => void;
  onDeleteStageProject: (project: StageProject) => void;
}) {
  const revealRef = usePopReveal(revealOrigin);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editName, setEditName] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(
    null,
  );
  const [tab, setTab] = useState<AssetCollection | "stage">("mine");
  const [confirmDeleteStageId, setConfirmDeleteStageId] = useState<number | null>(null);

  const groups: Record<AssetCollection, LibraryAsset[]> = {
    mine: assets.filter((a) => a.collection === "mine"),
    pose: assets.filter((a) => a.collection === "pose"),
    costume: assets.filter((a) => a.collection === "costume"),
    character: assets.filter((a) => a.collection === "character"),
  };
  // An imported group only earns a tab once it holds something; if the
  // active group empties out (everything deleted), fall back to 我的素材.
  const visibleTabs: { key: AssetCollection | "stage"; label: string; count: number }[] = [
    ...COLLECTION_TABS.filter(
      (t) => t.key === "mine" || groups[t.key].length > 0,
    ).map((t) => ({ ...t, count: groups[t.key].length })),
    // 预演动画 always has a tab: it is where a finished previs
    // lives by default, so the home for it must be findable even
    // before the first one is made.
    { key: "stage" as const, label: "预演动画", count: stageProjects.length },
  ];
  const activeTab: AssetCollection | "stage" =
    tab === "stage" || tab === "mine" || groups[tab].length > 0
      ? tab
      : "mine";
  const shown = activeTab === "stage" ? [] : groups[activeTab];
  const countText =
    activeTab === "stage"
      ? `${stageProjects.length} 个预演动画`
      : activeTab === "pose"
        ? `${shown.length} 个姿势`
        : activeTab === "costume"
          ? `${shown.length} 套衣服`
          : `${shown.length} 个人物`;

  const commitRename = (asset: LibraryAsset) => {
    const name = editName.trim();
    setEditingId(null);
    if (name && name !== asset.name) onRename(asset.id, name);
  };

  return (
    <div
      className="absolute left-3 z-20 top-[calc(max(12px,env(safe-area-inset-top))_+_170px)] min-[560px]:top-[calc(max(12px,env(safe-area-inset-top))_+_60px)]"
    >
      <div
        ref={revealRef}
        className="scroll-slim max-h-[62dvh] w-[min(88vw,330px)] overflow-y-auto glass rounded-2xl p-3"
      >
        <div className="mb-2 flex items-center gap-2">
          <LibraryBig size={16} className="shrink-0 text-[var(--accent)]" />
          <span className="text-sm font-semibold text-[var(--text)]">
            素材库
          </span>
          <span className="text-xs text-[var(--dim)]">
            {countText}
          </span>
          <button
            type="button"
            aria-label="关闭素材库"
            onClick={onClose}
            className="ml-auto flex h-8 w-8 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
          >
            <X size={15} />
          </button>
        </div>

        {visibleTabs.length > 1 && (
          <div
            className="mb-2 flex flex-wrap gap-1"
            role="tablist"
            aria-label="素材分组"
          >
            {visibleTabs.map((t) => (
              <PillTab
                key={t.key}
                role="tab"
                ariaSelected={activeTab === t.key}
                ariaLabel={`${t.label}分组，共 ${t.count} 个`}
                active={activeTab === t.key}
                pillId="library-tab"
                pillClassName="bg-[var(--accent)]"
                onClick={() => {
                  setTab(t.key);
                  setEditingId(null);
                  setConfirmDeleteId(null);
                }}
                className={`flex h-8 items-center rounded-lg px-2.5 text-xs font-medium transition-colors ${
                  activeTab === t.key
                    ? "text-[var(--accent-ink)]"
                    : "bg-[var(--glass-fill)] text-[var(--dim)] hover:text-[var(--text)]"
                }`}
              >
                {t.label}
                <span className="text-[10px] opacity-75">{t.count}</span>
              </PillTab>
            ))}
          </div>
        )}

        {loading ? (
          <p className="flex items-center gap-2 py-3 text-xs text-[var(--dim)]">
            <Loader2 size={12} className="animate-spin" /> 正在读取素材库…
          </p>
        ) : activeTab === "stage" ? (
          stageProjects.length === 0 ? (
            <p className="py-2 text-xs leading-relaxed text-[var(--dim)]">
              还没有预演动画。在首页切到「3D 预演台」输入提示词，动画在预演台里做好后默认存到这里，不进画布；要用时再从这里导入画布。
            </p>
          ) : (
            <>
              <Stagger step={0.04} className="grid grid-cols-2 gap-2">
                {stageProjects.map((project) => (
                  <Item key={project.id} className="min-w-0">
                    <button
                      type="button"
                      aria-label={`在预演台打开预演动画「${project.name}」`}
                      title={`在预演台打开「${project.name}」`}
                      onClick={() => onOpenStageProject(project)}
                      className="relative block w-full overflow-hidden rounded-lg bg-[var(--thumb-bg)] ring-1 ring-[var(--media-ring)] transition hover:ring-[var(--accent)]"
                    >
                      {project.coverUrl ? (
                        <CanvasImage
                          src={project.coverUrl}
                          alt={project.name}
                          variant="thumb"
                          loading="lazy"
                          className="relative block w-full"
                          imgClassName="aspect-[4/3] w-full object-cover"
                        />
                      ) : (
                        <span className="flex aspect-[4/3] w-full items-center justify-center text-[var(--accent)]">
                          <Boxes size={26} />
                        </span>
                      )}
                      <span className="absolute left-1 top-1 rounded-md bg-black/65 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                        预演动画
                      </span>
                    </button>
                    <span
                      className="mt-1 block truncate text-xs text-[var(--text)]"
                      title={project.prompt || project.name}
                    >
                      {project.name}
                    </span>
                    <span className="flex items-center gap-1">
                      <button
                        type="button"
                        aria-label={`导入预演动画「${project.name}」到画布`}
                        onClick={() => onImportStageProject(project)}
                        className="flex h-7 flex-1 items-center justify-center rounded-md bg-[var(--glass-fill)] px-1 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                      >
                        导入画布
                      </button>
                      {confirmDeleteStageId === project.id ? (
                        <button
                          type="button"
                          aria-label={`确认删除预演动画「${project.name}」`}
                          onClick={() => {
                            setConfirmDeleteStageId(null);
                            onDeleteStageProject(project);
                          }}
                          className="flex h-7 shrink-0 items-center rounded-md bg-[var(--danger)] px-1.5 text-[11px] font-semibold text-white"
                        >
                          删除
                        </button>
                      ) : (
                        <button
                          type="button"
                          aria-label={`删除预演动画「${project.name}」`}
                          onClick={() => setConfirmDeleteStageId(project.id)}
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--danger)]"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </span>
                  </Item>
                ))}
              </Stagger>
              <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
                点封面进预演台重播、继续改；点「导入画布」才把预演台放到当前画布，素材库里保留一份。
              </p>
            </>
          )
        ) : shown.length === 0 ? (
          <p className="py-2 text-xs leading-relaxed text-[var(--dim)]">
            {activeTab === "mine"
              ? "素材库还是空的。点下方「添加人物」上传一张角色图，之后在任何画布上点一下就能放出来作生成参考，不用每次重新传图。"
              : activeTab === "pose"
                ? "动作分组是空的。导入的姿势参考图单独放在这里，和你自己的素材分开。"
                : activeTab === "costume"
                  ? "衣服分组是空的。导入的服饰套装图单独放在这里，和你自己的素材分开。"
                  : "人物分组是空的。导入的人物参考图单独放在这里，和你自己的素材分开。"}
          </p>
        ) : (
          <>
            <Stagger key={activeTab} step={0.025} className="grid grid-cols-3 gap-2">
              {shown.map((a) => (
                <Item key={a.id} className="min-w-0">
                  <button
                    type="button"
                    aria-label={`把「${a.name}」放到画布`}
                    title={`把「${a.name}」放到画布`}
                    onClick={() => onUse(a)}
                    className="block w-full overflow-hidden rounded-lg bg-[var(--thumb-bg)] ring-1 ring-[var(--media-ring)] transition hover:ring-[var(--accent)]"
                  >
                    <CanvasImage
                      src={a.url}
                      alt={a.name}
                      variant="thumb"
                      loading="lazy"
                      className="relative block w-full"
                      imgClassName="aspect-square w-full object-cover"
                    />
                  </button>
                  {editingId === a.id ? (
                    <span className="mt-1 flex items-center gap-0.5">
                      <input
                        {...FIELDS.renameAsset.name}
                        aria-label="素材名称"
                        autoFocus
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitRename(a);
                          if (e.key === "Escape") setEditingId(null);
                        }}
                        className="h-8 min-w-0 flex-1 rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-1.5 text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
                      />
                      <button
                        type="button"
                        aria-label="保存名称"
                        onClick={() => commitRename(a)}
                        className="flex h-8 w-7 shrink-0 items-center justify-center rounded-md text-[var(--accent)] hover:bg-[var(--glass-fill)]"
                      >
                        <Check size={13} />
                      </button>
                    </span>
                  ) : (
                    <span className="mt-1 block">
                      <span
                        className="block truncate text-xs text-[var(--text)]"
                        title={a.name}
                      >
                        {a.name}
                      </span>
                      <span className="flex items-center justify-end gap-0.5">
                        <button
                          type="button"
                          aria-label={`下载「${a.name}」到本机`}
                          onClick={() => onDownload(a)}
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
                        >
                          <Download size={12} />
                        </button>
                        <button
                          type="button"
                          aria-label={`给「${a.name}」改名`}
                          onClick={() => {
                            setEditingId(a.id);
                            setEditName(a.name);
                            setConfirmDeleteId(null);
                          }}
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
                        >
                          <Pencil size={12} />
                        </button>
                        {confirmDeleteId === a.id ? (
                          <button
                            type="button"
                            aria-label={`确认删除「${a.name}」`}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              onDelete(a.id);
                            }}
                            className="flex h-7 shrink-0 items-center rounded-md bg-[var(--danger)] px-1.5 text-[11px] font-semibold text-white"
                          >
                            删除
                          </button>
                        ) : (
                          <button
                            type="button"
                            aria-label={`删除「${a.name}」`}
                            onClick={() => setConfirmDeleteId(a.id)}
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--danger)]"
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </span>
                    </span>
                  )}
                </Item>
              ))}
            </Stagger>
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
              {activeTab === "mine"
                ? "点图片放到画布，再从图片两侧的圆点拖一条线到生成节点就能作参考。名字旁的下载图标可以把图片存到本机。删除人物不会影响已经放到画布上的图。"
                : activeTab === "pose"
                  ? "点图片放到画布，再从图片两侧的圆点拖一条线到生成节点就能作姿势参考。删除不会影响已经放到画布上的图。"
                  : activeTab === "costume"
                    ? "点图片放到画布，再从图片两侧的圆点拖一条线到生成节点就能作服饰参考。删除不会影响已经放到画布上的图。"
                    : "点图片放到画布，再从图片两侧的圆点拖一条线到生成节点就能作人物参考。删除不会影响已经放到画布上的图。"}
            </p>
          </>
        )}

        {activeTab === "mine" && (
          <button
            type="button"
            aria-label="添加人物到素材库"
            disabled={adding}
            onClick={onAddClick}
            className="mt-2.5 flex h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--accent-ink)] disabled:opacity-60"
          >
            {adding ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <Plus size={15} />
            )}
            添加人物
          </button>
        )}
      </div>
    </div>
  );
}

type WarehouseFilter = "all" | "image" | "video";

const WAREHOUSE_TABS: { key: WarehouseFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "image", label: "图片" },
  { key: "video", label: "视频" },
];

// The warehouse （仓库）: every finished generation result from every
// board, newest first — the counterpart to the 素材库 (which holds
// material the user brings in). Tapping an entry places it on the
// current board as an ordinary media node; entries are never consumed,
// so the same result can be placed again later or on another board.
function WarehousePanel({
  revealOrigin,
  items,
  loading,
  onClose,
  onUse,
  onDownload,
}: {
  revealOrigin: PopOrigin | null;
  items: WarehouseItem[];
  loading: boolean;
  onClose: () => void;
  onUse: (item: WarehouseItem) => void;
  onDownload: (item: WarehouseItem) => void;
}) {
  const revealRef = usePopReveal(revealOrigin);
  const [filter, setFilter] = useState<WarehouseFilter>("all");
  const counts = {
    all: items.length,
    image: items.filter((i) => i.kind === "image").length,
    video: items.filter((i) => i.kind === "video").length,
  };
  const shown =
    filter === "all" ? items : items.filter((i) => i.kind === filter);

  return (
    <div className="absolute left-3 z-20 top-[calc(max(12px,env(safe-area-inset-top))_+_170px)] min-[560px]:top-[calc(max(12px,env(safe-area-inset-top))_+_60px)]">
      <div
        ref={revealRef}
        className="scroll-slim max-h-[62dvh] w-[min(88vw,330px)] overflow-y-auto glass rounded-2xl p-3"
      >
        <div className="mb-2 flex items-center gap-2">
          <Warehouse size={16} className="shrink-0 text-[var(--accent)]" />
          <span className="text-sm font-semibold text-[var(--text)]">
            仓库
          </span>
          <span className="text-xs text-[var(--dim)]">
            {items.length} 条成品
          </span>
          <button
            type="button"
            aria-label="关闭仓库"
            onClick={onClose}
            className="ml-auto flex h-8 w-8 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
          >
            <X size={15} />
          </button>
        </div>

        <div
          className="mb-2 flex flex-wrap gap-1"
          role="tablist"
          aria-label="仓库筛选"
        >
          {WAREHOUSE_TABS.map((t) => (
            <PillTab
              key={t.key}
              role="tab"
              ariaSelected={filter === t.key}
              ariaLabel={`${t.label}，共 ${counts[t.key]} 条`}
              active={filter === t.key}
              pillId="warehouse-tab"
              pillClassName="bg-[var(--accent)]"
              onClick={() => setFilter(t.key)}
              className={`flex h-8 items-center rounded-lg px-2.5 text-xs font-medium transition-colors ${
                filter === t.key
                  ? "text-[var(--accent-ink)]"
                  : "bg-[var(--glass-fill)] text-[var(--dim)] hover:text-[var(--text)]"
              }`}
            >
              {t.label}
              <span className="text-[10px] opacity-75">{counts[t.key]}</span>
            </PillTab>
          ))}
        </div>

        {loading ? (
          <p className="flex items-center gap-2 py-3 text-xs text-[var(--dim)]">
            <Loader2 size={12} className="animate-spin" /> 正在读取仓库…
          </p>
        ) : shown.length === 0 ? (
          <p className="py-2 text-xs leading-relaxed text-[var(--dim)]">
            {items.length === 0
              ? "仓库还是空的。在画布上用「生图 / 生视频」生成图片和视频后，成品会自动收进这里，之后随时能再放回任何画布，不用重新生成。"
              : filter === "video"
                ? "还没有生成过的视频。用「生视频」生成完成后会自动收进这里。"
                : "还没有生成过的图片。用「生图」生成完成后会自动收进这里。"}
          </p>
        ) : (
          <>
            <Stagger key={filter} step={0.025} className="grid grid-cols-3 gap-2">
              {shown.map((item) => (
                <Item key={item.jobId} className="min-w-0">
                  <button
                    type="button"
                    aria-label={`把生成的${item.kind === "video" ? "视频" : "图片"}「${item.prompt}」放到画布`}
                    title={item.prompt}
                    onClick={() => onUse(item)}
                    className="relative block w-full overflow-hidden rounded-lg bg-[var(--thumb-bg)] ring-1 ring-[var(--media-ring)] transition hover:ring-[var(--accent)]"
                  >
                    {item.kind === "video" && item.thumbUrl ? (
                      <CanvasImage
                        src={item.thumbUrl}
                        alt={item.prompt}
                        variant="thumb"
                        loading="lazy"
                        className="relative block w-full"
                        imgClassName="aspect-square w-full object-cover"
                      />
                    ) : item.kind === "video" ? (
                      <CanvasVideoThumb
                        src={item.url}
                        label={item.prompt}
                        className="pointer-events-none aspect-square w-full object-cover"
                      />
                    ) : (
                      <CanvasImage
                        src={item.thumbUrl ?? item.url}
                        alt={item.prompt}
                        variant="thumb"
                        loading="lazy"
                        className="relative block w-full"
                        imgClassName="aspect-square w-full object-cover"
                      />
                    )}
                    <span className="absolute bottom-1 left-1 flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white">
                      {item.kind === "video" ? (
                        <>
                          <Clapperboard size={10} /> 视频
                          {item.durationSec ? ` · ${item.durationSec}s` : ""}
                        </>
                      ) : (
                        <>图片 · {item.aspect}</>
                      )}
                    </span>
                  </button>
                  <span
                    className="mt-1 block truncate text-[11px] leading-snug text-[var(--text)]"
                    title={item.prompt}
                  >
                    {item.prompt}
                  </span>
                  {item.providerName && (
                    <span
                      className="flex items-center gap-1 text-[10px] leading-snug text-[var(--accent)]"
                      title={`${item.providerName}${item.model ? ` · ${item.model}` : ""}`}
                    >
                      <ProviderLogo
                        src={logoForProviderName(item.providerName)}
                        name={item.providerName}
                        size={13}
                      />
                      <span className="min-w-0 truncate">
                        {item.providerName}
                        {item.model ? ` · ${item.model}` : ""}
                      </span>
                    </span>
                  )}
                  <span className="mt-0.5 flex items-center gap-1">
                    <span className="min-w-0 flex-1 truncate text-[10px] text-[var(--dim)]">
                      {new Date(item.createdAt).toLocaleDateString("zh-CN", {
                        month: "numeric",
                        day: "numeric",
                      })}{" "}
                      {new Date(item.createdAt).toLocaleTimeString("zh-CN", {
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      })}
                      {" · "}
                      {item.boardName}
                    </span>
                    <button
                      type="button"
                      aria-label={`下载这个${item.kind === "video" ? "视频" : "图片"}到本机`}
                      onClick={() => onDownload(item)}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
                    >
                      <Download size={12} />
                    </button>
                  </span>
                </Item>
              ))}
            </Stagger>
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
              点任意一条就把它放到当前画布中间，按画布上现有的大小落地；同一条可以反复取用。日期旁的下载图标可以把成品存到本机。成品按生成时间从新到旧排列，最多显示最近
              300 条。
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function refNodeLabel(n: CanvasNode): string {
  if (n.type === "image") return "图片";
  if (n.type === "video") return "视频";
  if (n.type === "stage") return "3D预演";
  return (n.genKind ?? "image") === "video" ? "生成视频" : "生成图片";
}

/** 多镜头分镜时间轴编辑：rows of 起止秒 + 镜头描述, written into the
 * prompt as a 【分镜时间轴】 block the Video 2 segment follows with
 * in-segment cuts. Re-applying replaces the previous block. */
function ShotTimelineEditor({
  duration,
  disabled,
  onApply,
}: {
  duration: number;
  disabled: boolean;
  onApply: (block: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<{ from: number; to: number; text: string }[]>(
    () => {
      const third = Math.max(1, Math.round(duration / 3));
      return [
        { from: 0, to: third, text: "镜头1 全景交代场景，人物入画" },
        { from: third, to: third * 2, text: "镜头2 中景对话/动作推进" },
        { from: third * 2, to: duration, text: "镜头3 近景反应，钩子收尾" },
      ];
    },
  );
  const patchRow = (i: number, patch: Partial<(typeof rows)[number]>) =>
    setRows((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="mt-2">
      <button
        type="button"
        aria-label="编辑多镜头分镜时间轴"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
      >
        <Clapperboard size={13} /> 多镜头分镜时间轴
        <span className="text-[var(--dim)]">段内切镜 · {duration} 秒</span>
      </button>
      {open && (
        <div className="mt-1.5 space-y-1.5 rounded-xl bg-[var(--glass-fill)] p-2">
          {rows.map((r, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <input
                aria-label={`镜头 ${i + 1} 起始秒`}
                type="number"
                min={0}
                max={duration}
                value={r.from}
                disabled={disabled}
                onChange={(e) =>
                  patchRow(i, { from: Number(e.target.value) || 0 })
                }
                className="h-8 w-14 rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-1.5 text-xs text-[var(--text)] outline-none"
              />
              <span className="text-xs text-[var(--dim)]">–</span>
              <input
                aria-label={`镜头 ${i + 1} 结束秒`}
                type="number"
                min={0}
                max={duration}
                value={r.to}
                disabled={disabled}
                onChange={(e) =>
                  patchRow(i, { to: Number(e.target.value) || 0 })
                }
                className="h-8 w-14 rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-1.5 text-xs text-[var(--text)] outline-none"
              />
              <span className="text-xs text-[var(--dim)]">s</span>
              <input
                aria-label={`镜头 ${i + 1} 描述`}
                value={r.text}
                disabled={disabled}
                onChange={(e) => patchRow(i, { text: e.target.value })}
                className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-2 text-xs text-[var(--text)] outline-none"
              />
              <button
                type="button"
                aria-label={`删除镜头 ${i + 1}`}
                disabled={disabled || rows.length <= 1}
                onClick={() =>
                  setRows((prev) => prev.filter((_, j) => j !== i))
                }
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
              >
                <X size={13} />
              </button>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-label="添加一个镜头"
              disabled={disabled || rows.length >= 8}
              onClick={() =>
                setRows((prev) => [
                  ...prev,
                  {
                    from: prev[prev.length - 1]?.to ?? 0,
                    to: duration,
                    text: `镜头${prev.length + 1} `,
                  },
                ])
              }
              className="flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
            >
              <Plus size={13} /> 加镜头
            </button>
            <button
              type="button"
              aria-label="把分镜时间轴写入提示词"
              disabled={disabled}
              onClick={() => {
                const block =
                  "【分镜时间轴】" +
                  rows
                    .filter((r) => r.text.trim())
                    .map((r) => `${r.from}-${r.to}s ${r.text.trim()}`)
                    .join("；") +
                  "。段内按此切镜，一条生成完成，人物场景跨镜一致。";
                onApply(block);
                setOpen(false);
              }}
              className="flex h-8 items-center rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--accent-ink)] disabled:opacity-40"
            >
              写入提示词
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function GenPanel({
  revealOrigin,
  node,
  job,
  refs,
  addableRefs,
  providers,
  onOpenProviders,
  onAddRef,
  onPatch,
  onPromptChange,
  onRemoveRef,
  pos,
  onPosChange,
  onDeriveVideo,
  onGenerate,
  onCancel,
  onDownload,
  onDuplicate,
  onDelete,
}: {
  revealOrigin: PopOrigin | null;
  node: CanvasNode;
  job?: GenJob;
  refs: { edge: CanvasEdge; node: CanvasNode }[];
  addableRefs: CanvasNode[];
  providers: ProviderEntry[];
  onOpenProviders: () => void;
  onAddRef: (fromId: string) => void;
  onPatch: (id: string, patch: Partial<CanvasNode>) => void;
  onPromptChange: (id: string, text: string) => void;
  onRemoveRef: (edgeId: string) => void;
  pos: { x: number; y: number } | null;
  onPosChange: (pos: { x: number; y: number } | null) => void;
  onDeriveVideo: (mode: "extend" | "edit") => void;
  onGenerate: () => void;
  onCancel: () => void;
  onDownload: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const revealRef = usePopReveal(revealOrigin);
  const kind = node.genKind ?? "image";
  const aspect = (node.aspect ?? "16:9") as Aspect;
  const duration = node.durationSec ?? 5;
  const resolution = nodeResolution(node, kind);
  const status = node.genStatus ?? "idle";
  const generating = status === "generating";
  const prompt = node.text ?? "";
  const promptEmpty = !prompt.trim();
  // Generation engine: null providerId = Muse built-in (default);
  // otherwise a saved external platform config that supports this
  // node's kind. A providerId pointing at a deleted config or a
  // platform without this kind stays visible as a warning instead of
  // silently falling back.
  const engineOptions = providers.filter(
    (p) =>
      p.config &&
      (kind === "image" ? p.supportsImage : p.supportsVideo),
  );
  const selectedEngine = engineOptions.find(
    (p) => p.config?.id === node.providerId,
  );
  const engineMissing =
    node.providerId != null && !selectedEngine;

  // Tick while generating so the "已等待" readout stays current.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!generating) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 20000);
    return () => window.clearInterval(t);
  }, [generating]);
  const waitedMs = generating && job ? nowMs - job.createdAt : null;
  const waitedLong = waitedMs != null && waitedMs > 12 * 60 * 1000;

  const setKind = (k: "image" | "video") => {
    if (k === kind || generating) return;
    onPatch(node.id, {
      genKind: k,
      blobKey: null,
      genStatus: "idle",
      genError: null,
      jobId: null,
      durationSec: k === "video" ? duration : node.durationSec,
    });
  };

  const setAspect = (a: Aspect) => {
    if (generating) return;
    // The window follows the chosen aspect ALWAYS — including when the
    // node already holds a result. Previously a node with a result
    // kept its old box, so switching 16:9 → 9:16 and regenerating put
    // a portrait video in a landscape window with black bars on both
    // sides. Refit around the center, preserving the window's current
    // long edge so a manually enlarged node keeps its size and only
    // changes orientation.
    const { w, h } = refitBoxToRatio(node, aspectRatio(a));
    onPatch(node.id, {
      aspect: a,
      w,
      h,
      x: node.x + (node.w - w) / 2,
      y: node.y + (node.h - h) / 2,
    });
  };

  const chipCls = (active: boolean) =>
    `flex h-8 shrink-0 items-center rounded-lg px-2.5 text-xs font-medium transition ${
      active
        ? "bg-[var(--accent)] text-[var(--accent-ink)]"
        : "bg-[var(--glass-fill)] text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
    } disabled:opacity-40`;

  // --- draggable positioning -------------------------------------------------
  // The panel docks on the right by default (pos === null). Dragging its
  // header moves it anywhere on screen; the position is clamped so the
  // panel can never be dragged off-screen, and a window resize re-clamps
  // it. Double-clicking the header returns it to the default dock.
  const panelRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    startCX: number;
    startCY: number;
    origX: number;
    origY: number;
    w: number;
    h: number;
    pw: number;
    ph: number;
  } | null>(null);

  const clampPos = useCallback(
    (x: number, y: number, w: number, h: number, pw: number, ph: number) => ({
      x: Math.min(Math.max(4, x), Math.max(4, pw - w - 4)),
      y: Math.min(Math.max(4, y), Math.max(4, ph - h - 4)),
    }),
    [],
  );

  // Keep a dragged panel on screen when the window shrinks.
  useEffect(() => {
    if (!pos) return;
    const onResize = () => {
      const panel = panelRef.current;
      const parent = panel?.parentElement;
      if (!panel || !parent) return;
      const pr = parent.getBoundingClientRect();
      const next = clampPos(
        pos.x,
        pos.y,
        panel.offsetWidth,
        panel.offsetHeight,
        pr.width,
        pr.height,
      );
      if (next.x !== pos.x || next.y !== pos.y) onPosChange(next);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [pos, clampPos, onPosChange]);

  const onHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Buttons inside the header keep their own taps.
    if ((e.target as HTMLElement).closest("button")) return;
    const panel = panelRef.current;
    const parent = panel?.parentElement;
    if (!panel || !parent) return;
    const pr = parent.getBoundingClientRect();
    const r = panel.getBoundingClientRect();
    dragRef.current = {
      startCX: e.clientX,
      startCY: e.clientY,
      origX: r.left - pr.left,
      origY: r.top - pr.top,
      w: r.width,
      h: r.height,
      pw: pr.width,
      ph: pr.height,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    onPosChange(
      clampPos(
        d.origX + (e.clientX - d.startCX),
        d.origY + (e.clientY - d.startCY),
        d.w,
        d.h,
        d.pw,
        d.ph,
      ),
    );
  };
  const endHeaderDrag = () => {
    dragRef.current = null;
  };

  return (
    <div
      ref={panelRef}
      className="absolute z-20"
      style={
        pos
          ? { left: pos.x, top: pos.y }
          : {
              right: "max(12px, env(safe-area-inset-right))",
              top: "50%",
              transform: "translateY(-50%)",
            }
      }
    >
      <div
        ref={revealRef}
        className="scroll-slim max-h-[85dvh] w-[min(94vw,560px)] overflow-y-auto glass rounded-2xl p-3"
      >
        <div
          className="mb-2 flex cursor-grab touch-none items-center gap-2 active:cursor-grabbing"
          title="拖动移动面板 · 双击恢复默认位置"
          onPointerDown={onHeaderPointerDown}
          onPointerMove={onHeaderPointerMove}
          onPointerUp={endHeaderDrag}
          onPointerCancel={endHeaderDrag}
          onDoubleClick={() => onPosChange(null)}
        >
          <GripHorizontal
            size={16}
            aria-hidden
            className="shrink-0 text-[var(--dim)]"
          />
          <div
            className="flex rounded-lg bg-[var(--glass-fill)] p-0.5"
            role="group"
            aria-label="生成类型"
          >
            <button
              type="button"
              aria-label="生成图片"
              aria-pressed={kind === "image"}
              disabled={generating}
              onClick={() => setKind("image")}
              className={`flex h-8 items-center gap-1 rounded-md px-2.5 text-xs font-medium ${
                kind === "image"
                  ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                  : "text-[var(--text)]"
              } disabled:opacity-40`}
            >
              <Sparkles size={13} /> 图片
            </button>
            <button
              type="button"
              aria-label="生成视频"
              aria-pressed={kind === "video"}
              disabled={generating}
              onClick={() => setKind("video")}
              className={`flex h-8 items-center gap-1 rounded-md px-2.5 text-xs font-medium ${
                kind === "video"
                  ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                  : "text-[var(--text)]"
              } disabled:opacity-40`}
            >
              <Clapperboard size={13} /> 视频
            </button>
          </div>
          <span className="text-xs text-[var(--dim)]">
            参数：{aspect} · {resolutionLabel(resolution, kind)}
            {kind === "video" ? ` · ${duration} 秒` : ""}
          </span>
          <div className="ml-auto flex items-center gap-0.5">
            {node.blobKey && (
              <ToolBtn label="下载成品到本机" onClick={onDownload}>
                <Download size={15} />
              </ToolBtn>
            )}
            <ToolBtn label="复制节点" onClick={onDuplicate}>
              <Copy size={15} />
            </ToolBtn>
            <ToolBtn label="删除节点" danger onClick={onDelete}>
              <Trash2 size={15} />
            </ToolBtn>
          </div>
        </div>

        <textarea
          {...FIELDS.requestGeneration.prompt}
          aria-label="生成提示词"
          value={prompt}
          rows={2}
          disabled={generating}
          onChange={(e) => onPromptChange(node.id, e.target.value)}
          placeholder={
            kind === "video"
              ? "描述想要的视频：主体、动作、镜头、氛围…"
              : "描述想要的图片：主体、风格、光线、构图…"
          }
          className="w-full resize-none rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-2 text-sm leading-relaxed text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)] disabled:opacity-50"
        />

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-[var(--dim)]">生成引擎</span>
          {selectedEngine && (
            <ProviderLogo
              src={logoForProvider(selectedEngine)}
              name={selectedEngine.config?.name}
              size={20}
              className="rounded-md"
            />
          )}
          <select
            aria-label="生成引擎"
            value={node.providerId ?? ""}
            disabled={generating}
            onChange={(e) => {
              const providerId = e.target.value
                ? Number(e.target.value)
                : null;
              onPatch(node.id, {
                providerId,
                // External platforms only take 5/10s here; a long
                // built-in segment clamps instead of failing later.
                ...(providerId != null &&
                kind === "video" &&
                !(EXTERNAL_VIDEO_DURATIONS as readonly number[]).includes(
                  duration,
                )
                  ? { durationSec: 10 }
                  : {}),
              });
            }}
            className="h-8 min-w-0 max-w-full rounded-lg bg-[var(--glass-fill)] px-2 text-xs font-medium text-[var(--text)] outline-none disabled:opacity-40"
          >
            <option value="">Muse 内置 · {kind === "video" ? "Video 2" : "Image 2"}（默认）</option>
            {engineOptions.map((p) => (
              <option key={p.presetId} value={p.config?.id}>
                {p.config?.name}
                {kind === "image"
                  ? p.config?.imageModel
                    ? ` · ${p.config.imageModel}`
                    : ""
                  : p.config?.videoModel
                    ? ` · ${p.config.videoModel}`
                    : ""}
              </option>
            ))}
            {engineMissing && (
              <option value={node.providerId ?? ""}>
                之前选的平台已不可用
              </option>
            )}
          </select>
          <button
            type="button"
            aria-label="打开模型 API 配置外部平台"
            onClick={onOpenProviders}
            className="flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--accent)] hover:bg-[var(--glass-fill)]"
          >
            <KeyRound size={12} /> 外接平台
          </button>
          {engineMissing ? (
            <span className="text-xs text-[var(--error-text)]">
              这个节点之前选的平台配置没了或不支持{kind === "image" ? "图片" : "视频"}，重新选一个引擎再生成
            </span>
          ) : selectedEngine ? (
            <span className="text-xs text-[var(--dim)]">
              用你自己的 {selectedEngine.config?.name} Key 生成，费用走该平台账户
            </span>
          ) : !selectedEngine ? (
            <span className="text-xs text-[var(--dim)]">
              {kind === "video"
                ? "单段最长 30 秒 · 段内多镜头切镜 · 声音同步 · 原生 720p/24fps"
                : "连参考图可多轮编辑：身份保持、只改要求改的部分，画面文字清晰"}
            </span>
          ) : null}
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-[var(--dim)]">比例</span>
          {ASPECTS.map((a) => (
            <button
              key={a}
              type="button"
              aria-label={`比例 ${a}`}
              aria-pressed={aspect === a}
              disabled={generating}
              onClick={() => setAspect(a)}
              className={chipCls(aspect === a)}
            >
              {a}
            </button>
          ))}
          {kind === "video" && (
            <>
              <span className="ml-2 text-xs text-[var(--dim)]">时长</span>
              {(selectedEngine
                ? EXTERNAL_VIDEO_DURATIONS
                : VIDEO_DURATIONS
              ).map((d) => (
                <button
                  key={d}
                  type="button"
                  aria-label={`时长 ${d} 秒`}
                  aria-pressed={duration === d}
                  disabled={generating}
                  onClick={() => onPatch(node.id, { durationSec: d })}
                  className={chipCls(duration === d)}
                >
                  {d} 秒
                </button>
              ))}
              {selectedEngine && (
                <span className="text-xs text-[var(--dim)]">
                  外接平台只开放 5/10 秒，15-30 秒长段用内置 Video 2
                </span>
              )}
            </>
          )}
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-[var(--dim)]">分辨率</span>
          {(kind === "video"
            ? (["standard", "high"] as ResolutionTier[])
            : RESOLUTION_TIERS
          ).map((t) => (
            <button
              key={t}
              type="button"
              aria-label={`分辨率 ${resolutionLabel(t, kind)}`}
              aria-pressed={resolution === t}
              disabled={generating}
              onClick={() => onPatch(node.id, { resolution: t })}
              className={chipCls(resolution === t)}
            >
              {resolutionLabel(t, kind)}
            </button>
          ))}
          {selectedEngine ? (
            <span className="text-xs text-[var(--dim)]">
              外部平台按自己的规格出图/出片，分辨率档位只作参考
            </span>
          ) : (
            <>
              {kind === "image" && resolution !== "standard" && (
                <span className="text-xs text-[var(--dim)]">
                  {resolution === "ultra"
                    ? "成品长边 3840px，走后台生成并放大校验，稍慢"
                    : "成品长边 2560px，走后台生成并放大校验，稍慢"}
                </span>
              )}
              {kind === "video" && (
                <span className="text-xs text-[var(--dim)]">
                  {resolution === "high"
                    ? "原生 720p 放大锐化到 1080p 尺寸交付（非原生高清）"
                    : "原生 720p/24fps"}
                </span>
              )}
            </>
          )}
        </div>

        {kind === "video" && (
          <>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[var(--dim)]">同步声音</span>
              {(
                [
                  ["dialogue", "对白"],
                  ["ambient", "环境声"],
                  ["music", "配乐"],
                ] as const
              ).map(([key, label]) => {
                const audio = node.audioOpts ?? ["dialogue", "ambient"];
                const active = audio.includes(key);
                return (
                  <button
                    key={key}
                    type="button"
                    aria-label={`同步声音 ${label}`}
                    aria-pressed={active}
                    disabled={generating}
                    onClick={() =>
                      onPatch(node.id, {
                        audioOpts: active
                          ? audio.filter((a) => a !== key)
                          : [...audio, key],
                      })
                    }
                    className={chipCls(active)}
                  >
                    {label}
                  </button>
                );
              })}
              <span className="text-xs text-[var(--dim)]">
                声音与画面同步生成；台词写在提示词里
              </span>
            </div>
            <ShotTimelineEditor
              key={duration}
              duration={duration}
              disabled={generating}
              onApply={(block) => {
                const cleaned = prompt
                  .replace(/【分镜时间轴】[^【]*/g, "")
                  .trim();
                onPromptChange(
                  node.id,
                  cleaned ? `${cleaned}\n${block}` : block,
                );
              }}
            />
            {node.blobKey && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  aria-label="延长这段视频"
                  disabled={generating}
                  onClick={() => onDeriveVideo("extend")}
                  className={chipCls(false)}
                >
                  延长片段
                </button>
                <button
                  type="button"
                  aria-label="用文字修改这段视频"
                  disabled={generating}
                  onClick={() => onDeriveVideo("edit")}
                  className={chipCls(false)}
                >
                  文字改视频
                </button>
                <span className="text-xs text-[var(--dim)]">
                  原片作参考视频连入新节点，原节点不动
                </span>
              </div>
            )}
            {node.genMode && node.genMode !== "normal" && (
              <p className="mt-1.5 text-xs text-[var(--dim)]">
                {node.genMode === "extend"
                  ? "延长节点：连入的原片作参考视频，从结尾无缝继续"
                  : "改视频节点：连入的原片作参考视频，按文字要求修改"}
              </p>
            )}
          </>
        )}

        {kind === "image" && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-label="填入角色参考表提示词"
              disabled={generating}
              onClick={() => {
                const sheet =
                  "角色参考表（锁角色用）：同一角色四格——正面全身、侧面全身、背面全身、面部表情特写（喜/怒/惊/平静），同一张脸、同一发型服装配饰、同一体型，纯色背景，标注不要文字。角色描述：（在这里写长相/发型/服装）";
                onPromptChange(
                  node.id,
                  prompt.trim() ? `${prompt.trim()}\n${sheet}` : sheet,
                );
              }}
              className={chipCls(false)}
            >
              角色参考表模板
            </button>
            <span className="text-xs text-[var(--dim)]">
              生成后连到视频节点作参考，跨镜锁住长相服装
            </span>
          </div>
        )}

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-[var(--dim)]">参考</span>
          {refs.length === 0 ? (
            <span className="text-xs leading-relaxed text-[var(--dim)]">
              {addableRefs.length
                ? `暂无。点下方「添加参考」选画布上的节点，或拖连线进来。内置最多 ${MAX_REF_IMAGES} 张参考图、${MAX_REF_VIDEOS} 段参考视频、${MAX_REF_AUDIOS} 段参考音频。`
                : "暂无。先用下方「上传」加图/视频/音频，或从左上角「素材库」把素材放到画布上，再连线过来作参考。"}
            </span>
          ) : (
            refs.map(({ edge, node: rn }) => (
              <span
                key={edge.id}
                className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill)] pl-2.5 pr-1 text-xs text-[var(--text)]"
              >
                {refNodeLabel(rn)}
                <button
                  type="button"
                  aria-label={`移除参考 ${refNodeLabel(rn)}`}
                  onClick={() => onRemoveRef(edge.id)}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--glass-fill-hover)] hover:text-[var(--text)]"
                >
                  <X size={13} />
                </button>
              </span>
            ))
          )}
        </div>

        {addableRefs.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-[var(--dim)]">添加参考</span>
            {addableRefs.map((rn, i) => (
              <button
                key={rn.id}
                type="button"
                aria-label={`添加参考：${refNodeLabel(rn)} ${i + 1}`}
                onClick={() => onAddRef(rn.id)}
                className="flex h-8 items-center gap-1 rounded-lg border border-dashed border-[var(--input-border)] px-2.5 text-xs font-medium text-[var(--text)] transition hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                <Plus size={13} /> {refNodeLabel(rn)}
              </button>
            ))}
          </div>
        )}

        {status === "failed" && node.genError && (
          <p className="mt-2 flex items-start gap-1.5 text-xs leading-relaxed text-[var(--error-text)]">
            <AlertCircle size={13} className="mt-0.5 shrink-0" />
            {node.genError}
          </p>
        )}

        <div className="mt-3 flex items-center gap-2">
          {generating ? (
            <>
              <span className="flex items-center gap-2 text-sm text-[var(--dim)]">
                <Loader2 size={15} className="animate-spin text-[var(--accent)]" />
                {job?.providerName
                  ? `${job.providerName} 正在生成${kind === "video" ? "视频" : "图片"}…`
                  : kind === "video"
                    ? "Muse 正在后台生成视频，约几分钟…"
                    : "正在生成图片…"}
                {job?.progressNote && (
                  <span className="text-xs">{job.progressNote}</span>
                )}
                {waitedMs != null && (
                  <span className="shrink-0 text-xs">
                    已等待{formatWait(waitedMs)}
                    {waitedLong
                      ? job?.providerName
                        ? "，超过 30 分钟会自动判失败，到时点重新生成即可"
                        : "，超过 60 分钟会自动判失败，到时点重新生成即可"
                      : ""}
                  </span>
                )}
              </span>
              <button
                type="button"
                onClick={onCancel}
                className="ml-auto flex h-10 items-center rounded-xl border border-[var(--input-border)] px-3.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
              >
                取消
              </button>
            </>
          ) : (
            <>
              {promptEmpty && (
                <span className="text-xs text-[var(--dim)]">先写提示词</span>
              )}
              <button
                type="button"
                onClick={onGenerate}
                disabled={promptEmpty}
                className="ml-auto flex h-10 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-ink)] transition disabled:opacity-40"
              >
                {kind === "video" ? (
                  <Clapperboard size={16} />
                ) : (
                  <Sparkles size={16} />
                )}
                {node.blobKey
                  ? "重新生成"
                  : kind === "video"
                    ? "生成视频"
                    : "生成图片"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ToolBtn({
  label,
  onClick,
  active,
  disabled,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition disabled:opacity-30 ${
        active
          ? "bg-[var(--accent)] text-[var(--accent-ink)]"
          : danger
            ? "text-[var(--danger)] hover:bg-[var(--glass-fill)]"
            : "text-[var(--text)] hover:bg-[var(--glass-fill)]"
      }`}
    >
      {children}
    </button>
  );
}
