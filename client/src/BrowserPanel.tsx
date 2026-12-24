// 生成台 + Google Flow 桥接 + 空间内浏览器（同面板三个页签）.
//
// Studio （生成台）: generate INSIDE the panel, Flow-style — prompt,
// image/video, aspect, duration, resolution, reference images,
// count, results grid — on the same engines as canvas nodes (Muse
// built-in by default, or a configured external platform). Jobs run
// through requestGeneration with a synthetic studio node id (the
// server's node patch no-ops for a node that is not on the board),
// poll via getJobStatuses, persist in localStorage so closing the
// panel / a crash re-attaches instead of losing the run, and land
// on the canvas / in 素材库 on demand. This is NOT Flow credits:
// credits only exist inside Flow web/app under the user's login,
// which this space cannot and must not hold.
//
// Browser: server-side fetch + reader rendering (browseWeb action,
// server/src/browser.ts). The iframe version failed on the user's
// real device for EVERY site — including example.com, which allows
// framing — because the space runs in a sandboxed WebView whose CSP
// blocks nested external frames wholesale. So the server fetches
// public pages/search results (SSRF-guarded, no cookies ever) and
// the panel renders results as cards and pages as a reader document
// with clickable links; history/back/forward/refresh are client
// state over a per-entry cache. That works on any device.
//
// Cloud Flow （云端 Flow bridge, 2026-12-17): the user wants to SEE
// the cloud browser live inside the space. No platform channel
// streams it in, Flow forbids framing, and the GitHub streaming
// projects cannot run here (probed 2026-12-17: no Docker/Podman
// for neko's WebRTC container and no UDP/public ingress into the
// sandboxed WebView; host Chromium is policy-locked — standalone
// launch dies with "Hatch WebGL domain policy is required" — so
// PixelStream/browserless CDP screencast has no browser to cast,
// and a Space exposes no WebSocket endpoint to the panel anyway;
// a server-side browser login would also park his Google session
// on the server, a red line). What CAN run is a screenshot relay:
// startFlowBridge spawns a Muse task that opens Flow's creation
// page in the cloud browser and reports a screenshot frame + page
// status every ~20s (reportBridgeFrame), picking up commands typed
// in the panel; finished media returns via saveBridgeResult into
// 素材库. The panel polls getFlowBridge every 3s and shows the
// latest frame — quasi-realtime, labeled as such. The copy-an-
// instruction-into-chat composer stays as the fallback entry.
// Self-serve fallbacks stay secondary: split-window Flow login
// with credits, prompt carry-over, finished media back via paste
// (Ctrl/Cmd+V on the tab), drag/drop, file pick, a pasted public
// media link (importMediaFromUrl, no cookies ever), or the bridge
// bookmarklet. Flow can never embed (X-Frame-Options SAMEORIGIN,
// login DENY — measured 2026-12-17) and proxying/streaming would
// route his Google session through this server (not built). The
// scraping reader browser is NOT a Flow route and is no longer
// promoted as one; it stays for ordinary web reading only.

import { useEffect, useRef, useState } from "react";
import {
AppWindow,
ArrowLeft,
ArrowRight,
BookmarkPlus,
Check,
Clapperboard,
ClipboardPaste,
Columns2,
Copy,
Download,
ExternalLink,
Globe,
Home,
ImagePlus,
KeyRound,
Link2,
Loader2,
LogIn,
MonitorPlay,
MonitorSmartphone,
Square,
Plus,
Sparkles,
Star,
History,
Bookmark,
RotateCw,
Search,
Send,
Smartphone,
Upload,
Wand2,
X,
} from "lucide-react";
import type { ProviderEntry } from "./ProvidersPanel";
import { logoForProvider } from "./providerLogos";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { fileToBase64 } from "@hatch/space-sdk/client";
import type { Actions } from "../../server/src/actions";
import { startDownload } from "./download-manager";

const FIELDS = actionFields<typeof Actions>();

type BrowseResult = ApiResponse<typeof api, "browseWeb">;

export const FLOW_URL = "https://flow.google.com/";
/** Default landing: the image/video creation page (new project
 * workspace), not the Flow home. Verified 2026-12-17:
 * labs.google/fx/tools/flow/project/new redirects here and the
 * Google sign-in continue URL returns here after login. */
export const FLOW_CREATE_URL = "https://flow.google.com/project/new";
const AI_STUDIO_URL = "https://aistudio.google.com/";
const LABS_URL = "https://labs.google/";
/** Built-in browser start page (own UI, always renders): search box
 * + shortcuts. Opening the panel lands here, ready to type. */
const HOME_PAGE = "about:home";
const ENGINE_KEY = "wu-xian-hua-bu-browser-engine";
/** Search engines the server can query (browseWeb). Baidu captchas
 * datacenter IPs, so the server auto-falls-back and says so. */
const SEARCH_ENGINES = {
  bing: { name: "必应" },
  baidu: { name: "百度" },
  ddg: { name: "DuckDuckGo" },
} as const;
type SearchEngine = keyof typeof SEARCH_ENGINES;
/** Official Flow app / help links (verbatim from search results
 * 2026-12-17; the Android help page carries the Play download). */
const FLOW_IOS_APP_URL = "https://apps.apple.com/us/app/google-flow/id6751294549";
const FLOW_HELP_ANDROID_URL =
  "https://support.google.com/flow/answer/16353333?hl=en&co=GENIE.Platform%3DAndroid";
const FLOW_HELP_IOS_URL =
  "https://support.google.com/flow/answer/16353333?co=GENIE.Platform%3DiOS&hl=en";

const PROMPT_KEY = "wu-xian-hua-bu-flow-prompt";
const PROJECT_KEY = "wu-xian-hua-bu-flow-project-link";
const STUDIO_JOBS_KEY = "wu-xian-hua-bu-studio-jobs";
const STUDIO_PREFS_KEY = "wu-xian-hua-bu-studio-prefs";

type StudioKind = "image" | "video";
type StudioAspect = "16:9" | "9:16" | "1:1" | "4:3" | "3:4" | "21:9";
type StudioResolution = "standard" | "high" | "ultra";
const STUDIO_ASPECTS: StudioAspect[] = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];

/** One studio generation, as persisted locally. The job itself lives
 * server-side (gen_jobs); this record is only enough to re-attach
 * polling and label the card after the panel closes or the page
 * dies mid-run. */
interface StudioJob {
  jobId: string;
  kind: StudioKind;
  prompt: string;
  aspect: StudioAspect;
  engineLabel: string;
  createdAt: number;
}
type JobStatus = ApiResponse<typeof api, "getJobStatuses">["jobs"][number];

/** Bridge bookmarklet: runs in the USER'S OWN browser on the Flow
 * page he is logged into, copies the open result's media link so
 * he can paste it into the bridge tab for import. It touches no
 * cookies/passwords and sends nothing anywhere — clipboard only.
 * Drag it to the bookmarks bar (desktop) or copy the code into a
 * bookmark manually. */
const BRIDGE_BOOKMARKLET =
  "javascript:(function(){var v=[].slice.call(document.querySelectorAll('video')).map(function(e){return e.currentSrc||e.src}).filter(Boolean);var i=[].slice.call(document.querySelectorAll('img')).filter(function(e){return e.naturalWidth>=512}).map(function(e){return e.currentSrc||e.src}).filter(function(s){return s&&s.indexOf('data:')!==0});var u=v[0]||i[i.length-1]||'';if(!u){alert('没找到图片/视频：先在 Flow 里打开生成结果再点这个书签');return}if(u.indexOf('blob:')===0){alert('这个结果是浏览器内部链接（blob:），复制过来也导不了。请在 Flow 里点下载，再回无限画布用粘贴/拖拽/选文件带回');return}navigator.clipboard.writeText(u).then(function(){alert('已复制成品链接，回无限画布「Flow 桥接」页粘贴导入')},function(){prompt('复制这个链接，回无限画布粘贴导入',u)})})()";

/** Reference-image encoding for studio generation: same discipline
 * as canvas nodes (App.tsx encodeRefImage) — small JPG/PNG pass
 * through, larger files re-encode down until the base64 fits the
 * request budget. */
async function encodeStudioRef(
  blob: Blob,
): Promise<{ dataBase64: string; mimeType: string } | null> {
  if (
    (blob.type === "image/jpeg" || blob.type === "image/png") &&
    blob.size <= 3_500_000
  ) {
    return fileToBase64(new File([blob], "reference", { type: blob.type }));
  }
  try {
    const bitmap = await createImageBitmap(blob);
    const attempts: { edge: number; quality: number }[] = [
      { edge: 2560, quality: 0.88 },
      { edge: 2048, quality: 0.82 },
      { edge: 1600, quality: 0.75 },
    ];
    let best: string | null = null;
    for (const { edge, quality } of attempts) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const g = canvas.getContext("2d");
      if (!g) return null;
      g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const dataBase64 = canvas.toDataURL("image/jpeg", quality).split(",")[1];
      if (!dataBase64) return null;
      best = dataBase64;
      if (dataBase64.length <= 4_600_000) break;
    }
    return best ? { dataBase64: best, mimeType: "image/jpeg" } : null;
  } catch {
    return null;
  }
}

/** Shortcuts that open in a new window because Google forbids
 * framing them (measured X-Frame-Options SAMEORIGIN / DENY). */
const EXTERNAL_SHORTCUTS: { name: string; url: string; note: string }[] = [
  { name: "Google Flow 创作页", url: FLOW_CREATE_URL, note: "新窗口 · 直达生成图片/视频" },
  { name: "Google 搜索", url: "https://www.google.com/", note: "新窗口 · 禁内嵌" },
  { name: "AI Studio", url: AI_STUDIO_URL, note: "新窗口 · 拿 Key" },
];

/** Shortcuts opened in the reader (server-fetched, in-panel). */
const READER_SHORTCUTS: { name: string; input: string; note: string }[] = [
  { name: "维基百科 · 广州", input: "https://zh.wikipedia.org/wiki/广州", note: "阅读" },
  { name: "哔哩哔哩", input: "https://www.bilibili.com/", note: "阅读" },
  { name: "Google Labs", input: LABS_URL, note: "阅读" },
  {
    name: "Flow 官方帮助",
    input: "https://support.google.com/flow/answer/16353333?hl=zh-Hans",
    note: "阅读",
  },
  { name: "Example", input: "https://example.com/", note: "阅读" },
];

function normalizeUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const withScheme = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const u = new URL(withScheme);
    if (!u.hostname.includes(".")) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Same domain-vs-keyword split the server uses, for UI decisions
 * (engine switch re-searches only keyword entries). */
function isDomainLike(raw: string): boolean {
  const text = raw.trim();
  return (
    /^https?:\/\//i.test(text) ||
    (!/\s/.test(text) && /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(text))
  );
}


