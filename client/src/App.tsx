import {
useCallback,
useEffect,
useLayoutEffect,
useReducer,
useRef,
useState,
} from "react";
import type * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fileToBase64 } from "@hatch/space-sdk/client";
import {
AlertCircle,
BringToFront,
Check,
ChevronDown,
Clapperboard,
Copy,
Download,
FileText,
FolderGit2,
GripHorizontal,
Hand,
ImagePlus,
LibraryBig,
Link2,
Loader2,
Map as MapIcon,
Maximize,
Minus,
Moon,
MousePointer2,
Package,
Pencil,
Plus,
Redo2,
SendToBack,
ShieldCheck,
Sparkles,
Sun,
Trash2,
Undo2,
Warehouse,
X,
} from "lucide-react";
import { api, type ApiResponse } from "./api";

type LibraryAsset = ApiResponse<typeof api, "listAssets">["assets"][number];
type WarehouseItem =
  ApiResponse<typeof api, "listWarehouse">["items"][number];
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import {
ASPECTS,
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
ratioMismatch,
refitBoxToRatio,
sizeForAspect,
typicalLongEdge,
uid,
type Aspect,
type CanvasEdge,
type CanvasNode,
type GenJob,
type Viewport,
} from "./canvas";
import { NodeView } from "./NodeView";
import { Minimap } from "./Minimap";
import githubHero from "./assets/github-hero.webp";
import githubWorkflow from "./assets/github-workflow.webp";
import githubLibrary from "./assets/github-library.webp";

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

// Max reference images wired into one generation. Kept in sync with the
// requestGeneration request schema and the stageGenRefImages contract.
const MAX_REF_IMAGES = 6;

// ---- GitHub open-source package （开源发布） --------------------------------
// Everything the public repo needs, generated from the real feature
// set of this canvas — no invented claims. The README references the
// three illustrations under docs/images/ (the same files this panel
// previews and offers for download), the license is MIT, and the
// checklist is explicit about what must NOT be published: the user's
// boards (app.db), generated media (gen-inbox/), blob storage and any
// token/secret. Publishing itself still happens on github.com with
// the owner's account — this panel prepares the complete package.
const DEFAULT_REPO_OWNER = "che59064-spec";
const DEFAULT_REPO_NAME = "muse-canva";

