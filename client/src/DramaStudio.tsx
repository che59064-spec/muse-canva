// 剧情短剧工作台：write here, produce in the dialog. 一句话梗概 /
// 上传剧本 -> 故事大纲 -> 角色设定 -> 场景 -> 分镜脚本 (planning
// runs as a background AI job, startAiPlan kind=drama; every planned
// item stays editable here). When the plan lands it does NOT go to
// the canvas: the 短剧 Agent production dialog (DramaProduce) pops
// straight up and generates in one auto flow — 人物四视图套图
// （近脸特写 + 无头三视图一次出齐）-> 场景图 -> 逐镜视频（拿套图
// +场景图作参考，相邻片段接尾帧）-> 拼接成一集成片 — with
// per-item skip/regeneration and no confirm gates.
//
// Crash recovery: the whole workspace (script, choices, planning
// job, edited plan, production dialog open/step/items) persists
// continuously to localStorage + the server (drama-store.ts).
// Opening 短剧 after a crash/close restores the exact interface —
// including straight back into the production dialog — and resumes
// polling background jobs; nothing is auto-cleaned and finished
// items never re-run. Past sessions stay in the history list.

import { useEffect, useRef, useState } from "react";
import {
Clapperboard,
FileUp,
LibraryBig,
Loader2,
Plus,
Sparkles,
Trash2,
X,
} from "lucide-react";
import { api } from "./api";
import type { ProviderEntry } from "./ProvidersPanel";
import { ProviderLogo, logoForProvider } from "./providerLogos";
import { Item, Rise, Sheet, Stagger } from "./motion-ui";
import {
DramaProduce,
buildRecoveredProduceSession,
planHash,
type DramaProduceSession,
} from "./DramaProduce";
import { ErrorBoundary } from "./ErrorBoundary";
import {
DramaLibrary,
type DramaGenreTemplate,
type DramaLibrarySession,
} from "./DramaLibrary";
import {
  countSpokenChars,
  dialogueTarget,
  snapDramaDuration,
} from "../../server/src/drama-skill";
import {
clearLocalWorkspaceIf,
loadLegacyProduceSession,
loadLocalWorkspace,
newDramaWorkspaceId,
persistWorkspace,
persistWorkspaceNow,
retryDramaSave,
subscribeDramaSaveState,
type DramaSaveState,
workspaceSummary,
workspaceTitle,
type DramaWorkspace,
} from "./drama-store";

export interface DramaCharacter {
  name: string;
  role: string;
  appearance: string;
  threeViewPrompt: string;
}
export interface DramaScene {
  name: string;
  description: string;
  imagePrompt: string;
}
export interface DramaShot {
  episode: number;
  shot: number;
  title: string;
  scene: string;
  characters: string[];
  action: string;
  camera: string;
  dialogue: string;
  durationSec: number;
  /** 短剧连贯编排 Skill: 承接/推进/结尾钩子 + 秒级节拍. Optional:
   * plans saved before the skill existed do not carry them. */
  continuity?: string;
  timing?: string;
  keyframePrompt: string;
  videoPrompt: string;
}
export interface DramaPlan {
  title: string;
  logline: string;
  style: string;
  outline: string;
  episodes: { episode: number; title: string; summary: string }[];
  characters: DramaCharacter[];
  scenes: DramaScene[];
  shots: DramaShot[];
}

const STYLES = [
  "写实电影感",
  "都市情感",
  "古风仙侠",
  "悬疑惊悚",
  "喜剧夸张",
  "科幻未来",
  "校园青春",
  "职场商战",
  "家庭伦理",
  "武侠江湖",
  "民国谍战",
  "末世求生",
  "乡村田园",
  "动漫风",
  "胶片复古",
  "赛博朋克",
];

/** Minimal .docx text extraction: a docx is a zip; pull
 * word/document.xml out (stored or deflate-raw) and keep the w:t
 * text runs with paragraph breaks. Throws on anything unexpected so
 * the caller can ask the user to paste the script instead. */