interface BrowserTab {
  id: number;
  entries: string[];
  index: number;
  cache: Record<number, BrowseResult>;
  title: string;
}
interface Bookmark { title: string; url: string }
interface Visit { title: string; url: string; at: number }
const BOOKMARKS_KEY = "wu-xian-hua-bu-browser-bookmarks";
const HISTORY_KEY = "wu-xian-hua-bu-browser-history";
let tabSeq = 0;
function newBrowserTab(): BrowserTab {
  return { id: ++tabSeq, entries: [HOME_PAGE], index: 0, cache: {}, title: "新标签页" };
}
function loadJsonList<T>(key: string): T[] {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** The user's own Flow project / share / Tool link, deep-linked.
 * Only Google Flow hosts are accepted so the saved button can
 * never quietly become a launcher for some other site. */
function validateFlowLink(raw: string): string | null {
  const url = normalizeUrl(raw);
  if (!url) return null;
  const host = new URL(url).hostname;
  if (
    host === "flow.google.com" ||
    host === "labs.google" ||
    host === "labs.google.com"
  ) {
    return url;
  }
  return null;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

/** Every route that was actually probed, with its measured result.
 * Shown in the panel so "why can't it just embed" has evidence,
 * not a shrug. */
const ROUTES: { ok: boolean | null; name: string; note: string }[] = [
  {
    ok: true,
    name: "生成台在面板内直接生成（生成台页签）",
    note: "不用离开空间：写提示词、选图片/视频/画幅/参考图，面板里直接出图出视频、放到画布或存素材库。走 Muse 内置引擎（或你填了 Key 的外接平台），不扣 Flow 积分——积分只能在 Flow 网页/App 里用。",
  },
  {
    ok: true,
    name: "云端浏览器桥接：画面准实时回传（本页顶部）",
    note: "点「连接云端浏览器」后，后台任务在云端浏览器打开 Flow 创作页，每约 20 秒把截图帧+页面状态回传到面板顶部（准实时，不是视频直播），你在面板发指令它在那边执行，成品下载后直接存素材库。登录时停在登录页等你接管，密码不经空间。复制指令发聊天是备选入口。",
  },
  {
    ok: true,
    name: "成品同步：粘贴 / 链接 / 书签脚本",
    note: "自己在 Flow 生成时，成品回素材库/画布四条路：复制图片后在本页 Ctrl/Cmd+V 粘贴、拖拽/选下载文件、粘贴成品媒体链接服务端导入、桥接书签在你自己的 Flow 页面一键复制成品链接。都不碰你的 Google 登录会话。",
  },
  {
    ok: true,
    name: "分屏窗口打开（本页按钮）",
    note: "Flow 在屏幕右半边独立窗口打开、自己登录用积分；再点一次只聚焦同一个窗口、不重新加载里面正在编辑的项目，也不堆标签页。手机上退化为新标签。",
  },
  {
    ok: true,
    name: "装成独立 App 窗口（PWA）",
    note: "实测 Flow 带官方 PWA 清单（display: standalone），Chrome 可「安装为应用」、手机可加到主屏幕，之后像 App 一样一键进、登录状态常驻。",
  },
  {
    ok: true,
    name: "官方 Flow App（iOS / Android）",
    note: "Google 官方帮助确认双平台都有 App，项目与网页端同步、同一套积分；下方有官方链接。",
  },
  {
    ok: true,
    name: "项目 / 分享链接直达",
    note: "把你在 Flow 里复制的项目或分享链接存到本页（只存本机），以后一键直达那个项目，不用每次从首页找。",
  },
  {
    ok: true,
    name: "成品带回画布",
    note: "Flow 里下载好的图/视频，在本页选文件或拖进来，直接落到画布上继续连线编辑。",
  },
  {
    ok: false,
    name: "iframe 直接嵌进空间",
    note: "实测 flow.google.com 返回 X-Frame-Options: SAMEORIGIN，登录页 accounts.google.com 是 DENY——Google 明令禁止任何网站内嵌，框里必然白屏。",
  },
  {
    ok: false,
    name: "Whisk / ImageFX / VideoFX 旧入口",
    note: "实测 labs.google/fx/tools/whisk、image-fx、video-fx、flow 全部 308 跳回 flow.google.com，没有不禁嵌的后门；Labs 首页本身未禁嵌，但点进 Flow 还是落到被禁的域名。",
  },
  {
    ok: false,
    name: "官方分享 / 嵌入代码",
    note: "官方帮助只有「复制分享链接」（图片/视频/Tool），没有嵌入代码；分享链接也在 flow.google.com 上，同样禁嵌。",
  },
  {
    ok: false,
    name: "服务端反向代理改响应头",
    note: "要把 Flow 页面经空间服务器转发并剥掉安全头，你的 Google 登录 Cookie 必然经服务器转发——等于把账号会话交到服务器手里，安全红线，不做。",
  },
  {
    ok: false,
    name: "neko 虚拟浏览器 WebRTC 串流（GitHub m1k1o/neko）",
    note: "2026-12-17 实测环境：宿主机没有 Docker/Podman，neko 的容器根本起不来；就算能起，WebRTC 要 UDP 端口+公网入口，空间只有 HTTP 动作通道、客户端在沙箱 WebView 里，没有能连进来的端口。跑不了。",
  },
  {
    ok: false,
    name: "PixelStream / browserless / Remote-Browser（CDP/Playwright 截图串流+输入注入）",
    note: "2026-12-17 实测：宿主机 Chromium 被平台策略锁死，独立启动直接报「Hatch WebGL domain policy is required for browser startup」，CDP Page.startScreencast 无从谈起；空间也没有 WebSocket 服务端点给面板连帧流。且服务端浏览器登 Flow 等于把 Google 会话放服务器上，红线不做。桥接因此走云端浏览器截图回传（约 20 秒一帧）。",
  },
  {
    ok: false,
    name: "浏览器扩展拆安全头",
    note: "手机 WebView 装不了扩展；桌面拆掉 Google 的防点击劫持头、把登录页塞进框里也有钓鱼风险，不推荐。",
  },
  {
    ok: false,
    name: "把云端浏览器画面视频直播嵌进面板",
    note: "平台没有给 Space 提供可内嵌/可遥控的云端浏览器视频通道，你电脑上的 Chrome 也没有桥进空间的接口。最接近的准实时方案已做：截图帧桥接（约 20 秒一帧+状态+指令通道），见本页顶部。",
  },
  {
    ok: null,
    name: "Gemini API 在画布内生成（备用）",
    note: "同源模型能在画布节点里直接生成，但按量计费、不走 Flow 积分——你已选积分路线，仅折叠保留在页底。",
  },
];

export function BrowserPanel({
  hidden,
  providers,
  boardId,
  onClose,
  onOpenGeminiConfig,
  onCreateGenNode,
  onImportFiles,
  onPlaceMedia,
}: {
  /** Kept mounted while hidden so the page + panel state persist. */
  hidden: boolean;
  providers: ProviderEntry[];
  /** Current board, for studio generation jobs. */
  boardId: number | null;
  onClose: () => void;
  onOpenGeminiConfig: () => void;
  onCreateGenNode: (kind: "image" | "video") => void;
  /** Flow finished media files -> straight onto the canvas (closes panel). */
  onImportFiles: (files: File[]) => void;
  /** Already-stored media (studio result / library entry / link
   * import) -> canvas node, panel stays open. */
  onPlaceMedia: (media: {
    blobKey: string;
    url: string;
    kind: "image" | "video";
  }) => void;
}) {
  const [tab, setTab] = useState<"cloud" | "studio" | "browser">("cloud");
  // Browser model follows mature open-source browser UIs
  // (ruodaoai/ruodao-browser MIT — Electron/React multi-tab +
  // bookmarks + history; shirakaba/react-native-web-browser-app —
  // omnibox + nav state; terax Apache-2.0 — browser as a workspace
  // tab with URL bar): multiple tabs, each with its own history
  // stack and result cache, a bookmarks bar, persisted history, and
  // omnibox suggestions. Only the rendering engine differs: those
  // shells embed Chromium/WebView, which this space's WebView CSP
  // blocks wholesale, so pages render via server fetch + reader.
  const [tabs, setTabs] = useState<BrowserTab[]>(() => [newBrowserTab()]);
  const [activeId, setActiveId] = useState(() => tabs[0]?.id ?? 1);
  const [loadingKey, setLoadingKey] = useState("");
  const [address, setAddress] = useState("");
  const [addressFocused, setAddressFocused] = useState(false);
  const [navError, setNavError] = useState("");
  const [engine, setEngine] = useState<SearchEngine>(() => {
    const saved = window.localStorage.getItem(ENGINE_KEY);
    return saved === "baidu" || saved === "ddg" ? saved : "bing";
  });
  const [homeQuery, setHomeQuery] = useState("");
  const [bookmarks, setBookmarks] = useState<Bookmark[]>(() =>
    loadJsonList<Bookmark>(BOOKMARKS_KEY),
  );
  const [visitHistory, setVisitHistory] = useState<Visit[]>(() =>
    loadJsonList<Visit>(HISTORY_KEY),
  );
  const [drawer, setDrawer] = useState<"bookmarks" | "history" | null>(null);
  const fetchSeq = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [prompt, setPrompt] = useState(
    () => window.localStorage.getItem(PROMPT_KEY) ?? "",
  );
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [projectLink, setProjectLink] = useState(
    () => window.localStorage.getItem(PROJECT_KEY) ?? "",
  );
  const [projectDraft, setProjectDraft] = useState("");
  const [projectError, setProjectError] = useState("");
  const [launchMsg, setLaunchMsg] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const flowWinRef = useRef<Window | null>(null);
  const flowWinTargetRef = useRef("");

  useEffect(() => {
    window.localStorage.setItem(PROMPT_KEY, prompt);
  }, [prompt]);
  useEffect(() => {
    window.localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(bookmarks));
  }, [bookmarks]);
  useEffect(() => {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(visitHistory));
  }, [visitHistory]);

  const active = tabs.find((t) => t.id === activeId) ?? tabs[0]!;
  const entries = active.entries;
  const index = active.index;
  const entry = entries[index] ?? HOME_PAGE;
  const isHome = entry === HOME_PAGE;
  const result = active.cache[index];
  const loading = loadingKey === `${active.id}:${index}`;
  const gemini = providers.find((p) => p.presetId === "gemini");
  const geminiLogo = logoForProvider(gemini);
  const targetUrl = projectLink || FLOW_CREATE_URL;
  const externalUrl =
    result?.url ||
    (isDomainLike(entry)
      ? /^https?:\/\//i.test(entry)
        ? entry
        : `https://${entry}`
      : "https://www.bing.com/");
  const bookmarked = bookmarks.some((b) => b.url === externalUrl && !isHome);
  const suggestions =
    addressFocused && address.trim()
      ? [...bookmarks, ...visitHistory]
          .filter(
            (v, i, arr) =>
              arr.findIndex((x) => x.url === v.url) === i &&
              (v.title.toLowerCase().includes(address.trim().toLowerCase()) ||
                v.url.toLowerCase().includes(address.trim().toLowerCase())),
          )
          .slice(0, 6)
      : [];

  const patchTab = (id: number, patch: Partial<BrowserTab>) =>
    setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t)));

  const loadEntry = async (
    tabId: number,
    at: number,
    input: string,
    eng: SearchEngine,
  ) => {
    const seq = ++fetchSeq.current;
    setLoadingKey(`${tabId}:${at}`);
    try {
      const res = await api.browseWeb({ input, engine: eng });
      if (fetchSeq.current !== seq) return;
      setTabs((ts) =>
        ts.map((t) =>
          t.id === tabId
            ? {
                ...t,
                cache: { ...t.cache, [at]: res },
                title: res.title || input,
              }
            : t,
        ),
      );
      if (res.kind !== "error") {
        const visit: Visit = {
          title: res.title || input,
          url: res.url || input,
          at: Date.now(),
        };
        setVisitHistory((h) =>
          [visit, ...h.filter((v) => v.url !== visit.url)].slice(0, 80),
        );
      }
    } catch (err) {
      if (fetchSeq.current !== seq) return;
      const fail: BrowseResult = {
        kind: "error",
        title: input,
        url: isDomainLike(input)
          ? /^https?:\/\//i.test(input)
            ? input
            : `https://${input}`
          : "",
        engineUsed: "",
        note: `请求失败：${err instanceof Error ? err.message : String(err)}。点重试，或在新窗口打开。`,
        results: [],
        blocks: [],
        links: [],
      };
      setTabs((ts) =>
        ts.map((t) =>
          t.id === tabId
            ? { ...t, cache: { ...t.cache, [at]: fail }, title: input }
            : t,
        ),
      );
    } finally {
      if (fetchSeq.current === seq) setLoadingKey("");
    }
  };

  const navigate = (raw: string) => {
    const input = raw.trim();
    if (!input) {
      setNavError("输入关键词搜索，或输入网址打开。");
      return;
    }
    setNavError("");
    setTab("browser");
    setDrawer(null);
    const nextEntries = [...entries.slice(0, index + 1), input];
    const at = nextEntries.length - 1;
    const keptCache: Record<number, BrowseResult> = {};
    for (const [k, v] of Object.entries(active.cache)) {
      if (Number(k) <= index) keptCache[Number(k)] = v;
    }
    patchTab(active.id, {
      entries: nextEntries,
      index: at,
      cache: keptCache,
      title: input === HOME_PAGE ? "新标签页" : input,
    });
    setAddress(input === HOME_PAGE ? "" : input);
    scrollRef.current?.scrollTo({ top: 0 });
    if (input !== HOME_PAGE) void loadEntry(active.id, at, input, engine);
  };

  const go = (delta: number) => {
    const next = index + delta;
    if (next < 0 || next >= entries.length) return;
    patchTab(active.id, { index: next });
    const target = entries[next] ?? HOME_PAGE;
    setAddress(target === HOME_PAGE ? "" : target);
    scrollRef.current?.scrollTo({ top: 0 });
    if (target !== HOME_PAGE && !active.cache[next]) {
      void loadEntry(active.id, next, target, engine);
    }
  };

  const refresh = () => {
    if (isHome) return;
    const kept = { ...active.cache };
    delete kept[index];
    patchTab(active.id, { cache: kept });
    void loadEntry(active.id, index, entry, engine);
  };

  const pickEngine = (next: SearchEngine) => {
    setEngine(next);
    window.localStorage.setItem(ENGINE_KEY, next);
    if (!isHome && !isDomainLike(entry)) {
      void loadEntry(active.id, index, entry, next);
    }
  };

  const openTab = (input?: string) => {
    const t = newBrowserTab();
    setTabs((ts) => [...ts, t]);
    setActiveId(t.id);
    setAddress(input ?? "");
    setTab("browser");
    if (input) {
      patchTab(t.id, { entries: [HOME_PAGE, input], index: 1, title: input });
      void loadEntry(t.id, 1, input, engine);
    }
  };

  const closeTab = (id: number) => {
    setTabs((ts) => {
      if (ts.length <= 1) return [newBrowserTab()];
      return ts.filter((t) => t.id !== id);
    });
    if (id === activeId) {
      const rest = tabs.filter((t) => t.id !== id);
      const nextActive = rest[rest.length - 1];
      if (nextActive) {
        setActiveId(nextActive.id);
        const e = nextActive.entries[nextActive.index] ?? HOME_PAGE;
        setAddress(e === HOME_PAGE ? "" : e);
      }
    }
  };

  const switchTab = (t: BrowserTab) => {
    setActiveId(t.id);
    const e = t.entries[t.index] ?? HOME_PAGE;
    setAddress(e === HOME_PAGE ? "" : e);
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const toggleBookmark = () => {
    if (isHome) return;
    if (bookmarked) {
      setBookmarks((b) => b.filter((x) => x.url !== externalUrl));
    } else {
      setBookmarks((b) => [
        { title: result?.title || entry, url: externalUrl },
        ...b,
      ]);
    }
  };

  const [syncMsg, setSyncMsg] = useState("");
  const [syncing, setSyncing] = useState(false);
  /** Media sync: reader images already live in owned blob storage;
   * one tap drops them onto the canvas as nodes or into 素材库.
   * (Flow-generated media syncs via the Flow tab's import — the
   * panel cannot see inside the user's Flow window, so that leg is
   * one-tap file import, stated plainly there.) */
  const fetchAsFile = async (src: string, name: string): Promise<File> => {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`图片读取失败（${res.status}）`);
    const blob = await res.blob();
    const ext =
      blob.type === "image/png"
        ? "png"
        : blob.type === "image/webp"
          ? "webp"
          : blob.type === "image/gif"
            ? "gif"
            : "jpg";
    return new File([blob], `${name}.${ext}`, { type: blob.type });
  };
  const syncImageToCanvas = async (src: string, alt: string) => {
    setSyncing(true);
    try {
      const file = await fetchAsFile(src, alt || "网页图片");
      onImportFiles([file]);
      setSyncMsg("已同步到画布，关掉面板就能看到图片节点。");
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : "同步失败，请重试。");
    } finally {
      setSyncing(false);
    }
  };
  const syncAllImagesToCanvas = async () => {
    const imgs = (result?.blocks ?? []).filter((b) => b.kind === "img");
    if (!imgs.length) return;
    setSyncing(true);
    try {
      const files = await Promise.all(
        imgs.map((b, i) => fetchAsFile(b.src, b.text || `网页图片${i + 1}`)),
      );
      onImportFiles(files);
      setSyncMsg(`已把 ${files.length} 张图片同步到画布。`);
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : "同步失败，请重试。");
    } finally {
      setSyncing(false);
    }
  };
  const saveImageToLibrary = async (src: string, alt: string) => {
    setSyncing(true);
    try {
      const file = await fetchAsFile(src, alt || "网页图片");
      const { dataBase64 } = await fileToBase64(file);
      await api.addAsset({
        name: (alt || result?.title || "网页图片").slice(0, 40),
        dataBase64,
        mimeType: file.type,
      });
      setSyncMsg("已存进素材库（我的素材）。");
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : "存素材库失败，请重试。");
    } finally {
      setSyncing(false);
    }
  };

  /** Split-window launch: a named popup sized to the right half of
   * the screen. Repeat taps refocus the same Flow window (login +
   * project intact) instead of opening a new tab every time. */
  const openSplit = (target: string) => {
    const existing = flowWinRef.current;
    if (existing && !existing.closed && flowWinTargetRef.current === target) {
      existing.focus();
      setLaunchMsg(
        "窗口已经开着，已帮你聚焦过去——里面正在编辑的项目原样保留，不会重新加载。",
      );
      return;
    }
    const availW = window.screen.availWidth || window.innerWidth;
    const availH = window.screen.availHeight || window.innerHeight;
    const w = Math.max(420, Math.floor(availW / 2));
    const left = Math.max(0, availW - w);
    const win = window.open(
      target,
      "google-flow-window",
      `popup=yes,width=${w},height=${availH},left=${left},top=0`,
    );
    if (win) {
      flowWinRef.current = win;
      flowWinTargetRef.current = target;
      win.focus();
      setLaunchMsg(
        "已在屏幕右半边打开（把空间窗口摆到左半边就是并排；再点一次只聚焦、不重新加载）。在里面登录自己的账号，切回空间状态不丢。",
      );
    } else {
      setLaunchMsg("浏览器拦下了分屏窗口，改用「新标签打开」一样能进。");
    }
  };

  const saveProjectLink = () => {
    const valid = validateFlowLink(projectDraft);
    if (!valid) {
      setProjectError(
        "这不是 Flow 链接：请粘贴 flow.google.com 或 labs.google 的项目/分享链接。",
      );
      return;
    }
    setProjectLink(valid);
    window.localStorage.setItem(PROJECT_KEY, valid);
    setProjectDraft("");
    setProjectError("");
    setLaunchMsg("项目链接已存到本机，下面的打开按钮以后直达这个项目。");
  };

  const clearProjectLink = () => {
    setProjectLink("");
    window.localStorage.removeItem(PROJECT_KEY);
    setLaunchMsg("已清除项目链接，打开按钮恢复为默认直达生成图片/视频创作页。");
  };

  const importFiles = (files: File[]) => {
    const media = files.filter(
      (f) => f.type.startsWith("image/") || f.type.startsWith("video/"),
    );
    if (media.length) onImportFiles(media);
  };

  // ---- 云端 Flow entry: instruction composer -------------------------
  // The cloud browser itself lives outside the space (Muse operates
  // it from chat); this panel's job is to hand the user a ready-made
  // instruction to send, then receive the finished work back into
  // 素材库 below.
  const [cloudKind, setCloudKind] = useState<StudioKind>("video");
  const [cloudAspect, setCloudAspect] = useState<StudioAspect>("16:9");
  const [copiedInstruction, setCopiedInstruction] = useState(false);
  const instructionText = prompt.trim()
    ? `用云端浏览器打开 Google Flow 生成图片/视频创作页（https://flow.google.com/project/new，默认直达新建项目创作页，不要停在 Flow 首页），帮我生成${cloudKind === "video" ? "一条" : "一张"} ${cloudAspect} ${cloudKind === "video" ? "视频" : "图片"}：在创作页 prompt box 里选${cloudKind === "video" ? " Video 模型" : "图片模型"}、画幅 ${cloudAspect}，提示词：「${prompt.trim()}」。需要登录时停下来让我接管登录（用我自己的账号积分，登录后回到创作页继续）；生成完把成品下载下来，保存到无限画布素材库（我的素材），存好后告诉我。`
    : `用云端浏览器打开 Google Flow 生成图片/视频创作页（https://flow.google.com/project/new，默认直达新建项目创作页，不要停在 Flow 首页），打开后停在创作页等我指令。需要登录时让我接管登录（用我自己的账号积分，登录后回到创作页）；之后我让你生成的成品，下载后都保存到无限画布素材库（我的素材）。`;
  const copyInstruction = async () => {
    if (await copyText(instructionText)) {
      setCopiedInstruction(true);
      window.setTimeout(() => setCopiedInstruction(false), 2500);
    }
  };

  // ---- 成品同步素材库 -------------------------------------------------
  const [bridgeMsg, setBridgeMsg] = useState("");
  const [bridgeBusy, setBridgeBusy] = useState(false);
  const [linkDraft, setLinkDraft] = useState("");
  const [lastImported, setLastImported] = useState<{
    blobKey: string;
    url: string;
    kind: "image" | "video";
  } | null>(null);
  const [recentAssets, setRecentAssets] = useState<
    ApiResponse<typeof api, "listAssets">["assets"]
  >([]);
  const [assetsMsg, setAssetsMsg] = useState("");
  const [copiedBookmarklet, setCopiedBookmarklet] = useState(false);
  const bookmarkletRef = useRef<HTMLAnchorElement | null>(null);
  useEffect(() => {
    // React sanitizes javascript: hrefs in JSX; set it imperatively
    // so the link is draggable to the bookmarks bar.
    bookmarkletRef.current?.setAttribute("href", BRIDGE_BOOKMARKLET);
  }, [tab]);

  const refreshAssets = async () => {
    try {
      const res = await api.listAssets({});
      setRecentAssets(
        res.assets.filter((a) => a.collection === "mine").slice(-12).reverse(),
      );
      setAssetsMsg("");
    } catch (err) {
      setAssetsMsg(
        `素材库读取失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  useEffect(() => {
    if (!hidden && tab === "cloud") void refreshAssets();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden, tab]);


  // ---- 云端浏览器桥接 (screenshot relay viewport) ---------------------
  // startFlowBridge spawns a task operating the cloud browser on
  // Flow; it reports a screenshot frame + status every ~20s and
  // picks up commands typed here. The panel polls getFlowBridge
  // every 3s while open — quasi-realtime frames, not a video stream
  // (no channel streams the cloud browser into a Space; neko needs
  // Docker+WebRTC/UDP, PixelStream/browserless need a launchable
  // Chromium + a WebSocket endpoint — probed 2026-12-17, none exist
  // in this environment; see ROUTES).
  type BridgeState = ApiResponse<typeof api, "getFlowBridge">;
  const [bridge, setBridge] = useState<BridgeState | null>(null);
  const [bridgeCmd, setBridgeCmd] = useState("");
  const [bridgeUiBusy, setBridgeUiBusy] = useState(false);
  const [bridgeUiMsg, setBridgeUiMsg] = useState("");
  const [bridgeNow, setBridgeNow] = useState(() => Date.now());
  const bridgeResultRef = useRef<number | null>(null);
  const applyBridge = (next: BridgeState) => {
    setBridge((prev) =>
      prev && prev.frameSeq === next.frameSeq && prev.frameUrl
        ? { ...next, frameUrl: prev.frameUrl }
        : next,
    );
    setBridgeNow(Date.now());
    if (
      next.lastResultAt &&
      bridgeResultRef.current !== null &&
      next.lastResultAt !== bridgeResultRef.current
    ) {
      void refreshAssets();
    }
    bridgeResultRef.current = next.lastResultAt;
  };
  useEffect(() => {
    if (hidden || tab !== "cloud") return;
    let alive = true;
    const poll = async () => {
      try {
        const next = await api.getFlowBridge({});
        if (alive) applyBridge(next);
      } catch {
        // Transient poll failure: keep last frame, next tick retries.
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 3000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden, tab]);
  const bridgeActive =
    bridge != null &&
    ["starting", "live", "waiting_login", "working", "stopping"].includes(
      bridge.status,
    );
  const bridgeStatusLabel: Record<string, string> = {
    idle: "未连接",
    starting: "连接中…",
    live: "已连接 · 待命",
    waiting_login: "等你登录",
    working: "执行中",
    stopping: "停止中…",
    stopped: "已停止",
    error: "桥接出错",
  };
  const startBridge = async () => {
    setBridgeUiBusy(true);
    setBridgeUiMsg("");
    try {
      const instruction = prompt.trim()
        ? `在 Flow 创作页生成${cloudKind === "video" ? "一条" : "一张"} ${cloudAspect} ${cloudKind === "video" ? "视频" : "图片"}，提示词：「${prompt.trim()}」。选好模型和画幅再点生成，生成完下载成品并存进素材库。`
        : undefined;
      applyBridge(await api.startFlowBridge({ instruction }));
      setBridgeUiMsg(
        instruction
          ? "桥接启动中，指令已排队——画面几秒内会出现在这里。"
          : "桥接启动中——云端浏览器打开 Flow 创作页后，画面会出现在这里。",
      );
    } catch (err) {
      setBridgeUiMsg(err instanceof Error ? err.message : "桥接启动失败。");
    } finally {
      setBridgeUiBusy(false);
    }
  };
  const stopBridge = async () => {
    if (!bridge?.sessionId) return;
    setBridgeUiBusy(true);
    try {
      applyBridge(await api.stopFlowBridge({ sessionId: bridge.sessionId }));
    } catch (err) {
      setBridgeUiMsg(err instanceof Error ? err.message : "停止失败。");
    } finally {
      setBridgeUiBusy(false);
    }
  };
  const sendBridgeCmd = async (raw?: string) => {
    const text = (raw ?? bridgeCmd).trim();
    if (!text) {
      setBridgeUiMsg("先写指令，比如「生成一条 16:9 视频：海边日落，鲸鱼娘挥手」。");
      return;
    }
    if (!bridge?.sessionId || !bridgeActive) {
      setBridgeUiMsg("桥接没在运行，先点「连接云端浏览器」。");
      return;
    }
    setBridgeUiBusy(true);
    setBridgeUiMsg("");
    try {
      applyBridge(
        await api.sendBridgeCommand({ sessionId: bridge.sessionId, text }),
      );
      if (!raw) setBridgeCmd("");
      setBridgeUiMsg("指令已发，桥接下一轮心跳（约 20 秒内）开始执行，画面里能看到。");
    } catch (err) {
      setBridgeUiMsg(err instanceof Error ? err.message : "指令发送失败。");
    } finally {
      setBridgeUiBusy(false);
    }
  };

  const syncFilesToLibrary = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    const videos = files.filter((f) => f.type.startsWith("video/"));
    if (!images.length && !videos.length) {
      setBridgeMsg("没收到图片/视频文件。复制 Flow 成品图后粘贴，或选下载好的文件。");
      return;
    }
    setBridgeBusy(true);
    try {
      let saved = 0;
      for (const f of images) {
        if (
          !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(
            f.type,
          )
        ) {
          throw new Error(
            `「${f.name || "粘贴的图片"}」是 ${f.type} 格式，素材库只收 JPG/PNG/WebP/GIF。先转格式，或用「放到画布」。`,
          );
        }
        const { dataBase64 } = await fileToBase64(f);
        await api.addAsset({
          name: (prompt.trim() || f.name.replace(/\.[^.]+$/, "") || "Flow 成品").slice(0, 40),
          dataBase64,
          mimeType: f.type,
        });
        saved++;
      }
      if (videos.length) {
        onImportFiles(videos);
        setBridgeMsg(
          saved
            ? `${saved} 张图片已同步到素材库；视频素材库不收，已放到画布。`
            : "视频素材库不收，已放到画布（仓库里也能找到）。",
        );
      } else {
        setBridgeMsg(`${saved} 张图片已同步到素材库（我的素材），下面能看到。`);
      }
      await refreshAssets();
    } catch (err) {
      setBridgeMsg(err instanceof Error ? err.message : "同步失败，请重试。");
    } finally {
      setBridgeBusy(false);
    }
  };

  // Paste anywhere on the cloud tab: image/video files sync to the
  // library; a pasted media link imports through the server. Text
  // fields keep their normal paste.
  useEffect(() => {
    if (hidden || tab !== "cloud") return;
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "TEXTAREA" || t.tagName === "INPUT") return;
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length) {
        e.preventDefault();
        void syncFilesToLibrary(files);
        return;
      }
      const text = e.clipboardData?.getData("text")?.trim() ?? "";
      if (/^https:\/\//i.test(text)) {
        e.preventDefault();
        setLinkDraft(text);
        void importLink(text);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden, tab, prompt]);

  const readClipboard = async () => {
    try {
      const items = await navigator.clipboard.read();
      const files: File[] = [];
      for (const item of items) {
        for (const type of item.types) {
          if (type.startsWith("image/")) {
            const blob = await item.getType(type);
            files.push(
              new File([blob], `flow-paste.${type.split("/")[1] ?? "png"}`, {
                type,
              }),
            );
          }
        }
      }
      if (files.length) {
        await syncFilesToLibrary(files);
        return;
      }
      const text = (await navigator.clipboard.readText()).trim();
      if (/^https:\/\//i.test(text)) {
        setLinkDraft(text);
        await importLink(text);
        return;
      }
      setBridgeMsg("剪贴板里没有图片或链接。先在 Flow 里复制成品图/链接，再回来点这个。");
    } catch {
      setBridgeMsg(
        "浏览器没给剪贴板读取权限。改用键盘 Ctrl/Cmd+V 粘贴到本页，一样同步。",
      );
    }
  };

  const importLink = async (raw: string) => {
    const url = raw.trim();
    if (!url) {
      setBridgeMsg("先粘贴成品链接。");
      return;
    }
    setBridgeBusy(true);
    try {
      const imported = await api.importMediaFromUrl({ url });
      setLastImported(imported);
      if (imported.kind === "image") {
        await api.addAsset({
          name: (prompt.trim() || "Flow 成品").slice(0, 40),
          blobKey: imported.blobKey,
          mimeType: imported.mimeType,
        });
        setBridgeMsg("图片已导入并同步到素材库（我的素材）。");
        await refreshAssets();
      } else {
        onPlaceMedia(imported);
        setBridgeMsg("视频已导入并放到画布（视频素材库不收，仓库里也能找到）。");
      }
      setLinkDraft("");
    } catch (err) {
      setBridgeMsg(err instanceof Error ? err.message : "链接导入失败。");
    } finally {
      setBridgeBusy(false);
    }
  };

  // ---- 生成台 (in-panel generation) -----------------------------------
  const [studioKind, setStudioKind] = useState<StudioKind>(() => {
    try {
      const p = JSON.parse(
        window.localStorage.getItem(STUDIO_PREFS_KEY) ?? "{}",
      ) as { kind?: string };
      return p.kind === "video" ? "video" : "image";
    } catch {
      return "image";
    }
  });
  const [studioAspect, setStudioAspect] = useState<StudioAspect>("16:9");
  const [studioDuration, setStudioDuration] = useState<5 | 10 | 15 | 20 | 30>(5);
  const [studioAudio, setStudioAudio] = useState<
    ("dialogue" | "ambient" | "music")[]
  >(["dialogue", "ambient"]);
  const [studioResolution, setStudioResolution] =
    useState<StudioResolution>("high");
  const [studioCount, setStudioCount] = useState<1 | 2 | 4>(1);
  const [studioEngine, setStudioEngine] = useState<string>("builtin");
  const [studioRefs, setStudioRefs] = useState<{ file: File; url: string }[]>(
    [],
  );
  const [studioJobs, setStudioJobs] = useState<StudioJob[]>(() =>
    loadJsonList<StudioJob>(STUDIO_JOBS_KEY).slice(0, 12),
  );
  const [jobStatuses, setJobStatuses] = useState<Record<string, JobStatus>>(
    {},
  );
  const [studioMsg, setStudioMsg] = useState("");
  const [studioBusy, setStudioBusy] = useState(false);
  const studioRefInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    window.localStorage.setItem(
      STUDIO_PREFS_KEY,
      JSON.stringify({ kind: studioKind }),
    );
  }, [studioKind]);
  useEffect(() => {
    window.localStorage.setItem(
      STUDIO_JOBS_KEY,
      JSON.stringify(studioJobs.slice(0, 12)),
    );
  }, [studioJobs]);

  const studioEngines = providers.filter(
    (p) =>
      p.config &&
      (studioKind === "image" ? p.supportsImage : p.supportsVideo),
  );
  const effectiveEngine =
    studioEngine !== "builtin" &&
    studioEngines.some((p) => String(p.config?.id) === studioEngine)
      ? studioEngine
      : "builtin";

  const fetchJobStatuses = async (ids: string[]) => {
    if (!ids.length) return;
    try {
      const res = await api.getJobStatuses({ jobIds: ids.slice(0, 50) });
      setJobStatuses((prev) => {
        const next = { ...prev };
        for (const j of res.jobs) next[j.id] = j;
        return next;
      });
    } catch {
      // Transient poll failure: keep last known state, next tick retries.
    }
  };
  // Re-attach to persisted jobs on first mount, then poll pending.
  const studioJobsRef = useRef(studioJobs);
  studioJobsRef.current = studioJobs;
  useEffect(() => {
    void fetchJobStatuses(studioJobsRef.current.map((j) => j.jobId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const pendingJobIds = studioJobs
    .map((j) => j.jobId)
    .filter((id) => {
      const s = jobStatuses[id]?.status;
      return !s || s === "queued" || s === "generating";
    });
  const pendingKey = pendingJobIds.join(",");
  useEffect(() => {
    if (!pendingKey) return;
    const timer = window.setInterval(() => {
      void fetchJobStatuses(pendingKey.split(","));
    }, 4000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingKey]);

  const addStudioRefs = (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    setStudioRefs((prev) =>
      [...prev, ...images.map((file) => ({ file, url: URL.createObjectURL(file) }))].slice(0, 8),
    );
  };

  const runStudioGenerate = async () => {
    if (!prompt.trim()) {
      setStudioMsg("先写提示词再生成。");
      return;
    }
    if (boardId == null) {
      setStudioMsg("画布还没打开，等画布加载完再生成。");
      return;
    }
    setStudioBusy(true);
    setStudioMsg("");
    try {
      const refImages: { dataBase64: string; mimeType: string }[] = [];
      for (const ref of studioRefs) {
        const encoded = await encodeStudioRef(ref.file);
        if (!encoded) {
          throw new Error("有一张参考图读取失败，换一张再试。");
        }
        refImages.push(encoded);
      }
      const providerId =
        effectiveEngine === "builtin" ? null : Number(effectiveEngine);
      const engineLabel =
        providerId == null
          ? "Muse 内置"
          : (studioEngines.find((p) => p.config?.id === providerId)?.config
              ?.name ?? "外接平台");
      const count = studioKind === "image" ? studioCount : 1;
      const created: StudioJob[] = [];
      for (let i = 0; i < count; i++) {
        const job = await api.requestGeneration({
          boardId,
          nodeId: `studio-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          providerId,
          kind: studioKind,
          prompt: prompt.trim(),
          aspect: studioAspect,
          resolution:
            studioKind === "video" && studioResolution === "ultra"
              ? "high"
              : studioResolution,
          durationSec:
            studioKind === "video"
              ? providerId != null && studioDuration > 10
                ? 10
                : studioDuration
              : null,
          audioOpts: studioKind === "video" ? studioAudio : null,
          refTexts: [],
          refImages,
        });
        created.push({
          jobId: job.id,
          kind: studioKind,
          prompt: prompt.trim(),
          aspect: studioAspect,
          engineLabel,
          createdAt: Date.now(),
        });
        setJobStatuses((prev) => ({ ...prev, [job.id]: job }));
      }
      setStudioJobs((prev) => [...created.reverse(), ...prev].slice(0, 12));
      setStudioMsg(
        `已提交 ${created.length} 个生成任务（${engineLabel}），结果出来在下面，关掉面板也不会丢。`,
      );
    } catch (err) {
      setStudioMsg(err instanceof Error ? err.message : "生成请求失败。");
    } finally {
      setStudioBusy(false);
    }
  };

  const saveStudioResultToLibrary = async (job: StudioJob) => {
    const status = jobStatuses[job.jobId];
    if (!status?.resultBlobKey || job.kind !== "image") return;
    setStudioBusy(true);
    try {
      const ext = status.resultBlobKey.split(".").pop()?.toLowerCase() ?? "";
      const mimeType =
        ext === "png"
          ? "image/png"
          : ext === "webp"
            ? "image/webp"
            : ext === "gif"
              ? "image/gif"
              : "image/jpeg";
      await api.addAsset({
        name: job.prompt.slice(0, 40) || "生成台成品",
        blobKey: status.resultBlobKey,
        mimeType,
      });
      setStudioMsg("已存进素材库（我的素材）。");
    } catch (err) {
      setStudioMsg(err instanceof Error ? err.message : "存素材库失败。");
    } finally {
      setStudioBusy(false);
    }
  };

  const useStudioResultAsRef = async (job: StudioJob) => {
    const status = jobStatuses[job.jobId];
    if (!status?.resultUrl) return;
    try {
      const file = await fetchAsFile(status.resultUrl, "生成台参考图");
      addStudioRefs([file]);
      setStudioMsg("已加为参考图，改提示词再生成就是接着这张改。");
    } catch (err) {
      setStudioMsg(err instanceof Error ? err.message : "读取结果失败。");
    }
  };

  const toolBtn =
    "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)] disabled:opacity-35";
  const chipCls = (active: boolean) =>
    `flex h-8 shrink-0 items-center rounded-full px-3.5 text-xs font-medium ${
      active
        ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
        : "bg-[var(--glass-fill-hover)] text-[var(--text)]"
    }`;

  // Hidden = unmounted DOM, state kept. The panel used to stay in
  // the tree with display:none once opened — reader-page images,
  // bridge frames and studio results kept their decoded bitmaps
  // for the rest of the session （闪退降负）. All panel state lives
  // in hooks above, so reopening restores tabs/drafts/results;
  // only scroll position resets.
  if (hidden) return null;

  return (
    <div
      role="dialog"
      aria-label="云端 Flow、生成台与空间内浏览器"
      className="fixed inset-0 z-[56] flex flex-col bg-[var(--bg)]"
      style={{ paddingTop: "env(safe-area-inset-top)" }}
    >
      {/* header: tabs + close */}
      <div className="flex items-center gap-2 px-3 pb-2 pt-3">
        <Globe size={17} className="shrink-0 text-[var(--accent)]" />
        <div
          role="tablist"
          aria-label="Flow 面板页签"
          className="flex rounded-full bg-[var(--glass-fill)] p-1"
        >
          {(
            [
              ["cloud", "云端 Flow"],
              ["studio", "生成台"],
              ["browser", "浏览器"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              aria-label={`${label}页签`}
              onClick={() => setTab(key)}
              className={`h-8 rounded-full px-4 text-sm font-medium ${
                tab === key
                  ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                  : "text-[var(--dim)] hover:text-[var(--text)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="hidden min-w-0 flex-1 truncate text-xs text-[var(--dim)] sm:block">
          {tab === "cloud"
            ? "云端浏览器画面准实时回传到这里，发指令操作 Flow，成品直接存素材库"
            : tab === "studio"
              ? "面板内直接生成：提示词、参考图、画幅，结果放到画布或存素材库"
              : "普通网页搜索阅读（Flow 不走这里，走云端 Flow 页签）"}
        </span>
        <button
          type="button"
          aria-label="关闭 Flow 面板"
          onClick={onClose}
          className={`${toolBtn} ml-auto`}
        >
          <X size={17} />
        </button>
      </div>

      {tab === "cloud" ? (
        <div className="scroll-slim min-h-0 flex-1 overflow-y-auto px-3 pb-6">
          <div className="mx-auto w-full max-w-2xl space-y-3">
            {/* cloud browser bridge: quasi-realtime screenshot viewport */}
            <section className="rounded-2xl bg-[var(--glass-fill)] p-4 ring-1 ring-[var(--accent)]/50">
              <div className="flex flex-wrap items-center gap-2">
                <p className="flex items-center gap-1.5 text-base font-semibold text-[var(--text)]">
                  <MonitorPlay size={17} className="text-[var(--accent)]" />
                  云端浏览器实时画面
                </p>
                <span
                  className={`flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium ${
                    bridgeActive
                      ? "bg-[var(--accent)] text-[var(--on-accent)]"
                      : "bg-[var(--glass-fill-hover)] text-[var(--dim)]"
                  }`}
                >
                  <span
                    aria-hidden
                    className={`h-1.5 w-1.5 rounded-full ${
                      bridgeActive ? "bg-[var(--on-accent)]" : "bg-[var(--dim)]"
                    }`}
                  />
                  {bridgeStatusLabel[bridge?.status ?? "idle"]}
                </span>
                {bridge?.frameAt && (
                  <span className="text-xs text-[var(--dim)]">
                    第 {bridge.frameSeq} 帧 ·{" "}
                    {Math.max(
                      0,
                      Math.round((bridgeNow - bridge.frameAt) / 1000),
                    )}{" "}
                    秒前
                  </span>
                )}
              </div>
              <div className="relative mt-3 aspect-video w-full overflow-hidden rounded-xl bg-black ring-1 ring-[var(--border)]">
                {bridge?.frameUrl ? (
                  <img
                    src={bridge.frameUrl}
                    alt="云端浏览器当前画面（Flow 页面截图）"
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-6 text-center">
                    <MonitorPlay size={28} className="text-[var(--dim)]" />
                    <p className="text-sm leading-relaxed text-[var(--dim)]">
                      {bridge?.status === "starting"
                        ? "正在打开云端浏览器并直达 Flow 创作页，第一帧几秒内到…"
                        : bridge?.status === "error"
                          ? bridge.note || "桥接出错，点重新连接再试。"
                          : "点下面「连接云端浏览器」，这里就会出现云端浏览器打开 Flow 的实时画面，你发指令我操作，成品直接存素材库。"}
                    </p>
                  </div>
                )}
                {bridgeActive && (
                  <span className="absolute left-2 top-2 rounded-md bg-black/60 px-2 py-0.5 text-[11px] font-medium text-white">
                    准实时 · 约 20 秒一帧
                  </span>
                )}
              </div>
              {(bridge?.pageTitle || bridge?.pageUrl) && (
                <p className="mt-2 truncate text-xs text-[var(--dim)]">
                  {bridge.pageTitle}
                  {bridge.pageUrl ? ` · ${bridge.pageUrl}` : ""}
                </p>
              )}
              {bridge?.note && bridge.status !== "error" && (
                <p role="status" className="mt-1 text-xs leading-relaxed text-[var(--text)]">
                  {bridge.note}
                </p>
              )}
              {bridge?.status === "waiting_login" && (
                <p className="mt-2 rounded-lg bg-[var(--notice-bg)] px-3 py-2 text-xs leading-relaxed text-[var(--notice-text)]">
                  Flow 停在登录页：去聊天里接管云端浏览器，登你自己的账号（密码不经空间、我不代输），登完进创作页后这里自动继续。
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-1.5">
                {!bridgeActive ? (
                  <button
                    type="button"
                    aria-label="连接云端浏览器打开 Flow 并实时回传画面"
                    disabled={bridgeUiBusy}
                    onClick={() => void startBridge()}
                    className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 text-base font-semibold text-[var(--on-accent)] disabled:opacity-40"
                  >
                    {bridgeUiBusy ? (
                      <Loader2 size={17} className="animate-spin" />
                    ) : (
                      <MonitorPlay size={17} />
                    )}
                    {bridge?.status === "error" || bridge?.status === "stopped"
                      ? "重新连接云端浏览器"
                      : "连接云端浏览器"}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      aria-label="让桥接立刻刷新一帧云端浏览器画面"
                      disabled={bridgeUiBusy}
                      onClick={() =>
                        void sendBridgeCmd(
                          "刷新画面：立刻截图回报当前页面状态，不要做其他操作。",
                        )
                      }
                      className="flex h-11 items-center gap-1.5 rounded-xl bg-[var(--glass-fill-hover)] px-4 text-sm font-medium text-[var(--text)] disabled:opacity-40"
                    >
                      <RotateCw size={15} /> 刷新画面
                    </button>
                    <button
                      type="button"
                      aria-label="断开云端浏览器桥接"
                      disabled={bridgeUiBusy}
                      onClick={() => void stopBridge()}
                      className="flex h-11 items-center gap-1.5 rounded-xl bg-[var(--glass-fill-hover)] px-4 text-sm font-medium text-[var(--text)] disabled:opacity-40"
                    >
                      <Square size={14} /> 断开桥接
                    </button>
                  </>
                )}
              </div>
              <div className="mt-2 flex gap-1.5">
                <input
                  aria-label="给云端浏览器桥接发指令"
                  {...FIELDS.sendBridgeCommand.text}
                  value={bridgeCmd}
                  onChange={(e) => setBridgeCmd(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void sendBridgeCmd();
                  }}
                  placeholder="发指令：生成一条 16:9 视频，海边日落鲸鱼娘挥手…"
                  className="h-11 min-w-0 flex-1 rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] px-3 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  aria-label="发送指令到云端浏览器桥接"
                  disabled={bridgeUiBusy || !bridgeActive}
                  onClick={() => void sendBridgeCmd()}
                  className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-40"
                >
                  <Send size={15} /> 发送
                </button>
              </div>
              {bridge && bridge.commands.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {bridge.commands.slice(-5).map((c) => (
                    <li
                      key={c.id}
                      className="rounded-lg bg-[var(--input-bg)] px-3 py-2 text-xs leading-relaxed text-[var(--text)]"
                    >
                      <span className="font-medium">
                        {c.status === "pending"
                          ? "排队中"
                          : c.status === "running"
                            ? "执行中"
                            : c.status === "done"
                              ? "已完成"
                              : "失败"}
                      </span>
                      {" · "}
                      {c.text}
                      {c.result ? (
                        <span className="text-[var(--dim)]"> — {c.result}</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
              {bridgeUiMsg && (
                <p role="status" className="mt-2 text-xs leading-relaxed text-[var(--text)]">
                  {bridgeUiMsg}
                </p>
              )}
              <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
                桥接方式：后台任务在云端浏览器里打开 Flow 创作页，每约 20
                秒把截图帧和页面状态回传到这里（准实时，不是视频直播）；你在上面发指令，它在那边操作，成品下载后直接存素材库。连接最长
                45 分钟，到时点重新连接。
              </p>
            </section>

            {/* cloud browser entry: instruction composer */}
            <section className="rounded-2xl bg-[var(--glass-fill)] p-4 ring-1 ring-[var(--accent)]/50">
              <p className="flex items-center gap-1.5 text-base font-semibold text-[var(--text)]">
                <Globe size={17} className="text-[var(--accent)]" />
                复制指令发到聊天（备选入口）
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                上面的桥接画面就是主入口；桥接连不上时用这个备选：把拼好的指令复制发到聊天，我在云端浏览器里打开
                Flow 创作页按指令生成，成品存素材库。两种方式都是默认直达生成图片/视频创作页，登录时你接管登自己的账号用积分。
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-[var(--dim)]">生成</span>
                {(
                  [
                    ["video", "视频"],
                    ["image", "图片"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    aria-label={`云端 Flow 生成${label}`}
                    aria-pressed={cloudKind === key}
                    onClick={() => setCloudKind(key)}
                    className={chipCls(cloudKind === key)}
                  >
                    {label}
                  </button>
                ))}
                <span className="ml-1 text-xs text-[var(--dim)]">画幅</span>
                {STUDIO_ASPECTS.map((a) => (
                  <button
                    key={a}
                    type="button"
                    aria-label={`云端 Flow 画幅 ${a}`}
                    aria-pressed={cloudAspect === a}
                    onClick={() => setCloudAspect(a)}
                    className={chipCls(cloudAspect === a)}
                  >
                    {a}
                  </button>
                ))}
              </div>
              <textarea
                aria-label="要让云端 Flow 生成的提示词"
                {...FIELDS.requestGeneration.prompt}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={3}
                placeholder="写提示词（留空就是先打开 Flow 等你指令）…"
                className="mt-3 w-full resize-none rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-2.5 text-sm leading-relaxed text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
              />
              <p className="mt-2 rounded-lg bg-[var(--input-bg)] px-3 py-2.5 text-xs leading-relaxed text-[var(--text)]">
                {instructionText}
              </p>
              <button
                type="button"
                aria-label="复制云端 Flow 指令发到聊天"
                onClick={() => void copyInstruction()}
                className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] text-base font-semibold text-[var(--on-accent)]"
              >
                {copiedInstruction ? <Check size={18} /> : <Copy size={18} />}
                {copiedInstruction
                  ? "已复制，去聊天粘贴发送"
                  : "复制指令，发给我操作 Flow"}
              </button>
              <ol className="mt-3 space-y-1 text-xs leading-relaxed text-[var(--dim)]">
                <li>1. 复制指令发到聊天，我在云端浏览器直达 Flow 生成图片/视频创作页。</li>
                <li>2. 需要登录时你接管云端浏览器，登自己的账号（积分在你账号里）。</li>
                <li>3. 我按指令生成，成品下载后直接存进素材库并回报你。</li>
                <li>4. 回到这里刷新「最近同步」，点放到画布继续做。</li>
              </ol>
            </section>

            {/* finished media sync to library */}
            <section className="rounded-2xl bg-[var(--glass-fill)] p-4">
              <p className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text)]">
                <BookmarkPlus size={15} className="text-[var(--accent)]" />
                成品同步素材库
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                我在云端 Flow
                生成的成品会直接存进素材库；你自己生成时也能同步：在 Flow
                复制成品图，回到本页按 Ctrl/Cmd+V 粘贴即存素材库；或选下载文件、拖进来、粘贴成品链接。视频素材库不收，会放到画布。
              </p>
              <div
                role="button"
                tabIndex={0}
                aria-label="粘贴或拖拽 Flow 成品同步到素材库"
                onClick={() => fileRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  void syncFilesToLibrary(Array.from(e.dataTransfer.files));
                }}
                className={`mt-3 flex h-20 w-full cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border border-dashed text-sm font-medium text-[var(--text)] ${
                  dragOver
                    ? "border-[var(--accent)] bg-[var(--glass-fill-hover)]"
                    : "border-[var(--input-border)]"
                }`}
              >
                <ClipboardPaste size={19} className="text-[var(--accent)]" />
                Ctrl/Cmd+V 粘贴成品，或拖进来 / 点选文件同步到素材库
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/*,video/mp4,video/webm,video/quicktime"
                multiple
                aria-label="Flow 成品文件同步素材库"
                className="hidden"
                onChange={(e) => {
                  void syncFilesToLibrary(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
              <div className="mt-2 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  aria-label="从剪贴板读取 Flow 成品同步素材库"
                  disabled={bridgeBusy}
                  onClick={() => void readClipboard()}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)] disabled:opacity-40"
                >
                  <ClipboardPaste size={15} /> 从剪贴板同步
                </button>
                <button
                  type="button"
                  aria-label="选择 Flow 成品文件放到画布"
                  onClick={() => {
                    const input = document.createElement("input");
                    input.type = "file";
                    input.accept = "image/*,video/mp4,video/webm,video/quicktime";
                    input.multiple = true;
                    input.onchange = () =>
                      importFiles(Array.from(input.files ?? []));
                    input.click();
                  }}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  <Upload size={15} /> 选文件放到画布
                </button>
                {lastImported && (
                  <button
                    type="button"
                    aria-label="把刚导入的成品放到画布"
                    onClick={() => onPlaceMedia(lastImported)}
                    className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-sm font-semibold text-[var(--on-accent)]"
                  >
                    <ImagePlus size={15} /> 刚导入的放到画布
                  </button>
                )}
              </div>
              <div className="mt-3 flex gap-1.5">
                <input
                  aria-label="Flow 成品媒体链接"
                  {...FIELDS.importMediaFromUrl.url}
                  value={linkDraft}
                  onChange={(e) => setLinkDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void importLink(linkDraft);
                  }}
                  placeholder="粘贴成品图片/视频链接，导入同步素材库…"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  inputMode="url"
                  className="h-10 min-w-0 flex-1 rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-3 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  aria-label="导入链接成品同步素材库"
                  disabled={bridgeBusy || !linkDraft.trim()}
                  onClick={() => void importLink(linkDraft)}
                  className="h-10 shrink-0 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-40"
                >
                  {bridgeBusy ? "导入中…" : "导入同步"}
                </button>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
                电脑上自己用 Flow 时可装桥接书签：把右边按钮拖到浏览器书签栏，在
                Flow 打开成品点一下就复制成品链接，回来粘贴导入。
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <a
                  ref={bookmarkletRef}
                  href="#flow-bridge"
                  aria-label="Flow 桥接书签拖到书签栏"
                  onClick={(e) => e.preventDefault()}
                  className="flex h-9 cursor-grab items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  <BookmarkPlus size={15} /> 拖我到书签栏：复制 Flow 成品链接
                </a>
                <button
                  type="button"
                  aria-label="复制桥接书签代码"
                  onClick={() => {
                    void copyText(BRIDGE_BOOKMARKLET).then((ok) => {
                      if (ok) {
                        setCopiedBookmarklet(true);
                        window.setTimeout(
                          () => setCopiedBookmarklet(false),
                          2000,
                        );
                      }
                    });
                  }}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  {copiedBookmarklet ? <Check size={15} /> : <Copy size={15} />}
                  {copiedBookmarklet ? "已复制书签代码" : "复制书签代码"}
                </button>
              </div>
              {bridgeMsg && (
                <p role="status" className="mt-2 text-xs leading-relaxed text-[var(--text)]">
                  {bridgeMsg}
                </p>
              )}
              <div className="mt-4 flex items-center gap-2">
                <p className="text-xs font-medium text-[var(--dim)]">
                  最近同步到素材库（我的素材）
                </p>
                <button
                  type="button"
                  aria-label="刷新最近同步的素材"
                  onClick={() => void refreshAssets()}
                  className="flex h-7 items-center gap-1 rounded-md bg-[var(--glass-fill-hover)] px-2.5 text-xs font-medium text-[var(--text)]"
                >
                  <RotateCw size={12} /> 刷新
                </button>
              </div>
              {assetsMsg && (
                <p role="status" className="mt-1.5 text-xs text-[var(--error-text)]">
                  {assetsMsg}
                </p>
              )}
              {recentAssets.length === 0 ? (
                <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
                  还没有同步进来的成品。发指令让我在云端 Flow
                  生成，或用上面粘贴/文件/链接同步第一张。
                </p>
              ) : (
                <ul className="mt-2 grid grid-cols-3 gap-1.5 sm:grid-cols-4">
                  {recentAssets.map((a) => (
                    <li
                      key={a.id}
                      className="overflow-hidden rounded-xl bg-[var(--input-bg)] ring-1 ring-[var(--border)]"
                    >
                      <img
                        src={a.url}
                        alt={a.name}
                        loading="lazy"
                        className="aspect-square w-full object-cover"
                      />
                      <div className="px-2 py-1.5">
                        <p className="truncate text-[11px] text-[var(--dim)]">
                          {a.name}
                        </p>
                        <button
                          type="button"
                          aria-label={`把素材 ${a.name} 放到画布`}
                          onClick={() =>
                            onPlaceMedia({
                              blobKey: a.blobKey,
                              url: a.url,
                              kind: "image",
                            })
                          }
                          className="mt-1 flex h-7 w-full items-center justify-center gap-1 rounded-md bg-[var(--glass-fill-hover)] text-xs font-medium text-[var(--text)]"
                        >
                          <ImagePlus size={12} /> 放到画布
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* self-serve fallback: split-window Flow */}
            <section className="rounded-2xl bg-[var(--glass-fill)] p-4">
              <p className="text-sm font-semibold text-[var(--text)]">
                自己打开 Flow 操作（备选）
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                不想发指令时，自己分屏窗口打开 Flow
                登录用积分生成（提示词已在上面写好，复制过去粘贴）；成品用上面「成品同步素材库」粘贴/拖拽/链接带回。Google
                禁止把 Flow 嵌进任何网页，所以自己操作只能是独立窗口。
              </p>
              <button
                type="button"
                aria-label="分屏窗口直达 Google Flow 生成图片视频创作页并自己登录用积分"
                onClick={() => openSplit(targetUrl)}
                className="mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[var(--glass-fill-hover)] text-sm font-semibold text-[var(--text)]"
              >
                <Columns2 size={17} />
                {projectLink
                  ? "分屏打开我的 Flow 项目（用积分生成）"
                  : "分屏直达 Flow 创作页并登录（生成图片/视频）"}
              </button>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <a
                  href={targetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="在新标签直达 Google Flow 生成图片视频创作页并自己登录用积分"
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  <LogIn size={15} /> 新标签直达创作页
                  <ExternalLink size={13} />
                </a>
                <button
                  type="button"
                  aria-label="复制 Google Flow 创作页地址"
                  onClick={() => {
                    void copyText(FLOW_CREATE_URL).then((ok) => {
                      if (ok) {
                        setCopiedUrl(true);
                        window.setTimeout(() => setCopiedUrl(false), 2000);
                      }
                    });
                  }}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  {copiedUrl ? <Check size={15} /> : <Copy size={15} />}
                  {copiedUrl ? "已复制创作页地址" : "复制创作页地址"}
                </button>
              </div>
              {launchMsg && (
                <p
                  role="status"
                  className="mt-2 text-xs leading-relaxed text-[var(--text)]"
                >
                  {launchMsg}
                </p>
              )}
              <ol className="mt-3 space-y-1 text-xs leading-relaxed text-[var(--dim)]">
                <li>1. Flow 窗口里登录你的 Google 账号（有 AI Pro 积分的那个）。</li>
                <li>2. 在 Flow 里新建项目，生图 / 生视频直接扣积分。</li>
                <li>3. 成品复制/下载后，用上面「成品同步素材库」粘贴或拖进来。</li>
              </ol>
            </section>

            {/* saved project deep link */}
            <section className="rounded-2xl bg-[var(--glass-fill)] p-4">
              <p className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text)]">
                <Link2 size={15} className="text-[var(--accent)]" />
                我的 Flow 项目直达
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                在 Flow
                里打开你的项目、复制地址栏链接（或分享链接）粘到这里，只存在这台设备上。存好后上面两个打开按钮都直达这个项目；没存时默认直达生成图片/视频创作页。
              </p>
              {projectLink ? (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate rounded-lg bg-[var(--input-bg)] px-3 py-2 text-xs text-[var(--text)]">
                    {projectLink}
                  </span>
                  <button
                    type="button"
                    aria-label="清除已保存的 Flow 项目链接"
                    onClick={clearProjectLink}
                    className="flex h-9 shrink-0 items-center rounded-lg bg-[var(--glass-fill-hover)] px-3 text-sm font-medium text-[var(--text)]"
                  >
                    清除
                  </button>
                </div>
              ) : (
                <>
                  <div className="mt-3 flex gap-1.5">
                    <input
                      aria-label="Flow 项目或分享链接"
                      value={projectDraft}
                      onChange={(e) => setProjectDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveProjectLink();
                      }}
                      placeholder="粘贴 flow.google.com 的项目链接…"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      inputMode="url"
                      className="h-10 min-w-0 flex-1 rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-3 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
                    />
                    <button
                      type="button"
                      aria-label="保存 Flow 项目链接"
                      disabled={!projectDraft.trim()}
                      onClick={saveProjectLink}
                      className="h-10 shrink-0 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-40"
                    >
                      保存
                    </button>
                  </div>
                  {projectError && (
                    <p className="mt-2 text-xs text-[var(--error-text)]">
                      {projectError}
                    </p>
                  )}
                </>
              )}
            </section>

            {/* install as app / official apps */}
            <section className="rounded-2xl bg-[var(--glass-fill)] p-4">
              <p className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text)]">
                <MonitorSmartphone size={15} className="text-[var(--accent)]" />
                装成独立窗口 / App（一次设置，之后一键进）
              </p>
              <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-[var(--dim)]">
                <li>
                  <span className="font-medium text-[var(--text)]">电脑 Chrome：</span>
                  打开 flow.google.com 并登录 → 右上角菜单「投放、保存和分享 →
                  将页面安装为应用」，Flow 就变成独立窗口图标，可和空间左右分屏摆。
                </li>
                <li>
                  <span className="font-medium text-[var(--text)]">安卓：</span>
                  装官方 Google Flow App（项目与网页同步），或 Chrome
                  里打开 Flow 后菜单「添加到主屏幕」。
                </li>
                <li>
                  <span className="font-medium text-[var(--text)]">iPhone：</span>
                  装官方 Google Flow App，或 Safari 打开 Flow 后分享 →
                  「添加到主屏幕」。
                </li>
              </ul>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <a
                  href={FLOW_IOS_APP_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="在 App Store 打开官方 Google Flow App"
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  <Smartphone size={15} /> iPhone 官方 App
                  <ExternalLink size={13} />
                </a>
                <a
                  href={FLOW_HELP_ANDROID_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="打开 Google 官方帮助下载安卓版 Flow App"
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  <Smartphone size={15} /> 安卓官方 App（帮助页下载）
                  <ExternalLink size={13} />
                </a>
                <a
                  href={FLOW_HELP_IOS_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="打开 Google 官方 Flow 入门帮助"
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  <AppWindow size={15} /> 官方入门帮助
                  <ExternalLink size={13} />
                </a>
              </div>
            </section>

            {/* probed routes evidence */}
            <details className="rounded-2xl bg-[var(--glass-fill)] p-4">
              <summary
                aria-label="展开其他方法实测清单"
                className="cursor-pointer text-sm font-semibold text-[var(--text)]"
              >
                其他方法实测清单（2026-12-17 逐条测过）
              </summary>
              <ul className="mt-3 space-y-2.5">
                {ROUTES.map((r) => (
                  <li key={r.name} className="flex gap-2 text-xs leading-relaxed">
                    <span
                      aria-hidden
                      className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                        r.ok === true
                          ? "bg-[var(--accent)] text-[var(--on-accent)]"
                          : r.ok === false
                            ? "bg-[var(--glass-fill-hover)] text-[var(--dim)]"
                            : "bg-[var(--glass-fill-hover)] text-[var(--text)]"
                      }`}
                    >
                      {r.ok === true ? "✓" : r.ok === false ? "✕" : "备"}
                    </span>
                    <span className="min-w-0">
                      <span className="font-medium text-[var(--text)]">
                        {r.name}
                        {r.ok === true ? " · 可用" : r.ok === false ? " · 不行" : ""}
                      </span>
                      <span className="block text-[var(--dim)]">{r.note}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </details>

            {/* backup route: Gemini API, collapsed, not promoted */}
            <details className="rounded-2xl bg-[var(--glass-fill)] p-4">
              <summary
                aria-label="展开备用路线 Gemini API"
                className="cursor-pointer text-sm font-medium text-[var(--dim)]"
              >
                备用：Gemini API 在画布内生成（不走积分、按量计费，不想用可忽略）
              </summary>
              <div className="mt-3 flex items-start gap-3">
                {geminiLogo ? (
                  <img
                    src={geminiLogo}
                    alt="Google Gemini logo"
                    className="h-11 w-11 shrink-0 rounded-xl object-cover ring-1 ring-black/10"
                    draggable={false}
                  />
                ) : (
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--glass-fill-hover)] text-[var(--text)]">
                    <Globe size={20} />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-[var(--text)]">
                    Flow 同源模型走 API
                    {gemini?.config && (
                      <span className="flex items-center gap-0.5 rounded-md bg-[var(--glass-fill-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text)]">
                        <Check size={10} /> 已配置 {gemini.config.keyMasked}
                      </span>
                    )}
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                    生图{" "}
                    {gemini?.config?.imageModel ||
                      gemini?.defaultImageModel ||
                      "gemini-nano-banana-3"}
                    （Nano Banana 3），生视频{" "}
                    {gemini?.config?.videoModel ||
                      gemini?.defaultVideoModel ||
                      "gemini-omni-1.2-flash"}
                    （Omni Flash）。API
                    按量计费，和 Flow 订阅积分是两套账——你已选积分路线，这条只是留着备用。
                  </p>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  aria-label="新建 Nano Banana 生图节点"
                  onClick={() => onCreateGenNode("image")}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  <ImagePlus size={15} /> 新建生图节点
                </button>
                <button
                  type="button"
                  aria-label="新建 Omni Flash 生视频节点"
                  onClick={() => onCreateGenNode("video")}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  <Clapperboard size={15} /> 新建生视频节点
                </button>
                <button
                  type="button"
                  aria-label="配置 Google Gemini API Key"
                  onClick={onOpenGeminiConfig}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                >
                  <KeyRound size={15} />
                  {gemini?.config ? "修改 Gemini Key" : "填 Gemini Key"}
                </button>
              </div>
            </details>
          </div>
        </div>
      ) : tab === "studio" ? (
        <div className="scroll-slim min-h-0 flex-1 overflow-y-auto px-3 pb-6">
          <div className="mx-auto w-full max-w-2xl space-y-3">
            <section className="rounded-2xl bg-[var(--glass-fill)] p-4 ring-1 ring-[var(--accent)]/50">
              <p className="flex items-center gap-1.5 text-base font-semibold text-[var(--text)]">
                <Sparkles size={17} className="text-[var(--accent)]" />
                面板内直接生成
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                不用离开空间，在这里写提示词直接出图/出视频，结果放到画布或存素材库。走
                Muse 内置引擎（默认）或你填了 Key
                的外接平台，不扣 Flow 积分——要用积分去「云端 Flow」页签发指令。
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {(
                  [
                    ["image", "图片"],
                    ["video", "视频"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    aria-label={`生成台生成${label}`}
                    aria-pressed={studioKind === key}
                    onClick={() => setStudioKind(key)}
                    className={chipCls(studioKind === key)}
                  >
                    {label}
                  </button>
                ))}
                <span className="mx-1 h-4 w-px bg-[var(--border)]" aria-hidden />
                {STUDIO_ASPECTS.map((a) => (
                  <button
                    key={a}
                    type="button"
                    aria-label={`生成台画幅 ${a}`}
                    aria-pressed={studioAspect === a}
                    onClick={() => setStudioAspect(a)}
                    className={chipCls(studioAspect === a)}
                  >
                    {a}
                  </button>
                ))}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-[var(--dim)]">清晰度</span>
                {(
                  studioKind === "image"
                    ? [
                        ["standard", "标准"],
                        ["high", "高清 2K"],
                        ["ultra", "超清 4K"],
                      ]
                    : [
                        ["standard", "标准 720p"],
                        ["high", "放大 1080p"],
                      ]
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    aria-label={`生成台清晰度 ${label}`}
                    aria-pressed={studioResolution === key}
                    onClick={() =>
                      setStudioResolution(key as StudioResolution)
                    }
                    className={chipCls(studioResolution === key)}
                  >
                    {label}
                  </button>
                ))}
                {studioKind === "video" ? (
                  <>
                    <span className="ml-1 text-xs text-[var(--dim)]">时长</span>
                    {(effectiveEngine === "builtin"
                      ? ([5, 10, 15, 20, 30] as const)
                      : ([5, 10] as const)
                    ).map((d) => (
                      <button
                        key={d}
                        type="button"
                        aria-label={`生成台视频时长 ${d} 秒`}
                        aria-pressed={studioDuration === d}
                        onClick={() => setStudioDuration(d)}
                        className={chipCls(studioDuration === d)}
                      >
                        {d} 秒
                      </button>
                    ))}
                  </>
                ) : (
                  <>
                    <span className="ml-1 text-xs text-[var(--dim)]">数量</span>
                    {([1, 2, 4] as const).map((n) => (
                      <button
                        key={n}
                        type="button"
                        aria-label={`生成台一次生成 ${n} 张`}
                        aria-pressed={studioCount === n}
                        onClick={() => setStudioCount(n)}
                        className={chipCls(studioCount === n)}
                      >
                        ×{n}
                      </button>
                    ))}
                  </>
                )}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-[var(--dim)]">引擎</span>
                <button
                  type="button"
                  aria-label="生成台引擎 Muse 内置"
                  aria-pressed={effectiveEngine === "builtin"}
                  onClick={() => setStudioEngine("builtin")}
                  className={chipCls(effectiveEngine === "builtin")}
                >
                  Muse 内置 · {studioKind === "video" ? "Video 2" : "Image 2"}
                </button>
                {studioEngines.map((p) => (
                  <button
                    key={p.presetId}
                    type="button"
                    aria-label={`生成台引擎 ${p.config?.name ?? p.name}`}
                    aria-pressed={
                      effectiveEngine === String(p.config?.id)
                    }
                    onClick={() =>
                      setStudioEngine(String(p.config?.id ?? "builtin"))
                    }
                    className={chipCls(
                      effectiveEngine === String(p.config?.id),
                    )}
                  >
                    {p.config?.name ?? p.name}
                  </button>
                ))}
                {studioEngines.length === 0 && (
                  <span className="text-[11px] text-[var(--dim)]">
                    （填了 Key 的外接平台会出现在这里）
                  </span>
                )}
              </div>
              {studioKind === "video" && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-[var(--dim)]">同步声音</span>
                  {(
                    [
                      ["dialogue", "对白"],
                      ["ambient", "环境声"],
                      ["music", "配乐"],
                    ] as const
                  ).map(([key, label]) => {
                    const active = studioAudio.includes(key);
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-label={`生成台同步声音 ${label}`}
                        aria-pressed={active}
                        onClick={() =>
                          setStudioAudio((prev) =>
                            active
                              ? prev.filter((a) => a !== key)
                              : [...prev, key],
                          )
                        }
                        className={chipCls(active)}
                      >
                        {label}
                      </button>
                    );
                  })}
                  <span className="text-[11px] text-[var(--dim)]">
                    内置单段最长 30 秒 · 段内多镜头 · 原生 720p
                  </span>
                </div>
              )}
              <textarea
                aria-label="生成台提示词"
                {...FIELDS.requestGeneration.prompt}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={4}
                placeholder="写提示词，点生成就在面板里出结果…"
                className="mt-3 w-full resize-none rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-2.5 text-sm leading-relaxed text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
              />
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  aria-label="添加生成台参考图"
                  disabled={studioRefs.length >= 8}
                  onClick={() => studioRefInputRef.current?.click()}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)] disabled:opacity-40"
                >
                  <ImagePlus size={15} /> 参考图（{studioRefs.length}/8）
                </button>
                {studioRefs.map((ref, i) => (
                  <span key={ref.url} className="relative">
                    <img
                      src={ref.url}
                      alt={`参考图 ${i + 1}`}
                      className="h-11 w-11 rounded-lg object-cover ring-1 ring-[var(--border)]"
                    />
                    <button
                      type="button"
                      aria-label={`移除参考图 ${i + 1}`}
                      onClick={() => {
                        URL.revokeObjectURL(ref.url);
                        setStudioRefs((prev) =>
                          prev.filter((r) => r.url !== ref.url),
                        );
                      }}
                      className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/70 text-white"
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
                <input
                  ref={studioRefInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  aria-label="生成台参考图文件"
                  className="hidden"
                  onChange={(e) => {
                    addStudioRefs(Array.from(e.target.files ?? []));
                    e.target.value = "";
                  }}
                />
              </div>
              <button
                type="button"
                aria-label="在生成台直接生成"
                disabled={studioBusy || !prompt.trim()}
                onClick={() => void runStudioGenerate()}
                className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] text-base font-semibold text-[var(--on-accent)] disabled:opacity-40"
              >
                {studioBusy ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <Wand2 size={18} />
                )}
                {studioBusy
                  ? "提交中…"
                  : `直接生成${studioKind === "video" ? "视频" : `图片${studioCount > 1 ? ` ×${studioCount}` : ""}`}`}
              </button>
              {studioMsg && (
                <p role="status" className="mt-2 text-xs leading-relaxed text-[var(--text)]">
                  {studioMsg}
                </p>
              )}
            </section>

            {studioJobs.length > 0 && (
              <section className="rounded-2xl bg-[var(--glass-fill)] p-4">
                <div className="flex items-center gap-2">
                  <p className="text-sm font-semibold text-[var(--text)]">
                    生成结果
                  </p>
                  <button
                    type="button"
                    aria-label="清空生成台结果列表"
                    onClick={() => setStudioJobs([])}
                    className="ml-auto flex h-7 items-center rounded-md bg-[var(--glass-fill-hover)] px-2.5 text-xs font-medium text-[var(--text)]"
                  >
                    清空列表
                  </button>
                </div>
                <ul className="mt-3 space-y-3">
                  {studioJobs.map((job) => {
                    const status = jobStatuses[job.jobId];
                    const state = status?.status ?? "queued";
                    return (
                      <li
                        key={job.jobId}
                        className="rounded-xl bg-[var(--input-bg)] p-3 ring-1 ring-[var(--border)]"
                      >
                        <p className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--dim)]">
                          <span>
                            {job.kind === "video" ? "视频" : "图片"} ·{" "}
                            {job.aspect} · {job.engineLabel}
                          </span>
                          <span
                            className={
                              state === "done"
                                ? "font-semibold text-[var(--accent)]"
                                : state === "failed"
                                  ? "font-semibold text-[var(--error-text)]"
                                  : ""
                            }
                          >
                            {state === "done"
                              ? "已完成"
                              : state === "failed"
                                ? "失败"
                                : state === "cancelled"
                                  ? "已取消"
                                  : "生成中…"}
                          </span>
                        </p>
                        <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[var(--text)]">
                          {job.prompt}
                        </p>
                        {status?.progressNote &&
                          (state === "queued" || state === "generating") && (
                            <p className="mt-1 text-[11px] text-[var(--dim)]">
                              {status.progressNote}
                            </p>
                          )}
                        {(state === "queued" || state === "generating") && (
                          <div className="gen-shimmer mt-2 flex aspect-video w-full items-center justify-center rounded-lg bg-[var(--glass-fill)]">
                            <Loader2
                              size={22}
                              className="animate-spin text-[var(--accent)]"
                            />
                          </div>
                        )}
                        {state === "failed" && status?.error && (
                          <p className="mt-2 text-xs leading-relaxed text-[var(--error-text)]">
                            {status.error}
                          </p>
                        )}
                        {state === "done" && status?.resultUrl && (
                          <>
                            {job.kind === "video" ? (
                              <video
                                src={status.resultUrl}
                                poster={status.thumbUrl ?? undefined}
                                controls
                                playsInline
                                preload="metadata"
                                aria-label="生成台视频结果"
                                className="mt-2 max-h-[420px] w-full rounded-lg bg-black object-contain"
                              />
                            ) : (
                              <img
                                src={status.thumbUrl ?? status.resultUrl}
                                alt={job.prompt}
                                loading="lazy"
                                className="mt-2 max-h-[420px] w-full rounded-lg object-contain ring-1 ring-[var(--border)]"
                              />
                            )}
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                aria-label="把生成结果放到画布"
                                onClick={() => {
                                  if (status.resultBlobKey && status.resultUrl) {
                                    onPlaceMedia({
                                      blobKey: status.resultBlobKey,
                                      url: status.resultUrl,
                                      kind: job.kind,
                                    });
                                    setStudioMsg(
                                      "已放到画布，关掉面板就能看到。",
                                    );
                                  }
                                }}
                                className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-sm font-semibold text-[var(--on-accent)]"
                              >
                                <ImagePlus size={15} /> 放到画布
                              </button>
                              {job.kind === "image" && (
                                <button
                                  type="button"
                                  aria-label="把生成结果存进素材库"
                                  disabled={studioBusy}
                                  onClick={() =>
                                    void saveStudioResultToLibrary(job)
                                  }
                                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)] disabled:opacity-40"
                                >
                                  <BookmarkPlus size={15} /> 存素材库
                                </button>
                              )}
                              {job.kind === "image" && (
                                <button
                                  type="button"
                                  aria-label="把生成结果用作参考图"
                                  onClick={() =>
                                    void useStudioResultAsRef(job)
                                  }
                                  className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                                >
                                  <RotateCw size={15} /> 用作参考图
                                </button>
                              )}
                              <button
                                type="button"
                                aria-label="下载生成结果"
                                onClick={() => {
                                  void startDownload({
                                    fileName:
                                      job.kind === "video"
                                        ? `生成视频-${job.jobId.slice(-6)}.mp4`
                                        : `生成图片-${job.jobId.slice(-6)}.${status.resultBlobKey?.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() ?? "jpg"}`,
                                    kind: job.kind,
                                    blobKey: status.resultBlobKey,
                                    url: status.resultUrl,
                                    convertToMp4: job.kind === "video",
                                  }).catch(() => {});
                                }}
                                className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                              >
                                <Download size={15} /> 下载
                              </button>
                            </div>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* tab strip (multi-tab, per-tab history) */}
          <div className="scroll-slim flex items-end gap-1 overflow-x-auto px-3 pb-1.5">
            {tabs.map((t) => (
              <div
                key={t.id}
                className={`flex h-8 max-w-[180px] shrink-0 items-center gap-1 rounded-t-lg pl-3 pr-1 text-xs ${
                  t.id === activeId
                    ? "bg-[var(--glass-fill-hover)] font-medium text-[var(--text)] ring-1 ring-[var(--border)]"
                    : "bg-[var(--glass-fill)] text-[var(--dim)]"
                }`}
              >
                <button
                  type="button"
                  aria-label={`切换到标签 ${t.title}`}
                  onClick={() => switchTab(t)}
                  className="min-w-0 flex-1 truncate text-left"
                >
                  {loadingKey.startsWith(`${t.id}:`) ? "加载中… " : ""}
                  {t.title}
                </button>
                <button
                  type="button"
                  aria-label={`关闭标签 ${t.title}`}
                  onClick={() => closeTab(t.id)}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-[var(--glass-fill-hover)]"
                >
                  <X size={12} />
                </button>
              </div>
            ))}
            <button
              type="button"
              aria-label="新建浏览器标签"
              onClick={() => openTab()}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
            >
              <Plus size={16} />
            </button>
          </div>
          {/* toolbar */}

          <div className="flex items-center gap-1 px-3 pb-2">
            <button
              type="button"
              aria-label="后退"
              disabled={index <= 0}
              onClick={() => go(-1)}
              className={toolBtn}
            >
              <ArrowLeft size={16} />
            </button>
            <button
              type="button"
              aria-label="前进"
              disabled={index >= entries.length - 1}
              onClick={() => go(1)}
              className={toolBtn}
            >
              <ArrowRight size={16} />
            </button>
            <button
              type="button"
              aria-label="浏览器主页"
              onClick={() => navigate(HOME_PAGE)}
              className={toolBtn}
            >
              <Home size={16} />
            </button>
            <button
              type="button"
              aria-label="刷新当前网页"
              disabled={isHome || loading}
              onClick={refresh}
              className={toolBtn}
            >
              {loading ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <RotateCw size={16} />
              )}
            </button>
            <form
              className="flex min-w-0 flex-1 items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                navigate(address);
              }}
            >
              <input
                aria-label="搜索或网址"
                {...FIELDS.browseWeb.input}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                onFocus={() => setAddressFocused(true)}
                onBlur={() =>
                  window.setTimeout(() => setAddressFocused(false), 150)
                }
                placeholder="搜索关键词，或输入网址"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                inputMode="search"
                enterKeyHint="go"
                className="h-9 min-w-0 flex-1 rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-3 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
              />
              <button
                type="submit"
                aria-label="搜索或打开网址"
                className="flex h-9 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3.5 text-sm font-semibold text-[var(--on-accent)]"
              >
                <Search size={14} /> 打开
              </button>
            </form>
            <button
              type="button"
              aria-label={bookmarked ? "取消收藏当前页面" : "收藏当前页面到书签"}
              aria-pressed={bookmarked}
              disabled={isHome}
              onClick={toggleBookmark}
              className={toolBtn}
            >
              <Star
                size={16}
                className={bookmarked ? "fill-[var(--accent)] text-[var(--accent)]" : ""}
              />
            </button>
            <button
              type="button"
              aria-label="打开书签列表"
              aria-pressed={drawer === "bookmarks"}
              onClick={() =>
                setDrawer((d) => (d === "bookmarks" ? null : "bookmarks"))
              }
              className={toolBtn}
            >
              <Bookmark size={16} />
            </button>
            <button
              type="button"
              aria-label="打开历史记录"
              aria-pressed={drawer === "history"}
              onClick={() =>
                setDrawer((d) => (d === "history" ? null : "history"))
              }
              className={toolBtn}
            >
              <History size={16} />
            </button>
            <a
              href={externalUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="在新窗口打开当前网页"
              title="在新窗口打开当前网页"
              className={toolBtn}
            >
              <ExternalLink size={16} />
            </a>
          </div>

          {suggestions.length > 0 && (
            <div className="mx-3 mb-2 overflow-hidden rounded-xl bg-[var(--glass-fill)] ring-1 ring-[var(--border)]">
              {suggestions.map((v) => (
                <button
                  key={v.url}
                  type="button"
                  aria-label={`打开联想 ${v.title}`}
                  onClick={() => navigate(v.url)}
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                >
                  <History size={13} className="shrink-0 text-[var(--dim)]" />
                  <span className="min-w-0 flex-1 truncate">{v.title}</span>
                  <span className="max-w-[45%] shrink-0 truncate text-[11px] text-[var(--dim)]">
                    {v.url}
                  </span>
                </button>
              ))}
            </div>
          )}
          {navError && (
            <p role="alert" className="px-3 pb-1.5 text-xs text-[var(--error-text)]">
              {navError}
            </p>
          )}
          {drawer && (
            <div className="mx-3 mb-2 max-h-64 overflow-y-auto rounded-xl bg-[var(--glass-fill)] p-2 ring-1 ring-[var(--border)] scroll-slim">
              <div className="flex items-center justify-between px-2 py-1">
                <span className="text-xs font-medium text-[var(--text)]">
                  {drawer === "bookmarks" ? "书签" : "历史记录"}
                </span>
                {(drawer === "bookmarks" ? bookmarks : visitHistory).length >
                  0 && (
                  <button
                    type="button"
                    aria-label={drawer === "bookmarks" ? "清空书签" : "清空历史记录"}
                    onClick={() =>
                      drawer === "bookmarks"
                        ? setBookmarks([])
                        : setVisitHistory([])
                    }
                    className="text-xs text-[var(--dim)] hover:text-[var(--text)]"
                  >
                    清空
                  </button>
                )}
              </div>
              {(drawer === "bookmarks" ? bookmarks : visitHistory).length ===
              0 ? (
                <p className="px-2 py-3 text-xs text-[var(--dim)]">
                  {drawer === "bookmarks"
                    ? "还没有书签，打开页面后点地址栏旁的星标收藏。"
                    : "还没有浏览记录，搜索或打开网页后会出现在这里。"}
                </p>
              ) : (
                <ul className="space-y-0.5">
                  {(drawer === "bookmarks" ? bookmarks : visitHistory).map(
                    (v) => (
                      <li key={v.url} className="flex items-center gap-1">
                        <button
                          type="button"
                          aria-label={`打开${drawer === "bookmarks" ? "书签" : "历史"} ${v.title}`}
                          onClick={() => navigate(v.url)}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {v.title}
                          </span>
                          <span className="max-w-[40%] shrink-0 truncate text-[11px] text-[var(--dim)]">
                            {v.url}
                          </span>
                        </button>
                        <button
                          type="button"
                          aria-label={`删除 ${v.title}`}
                          onClick={() =>
                            drawer === "bookmarks"
                              ? setBookmarks((b) =>
                                  b.filter((x) => x.url !== v.url),
                                )
                              : setVisitHistory((h) =>
                                  h.filter((x) => x.url !== v.url),
                                )
                          }
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--dim)] hover:text-[var(--text)]"
                        >
                          <X size={13} />
                        </button>
                      </li>
                    ),
                  )}
                </ul>
              )}
            </div>
          )}
          {/* engine switch + shortcuts */}

          <div className="scroll-slim flex gap-1.5 overflow-x-auto px-3 pb-2">
            <span className="flex h-8 shrink-0 items-center text-xs text-[var(--dim)]">
              搜索引擎
            </span>
            {(Object.keys(SEARCH_ENGINES) as SearchEngine[]).map((key) => (
              <button
                key={key}
                type="button"
                aria-label={`用${SEARCH_ENGINES[key].name}搜索`}
                aria-pressed={engine === key}
                onClick={() => pickEngine(key)}
                className={`flex h-8 shrink-0 items-center rounded-full px-3 text-xs font-medium ${
                  engine === key
                    ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                    : "bg-[var(--glass-fill)] text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                }`}
              >
                {SEARCH_ENGINES[key].name}
              </button>
            ))}
            {EXTERNAL_SHORTCUTS.map((s) => (
              <a
                key={s.url}
                href={s.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`在新窗口打开 ${s.name} 并自己登录`}
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--on-accent)]"
              >
                {s.name}
                <span className="font-normal opacity-75">{s.note}</span>
                <ExternalLink size={11} />
              </a>
            ))}
            {READER_SHORTCUTS.map((s) => (
              <button
                key={s.input}
                type="button"
                aria-label={`在浏览器打开 ${s.name}`}
                onClick={() => navigate(s.input)}
                className={`flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium ${
                  entry === s.input
                    ? "bg-[var(--glass-fill-hover)] font-semibold text-[var(--text)] ring-1 ring-[var(--accent)]/60"
                    : "bg-[var(--glass-fill)] text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                }`}
              >
                {s.name}
                <span className="opacity-60">{s.note}</span>
              </button>
            ))}
          </div>

          {/* viewport: home / loading / search results / reader / error */}
          <div
            ref={scrollRef}
            className="scroll-slim relative min-h-0 flex-1 overflow-y-auto px-3 pb-3"
          >
            {isHome ? (
              <div className="min-h-full rounded-xl bg-[var(--glass-fill)] px-4 py-8 ring-1 ring-[var(--border)]">
                <div className="mx-auto w-full max-w-xl">
                  <p className="flex items-center justify-center gap-2 text-xl font-semibold text-[var(--text)]">
                    <Globe size={22} className="text-[var(--accent)]" />
                    空间浏览器
                  </p>
                  <p className="mt-1.5 text-center text-xs leading-relaxed text-[var(--dim)]">
                    输关键词用{SEARCH_ENGINES[engine].name}搜索、结果就在这里点开看；
                    输网址直接打开阅读。Flow 不走这里——去「云端 Flow」页签发指令，我在云端浏览器打开操作。
                  </p>
                  <form
                    className="mt-5 flex gap-1.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      navigate(homeQuery);
                    }}
                  >
                    <input
                      aria-label="主页搜索关键词"
                      {...FIELDS.browseWeb.input}
                      value={homeQuery}
                      onChange={(e) => setHomeQuery(e.target.value)}
                      placeholder={`用${SEARCH_ENGINES[engine].name}搜索，或输入网址…`}
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      inputMode="search"
                      enterKeyHint="search"
                      className="h-12 min-w-0 flex-1 rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] px-4 text-base text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
                    />
                    <button
                      type="submit"
                      aria-label="主页搜索"
                      className="flex h-12 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-5 text-base font-semibold text-[var(--on-accent)]"
                    >
                      <Search size={17} /> 搜索
                    </button>
                  </form>
                  <div className="mt-3 flex justify-center gap-1.5">
                    {(Object.keys(SEARCH_ENGINES) as SearchEngine[]).map((key) => (
                      <button
                        key={key}
                        type="button"
                        aria-label={`主页用${SEARCH_ENGINES[key].name}搜索`}
                        aria-pressed={engine === key}
                        onClick={() => pickEngine(key)}
                        className={`flex h-8 items-center rounded-full px-3.5 text-xs font-medium ${
                          engine === key
                            ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                            : "bg-[var(--glass-fill-hover)] text-[var(--text)]"
                        }`}
                      >
                        {SEARCH_ENGINES[key].name}搜索
                      </button>
                    ))}
                  </div>
                  <p className="mt-7 text-xs font-medium text-[var(--dim)]">
                    快捷入口（空间内阅读）
                  </p>
                  <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                    {READER_SHORTCUTS.map((sc) => (
                      <button
                        key={sc.input}
                        type="button"
                        aria-label={`主页打开 ${sc.name}`}
                        onClick={() => navigate(sc.input)}
                        className="flex h-12 items-center justify-center gap-1.5 rounded-xl bg-[var(--glass-fill-hover)] px-2 text-sm font-medium text-[var(--text)]"
                      >
                        <Globe size={14} className="shrink-0 text-[var(--accent)]" />
                        {sc.name}
                      </button>
                    ))}
                  </div>
                  {bookmarks.length > 0 && (
                    <>
                      <p className="mt-7 text-xs font-medium text-[var(--dim)]">
                        我的书签
                      </p>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {bookmarks.slice(0, 12).map((b) => (
                          <button
                            key={b.url}
                            type="button"
                            aria-label={`主页打开书签 ${b.title}`}
                            onClick={() => navigate(b.url)}
                            className="flex h-9 max-w-full items-center gap-1.5 rounded-full bg-[var(--glass-fill-hover)] px-3.5 text-sm font-medium text-[var(--text)]"
                          >
                            <Star size={13} className="shrink-0 fill-[var(--accent)] text-[var(--accent)]" />
                            <span className="truncate">{b.title}</span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  {visitHistory.length > 0 && (
                    <>
                      <p className="mt-5 text-xs font-medium text-[var(--dim)]">
                        最近浏览
                      </p>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {visitHistory.slice(0, 8).map((v) => (
                          <button
                            key={v.url}
                            type="button"
                            aria-label={`主页打开最近浏览 ${v.title}`}
                            onClick={() => navigate(v.url)}
                            className="flex h-9 max-w-full items-center gap-1.5 rounded-full bg-[var(--glass-fill-hover)] px-3.5 text-sm text-[var(--text)]"
                          >
                            <History size={13} className="shrink-0 text-[var(--dim)]" />
                            <span className="truncate">{v.title}</span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  <p className="mt-5 text-xs font-medium text-[var(--dim)]">
                    Google 系（需登录，新窗口自己登；Flow 用云端 Flow 页签）
                  </p>
                  <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                    {EXTERNAL_SHORTCUTS.map((sc) => (
                      <a
                        key={sc.url}
                        href={sc.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`主页在新窗口打开 ${sc.name}`}
                        className="flex h-12 items-center justify-center gap-1.5 rounded-xl bg-[var(--glass-fill-hover)] px-2 text-sm font-medium text-[var(--text)]"
                      >
                        {sc.name}
                        <ExternalLink size={13} className="shrink-0 opacity-60" />
                      </a>
                    ))}
                  </div>
                  <p className="mt-7 text-center text-[11px] leading-relaxed text-[var(--dim)]">
                    浏览器结构参考开源项目 ruodaoai/ruodao-browser（MIT）、
                    shirakaba/react-native-web-browser-app、terax（Apache-2.0）的
                    多标签/书签/历史/地址栏设计；页面由服务端抓取阅读渲染。
                  </p>
                </div>
              </div>
            ) : loading && !result ? (
              <div className="flex min-h-full flex-col items-center justify-center rounded-xl bg-[var(--glass-fill)] px-6 py-16 text-center ring-1 ring-[var(--border)]">
                <Loader2 size={26} className="animate-spin text-[var(--accent)]" />
                <p className="mt-3 max-w-full break-all px-2 text-sm font-medium text-[var(--text)]">
                  {isDomainLike(entry)
                    ? `正在打开 ${entry}…`
                    : `正在用${SEARCH_ENGINES[engine].name}搜索「${entry}」…`}
                </p>
                <p className="mt-1 text-xs text-[var(--dim)]">
                  服务端抓取中，一般几秒；慢的站稍等一下。
                </p>
              </div>
            ) : result?.kind === "search" ? (
              <div className="mx-auto w-full max-w-2xl pb-4">
                <p className="px-1 pb-1 pt-1 text-xs text-[var(--dim)]">
                  {result.title} · {result.results.length} 条结果，点一条在空间内打开
                </p>
                {result.note && (
                  <p role="status" className="px-1 pb-2 text-xs text-[var(--text)]">
                    {result.note}
                  </p>
                )}
                <ul className="space-y-1.5">
                  {result.results.map((r) => (
                    <li key={r.url}>
                      <button
                        type="button"
                        aria-label={`打开搜索结果 ${r.title}`}
                        onClick={() => navigate(r.url)}
                        className="w-full rounded-xl bg-[var(--glass-fill)] px-4 py-3 text-left ring-1 ring-[var(--border)] hover:bg-[var(--glass-fill-hover)]"
                      >
                        <span className="flex items-center gap-1.5 text-[11px] text-[var(--dim)]">
                          <Globe size={11} className="shrink-0 text-[var(--accent)]" />
                          {r.host}
                        </span>
                        <span className="mt-0.5 block text-[15px] font-medium leading-snug text-[var(--text)]">
                          {r.title}
                        </span>
                        {r.snippet && (
                          <span className="mt-1 block text-xs leading-relaxed text-[var(--dim)]">
                            {r.snippet}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : result?.kind === "page" ? (
              <article className="mx-auto w-full max-w-2xl rounded-xl bg-[var(--glass-fill)] px-5 py-5 ring-1 ring-[var(--border)]">
                <h2 className="text-lg font-semibold leading-snug text-[var(--text)]">
                  {result.title}
                </h2>
                <p className="mt-1 break-all text-[11px] text-[var(--dim)]">
                  {result.url}
                </p>
                {result.note && (
                  <p role="status" className="mt-2 text-xs text-[var(--text)]">
                    {result.note}
                  </p>
                )}
                {result.blocks.some((b) => b.kind === "img") && (
                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      aria-label="把本页全部图片同步到画布"
                      disabled={syncing}
                      onClick={() => void syncAllImagesToCanvas()}
                      className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-40"
                    >
                      <ImagePlus size={15} /> 本页图片同步到画布
                    </button>
                    {syncMsg && (
                      <span role="status" className="text-xs text-[var(--text)]">
                        {syncMsg}
                      </span>
                    )}
                  </div>
                )}
                <div className="mt-3 space-y-3">
                  {result.blocks.map((b, i) =>
                    b.kind === "img" ? (
                      <figure key={i}>
                        <img
                          src={b.src}
                          alt={b.text || "网页图片"}
                          loading="lazy"
                          className="max-h-[480px] w-full rounded-lg object-contain ring-1 ring-[var(--border)]"
                        />
                        <figcaption className="mt-1.5 flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            aria-label={`把图片${b.text || i + 1}同步到画布`}
                            disabled={syncing}
                            onClick={() => void syncImageToCanvas(b.src, b.text)}
                            className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill-hover)] px-3 text-xs font-medium text-[var(--text)] disabled:opacity-40"
                          >
                            <ImagePlus size={13} /> 同步到画布
                          </button>
                          <button
                            type="button"
                            aria-label={`把图片${b.text || i + 1}存进素材库`}
                            disabled={syncing}
                            onClick={() => void saveImageToLibrary(b.src, b.text)}
                            className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill-hover)] px-3 text-xs font-medium text-[var(--text)] disabled:opacity-40"
                          >
                            <Bookmark size={13} /> 存素材库
                          </button>
                        </figcaption>
                      </figure>
                    ) : b.kind === "h" ? (
                      <h3
                        key={i}
                        className="pt-2 text-base font-semibold leading-snug text-[var(--text)]"
                      >
                        {b.text}
                      </h3>
                    ) : b.kind === "li" ? (
                      <p
                        key={i}
                        className="flex gap-2 text-sm leading-relaxed text-[var(--text)]"
                      >
                        <span aria-hidden className="shrink-0 text-[var(--accent)]">
                          •
                        </span>
                        <span className="min-w-0">{b.text}</span>
                      </p>
                    ) : b.kind === "quote" ? (
                      <blockquote
                        key={i}
                        className="border-l-2 border-[var(--accent)] pl-3 text-sm italic leading-relaxed text-[var(--dim)]"
                      >
                        {b.text}
                      </blockquote>
                    ) : (
                      <p
                        key={i}
                        className="text-sm leading-relaxed text-[var(--text)]"
                      >
                        {b.text}
                      </p>
                    ),
                  )}
                </div>
                {result.links.length > 0 && (
                  <>
                    <p className="mt-6 text-xs font-medium text-[var(--dim)]">
                      页面里的链接（点开继续看）
                    </p>
                    <ul className="mt-2 space-y-1">
                      {result.links.map((l) => (
                        <li key={l.url}>
                          <button
                            type="button"
                            aria-label={`打开页面链接 ${l.text}`}
                            onClick={() => navigate(l.url)}
                            className="flex w-full items-center gap-2 rounded-lg bg-[var(--glass-fill-hover)] px-3 py-2 text-left text-sm text-[var(--text)]"
                          >
                            <span className="min-w-0 flex-1 truncate">{l.text}</span>
                            <span className="shrink-0 text-[11px] text-[var(--dim)]">
                              {l.host}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </article>
            ) : (
              <div className="mx-auto flex w-full max-w-2xl flex-col items-center rounded-xl bg-[var(--glass-fill)] px-6 py-10 text-center ring-1 ring-[var(--border)]">
                <Globe size={28} className="text-[var(--accent)]" />
                <p className="mt-3 max-w-md break-all text-base font-semibold text-[var(--text)]">
                  {result?.title || entry}
                </p>
                <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--dim)]">
                  {result?.note ||
                    "没打开。可以重试，或在新窗口打开原网页自己登录查看。"}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                  <button
                    type="button"
                    aria-label="重试打开当前网页"
                    onClick={refresh}
                    className="flex h-10 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
                  >
                    <RotateCw size={15} /> 重试
                  </button>
                  <button
                    type="button"
                    aria-label="分屏窗口打开当前网页并自己登录"
                    onClick={() => openSplit(externalUrl)}
                    className="flex h-10 items-center gap-1.5 rounded-xl bg-[var(--glass-fill-hover)] px-4 text-sm font-medium text-[var(--text)]"
                  >
                    <Columns2 size={15} /> 分屏打开，自己登录
                  </button>
                  <a
                    href={externalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="在新标签打开当前网页"
                    className="flex h-10 items-center gap-1.5 rounded-xl bg-[var(--glass-fill-hover)] px-4 text-sm font-medium text-[var(--text)]"
                  >
                    <ExternalLink size={15} /> 新标签打开
                  </a>
                </div>
                {result && result.links.length > 0 && (
                  <ul className="mt-6 w-full space-y-1 text-left">
                    {result.links.slice(0, 20).map((l) => (
                      <li key={l.url}>
                        <button
                          type="button"
                          aria-label={`打开页面链接 ${l.text}`}
                          onClick={() => navigate(l.url)}
                          className="flex w-full items-center gap-2 rounded-lg bg-[var(--glass-fill-hover)] px-3 py-2 text-left text-sm text-[var(--text)]"
                        >
                          <span className="min-w-0 flex-1 truncate">{l.text}</span>
                          <span className="shrink-0 text-[11px] text-[var(--dim)]">
                            {l.host}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {loading && result && (
              <span className="pointer-events-none absolute left-6 top-2 flex items-center gap-1.5 rounded-full bg-black/65 px-3 py-1.5 text-xs text-white">
                <Loader2 size={13} className="animate-spin" /> 正在加载…
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