function buildReadme(owner: string, repo: string): string {
  const o = owner.trim() || DEFAULT_REPO_OWNER;
  const r = repo.trim() || DEFAULT_REPO_NAME;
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
    "![生成面板与参考图连线](docs/images/github-workflow.webp)",
    "",
    "## 工作流",
    "",
    "1. 上传一张参考图，或从素材库点一张图放到画布",
    "2. 从图片两侧圆点拖一条线，连到生成节点",
    "3. 在生成面板写提示词、选比例，点生成 — 成品自动进仓库",
    "",
    "![视频生成](docs/images/github-library.webp)",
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

const MIT_LICENSE = [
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

const GITIGNORE_TEXT = [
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

function downloadTextFile(filename: string, text: string) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "text/plain;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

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
type PopTarget = "library" | "warehouse" | "boards" | "gen" | "github";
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
 */
async function encodeRefImage(
  blob: Blob,
): Promise<{ dataBase64: string; mimeType: string } | null> {
  const passthrough = ["image/jpeg", "image/png"];
  if (passthrough.includes(blob.type) && blob.size <= 4_500_000) {
    return fileToBase64(new File([blob], "reference", { type: blob.type }));
  }
  try {
    const bitmap = await createImageBitmap(blob);
    const MAX_EDGE = 1600;
    const scale = Math.min(
      1,
      MAX_EDGE / Math.max(bitmap.width, bitmap.height),
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const g = canvas.getContext("2d");
    if (!g) return null;
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    const dataBase64 = dataUrl.split(",")[1];
    if (!dataBase64) return null;
    return { dataBase64, mimeType: "image/jpeg" };
  } catch {
    return null;
  }
}

export function App() {
  // Which board is open. null = the default (first) board; switching sets
  // the id and the query reloads that board's document.
  const [requestedBoardId, setRequestedBoardId] = useState<number | null>(
    null,
  );
  const boardQuery = useQuery({
    queryKey: ["board", requestedBoardId],
    queryFn: () =>
      api.getBoard(
        requestedBoardId != null ? { boardId: requestedBoardId } : {},
      ),
  });
  const boardsQuery = useQuery({
    queryKey: ["boards"],
    queryFn: () => api.listBoards({}),
  });
  // The reusable-character library （素材库）: global to the install, not
  // per-board — a character saved once can be dropped onto any board.
  const assetsQuery = useQuery({
    queryKey: ["assets"],
    queryFn: () => api.listAssets({}),
  });
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [addingAsset, setAddingAsset] = useState(false);
  // The warehouse （仓库）: every finished generation result (images and
  // videos) across all boards, fetched only while its panel is open and
  // invalidated whenever a job completes (see applyJob).
  const queryClient = useQueryClient();
  const [warehouseOpen, setWarehouseOpen] = useState(false);
  const warehouseQuery = useQuery({
    queryKey: ["warehouse"],
    queryFn: () => api.listWarehouse({}),
    enabled: warehouseOpen,
  });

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
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const imageUrlsRef = useRef(imageUrls);
  imageUrlsRef.current = imageUrls;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const boardIdRef = useRef(boardId);
  boardIdRef.current = boardId;
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const undoStack = useRef<Snapshot[]>([]);
  const redoStack = useRef<Snapshot[]>([]);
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
    if (undoStack.current.length > 100) undoStack.current.shift();
    redoStack.current = [];
    bumpHistory();
  }, []);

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
    setNodes(prev.nodes);
    setEdges(prev.edges);
    setSelection((sel) =>
      sel.filter((id) => prev.nodes.some((n) => n.id === id)),
    );
    setSelectedEdgeId(null);
    scheduleSave();
    bumpHistory();
  }, [scheduleSave]);

  const redo = useCallback(() => {
    const next = redoStack.current.pop();
    if (!next) return;
    undoStack.current.push(
      structuredClone({ nodes: nodesRef.current, edges: edgesRef.current }),
    );
    setNodes(next.nodes);
    setEdges(next.edges);
    setSelection((sel) =>
      sel.filter((id) => next.nodes.some((n) => n.id === id)),
    );
    setSelectedEdgeId(null);
    scheduleSave();
    bumpHistory();
  }, [scheduleSave]);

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
    (kind: "image" | "video") => {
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
      const kind = node.genKind ?? "image";
      const aspect = (node.aspect ?? "16:9") as Aspect;
      const durationSec = kind === "video" ? (node.durationSec ?? 5) : null;

      const refNodes = edgesRef.current
        .filter((e) => e.toId === node.id)
        .map((e) => nodesRef.current.find((n) => n.id === e.fromId))
        .filter((n): n is CanvasNode => !!n);
      // No text-bearing node types remain on the canvas, so wired-in
      // references are images only; refTexts stays in the request shape
      // (always empty) for the server's prompt composition.
      const refTexts: string[] = [];
      // Collect every wired-in image as a reference (up to the cap).
      // A wired image that cannot be delivered must stop the generation
      // with a visible reason — proceeding without it silently produces
      // a result that ignores the user's reference, which reads exactly
      // like "the reference didn't work".
      const imageRefNodes = refNodes.filter(
        (rn) =>
          (rn.type === "image" ||
            (rn.type === "gen" && (rn.genKind ?? "image") === "image")) &&
          !!rn.blobKey,
      );
      if (imageRefNodes.length > MAX_REF_IMAGES) {
        setNotice(
          `参考图最多用 ${MAX_REF_IMAGES} 张，已按连线顺序取前 ${MAX_REF_IMAGES} 张`,
        );
      }
      const refImages: { dataBase64: string; mimeType: string }[] = [];
      let refFailed = 0;
      for (const rn of imageRefNodes.slice(0, MAX_REF_IMAGES)) {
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
          const encoded = await encodeRefImage(await resp.blob());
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
        return;
      }

      // Optimistically enter "generating" AND drop the previous jobId.
      // Keeping the old jobId here wedged retries: applyJob's stale-result
      // guard then refused the NEW job's results (the node still pointed
      // at the old, already-finished job), leaving the node in
      // "generating" forever. With jobId cleared, the guard adopts the
      // new job as soon as its first result arrives.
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
      try {
        const job = await api.requestGeneration({
          boardId,
          nodeId: node.id,
          kind,
          prompt,
          aspect,
          durationSec,
          refTexts,
          refImages,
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
    .filter((j) => j.status === "queued" || j.status === "generating")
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
        (f) => f.type.startsWith("image/") || f.type.startsWith("video/"),
      );
      if (!media.length) return;
      const created: CanvasNode[] = [];
      let z = nextZ();
      let i = 0;
      for (const f of media) {
        const isVideo = f.type.startsWith("video/");
        try {
          const { dataBase64, mimeType } = await fileToBase64(f);
          const res = isVideo
            ? await api.uploadVideo({ dataBase64, mimeType })
            : await api.uploadImage({ dataBase64, mimeType });
          const dims = await new Promise<{ w: number; h: number }>(
            (resolve) => {
              if (isVideo) {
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
            type: isVideo ? "video" : "image",
            x: base.x - nodeW / 2 + i * 28,
            y: base.y - nodeH / 2 + i * 28,
            w: nodeW,
            h: nodeH,
            rotation: 0,
            z: z++,
            text: null,
            blobKey: res.blobKey,
            color: null,
          });
          setImageUrls((prev) => ({ ...prev, [res.blobKey]: res.url }));
        } catch (err) {
          setNotice(
            err instanceof Error
              ? err.message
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
    },
    [centerWorld, commitNodes, nextZ],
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
          const name =
            base ||
            `人物 ${(assetsQuery.data?.assets.filter((a) => a.collection === "mine").length ?? 0) + 1}`;
          const { dataBase64, mimeType } = await fileToBase64(f);
          await api.addAsset({ name, dataBase64, mimeType });
        }
        void assetsQuery.refetch();
        setNotice("已加入素材库");
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "加入素材库失败");
      } finally {
        setAddingAsset(false);
      }
    },
    [addingAsset, assetsQuery],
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
          name: `人物 ${(assetsQuery.data?.assets.filter((a) => a.collection === "mine").length ?? 0) + 1}`,
          blobKey: key,
          mimeType,
        });
        void assetsQuery.refetch();
        setNotice("已存入素材库，在素材库里点名字旁的铅笔可以改名");
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "存入素材库失败");
      }
    },
    [assetsQuery],
  );

  const renameAsset = useCallback(
    async (assetId: number, name: string) => {
      try {
        await api.renameAsset({ assetId, name });
        void assetsQuery.refetch();
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "改名失败");
      }
    },
    [assetsQuery],
  );

  const deleteAsset = useCallback(
    async (assetId: number) => {
      try {
        await api.deleteAsset({ assetId });
        void assetsQuery.refetch();
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "删除失败");
      }
    },
    [assetsQuery],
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
        setViewportBoth({
          x: mid.x - g.worldPt.x * zoom,
          y: mid.y - g.worldPt.y * zoom,
          zoom,
        });
        return;
      }
      case "pan": {
        setViewportBoth({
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
        setViewportBoth({ x: sx - wx * zoom, y: sy - wy * zoom, zoom });
      } else {
        const dx = e.shiftKey ? e.deltaY : e.deltaX;
        const dy = e.shiftKey ? 0 : e.deltaY;
        setViewportBoth({ ...vp, x: vp.x - dx, y: vp.y - dy });
      }
      scheduleSaveRef.current();
    };
    el.addEventListener("wheel", handler, { passive: false });
    return () => el.removeEventListener("wheel", handler);
  }, [boardQuery.isPending, setViewportBoth]);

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
  const selectedEdge = selectedEdgeId
    ? edges.find((e) => e.id === selectedEdgeId)
    : undefined;
  const handMode = tool === "hand" || spaceDown;
  const containerCursor = gestureRef.current?.kind === "pan" ? "grabbing" : handMode ? "grab" : "default";

  return (
    <div
      data-theme={theme}
      className="fixed inset-0 overflow-hidden bg-[var(--bg)] text-[var(--text)]"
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
          {nodes.map((n) => (
            <NodeView
              key={n.id}
              node={n}
              imageUrl={n.blobKey ? imageUrls[n.blobKey] : undefined}
              selected={selection.includes(n.id)}
              singleSelected={selection.length === 1 && selection[0] === n.id}
              handMode={handMode}
              zoom={viewport.zoom}
              showPorts={selection.includes(n.id) || !!connectDrag}
              onResizeStep={resizeNodeStep}
              onRetryGen={retryGen}
              onMediaSize={handleMediaSize}
            />
          ))}
        </div>

        {/* edges (screen space) */}
        <svg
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

        {nodes.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-8">
            <p className="max-w-xs text-center text-sm leading-relaxed text-[var(--dim)]">
              把图片、视频拖进来，或用下方「生图 / 生视频」写提示词让 Muse 生成。
              <br />
              选中节点后从两侧圆点拖出连线，把图片连到生成节点作参考。
            </p>
          </div>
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
      <div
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
          aria-label="素材库"
          aria-expanded={libraryOpen}
          onClick={(e) => {
            if (!libraryOpen) spawnPopFrom(e.currentTarget, "library");
            setLibraryOpen((v) => !v);
            setWarehouseOpen(false);
            setGithubOpen(false);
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
            setGithubOpen(false);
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

        <button
          type="button"
          aria-label="开源到 GitHub"
          aria-expanded={githubOpen}
          onClick={(e) => {
            if (!githubOpen) spawnPopFrom(e.currentTarget, "github");
            setGithubOpen((v) => !v);
            setLibraryOpen(false);
            setWarehouseOpen(false);
          }}
          className={`flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-medium ${
            githubOpen
              ? "border border-transparent bg-[var(--accent)] text-[var(--accent-ink)] shadow-[0_12px_32px_var(--panel-shadow)]"
              : "glass text-[var(--text)]"
          }`}
        >
          <span className="flex h-8 items-center gap-1.5">
            <FolderGit2 size={17} /> 开源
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
      </div>

      {/* top-right: view controls. On narrow screens the top-left row
          wraps to two rows (name + library, then warehouse + theme),
          so the pill drops below both rows; from 560px up the header
          fits on one row and the pill returns to the top-right. */}
      <div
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
      </div>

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
                (n.type === "gen" &&
                  (n.genKind ?? "image") === "image" &&
                  !!n.blobKey)) &&
              !edges.some(
                (e) => e.fromId === n.id && e.toId === singleGenNode.id,
              ),
          )}
          onAddRef={(fromId) => addEdge(fromId, singleGenNode.id)}
          onPatch={patchGenNode}
          onPromptChange={handleTextChange}
          onRemoveRef={(edgeId) => deleteEdge(edgeId)}
          pos={genPanelPos}
          onPosChange={setGenPanelPos}
          onGenerate={() => void startGeneration(singleGenNode)}
          onCancel={() => void cancelGen(singleGenNode)}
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
          <div className="flex items-center gap-1 glass rounded-xl px-2 py-1.5">
            <span className="px-1 text-xs text-[var(--dim)]">已选连线</span>
            <ToolBtn
              label="删除连线"
              danger
              onClick={() => deleteEdge(selectedEdge.id)}
            >
              <Trash2 size={16} />
            </ToolBtn>
          </div>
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
          <div className="flex max-w-full flex-wrap items-center justify-center gap-1 glass rounded-xl px-2 py-1.5">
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
          </div>
        </div>
      )}

      {/* bottom toolbar */}
      <div
        className="absolute inset-x-0 z-20 flex justify-center px-3"
        style={{ bottom: "max(12px, env(safe-area-inset-bottom))" }}
      >
        <div className="flex items-center gap-1 overflow-x-auto glass rounded-2xl px-2 py-1.5">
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
            aria-label="上传图片或视频"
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
      </div>

      {/* minimap */}
      {showMinimap && (
        <div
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
        </div>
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
          onAddClick={() => libraryFileRef.current?.click()}
          onRename={(id, name) => void renameAsset(id, name)}
          onDelete={(id) => void deleteAsset(id)}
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
        />
      )}

      {/* github open-source panel */}
      {githubOpen && (
        <GithubPanel
          revealOrigin={pop && pop.target === "github" ? pop : null}
          onClose={() => setGithubOpen(false)}
        />
      )}

      {/* notice */}
      {notice && (
        <div
          className="absolute inset-x-0 z-30 flex justify-center px-4"
          style={{ top: "calc(max(12px, env(safe-area-inset-top)) + 52px)" }}
        >
          <div className="flex items-center gap-2 rounded-xl border border-[var(--danger)]/50 bg-[var(--notice-bg)] px-3 py-2 text-sm text-[var(--notice-text)] shadow-xl backdrop-blur-xl">
            <AlertCircle size={15} />
            {notice}
          </div>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/mp4,video/webm,video/quicktime"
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

// GitHub open-source panel （开源）: prepares the complete public-repo
// package — README with the three illustrations, MIT LICENSE and
// .gitignore — with previews and per-file downloads, plus the exact
// publish steps. Its headline action is the full source package: one
// click calls buildSourcePackage, which zips ALL the real code with
// those files server-side. It never touches board data: the package
// is code and docs only, and the panel says so next to the checklist
// it acts on.
function GithubPanel({
  revealOrigin,
  onClose,
}: {
  revealOrigin: PopOrigin | null;
  onClose: () => void;
}) {
  const revealRef = usePopReveal(revealOrigin);
  const [owner, setOwner] = useState(DEFAULT_REPO_OWNER);
  const [repo, setRepo] = useState(DEFAULT_REPO_NAME);
  const [copied, setCopied] = useState<string | null>(null);
  const [showReadme, setShowReadme] = useState(false);
  const [packError, setPackError] = useState<string | null>(null);
  const readme = buildReadme(owner, repo);

  // One-click full source package: the server reads the real source
  // files, zips them with this panel's README / LICENSE / .gitignore
  // and the three illustrations, and hands back a download URL.
  const packMutation = useMutation({
    mutationFn: async () =>
      await api.buildSourcePackage({
        owner: (owner.trim() || DEFAULT_REPO_OWNER).slice(0, 39),
        repo: (repo.trim() || DEFAULT_REPO_NAME).slice(0, 100),
        readme,
        license: MIT_LICENSE,
        gitignore: GITIGNORE_TEXT,
      }),
    onError: (error) => {
      setPackError(
        error instanceof Error ? error.message : "打包失败，请再试一次",
      );
    },
    onSuccess: (data) => {
      setPackError(null);
      const a = document.createElement("a");
      a.href = data.url;
      a.download = data.fileName;
      a.click();
    },
  });

  // 逐个取回 (per-file retrieval): the manifest is the exact file set
  // of the source package; each row fetches just that one file —
  // text comes back inline to view / copy, images download directly.
  const [fileFilter, setFileFilter] = useState("");
  const [viewedPath, setViewedPath] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const manifestQuery = useQuery({
    queryKey: ["source-files", owner.trim(), repo.trim()],
    queryFn: async () =>
      await api.listSourceFiles({
        owner: (owner.trim() || DEFAULT_REPO_OWNER).slice(0, 39),
        repo: (repo.trim() || DEFAULT_REPO_NAME).slice(0, 100),
      }),
    enabled: false,
  });
  const fileMutation = useMutation({
    mutationFn: async (path: string) =>
      await api.getSourceFile({
        owner: (owner.trim() || DEFAULT_REPO_OWNER).slice(0, 39),
        repo: (repo.trim() || DEFAULT_REPO_NAME).slice(0, 100),
        path,
      }),
    onError: (error) => {
      setFileError(
        error instanceof Error ? error.message : "取回失败，请再试一次",
      );
    },
    onSuccess: (data) => {
      setFileError(null);
      setViewedPath(data.path);
      if (data.kind === "binary" && data.downloadUrl) {
        const a = document.createElement("a");
        a.href = data.downloadUrl;
        a.download = data.path.split("/").pop() ?? "file";
        a.click();
      }
    },
  });
  const repoUrl = `https://github.com/${owner.trim() || DEFAULT_REPO_OWNER}/${repo.trim() || DEFAULT_REPO_NAME}`;

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 1600);
    } catch {
      setCopied(null);
    }
  };

  const shots: { src: string; file: string; label: string; alt: string }[] = [
    { src: githubHero, file: "github-hero.webp", label: "封面主图", alt: "无限画布封面：图片与视频节点由连线组成创作流水线，铺在黑色无限网格上" },
    { src: githubWorkflow, file: "github-workflow.webp", label: "生成面板", alt: "生成面板配图：参考图经连线接入生成节点，右侧选比例与参考图后点生成图片" },
    { src: githubLibrary, file: "github-library.webp", label: "视频生成", alt: "视频生成配图：16:9 与 9:16 等比例、5 秒与 10 秒时长可选，参考图连线接入" },
  ];

  const files: { name: string; desc: string; action: () => void; key: string }[] = [
    { name: "README.md", desc: "带 3 张配图的功能说明", key: "readme", action: () => downloadTextFile("README.md", readme) },
    { name: "LICENSE", desc: "MIT 许可证", key: "license", action: () => downloadTextFile("LICENSE", MIT_LICENSE) },
    { name: ".gitignore", desc: "已排除 app.db / gen-inbox / 密钥", key: "gitignore", action: () => downloadTextFile(".gitignore", GITIGNORE_TEXT) },
  ];

  return (
    <div className="absolute left-3 z-20 top-[calc(max(12px,env(safe-area-inset-top))_+_170px)] min-[560px]:top-[calc(max(12px,env(safe-area-inset-top))_+_60px)]">
      <div ref={revealRef} className="max-h-[74dvh] w-[min(92vw,380px)] overflow-y-auto glass rounded-2xl p-3">
        <div className="mb-2 flex items-center gap-2">
          <FolderGit2 size={16} className="shrink-0 text-[var(--accent)]" />
          <span className="text-sm font-semibold text-[var(--text)]">开源到 GitHub</span>
          <span className="rounded-md bg-[var(--glass-fill)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--dim)]">MIT</span>
          <button type="button" aria-label="关闭开源面板" onClick={onClose} className="ml-auto flex h-8 w-8 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]">
            <X size={15} />
          </button>
        </div>

        <p className="text-xs leading-relaxed text-[var(--dim)]">
          开源包只含代码和配图。你的画布、生成图片视频、素材库图片都在排除清单里，不会进仓库。
        </p>

        {/* 完整源码包：一键把全部代码打成一个 ZIP */}
        <div className="mt-3 rounded-xl bg-[var(--glass-fill)] p-2.5">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
            <Package size={14} className="text-[var(--accent)]" /> 完整源码包
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
            全部代码（client / server / drizzle）连同 README、LICENSE、.gitignore 和 3 张配图打成一个 ZIP，解压出来就是完整仓库，不用再逐个文件拼。
          </p>
          <button
            type="button"
            aria-label="下载完整源码包 ZIP"
            disabled={packMutation.isPending}
            onClick={() => packMutation.mutate()}
            className="mt-2 flex h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--accent-ink)] disabled:opacity-60"
          >
            {packMutation.isPending ? <Loader2 size={15} className="animate-spin" /> : <Download size={15} />}
            {packMutation.isPending ? "正在打包…" : "下载完整源码包（ZIP）"}
          </button>
          {packMutation.data && !packMutation.isPending && (
            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
              已打包 {packMutation.data.fileCount} 个文件 · {(packMutation.data.bytes / 1024).toFixed(0)} KB，下载已开始；没开始可
              <a href={packMutation.data.url} download={packMutation.data.fileName} className="text-[var(--accent)] underline">点这里再下一次</a>。
            </p>
          )}
          {packError && (
            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--error-text)]">{packError}</p>
          )}
        </div>

        {/* 逐个取回文件：和源码包完全一致的文件清单，逐个查看 / 下载 */}
        <div className="mt-3 rounded-xl bg-[var(--glass-fill)] p-2.5">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
            <FileText size={14} className="text-[var(--accent)]" /> 逐个取回文件
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
            不下整个 ZIP 也行：拉一份和源码包完全一致的文件清单，再逐个查看或下载单个文件，一个个发出去也方便。
          </p>
          <button
            type="button"
            aria-label="获取源码包文件清单"
            disabled={manifestQuery.isFetching}
            onClick={() => void manifestQuery.refetch()}
            className="mt-2 flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--glass-fill)] px-3 text-xs font-semibold text-[var(--text)] ring-1 ring-[var(--input-border)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-60"
          >
            {manifestQuery.isFetching ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />}
            {manifestQuery.isFetching
              ? "正在读取清单…"
              : manifestQuery.data
                ? `重新读取清单（共 ${manifestQuery.data.files.length} 个文件）`
                : "获取文件清单"}
          </button>
          {manifestQuery.isError && (
            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--error-text)]">
              {manifestQuery.error instanceof Error ? manifestQuery.error.message : "读取清单失败，请再试一次"}
            </p>
          )}
          {manifestQuery.data && (
            <>
              <input
                aria-label="筛选文件清单"
                value={fileFilter}
                onChange={(e) => setFileFilter(e.target.value)}
                placeholder="筛选文件，如 App.tsx"
                className="mt-2 h-9 w-full rounded-lg bg-[var(--input-bg)] px-2.5 text-xs text-[var(--text)] outline-none ring-1 ring-[var(--input-border)]"
              />
              <div className="mt-1.5 max-h-56 space-y-1 overflow-y-auto pr-0.5">
                {manifestQuery.data.files
                  .filter((f) => f.path.toLowerCase().includes(fileFilter.trim().toLowerCase()))
                  .map((f) => {
                    const fetchingThis = fileMutation.isPending && fileMutation.variables === f.path;
                    return (
                      <div key={f.path} className="flex items-center gap-1.5 rounded-lg bg-[var(--thumb-bg)] px-2 py-1.5">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[11px] font-medium text-[var(--text)]" title={f.path}>{f.path}</span>
                          <span className="block text-[10px] text-[var(--dim)]">{(f.bytes / 1024).toFixed(1)} KB · {f.kind === "text" ? "文本" : "图片"}</span>
                        </span>
                        <button
                          type="button"
                          aria-label={f.kind === "text" ? `查看文件 ${f.path}` : `下载文件 ${f.path}`}
                          disabled={fileMutation.isPending}
                          onClick={() => fileMutation.mutate(f.path)}
                          className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-2 text-[11px] font-semibold text-[var(--accent-ink)] disabled:opacity-60"
                        >
                          {fetchingThis ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                          {f.kind === "text" ? "查看" : "下载"}
                        </button>
                      </div>
                    );
                  })}
                {manifestQuery.data.files.filter((f) => f.path.toLowerCase().includes(fileFilter.trim().toLowerCase())).length === 0 && (
                  <p className="py-2 text-center text-[11px] text-[var(--dim)]">没有匹配的文件</p>
                )}
              </div>
            </>
          )}
          {fileError && (
            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--error-text)]">{fileError}</p>
          )}
          {fileMutation.data && viewedPath === fileMutation.data.path && fileMutation.data.content != null && (
            <div className="mt-2">
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-[var(--text)]" title={fileMutation.data.path}>{fileMutation.data.path}</span>
                <button type="button" aria-label="复制文件内容" onClick={() => void copyText(`file:${fileMutation.data.path}`, fileMutation.data.content ?? "")} className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--dim)] hover:bg-[var(--glass-fill-hover)] hover:text-[var(--text)]">
                  {copied === `file:${fileMutation.data.path}` ? <Check size={12} /> : <Copy size={12} />} {copied === `file:${fileMutation.data.path}` ? "已复制" : "复制内容"}
                </button>
                <button type="button" aria-label="收起文件内容" onClick={() => setViewedPath(null)} className="flex h-8 shrink-0 items-center rounded-lg px-2 text-[11px] font-medium text-[var(--dim)] hover:bg-[var(--glass-fill-hover)] hover:text-[var(--text)]">
                  收起
                </button>
              </div>
              <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded-xl bg-[var(--input-bg)] p-2.5 text-[11px] leading-relaxed text-[var(--text)] ring-1 ring-[var(--input-border)]">{fileMutation.data.content}</pre>
            </div>
          )}
        </div>

        {/* 配图 */}
        <div className="mt-3">
          <p className="mb-1.5 text-xs font-semibold text-[var(--text)]">README 配图 · 放进 docs/images/</p>
          <div className="space-y-2">
            {shots.map((s) => (
              <figure key={s.file} className="overflow-hidden rounded-xl ring-1 ring-[var(--media-ring)]">
                <img src={s.src} alt={s.alt} className="aspect-[16/9] w-full object-cover" loading="lazy" />
                <figcaption className="flex items-center gap-2 bg-[var(--thumb-bg)] px-2.5 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-xs text-[var(--text)]">{s.label} · {s.file}</span>
                  <a href={s.src} download={s.file} aria-label={`下载配图${s.label}`} className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2 text-xs font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)]">
                    <Download size={13} /> 下载
                  </a>
                </figcaption>
              </figure>
            ))}
          </div>
        </div>

        {/* 仓库信息 */}
        <div className="mt-3 space-y-1.5">
          <p className="text-xs font-semibold text-[var(--text)]">仓库信息</p>
          <label className="block text-[11px] text-[var(--dim)]">
            GitHub 用户名
            <input aria-label="GitHub 用户名" value={owner} onChange={(e) => setOwner(e.target.value)} className="mt-0.5 h-9 w-full rounded-lg bg-[var(--input-bg)] px-2.5 text-sm text-[var(--text)] outline-none ring-1 ring-[var(--input-border)]" />
          </label>
          <label className="block text-[11px] text-[var(--dim)]">
            仓库名
            <input aria-label="GitHub 仓库名" value={repo} onChange={(e) => setRepo(e.target.value)} className="mt-0.5 h-9 w-full rounded-lg bg-[var(--input-bg)] px-2.5 text-sm text-[var(--text)] outline-none ring-1 ring-[var(--input-border)]" />
          </label>
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate rounded-lg bg-[var(--thumb-bg)] px-2.5 py-2 text-xs text-[var(--dim)]">{repoUrl}</span>
            <button type="button" aria-label="复制仓库地址" onClick={() => void copyText("url", repoUrl)} className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2 text-xs font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)]">
              {copied === "url" ? <Check size={13} /> : <Copy size={13} />} {copied === "url" ? "已复制" : "复制"}
            </button>
          </div>
          <p className="text-[11px] leading-relaxed text-[var(--dim)]">仓库描述（建库时粘贴）：把图片、视频和 AI 生成节点铺在一张无限画布上 — Topics：infinite-canvas, ai, react, typescript, comfyui-alternative</p>
        </div>

        {/* 文件下载 */}
        <div className="mt-3 space-y-1.5">
          <p className="text-xs font-semibold text-[var(--text)]">开源文件</p>
          {files.map((f) => (
            <div key={f.key} className="flex items-center gap-2 rounded-xl bg-[var(--glass-fill)] px-2.5 py-2">
              <FileText size={15} className="shrink-0 text-[var(--accent)]" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-[var(--text)]">{f.name}</span>
                <span className="block truncate text-[11px] text-[var(--dim)]">{f.desc}</span>
              </span>
              <button type="button" aria-label={`复制${f.name}内容`} onClick={() => void copyText(f.key, f.key === "readme" ? readme : f.key === "license" ? MIT_LICENSE : GITIGNORE_TEXT)} className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--dim)] hover:bg-[var(--glass-fill-hover)] hover:text-[var(--text)]">
                {copied === f.key ? <Check size={13} /> : <Copy size={13} />} {copied === f.key ? "已复制" : "复制"}
              </button>
              <button type="button" aria-label={`下载${f.name}`} onClick={f.action} className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-2 text-xs font-semibold text-[var(--accent-ink)]">
                <Download size={13} /> 下载
              </button>
            </div>
          ))}
          <button type="button" aria-label={showReadme ? "收起 README 预览" : "预览 README 全文"} aria-expanded={showReadme} onClick={() => setShowReadme((v) => !v)} className="flex h-8 w-full items-center justify-center rounded-lg text-xs font-medium text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]">
            {showReadme ? "收起 README 预览" : "预览 README 全文"}
          </button>
          {showReadme && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-xl bg-[var(--input-bg)] p-2.5 text-[11px] leading-relaxed text-[var(--text)] ring-1 ring-[var(--input-border)]">{readme}</pre>
          )}
        </div>

        {/* 发布步骤 + 安全清单 */}
        <div className="mt-3 rounded-xl bg-[var(--glass-fill)] p-2.5">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]"><ShieldCheck size={14} className="text-[var(--accent)]" /> 发布前清单</p>
          <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[11px] leading-relaxed text-[var(--dim)]">
            <li>包含：源码包里的 client/、server/、drizzle/ 代码 + README / LICENSE / .gitignore + docs/images/ 配图</li>
            <li>排除：app.db（你的画布数据）、gen-inbox/（生成文件）、素材库种子图、任何 token / 密钥 — 源码包里本来就不含这些</li>
            <li>导入的第三方参考图（动作 / 衣服 / 人物）不在 MIT 授权内，不要随仓库发布</li>
          </ul>
          <ol className="mt-2 list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-[var(--dim)]">
            <li>下载上面的完整源码包并解压（也可以用「逐个取回文件」把文件一个个取出来组装）</li>
            <li>在 GitHub 新建 Public 仓库 {repo.trim() || DEFAULT_REPO_NAME}，不要勾选初始化 README</li>
            <li>把解压出的全部文件放进仓库根目录，git add 前用 git status 核对没有 app.db 和 gen-inbox，再 commit 并 push</li>
          </ol>
          <a href="https://github.com/new" target="_blank" rel="noreferrer" aria-label="去 GitHub 新建仓库" className="mt-2.5 flex h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--accent-ink)]">
            <FolderGit2 size={15} /> 去 GitHub 新建仓库
          </a>
          <p className="mt-1.5 text-center text-[11px] text-[var(--dim)]">建好仓库后把仓库地址发回聊天，剩下的推送可以接着帮你核对。</p>
        </div>
      </div>
    </div>
  );
}