async function readDocxText(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // Find End Of Central Directory (scan back for signature 0x06054b50).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("不是有效的 docx 文件");
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = decoder.decode(buf.subarray(off + 46, off + 46 + nameLen));
    if (name === "word/document.xml") {
      const lNameLen = view.getUint16(localOff + 26, true);
      const lExtraLen = view.getUint16(localOff + 28, true);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const comp = buf.subarray(dataStart, dataStart + compSize);
      let xml: string;
      if (method === 0) {
        xml = decoder.decode(comp);
      } else if (method === 8) {
        const stream = new Blob([comp as BlobPart])
          .stream()
          .pipeThrough(new DecompressionStream("deflate-raw"));
        xml = await new Response(stream).text();
      } else {
        throw new Error("docx 压缩方式不支持");
      }
      const text = xml
        .replace(/<\/w:p>/g, "\n")
        .replace(/<w:tab[^>]*\/>/g, "\t")
        .replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (!text) throw new Error("docx 里没读到文字");
      return text;
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error("docx 里找不到正文");
}

interface Props {
  initialSource: string;
  /** How the studio was entered: "resume" restores the last drama
   * exactly (crash recovery, dialog included); "library" lands on
   * the 短剧库 to switch/continue/delete; "new" lands on the genre
   * picker to start another 题材. Library/new never force the old
   * drama's production dialog open — that was the trap that made
   * switching genre impossible. */
  initialView?: "resume" | "library" | "new";
  providers: ProviderEntry[];
  /** Current board id: production jobs ride the canvas generation
   * pipeline under synthetic node ids (results also land in 仓库）. */
  boardId: number | null;
  /** Open the 模型 API panel (quota exhausted, no external
   * channel configured yet — the produce dialog guides there). */
  onOpenProviders?: () => void;
  onClose: () => void;
}

type SessionSummary = DramaLibrarySession;

export function DramaStudio(props: Props) {
  // A typed seed from home means "start this new drama"; an empty
  // seed means "open 短剧" — which restores the last workspace
  // exactly where it left off (crash recovery), production dialog
  // included. The previous session stays saved either way.
  const seedText = props.initialSource.trim();
  const initialView = props.initialView ?? "resume";
  const [restored] = useState<DramaWorkspace | null>(() =>
    seedText || initialView === "new" ? null : loadLocalWorkspace(),
  );
  const [workspaceId, setWorkspaceId] = useState(
    () => restored?.id ?? newDramaWorkspaceId(),
  );
  const [source, setSource] = useState(restored?.source ?? props.initialSource);
  const [isScript, setIsScript] = useState(restored?.isScript ?? false);
  const [style, setStyle] = useState(
    restored?.style ?? STYLES[0] ?? "写实电影感",
  );
  const [aspect, setAspect] = useState(restored?.aspect ?? "9:16");
  const [episodes, setEpisodes] = useState(restored?.episodes ?? 1);
  const [shotsPerEpisode, setShotsPerEpisode] = useState(
    restored?.shotsPerEpisode ?? 4,
  );
  const [providerId, setProviderId] = useState<number | null>(
    restored?.planProviderId ?? null,
  );
  const [jobId, setJobId] = useState<string | null>(restored?.planJobId ?? null);
  const [planning, setPlanning] = useState(restored?.planning ?? false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<DramaPlan | null>(restored?.plan ?? null);
  const [notice, setNotice] = useState<string | null>(
    restored && (restored.plan || restored.produce)
      ? `已恢复上次的短剧${restored.plan ? `《${restored.plan.title}》` : ""}：${workspaceSummary(restored)}。后台任务没清理，已生成的不重跑。`
      : null,
  );
  const [produceOpen, setProduceOpen] = useState(
    initialView === "resume" ? (restored?.produceOpen ?? false) : false,
  );
  // Session handed to DramaProduce at mount; live updates land in
  // produceRef (no re-render of this big sheet per item patch).
  const [produceInitial, setProduceInitial] =
    useState<DramaProduceSession | null>(restored?.produce ?? null);
  const [produceEpoch, setProduceEpoch] = useState(0);
  const [history, setHistory] = useState<SessionSummary[]>([]);
  const [saveState, setSaveState] = useState<DramaSaveState>("idle");
  useEffect(
    () => subscribeDramaSaveState((state) => setSaveState(state)),
    [],
  );
  const [libraryOpen, setLibraryOpen] = useState(initialView !== "resume");
  // Came to the library from the production dialog: the persisted
  // workspace must keep produceOpen=true so a crash/reopen still
  // lands back in the dialog, even though the dialog is unmounted
  // while the library is showing.
  const produceReturnRef = useRef(
    Boolean(restored?.produceOpen && initialView === "library"),
  );
  const produceRef = useRef<DramaProduceSession | null>(restored?.produce ?? null);
  const produceSigRef = useRef("");
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const hydratedRef = useRef(false);
  const persistTimerRef = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const textProviders = props.providers.filter(
    (p) => p.config && p.supportsText,
  );

  // ---- workspace persistence (crash recovery) ----
  const studioRef = useRef({
    source, isScript, style, aspect, episodes, shotsPerEpisode,
    planProviderId: providerId, planJobId: jobId, planning, plan, produceOpen,
  });
  studioRef.current = {
    source, isScript, style, aspect, episodes, shotsPerEpisode,
    planProviderId: providerId, planJobId: jobId, planning, plan, produceOpen,
  };
  const buildWorkspace = (): DramaWorkspace => ({
    v: 2,
    id: workspaceIdRef.current,
    updatedAt: Date.now(),
    ...studioRef.current,
    produceOpen: studioRef.current.produceOpen || produceReturnRef.current,
    produce: produceRef.current,
  });
  const isBlankWorkspace = (w: DramaWorkspace) =>
    !w.source.trim() && !w.plan && !w.produce && !w.planning;
  const schedulePersist = () => {
    if (!hydratedRef.current) return;
    if (isBlankWorkspace(buildWorkspace())) return;
    if (persistTimerRef.current != null) {
      window.clearTimeout(persistTimerRef.current);
    }
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      persistWorkspace(buildWorkspace());
    }, 300);
  };
  const flushPersistNow = () => {
    if (persistTimerRef.current != null) {
      window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    const w = buildWorkspace();
    if (isBlankWorkspace(w)) return;
    persistWorkspaceNow(w);
  };
  // Save on every studio change; produce-dialog changes call
  // schedulePersist through onSessionChange below.
  useEffect(() => {
    schedulePersist();
    // schedulePersist reads refs; deps are the actual fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, isScript, style, aspect, episodes, shotsPerEpisode, providerId, jobId, planning, plan, produceOpen, workspaceId]);
  // Flush synchronously when the page is hidden/closing — the last
  // chance before a crash or swipe-away.
  useEffect(() => {
    const flush = () => {
      if (hydratedRef.current) flushPersistNow();
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const adoptWorkspace = (w: DramaWorkspace, message: string) => {
    produceReturnRef.current = false;
    setWorkspaceId(w.id);
    workspaceIdRef.current = w.id;
    setSource(w.source);
    setIsScript(w.isScript);
    setStyle(w.style);
    setAspect(w.aspect);
    setEpisodes(w.episodes);
    setShotsPerEpisode(w.shotsPerEpisode);
    setProviderId(w.planProviderId);
    setJobId(w.planJobId);
    setPlanning(w.planning);
    setPlan(w.plan);
    setProduceOpen(w.produceOpen);
    produceRef.current = w.produce;
    setProduceInitial(w.produce);
    setProduceEpoch((e) => e + 1);
    setError(null);
    setNotice(message);
  };

  const refreshHistory = async () => {
    try {
      const res = await api.listDramaSessions({});
      setHistory(res.sessions);
    } catch {
      // History is a convenience; recovery does not depend on it.
    }
  };

  // Hydration: reconcile local mirror, server session (already
  // reconciled server-side against live job states), and orphaned
  // production work. Newest real activity wins, and the home entry
  // uses the same comparison — what home promises is what opens.
  // The old gate (orphan recovery only when NO meaningful server
  // session existed) meant home could promise 找回《X》 while this
  // screen silently restored a different drama.
  useEffect(() => {
    let stop = false;
    void (async () => {
      try {
        if (!seedText && initialView !== "new") {
          const [latest, recovered] = await Promise.all([
            api.getDramaSession({}),
            api.recoverDramaWork({}).catch(() => ({ recovery: null })),
          ]);
          if (stop) return;
          const serverW = latest.session
            ? (JSON.parse(latest.session.state) as DramaWorkspace)
            : null;
          const serverMeaningful = Boolean(
            serverW &&
              (serverW.plan ||
                serverW.produce ||
                serverW.planning ||
                serverW.source.trim()),
          );
          const serverAt = latest.session?.updatedAt ?? 0;
          const localAt = restored?.updatedAt ?? 0;
          const rec = recovered.recovery;
          // Orphaned work newer than everything saved: rebuild it.
          // (Server guarantees the plan matches the assets and no
          // saved session already represents this production.)
          if (rec && rec.lastActivityAt > Math.max(serverAt, localAt)) {
            const recPlan = JSON.parse(rec.plan) as DramaPlan;
            let payload: Record<string, unknown> = {};
            try {
              payload = JSON.parse(rec.payload) as Record<string, unknown>;
            } catch {
              payload = {};
            }
            const recAspect =
              typeof payload.aspect === "string" ? payload.aspect : "9:16";
            const produce = buildRecoveredProduceSession(
              recPlan,
              recAspect,
              rec.sessionId,
              rec.jobs,
              restored?.produce ?? loadLegacyProduceSession(),
            );
            const w: DramaWorkspace = {
              v: 2,
              id: `recovered-${rec.planJobId}`,
              updatedAt: Date.now(),
              source:
                typeof payload.source === "string" ? payload.source : "",
              isScript: payload.isScript === true,
              style:
                typeof payload.style === "string"
                  ? payload.style
                  : (STYLES[0] ?? "写实电影感"),
              aspect: recAspect,
              episodes:
                typeof payload.episodes === "number"
                  ? payload.episodes
                  : recPlan.episodes.length || 1,
              shotsPerEpisode:
                typeof payload.shotsPerEpisode === "number"
                  ? payload.shotsPerEpisode
                  : 4,
              planProviderId: null,
              planJobId: rec.planJobId,
              planning: false,
              plan: recPlan,
              produceOpen: true,
              produce,
            };
            adoptWorkspace(
              w,
              initialView === "library"
                ? `短剧库：做一半的《${recPlan.title}》已找回进库，点「继续这部」接回生产对话框。`
                : `已找回做一半的短剧《${recPlan.title}》：${workspaceSummary(w)}。已生成的全部接回、没做完的接着自动生成，不重跑。`,
            );
            if (initialView === "library") {
              produceReturnRef.current = true;
              setProduceOpen(false);
            }
            persistWorkspaceNow(w);
          } else if (
            serverW &&
            serverMeaningful &&
            serverW.v === 2 &&
            (localAt < serverAt ||
              !restored ||
              (!restored.plan && !restored.produce && !restored.planning))
          ) {
            adoptWorkspace(
              serverW,
              initialView === "library"
                ? `短剧库：上次的《${workspaceTitle(serverW)}》在库里，点「继续这部」回去，或在上面新建其他题材。`
                : `已恢复上次的短剧《${workspaceTitle(serverW)}》：${workspaceSummary(serverW)}。后台任务没清理，已生成的不重跑。`,
            );
            if (initialView === "library") {
              produceReturnRef.current = serverW.produceOpen;
              setProduceOpen(false);
            }
          } else if (
            !serverMeaningful &&
            (!restored ||
              (!restored.plan && !restored.produce && !restored.planning))
          ) {
            const legacy = loadLegacyProduceSession();
            if (legacy) {
              const latestPlan = await api.getLatestDramaPlan({});
              if (stop) return;
              if (latestPlan.plan) {
                const legacyPlan = JSON.parse(latestPlan.plan) as DramaPlan;
                let payload: Record<string, unknown> = {};
                try {
                  payload = JSON.parse(latestPlan.payload ?? "{}") as Record<
                    string,
                    unknown
                  >;
                } catch {
                  payload = {};
                }
                adoptWorkspace(
                  {
                    v: 2,
                    id: newDramaWorkspaceId(),
                    updatedAt: Date.now(),
                    source:
                      typeof payload.source === "string" ? payload.source : "",
                    isScript: payload.isScript === true,
                    style:
                      typeof payload.style === "string"
                        ? payload.style
                        : (STYLES[0] ?? "写实电影感"),
                    aspect: legacy.aspect,
                    episodes:
                      typeof payload.episodes === "number"
                        ? payload.episodes
                        : legacyPlan.episodes.length || 1,
                    shotsPerEpisode:
                      typeof payload.shotsPerEpisode === "number"
                        ? payload.shotsPerEpisode
                        : 4,
                    planProviderId: null,
                    planJobId: latestPlan.jobId,
                    planning: false,
                    plan: legacyPlan,
                    produceOpen: true,
                    produce: legacy,
                  },
                  `已找回闪退前的短剧《${legacyPlan.title}》和生成进度，后台任务没清理，已生成的不重跑。`,
                );
              }
            }
          }
        }
      } catch {
        // Server unreachable: the local mirror (already applied)
        // still carries recovery on this device.
      } finally {
        if (!stop) {
          hydratedRef.current = true;
          schedulePersist();
          void refreshHistory();
        }
      }
    })();
    return () => {
      stop = true;
    };
    // Once on mount; seedText/restored are mount-time values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Start ANOTHER drama (blank or from a genre template). The
   * current drama is flushed to the library first and stays there —
   * new genre never overwrites, blocks on, or deletes the old one. */
  const startNewDrama = (opts?: {
    genre?: DramaGenreTemplate;
    skipFlush?: boolean;
  }) => {
    if (hydratedRef.current && !opts?.skipFlush) flushPersistNow();
    produceReturnRef.current = false;
    const id = newDramaWorkspaceId();
    setWorkspaceId(id);
    workspaceIdRef.current = id;
    setSource(opts?.genre?.seed ?? "");
    setIsScript(false);
    setStyle(opts?.genre?.style ?? STYLES[0] ?? "写实电影感");
    setAspect("9:16");
    setEpisodes(1);
    setShotsPerEpisode(4);
    setProviderId(null);
    setJobId(null);
    setPlanning(false);
    setPlan(null);
    setProduceOpen(false);
    produceRef.current = null;
    setProduceInitial(null);
    setProduceEpoch((e) => e + 1);
    setError(null);
    setLibraryOpen(false);
    setNotice(
      opts?.genre
        ? `已新建${opts.genre.name}短剧：梗概已填好可改，点「生成大纲和分镜」开始。上一部保存在短剧库里，点「短剧库」随时点回去。`
        : "已新建短剧，上一部保存在短剧库里，点「短剧库」随时点回去。",
    );
    void refreshHistory();
  };

  /** Open the 短剧库 from the production dialog: flush the current
   * drama (background jobs keep running server-side), unmount the
   * dialog, land on the library to switch / continue / start new. */
  const openLibrary = () => {
    if (produceOpen) {
      produceReturnRef.current = true;
      if (hydratedRef.current) flushPersistNow();
      setProduceOpen(false);
    }
    setLibraryOpen(true);
    void refreshHistory();
  };

  const openHistorySession = async (id: string) => {
    if (id === workspaceIdRef.current) {
      setLibraryOpen(false);
      // Continuing the current drama goes straight back to its
      // production dialog when it has one.
      if (plan && (produceRef.current || produceReturnRef.current)) {
        produceReturnRef.current = false;
        setProduceOpen(true);
      }
      return;
    }
    if (hydratedRef.current) flushPersistNow();
    try {
      const res = await api.getDramaSession({ id });
      if (!res.session) return;
      const w = JSON.parse(res.session.state) as DramaWorkspace;
      if (w.v !== 2) return;
      adoptWorkspace(
        w,
        `已点回《${workspaceTitle(w)}》：${workspaceSummary(w)}。`,
      );
      setLibraryOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "打开历史短剧失败");
    }
  };

  const deleteHistorySession = async (id: string) => {
    try {
      await api.deleteDramaSession({ id });
      clearLocalWorkspaceIf(id);
      setHistory((h) => h.filter((x) => x.id !== id));
      if (id === workspaceIdRef.current) {
        // skipFlush: flushing here would re-save (resurrect) the
        // drama the user just deleted.
        startNewDrama({ skipFlush: true });
        setLibraryOpen(true);
        setNotice("已删除这部短剧，库里其他短剧不受影响。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    }
  };

  // Poll the background planning job.
  useEffect(() => {
    if (!jobId || !planning) return;
    let stop = false;
    const tick = async () => {
      try {
        const job = await api.getAiPlanJob({ jobId });
        if (stop) return;
        if (job.status === "done" && job.result) {
          const newPlan = JSON.parse(job.result) as DramaPlan;
          const cur = studioRef.current;
          const produce = produceRef.current;
          const producing =
            cur.produceOpen &&
            produce &&
            produce.items.some(
              (i) => i.jobId || i.status === "done" || i.status === "generating",
            );
          if (
            producing &&
            cur.plan &&
            planHash(newPlan, cur.aspect) !== planHash(cur.plan, cur.aspect)
          ) {
            // A re-plan finished while another drama is mid-
            // production in the dialog. Swapping the plan under the
            // dialog would orphan every generated item (plan-hash
            // mismatch = fresh session = regenerate everything) —
            // the plan/assets mismatch behind the 2026-12-16
            // "做一半又没了". Park the new plan in the library as
            // its own drama and keep producing the current one.
            const parked: DramaWorkspace = {
              v: 2,
              id: newDramaWorkspaceId(),
              updatedAt: Date.now(),
              source: cur.source,
              isScript: cur.isScript,
              style: cur.style,
              aspect: cur.aspect,
              episodes: cur.episodes,
              shotsPerEpisode: cur.shotsPerEpisode,
              planProviderId: cur.planProviderId,
              planJobId: jobId,
              planning: false,
              plan: newPlan,
              produceOpen: false,
              produce: null,
            };
            try {
              await api.saveDramaSession({
                id: parked.id,
                title: workspaceTitle(parked),
                summary: workspaceSummary(parked),
                state: JSON.stringify(parked),
              });
            } catch {
              // Library refresh will show whether it landed; the
              // current production is untouched either way.
            }
            setPlanning(false);
            setNotice(
              `新大纲《${newPlan.title}》已拆好并存入短剧库；当前《${cur.plan.title}》正在生产，没有被替换。点「短剧库」可切换过去。`,
            );
            void refreshHistory();
            return;
          }
          setPlan(newPlan);
          setPlanning(false);
          setNotice(
            `大纲和分镜已拆好（${job.engine}），已跳到分步生成对话框；想改大纲点对话框左下「改大纲」`,
          );
          // 写完直接跳对话框开始分步生成，不摆画布。
          setProduceOpen(true);
        } else if (job.status === "failed") {
          setError(job.error ?? "规划失败，再试一次");
          setPlanning(false);
        }
      } catch {
        // Next tick retries.
      }
    };
    const t = window.setInterval(() => void tick(), 3500);
    void tick();
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [jobId, planning]);

  const startPlan = async () => {
    const text = source.trim();
    if (text.length < 2) {
      setError("先写一句话梗概，或上传剧本");
      return;
    }
    setError(null);
    setNotice(null);
    setPlanning(true);
    try {
      const job = await api.startAiPlan({
        kind: "drama",
        payload: JSON.stringify({
          source: text.slice(0, 60000),
          isScript,
          style,
          aspect,
          episodes,
          shotsPerEpisode,
        }),
        providerId,
      });
      if (job.status === "failed") {
        setError(job.error ?? "规划启动失败");
        setPlanning(false);
        return;
      }
      setJobId(job.jobId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "规划启动失败");
      setPlanning(false);
    }
  };

  const onScriptFile = async (file: File) => {
    setError(null);
    try {
      const text = file.name.toLowerCase().endsWith(".docx")
        ? await readDocxText(file)
        : await file.text();
      const trimmed = text.trim();
      if (!trimmed) throw new Error("文件里没读到文字");
      setSource(trimmed.slice(0, 60000));
      setIsScript(true);
      setNotice(
        trimmed.length > 60000
          ? `剧本已载入（${trimmed.length} 字，规划取前 60000 字）`
          : `剧本已载入（${trimmed.length} 字）`,
      );
    } catch (err) {
      setError(
        `剧本读取失败：${err instanceof Error ? err.message : String(err)}。可以把剧本文本直接粘贴到输入框。`,
      );
    }
  };

  const patch = (p: Partial<DramaPlan>) =>
    setPlan((cur) => (cur ? { ...cur, ...p } : cur));

  const inputCls =
    "w-full rounded-lg bg-[var(--input-bg)] px-2.5 py-2 text-sm text-[var(--text)] outline-none ring-1 ring-[var(--input-border)] placeholder:text-[var(--dim)]";
  const labelCls = "mb-1 block text-xs font-semibold text-[var(--dim)]";

  // While the production dialog is open the plan editor sheet is
  // fully unmounted (state lives in this component): its DOM,
  // textareas and glass blur under the dialog were standing
  // memory/GPU load during the heaviest part of production.
  return (
    <>
    {!produceOpen && (
    <Sheet
      label="剧情短剧工作台"
      backdropClassName="fixed inset-0 z-40 flex items-end justify-center bg-black/55 sm:items-center sm:p-4"
      panelClassName="glass flex max-h-[94dvh] w-full max-w-3xl flex-col overflow-hidden rounded-t-3xl sm:rounded-3xl"
    >
        <div className="flex items-center gap-2 border-b border-[var(--divider)] px-4 py-3">
          <Clapperboard size={18} className="text-[var(--accent)]" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">剧情短剧</p>
            <p className="truncate text-xs text-[var(--dim)]">
              梗概/剧本 → 大纲 → 分镜 → 对话框一条龙：人物四视图套图 → 场景图 → 逐镜视频 → 拼接成片
            </p>
          </div>
          <button
            type="button"
            aria-label="打开短剧库"
            onClick={() => {
              if (libraryOpen) setLibraryOpen(false);
              else openLibrary();
            }}
            className={`flex h-9 shrink-0 items-center gap-1 rounded-lg px-2.5 text-xs font-semibold ${
              libraryOpen
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : "text-[var(--text)] ring-1 ring-[var(--input-border)] hover:bg-[var(--glass-fill)]"
            }`}
          >
            <LibraryBig size={15} /> 短剧库
          </button>
          <button
            type="button"
            aria-label="新建题材短剧"
            onClick={() => {
              setLibraryOpen(true);
              void refreshHistory();
            }}
            className="flex h-9 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 text-xs font-semibold text-[var(--on-accent)]"
          >
            <Plus size={15} /> 新建题材
          </button>
          <button
            type="button"
            aria-label="关闭剧情短剧工作台"
            onClick={() => {
              if (hydratedRef.current) flushPersistNow();
              props.onClose();
            }}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
          >
            <X size={17} />
          </button>
        </div>

        <div className="scroll-slim min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {libraryOpen && (
            <DramaLibrary
              sessions={history}
              currentId={workspaceId}
              onOpen={(id) => void openHistorySession(id)}
              onDelete={(id) => void deleteHistorySession(id)}
              onNewGenre={(genre) => startNewDrama({ genre })}
              onNewBlank={() => startNewDrama()}
            />
          )}
          {/* step 1: source + confirm card */}
          <label className={labelCls} htmlFor="drama-source">
            一句话梗概，或粘贴/上传完整剧本
          </label>
          <textarea
            id="drama-source"
            aria-label="短剧梗概或剧本"
            value={source}
            rows={isScript ? 6 : 3}
            onChange={(e) => {
              setSource(e.target.value);
              if (e.target.value.trim().length > 300) setIsScript(true);
            }}
            placeholder="例：两个人在雨夜的车站重逢，错过最后一班车；或上传 txt/docx 剧本"
            className={`${inputCls} resize-y leading-relaxed`}
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="上传剧本文件"
              onClick={() => fileRef.current?.click()}
              className="flex h-9 items-center gap-1.5 rounded-full border border-[var(--input-border)] px-3.5 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
            >
              <FileUp size={15} /> 上传剧本 txt/docx
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.md,.docx,text/plain"
              aria-label="选择剧本文件"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void onScriptFile(f);
                e.target.value = "";
              }}
            />
            <span className="text-xs text-[var(--dim)]">
              {source.trim().length} 字{isScript ? " · 按剧本拆分" : " · 按梗概创作"}
            </span>
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
            <div>
              <label className={labelCls} htmlFor="drama-style">视觉风格</label>
              <select
                id="drama-style"
                aria-label="视觉风格"
                value={style}
                onChange={(e) => setStyle(e.target.value)}
                className={inputCls}
              >
                {STYLES.map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="drama-aspect">画幅</label>
              <select
                id="drama-aspect"
                aria-label="画幅"
                value={aspect}
                onChange={(e) => setAspect(e.target.value)}
                className={inputCls}
              >
                {["9:16", "16:9", "1:1", "3:4", "4:3", "21:9"].map((a) => (
                  <option key={a} value={a}>{a}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="drama-episodes">集数</label>
              <select
                id="drama-episodes"
                aria-label="集数"
                value={episodes}
                onChange={(e) => setEpisodes(Number(e.target.value))}
                className={inputCls}
              >
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <option key={n} value={n}>{n} 集</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="drama-shots">每集段数</label>
              <select
                id="drama-shots"
                aria-label="每集段数（同场景合并成20-30秒长段）"
                value={shotsPerEpisode}
                onChange={(e) => setShotsPerEpisode(Number(e.target.value))}
                className={inputCls}
              >
                {[2, 3, 4, 5, 6, 8].map((n) => (
                  <option key={n} value={n}>{n} 段</option>
                ))}
              </select>
            </div>
            <div className="col-span-2 sm:col-span-1">
              <label className={labelCls} htmlFor="drama-provider">
                规划模型
                {providerId != null && (
                  <ProviderLogo
                    src={logoForProvider(
                      textProviders.find((p) => p.config?.id === providerId),
                    )}
                    size={16}
                    className="ml-1.5 inline-block align-[-3px]"
                  />
                )}
              </label>
              <select
                id="drama-provider"
                aria-label="规划模型"
                value={providerId ?? ""}
                onChange={(e) =>
                  setProviderId(e.target.value ? Number(e.target.value) : null)
                }
                className={inputCls}
              >
                <option value="">✦ Muse 内置</option>
                {textProviders.map((p) => (
                  <option key={p.presetId} value={p.config?.id}>
                    ✦ {p.config?.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <button
            type="button"
            aria-label="生成大纲和分镜"
            disabled={planning}
            onClick={() => void startPlan()}
            className="mt-4 flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
          >
            {planning ? (
              <>
                <Loader2 size={16} className="animate-spin" />
                正在拆大纲、角色、场景和分镜…（约 1-3 分钟）
              </>
            ) : (
              <>
                <Sparkles size={16} />
                {plan ? "重新生成大纲和分镜" : "生成大纲和分镜"}
              </>
            )}
          </button>
          {error && (
            <p className="mt-3 rounded-lg bg-[var(--notice-bg)] px-3 py-2 text-sm text-[var(--notice-text)]">
              {error}
            </p>
          )}
          {notice && !error && (
            <p className="mt-3 text-sm text-[var(--dim)]">{notice}</p>
          )}
          {saveState === "failed" && (
            <button
              type="button"
              aria-label="保存到服务端失败，点按重试"
              onClick={() => retryDramaSave()}
              className="mt-3 flex h-9 items-center gap-1.5 rounded-lg bg-[var(--notice-bg)] px-3 text-sm font-medium text-[var(--notice-text)]"
            >
              保存到服务端失败，正在自动重试（本地镜像还在）· 点按立即重试
            </button>
          )}

          {plan && (
            <Rise className="mt-6 space-y-6">
              {/* step 2: outline */}
              <section aria-label="故事大纲">
                <h3 className="mb-2 font-semibold">故事大纲</h3>
                <input
                  aria-label="短剧标题"
                  value={plan.title}
                  onChange={(e) => patch({ title: e.target.value })}
                  className={`${inputCls} mb-2 font-semibold`}
                />
                <textarea
                  aria-label="故事大纲"
                  value={plan.outline}
                  rows={4}
                  onChange={(e) => patch({ outline: e.target.value })}
                  className={`${inputCls} resize-y leading-relaxed`}
                />
                <Stagger step={0.05} className="mt-2 space-y-2">
                  {plan.episodes.map((ep, i) => (
                    <Item key={i}>
                    <div className="rounded-xl bg-[var(--glass-fill)] p-3 ring-1 ring-transparent transition-[box-shadow] duration-300 hover:ring-[var(--glass-border)]">
                      <input
                        aria-label={`第 ${ep.episode} 集标题`}
                        value={ep.title}
                        onChange={(e) =>
                          patch({
                            episodes: plan.episodes.map((x, j) =>
                              j === i ? { ...x, title: e.target.value } : x,
                            ),
                          })
                        }
                        className={`${inputCls} mb-1.5 font-medium`}
                      />
                      <textarea
                        aria-label={`第 ${ep.episode} 集梗概`}
                        value={ep.summary}
                        rows={2}
                        onChange={(e) =>
                          patch({
                            episodes: plan.episodes.map((x, j) =>
                              j === i ? { ...x, summary: e.target.value } : x,
                            ),
                          })
                        }
                        className={`${inputCls} resize-y`}
                      />
                    </div>
                    </Item>
                  ))}
                </Stagger>
              </section>

              {/* step 3: characters */}
              <section aria-label="角色设定">
                <h3 className="mb-2 font-semibold">
                  角色设定 · 人物四视图套图锚定（{plan.characters.length} 人，近脸 + 无头三视图一套生成）
                </h3>
                <Stagger step={0.05} className="space-y-2">
                  {plan.characters.map((c, i) => (
                    <Item key={i}>
                    <div className="rounded-xl bg-[var(--glass-fill)] p-3 ring-1 ring-transparent transition-[box-shadow] duration-300 hover:ring-[var(--glass-border)]">
                      <div className="mb-1.5 flex gap-2">
                        <input
                          aria-label={`角色 ${i + 1} 名字`}
                          value={c.name}
                          onChange={(e) =>
                            patch({
                              characters: plan.characters.map((x, j) =>
                                j === i ? { ...x, name: e.target.value } : x,
                              ),
                            })
                          }
                          className={`${inputCls} w-32 font-medium`}
                        />
                        <input
                          aria-label={`角色 ${c.name} 定位`}
                          value={c.role}
                          onChange={(e) =>
                            patch({
                              characters: plan.characters.map((x, j) =>
                                j === i ? { ...x, role: e.target.value } : x,
                              ),
                            })
                          }
                          className={inputCls}
                        />
                      </div>
                      <textarea
                        aria-label={`角色 ${c.name} 外貌服装锚点提示词`}
                        value={c.threeViewPrompt}
                        rows={2}
                        onChange={(e) =>
                          patch({
                            characters: plan.characters.map((x, j) =>
                              j === i
                                ? { ...x, threeViewPrompt: e.target.value }
                                : x,
                            ),
                          })
                        }
                        className={`${inputCls} resize-y`}
                      />
                    </div>
                    </Item>
                  ))}
                </Stagger>
              </section>

              {/* step 4: scenes */}
              <section aria-label="场景设定">
                <h3 className="mb-2 font-semibold">
                  场景（{plan.scenes.length} 个）
                </h3>
                <Stagger step={0.05} className="space-y-2">
                  {plan.scenes.map((s, i) => (
                    <Item key={i}>
                    <div className="rounded-xl bg-[var(--glass-fill)] p-3 ring-1 ring-transparent transition-[box-shadow] duration-300 hover:ring-[var(--glass-border)]">
                      <input
                        aria-label={`场景 ${i + 1} 名字`}
                        value={s.name}
                        onChange={(e) =>
                          patch({
                            scenes: plan.scenes.map((x, j) =>
                              j === i ? { ...x, name: e.target.value } : x,
                            ),
                          })
                        }
                        className={`${inputCls} mb-1.5 font-medium`}
                      />
                      <textarea
                        aria-label={`场景 ${s.name} 生图提示词`}
                        value={s.imagePrompt}
                        rows={2}
                        onChange={(e) =>
                          patch({
                            scenes: plan.scenes.map((x, j) =>
                              j === i ? { ...x, imagePrompt: e.target.value } : x,
                            ),
                          })
                        }
                        className={`${inputCls} resize-y`}
                      />
                    </div>
                    </Item>
                  ))}
                </Stagger>
              </section>

              {/* step 5: shots */}
              <section aria-label="分镜脚本">
                <div className="mb-2 flex items-center gap-2">
                  <h3 className="flex-1 font-semibold">
                    分镜脚本（{plan.shots.length} 镜）
                  </h3>
                  <button
                    type="button"
                    aria-label="添加一个镜头"
                    onClick={() => {
                      const last = plan.shots[plan.shots.length - 1];
                      patch({
                        shots: [
                          ...plan.shots,
                          {
                            episode: last?.episode ?? 1,
                            shot: (last?.shot ?? 0) + 1,
                            title: "新镜头",
                            scene: plan.scenes[0]?.name ?? "",
                            characters: plan.characters[0]
                              ? [plan.characters[0].name]
                              : [],
                            action: "",
                            camera: "固定机位",
                            dialogue: "",
                            durationSec: 20,
                            continuity: "",
                            timing: "",
                            keyframePrompt: "",
                            videoPrompt: "",
                          },
                        ],
                      });
                    }}
                    className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                  >
                    <Plus size={13} /> 加一镜
                  </button>
                </div>
                <Stagger step={0.05} className="space-y-2">
                  {plan.shots.map((s, i) => (
                    <Item key={i}>
                    <div className="rounded-xl bg-[var(--glass-fill)] p-3 ring-1 ring-transparent transition-[box-shadow] duration-300 hover:ring-[var(--glass-border)]">
                      <div className="mb-1.5 flex items-center gap-2">
                        <span className="shrink-0 rounded-md bg-[var(--accent)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--on-accent)]">
                          第{s.episode}集 · 镜{s.shot}
                        </span>
                        <input
                          aria-label={`第 ${s.episode} 集镜 ${s.shot} 标题`}
                          value={s.title}
                          onChange={(e) =>
                            patch({
                              shots: plan.shots.map((x, j) =>
                                j === i ? { ...x, title: e.target.value } : x,
                              ),
                            })
                          }
                          className={`${inputCls} font-medium`}
                        />
                        <button
                          type="button"
                          aria-label={`删除第 ${s.episode} 集镜 ${s.shot}`}
                          onClick={() =>
                            patch({
                              shots: plan.shots.filter((_, j) => j !== i),
                            })
                          }
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill-hover)] hover:text-[var(--danger)]"
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                        <span className="text-xs text-[var(--dim)]">段时长</span>
                        {[10, 20, 30].map((d) => (
                          <button
                            key={d}
                            type="button"
                            aria-label={`镜 ${s.shot} 时长 ${d} 秒`}
                            aria-pressed={snapDramaDuration(s.durationSec) === d}
                            onClick={() =>
                              patch({
                                shots: plan.shots.map((x, j) =>
                                  j === i ? { ...x, durationSec: d } : x,
                                ),
                              })
                            }
                            className={`flex h-7 items-center rounded-md px-2 text-[11px] font-medium ${
                              snapDramaDuration(s.durationSec) === d
                                ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                                : "bg-[var(--glass-fill)] text-[var(--text)]"
                            }`}
                          >
                            {d} 秒{d >= 20 ? " · 多镜头" : ""}
                          </button>
                        ))}
                      </div>
                      <p className="mb-1.5 whitespace-pre-line text-xs leading-relaxed text-[var(--dim)]">
                        {s.scene} · {s.characters.join("、")} · {s.camera}
                        {s.dialogue
                          ? ` · 台词约 ${countSpokenChars(s.dialogue)} 字（目标 ${dialogueTarget(snapDramaDuration(s.durationSec)).min}-${dialogueTarget(snapDramaDuration(s.durationSec)).max}）：\n${s.dialogue}`
                          : " · 无台词（纯动作节拍）"}
                        {s.continuity ? `\n承接：${s.continuity}` : ""}
                        {s.timing ? `\n节拍：${s.timing}` : ""}
                      </p>
                      <label className={labelCls}>关键帧提示词</label>
                      <textarea
                        aria-label={`镜 ${s.shot} 关键帧提示词`}
                        value={s.keyframePrompt}
                        rows={2}
                        onChange={(e) =>
                          patch({
                            shots: plan.shots.map((x, j) =>
                              j === i
                                ? { ...x, keyframePrompt: e.target.value }
                                : x,
                            ),
                          })
                        }
                        className={`${inputCls} mb-2 resize-y`}
                      />
                      <label className={labelCls}>视频提示词（动作 + 运镜）</label>
                      <textarea
                        aria-label={`镜 ${s.shot} 视频提示词`}
                        value={s.videoPrompt}
                        rows={2}
                        onChange={(e) =>
                          patch({
                            shots: plan.shots.map((x, j) =>
                              j === i ? { ...x, videoPrompt: e.target.value } : x,
                            ),
                          })
                        }
                        className={`${inputCls} resize-y`}
                      />
                    </div>
                    </Item>
                  ))}
                </Stagger>
              </section>
            </Rise>
          )}
        </div>

        {plan && (
          <Rise y={10} className="border-t border-[var(--divider)] px-4 py-3 pb-safe">
            <button
              type="button"
              aria-label="进入分步生成对话框"
              onClick={() => setProduceOpen(true)}
              className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] text-sm font-semibold text-[var(--on-accent)]"
            >
              <Clapperboard size={16} />
              进入一条龙生成：人物四视图套图 → 场景图 → 逐镜视频 → 拼接成一集成片
            </button>
          </Rise>
        )}
    </Sheet>
    )}
    {produceOpen && plan && (
      <ErrorBoundary label="短剧生产对话框">
        <DramaProduce
          key={produceEpoch}
          plan={plan}
          aspect={aspect}
          boardId={props.boardId}
          providers={props.providers}
          onOpenProviders={props.onOpenProviders}
          initialSession={produceInitial}
          onSessionChange={(session) => {
            produceRef.current = session;
            // Crash-before-save insurance: a finished item or a
            // step advance lands on the server immediately, not
            // after the debounce — a crash in between must not
            // lose the step that just completed.
            const sig = `${session.step}|${session.items.filter((i) => i.status === "done" || i.status === "skipped" || i.status === "failed").length}|${session.finals.filter((f) => f.status === "done").length}`;
            if (sig !== produceSigRef.current) {
              produceSigRef.current = sig;
              if (hydratedRef.current) flushPersistNow();
              else schedulePersist();
            } else {
              schedulePersist();
            }
          }}
          onBack={() => {
            produceReturnRef.current = false;
            setProduceOpen(false);
          }}
          onOpenLibrary={openLibrary}
          onNewDrama={() => {
            // Flush happens inside startNewDrama; the old drama
            // stays in the library, dialog unmounts to the genre
            // picker so the user picks the new 题材 first.
            produceReturnRef.current = true;
            if (hydratedRef.current) flushPersistNow();
            setProduceOpen(false);
            setLibraryOpen(true);
            void refreshHistory();
          }}
          onClose={() => {
            if (hydratedRef.current) flushPersistNow();
            props.onClose();
          }}
        />
      </ErrorBoundary>
    )}
    </>
  );
}