function LibraryPanel({
  revealOrigin,
  assets,
  loading,
  adding,
  onClose,
  onUse,
  onAddClick,
  onRename,
  onDelete,
}: {
  revealOrigin: PopOrigin | null;
  assets: LibraryAsset[];
  loading: boolean;
  adding: boolean;
  onClose: () => void;
  onUse: (asset: LibraryAsset) => void;
  onAddClick: () => void;
  onRename: (assetId: number, name: string) => void;
  onDelete: (assetId: number) => void;
}) {
  const revealRef = usePopReveal(revealOrigin);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editName, setEditName] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(
    null,
  );
  const [tab, setTab] = useState<AssetCollection>("mine");

  const groups: Record<AssetCollection, LibraryAsset[]> = {
    mine: assets.filter((a) => a.collection === "mine"),
    pose: assets.filter((a) => a.collection === "pose"),
    costume: assets.filter((a) => a.collection === "costume"),
    character: assets.filter((a) => a.collection === "character"),
  };
  // An imported group only earns a tab once it holds something; if the
  // active group empties out (everything deleted), fall back to 我的素材.
  const visibleTabs = COLLECTION_TABS.filter(
    (t) => t.key === "mine" || groups[t.key].length > 0,
  );
  const activeTab: AssetCollection =
    tab === "mine" || groups[tab].length > 0 ? tab : "mine";
  const shown = groups[activeTab];
  const countText =
    activeTab === "pose"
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
        className="max-h-[62dvh] w-[min(88vw,330px)] overflow-y-auto glass rounded-2xl p-3"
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
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={activeTab === t.key}
                aria-label={`${t.label}分组，共 ${groups[t.key].length} 个`}
                onClick={() => {
                  setTab(t.key);
                  setEditingId(null);
                  setConfirmDeleteId(null);
                }}
                className={`flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-medium transition ${
                  activeTab === t.key
                    ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                    : "bg-[var(--glass-fill)] text-[var(--dim)] hover:text-[var(--text)]"
                }`}
              >
                {t.label}
                <span className="text-[10px] opacity-75">
                  {groups[t.key].length}
                </span>
              </button>
            ))}
          </div>
        )}

        {loading ? (
          <p className="flex items-center gap-2 py-3 text-xs text-[var(--dim)]">
            <Loader2 size={12} className="animate-spin" /> 正在读取素材库…
          </p>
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
            <div className="grid grid-cols-3 gap-2">
              {shown.map((a) => (
                <div key={a.id} className="min-w-0">
                  <button
                    type="button"
                    aria-label={`把「${a.name}」放到画布`}
                    title={`把「${a.name}」放到画布`}
                    onClick={() => onUse(a)}
                    className="block w-full overflow-hidden rounded-lg bg-[var(--thumb-bg)] ring-1 ring-[var(--media-ring)] transition hover:ring-[var(--accent)]"
                  >
                    <img
                      src={a.url}
                      alt={a.name}
                      className="aspect-square w-full object-cover"
                      loading="lazy"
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
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
              {activeTab === "mine"
                ? "点图片放到画布，再从图片两侧的圆点拖一条线到生成节点就能作参考。删除人物不会影响已经放到画布上的图。"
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
}: {
  revealOrigin: PopOrigin | null;
  items: WarehouseItem[];
  loading: boolean;
  onClose: () => void;
  onUse: (item: WarehouseItem) => void;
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
        className="max-h-[62dvh] w-[min(88vw,330px)] overflow-y-auto glass rounded-2xl p-3"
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
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={filter === t.key}
              aria-label={`${t.label}，共 ${counts[t.key]} 条`}
              onClick={() => setFilter(t.key)}
              className={`flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-medium transition ${
                filter === t.key
                  ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                  : "bg-[var(--glass-fill)] text-[var(--dim)] hover:text-[var(--text)]"
              }`}
            >
              {t.label}
              <span className="text-[10px] opacity-75">{counts[t.key]}</span>
            </button>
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
            <div className="grid grid-cols-3 gap-2">
              {shown.map((item) => (
                <div key={item.jobId} className="min-w-0">
                  <button
                    type="button"
                    aria-label={`把生成的${item.kind === "video" ? "视频" : "图片"}「${item.prompt}」放到画布`}
                    title={item.prompt}
                    onClick={() => onUse(item)}
                    className="relative block w-full overflow-hidden rounded-lg bg-[var(--thumb-bg)] ring-1 ring-[var(--media-ring)] transition hover:ring-[var(--accent)]"
                  >
                    {item.kind === "video" ? (
                      <video
                        src={`${item.url}#t=0.1`}
                        preload="metadata"
                        muted
                        playsInline
                        aria-label={item.prompt}
                        className="pointer-events-none aspect-square w-full object-cover"
                      />
                    ) : (
                      <img
                        src={item.url}
                        alt={item.prompt}
                        className="aspect-square w-full object-cover"
                        loading="lazy"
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
                  <span className="block truncate text-[10px] text-[var(--dim)]">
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
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
              点任意一条就把它放到当前画布中间，按画布上现有的大小落地；同一条可以反复取用。成品按生成时间从新到旧排列，最多显示最近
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
  return (n.genKind ?? "image") === "video" ? "生成视频" : "生成图片";
}

function GenPanel({
  revealOrigin,
  node,
  job,
  refs,
  addableRefs,
  onAddRef,
  onPatch,
  onPromptChange,
  onRemoveRef,
  pos,
  onPosChange,
  onGenerate,
  onCancel,
  onDuplicate,
  onDelete,
}: {
  revealOrigin: PopOrigin | null;
  node: CanvasNode;
  job?: GenJob;
  refs: { edge: CanvasEdge; node: CanvasNode }[];
  addableRefs: CanvasNode[];
  onAddRef: (fromId: string) => void;
  onPatch: (id: string, patch: Partial<CanvasNode>) => void;
  onPromptChange: (id: string, text: string) => void;
  onRemoveRef: (edgeId: string) => void;
  pos: { x: number; y: number } | null;
  onPosChange: (pos: { x: number; y: number } | null) => void;
  onGenerate: () => void;
  onCancel: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const revealRef = usePopReveal(revealOrigin);
  const kind = node.genKind ?? "image";
  const aspect = (node.aspect ?? "16:9") as Aspect;
  const duration = node.durationSec ?? 5;
  const status = node.genStatus ?? "idle";
  const generating = status === "generating";
  const prompt = node.text ?? "";
  const promptEmpty = !prompt.trim();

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
        className="max-h-[85dvh] w-[min(94vw,560px)] overflow-y-auto glass rounded-2xl p-3"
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
            参数：{aspect}
            {kind === "video" ? ` · ${duration} 秒` : ""}
          </span>
          <div className="ml-auto flex items-center gap-0.5">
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
              {VIDEO_DURATIONS.map((d) => (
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
            </>
          )}
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-[var(--dim)]">参考</span>
          {refs.length === 0 ? (
            <span className="text-xs leading-relaxed text-[var(--dim)]">
              {addableRefs.length
                ? "暂无。点下方「添加参考」选一张画布上的图，或从其他节点两侧的圆点拖一条线到这个节点。"
                : "暂无。先用下方「上传」加一张图，或从左上角「素材库」把素材放到画布上，再从图片连线过来，图片会作视觉参考。"}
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
                {kind === "video"
                  ? "Muse 正在后台生成视频，约几分钟…"
                  : "正在生成图片…"}
                {waitedMs != null && (
                  <span className="shrink-0 text-xs">
                    已等待{formatWait(waitedMs)}
                    {waitedLong
                      ? "，超过 15 分钟会自动判失败，到时点重新生成即可"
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
