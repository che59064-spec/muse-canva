// Home screen modeled on the Pavo layout the user pointed at: dark
// backdrop with a colored aurora glow, narrow icon rail, big
// 「今天，你想创造什么？」 hero, 自由创作 / 3D 预演台 tabs over one
// large prompt box (attach, planner-model selector, aspect, duration,
// send), three entry cards （剧情短剧 / 无限画布 / 站位图白模预演）,
// then a works wall — here it is the user's own boards / warehouse /
// library instead of a community feed. Identity stays this canvas's
// own （无限画布）; only the layout language is borrowed.

import { useRef, useState } from "react";
import {
Boxes,
Clapperboard,
Clock,
FolderOpen,
Globe,
Home as HomeIcon,
KeyRound,
LayoutGrid,
LibraryBig,
Plus,
Send,
Sparkles,
TriangleAlert,
Warehouse,
X,
Wand2,
} from "lucide-react";
import type { ApiResponse } from "./api";
import type { api } from "./api";
import type { ProviderEntry } from "./ProvidersPanel";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { CanvasImage, CanvasVideoThumb } from "./NodeView";
import { ProviderLogo, logoForProvider } from "./providerLogos";
import homeDrama from "./assets/home-drama.jpg";
import homeCanvas from "./assets/home-canvas.jpg";
import homeStage from "./assets/home-stage.jpg";
import { Item, PillTab, Rise, Stagger, motion, springHover } from "./motion-ui";
import { GradientASCII } from "./GradientASCII";
import { formatCrashRecord, type CrashRecord } from "./crash-log";
import { DownloadCenterButton } from "./download-manager";

const FIELDS = actionFields<typeof Actions>();

type BoardInfo = ApiResponse<typeof api, "listBoards">["boards"][number];
type WarehouseItem = ApiResponse<typeof api, "listWarehouse">["items"][number];
type LibraryAsset = ApiResponse<typeof api, "listAssets">["assets"][number];
type StageProject =
  ApiResponse<typeof api, "listStageProjects">["projects"][number];

export interface HomeSubmit {
  description: string;
  aspect: string;
  duration: number;
  providerId: number | null;
}

interface Props {
  boards: BoardInfo[];
  currentBoardId: number | null;
  warehouse: WarehouseItem[];
  assets: LibraryAsset[];
  /** 3D 预演台 animations saved in the 素材库 (their default home). */
  stageProjects: StageProject[];
  wallTab: "boards" | "warehouse" | "assets";
  onWallTabChange: (tab: "boards" | "warehouse" | "assets") => void;
  onOpenStageProject: (project: StageProject) => void;
  providers: ProviderEntry[];
  onEnterCanvas: () => void;
  onOpenBoard: (id: number) => void;
  onStageSubmit: (submit: HomeSubmit) => void;
  /** Enter the 3D 预演台 directly (no prompt needed): reopens the
   * most recent library previs inside the stage, or a fresh stage.
   * Never goes through the canvas. */
  onOpenStage: () => void;
  onFreeSubmit: (submit: HomeSubmit) => void;
  onDramaSubmit: (description: string) => void;
  /** Latest saved 短剧 session, for one-tap crash recovery. */
  dramaResume?: { title: string; summary: string; recovered?: boolean } | null;
  /** Previous session ended without a clean close (killed/crashed):
   * show what it was doing so the crash is diagnosable, not a mystery. */
  previousCrash?: CrashRecord | null;
  onDismissCrash?: () => void;
  onResumeDrama?: () => void;
  /** Open the 短剧库： switch / continue / delete among saved dramas. */
  onOpenDramaLibrary?: () => void;
  /** Start a new 题材 from the genre picker; old dramas stay in the library. */
  onNewDramaGenre?: () => void;
  onOpenProviders: () => void;
  /** 云端 Flow 入口（指令操作 + 成品同步素材库）/ 生成台 / 浏览器. */
  onOpenBrowser: () => void;
  onOpenLibrary: () => void;
  onOpenWarehouse: () => void;
  onPlaceWarehouse: (item: WarehouseItem) => void;
  onPlaceAsset: (asset: LibraryAsset) => void;
  onAttach: (files: File[]) => void;
}

const SKILLS: { name: string; tab: "free" | "stage"; prompt: string }[] = [
  {
    name: "御剑飞行预演",
    tab: "stage",
    prompt: "御剑飞行绕过石峰，镜头身后低位跟拍，拉高绕到正面，最后面部近景",
  },
  {
    name: "双人对峙预演",
    tab: "stage",
    prompt: "长廊里两人相向走近停下对峙，镜头过肩缓推",
  },
  {
    name: "产品广告片",
    tab: "free",
    prompt: "一支产品广告短片：产品特写开场，镜头环绕展示质感，最后定格品牌画面",
  },
  {
    name: "角色三视图",
    tab: "free",
    prompt: "生成角色三视图展板：正面、侧面、背面，同一角色同一服装，纯色背景",
  },
  {
    name: "电商场景图",
    tab: "free",
    prompt: "电商产品场景图：产品放在真实生活场景中，自然光，一图只讲一个卖点",
  },
  {
    name: "情绪短片",
    tab: "free",
    prompt: "胶片感情绪短片：暗调逆光，人物缓慢走过街道，镜头跟拍，氛围安静",
  },
];

const FEATURES: { name: string; status: "已有" | "基础版" | "规划中"; note: string }[] = [
  { name: "Agent 自由创作", status: "已有", note: "首页一句话摆关键帧→视频链；画布 Agent 对话拆节点链（文本/生图/生视频+连线）" },
  { name: "3D 预演台", status: "已有", note: "输入提示词直接进预演台，模型现场拆分镜搭白模；做好默认存素材库，要用再导入画布" },
  { name: "剧情短剧", status: "已有", note: "梗概或上传 txt/docx 剧本→大纲→分镜→对话框一条龙自动生成：人物四视图套图（近脸+无头三视图一次出齐）→场景图→逐镜视频（相邻片段接尾帧）→直接拼接成一集成片（无黑幕）；编排走「短剧连贯编排」Skill：同场景合并成20-30秒多镜头长段（段内切镜、声音同步）、台词足量、停顿有因、剧情一点点推进段段相接，单项随时可跳过/重生成" },
  { name: "无限画布", status: "已有", note: "文本/图片/视频/音频/生成/预演节点、连线、多分支，文本节点连作提示词参考" },
  { name: "主体资产库", status: "已有", note: "素材库：人物/动作/衣服/角色跨画布引用" },
  { name: "图片生成与编辑", status: "已有", note: "文生图、参考图生图，多平台模型切换；风格库一键追加风格锚点" },
  { name: "视频生成", status: "已有", note: "文生/图生视频，内部生成 + 外接 API 多模型，关键帧连线作首帧参考" },
  { name: "视频节点工具", status: "基础版", note: "选中视频可抽帧、逐帧拉片（6 帧）、截取片段、音视频分离；深度转白模需深度模型，规划中" },
  { name: "多轨剪辑", status: "基础版", note: "多选视频顺序合成导出 MP4 已可（实时录制，服务端转码兜底）；真多轨（叠加/字幕轨/转场）规划中" },
  { name: "Skill 广场", status: "已有", note: "25 个分类 Skill 可搜索/收藏（含短剧连贯编排，短剧 Agent 自动调用），支持新建自己的 Skill，风格库 10 种" },
  { name: "云端 Flow / 生成台 / 浏览器", status: "基础版", note: "云端 Flow 页签顶部是云端浏览器桥接：点连接后 Flow 创作页画面准实时回传到面板（约 20 秒一帧截图+状态），面板里发指令在云端浏览器执行（登录时用户接管用积分），成品直接保存素材库并可放到画布；复制指令发聊天是备选入口；自己操作备选：分屏窗口打开 Flow、项目链接直达、PWA/官方 App；成品同步素材库：粘贴/拖拽/选文件/成品链接导入/桥接书签复制链接；生成台页签面板内直接生成（Muse 内置或外接平台，参考图/画幅/数量，结果放画布或存素材库，不扣 Flow 积分）；浏览器页签只做普通网页搜索阅读，不再主推用它打开 Flow（抓取式跑不了 Flow，iframe 内嵌被 Google 禁、代理串流触凭据红线，证据清单在面板页底）" },
  { name: "我的作品", status: "已有", note: "画布项目 / 生成仓库 / 素材墙（替代社区流；社区 Remix 无后端，规划中）" },
];

export function Home(props: Props) {
  const [tab, setTab] = useState<"free" | "stage">("stage");
  const [description, setDescription] = useState("");
  const [aspect, setAspect] = useState("16:9");
  const [duration, setDuration] = useState(5);
  const [providerId, setProviderId] = useState<number | null>(null);
  // 流畅优先：static ASCII background (one frame, no WebGL loop).
  // Per-device display preference, persisted like the theme.
  // Key bumped to -v2: the old key could hold a stale "1" from
  // perf testing that kept the home background frozen with no
  // obvious cause; dynamic is the default again and static is
  // only ever a fresh manual choice.
  const [staticBg, setStaticBg] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("home-static-bg-v2") === "1";
    } catch {
      return false;
    }
  });
  const toggleStaticBg = () => {
    setStaticBg((v) => {
      try {
        window.localStorage.setItem("home-static-bg-v2", v ? "0" : "1");
      } catch {
        /* preference just won't persist */
      }
      return !v;
    });
  };
  const wallTab = props.wallTab;
  const setWallTab = props.onWallTabChange;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const textProviders = props.providers.filter(
    (p) => p.config && p.supportsText,
  );

  const submit = () => {
    const text = description.trim();
    if (!text) return;
    const payload: HomeSubmit = {
      description: text,
      aspect,
      duration,
      providerId,
    };
    if (tab === "stage") props.onStageSubmit(payload);
    else props.onFreeSubmit(payload);
  };

  const railBtn =
    "flex h-10 w-10 items-center justify-center rounded-xl text-white/60 hover:bg-white/10 hover:text-white";

  return (
    <div className="fixed inset-0 z-30 overflow-x-hidden overflow-y-auto bg-[#040713] text-white">
      {/* GradientASCII background: blue ASCII horizon field behind
          the hero, fading into the page base so cards/wall stay
          readable. Pointer-events-none; never blocks interaction. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[660px] overflow-hidden"
      >
        <GradientASCII className="h-full w-full opacity-75" staticFrame={staticBg} />
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_62%_46%_at_50%_38%,rgba(4,7,19,0.55),transparent_70%)]" />
        <div className="absolute inset-0 bg-gradient-to-b from-transparent via-transparent to-[#040713]" />
      </div>
      {/* left icon rail */}
      <motion.nav
        aria-label="首页导航"
        initial={{ opacity: 0, x: -18, y: "-50%" }}
        animate={{ opacity: 1, x: 0, y: "-50%" }}
        transition={{ type: "spring", stiffness: 260, damping: 30, delay: 0.15 }}
        className="fixed left-2 top-1/2 z-10 hidden flex-col items-center gap-1.5 rounded-full border border-white/10 bg-black/40 px-1.5 py-3 sm:flex"
      >
        <span className="mb-1 flex h-9 w-9 items-center justify-center rounded-full bg-[var(--accent)] font-black text-[var(--on-accent)]">
          画
        </span>
        <button type="button" aria-label="首页" className={`${railBtn} bg-white/10 text-white`}>
          <HomeIcon size={18} />
        </button>
        <button type="button" aria-label="进入无限画布" onClick={props.onEnterCanvas} className={railBtn}>
          <LayoutGrid size={18} />
        </button>
        <button
          type="button"
          aria-label="打开 3D 预演台"
          onClick={props.onOpenStage}
          className={railBtn}
        >
          <Boxes size={18} />
        </button>
        <button type="button" aria-label="素材库" onClick={props.onOpenLibrary} className={railBtn}>
          <LibraryBig size={18} />
        </button>
        <button type="button" aria-label="仓库" onClick={props.onOpenWarehouse} className={railBtn}>
          <Warehouse size={18} />
        </button>
        <button type="button" aria-label="模型 API" onClick={props.onOpenProviders} className={railBtn}>
          <KeyRound size={18} />
        </button>
        <button type="button" aria-label="云端 Flow" onClick={props.onOpenBrowser} className={railBtn}>
          <Globe size={18} />
        </button>
      </motion.nav>

      <div className="relative mx-auto w-full max-w-6xl px-4 pb-16 sm:pl-20">
        {/* top-right actions */}
        <Rise
          className="flex flex-wrap items-center justify-end gap-2 py-4"
          style={{ paddingTop: "max(16px, env(safe-area-inset-top))" }}
        >
          <button
            type="button"
            onClick={toggleStaticBg}
            aria-pressed={staticBg}
            aria-label={staticBg ? "背景动画已静止，点按恢复动态背景" : "背景动画运行中，点按静止背景更流畅"}
            className="flex h-9 shrink-0 items-center whitespace-nowrap rounded-full bg-[#040713]/50 px-3 text-xs text-white/60 ring-1 ring-white/10 hover:text-white"
          >
            {staticBg ? "背景·静帧" : "背景·动态"}
          </button>
<DownloadCenterButton variant="home" />
          <button
            type="button"
            aria-label="模型 API"
            onClick={props.onOpenProviders}
            className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[#040713]/50 px-3.5 text-sm font-medium ring-1 ring-white/10 hover:bg-[#040713]/70"
          >
            <KeyRound size={15} /> 模型 API
          </button>
          <button
            type="button"
            aria-label="云端 Flow"
            onClick={props.onOpenBrowser}
            className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[#040713]/50 px-3.5 text-sm font-medium ring-1 ring-white/10 hover:bg-[#040713]/70"
          >
            <Globe size={15} /> 云端 Flow
          </button>
          <button
            type="button"
            aria-label="进入画布"
            onClick={props.onEnterCanvas}
            className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
          >
            进入画布
          </button>
        </Rise>


        {/* Previous session died without a clean close: say what it
            was doing (crash-log heartbeat) instead of silently
            reloading like nothing happened. */}
        {props.previousCrash && (
          <Rise delay={0.04} className="mx-auto mt-4 max-w-3xl">
            <div className="flex items-start gap-3 rounded-2xl bg-[#3a1414]/85 px-4 py-3 ring-1 ring-[#ff5c5c]/40">
              <TriangleAlert size={18} className="mt-0.5 shrink-0 text-[#ff8a8a]" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-[#ffd7d7]">
                  上次打开被系统中断了（闪退/被回收），进度都还在
                </p>
                <p className="mt-0.5 break-words text-xs leading-relaxed text-white/70">
                  {formatCrashRecord(props.previousCrash)}
                </p>
              </div>
              <button
                type="button"
                aria-label="关闭闪退提示"
                onClick={props.onDismissCrash}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/60 hover:bg-white/10 hover:text-white"
              >
                <X size={15} />
              </button>
            </div>
          </Rise>
        )}

        <Rise delay={0.06} y={18}>
          <h1 className="mt-6 text-center text-3xl font-semibold tracking-tight sm:mt-10 sm:text-4xl">
            今天，你想创造什么？
          </h1>
        </Rise>

        {/* tabs */}
        <Rise delay={0.12} className="mt-6 flex justify-center">
          <div className="flex rounded-full bg-[#040713]/55 p-1 ring-1 ring-white/10" role="tablist" aria-label="创作模式">
            {(
              [
                ["free", "自由创作"],
                ["stage", "3D 预演台"],
              ] as const
            ).map(([key, label]) => (
              <PillTab
                key={key}
                role="tab"
                ariaSelected={tab === key}
                active={tab === key}
                pillId="home-mode-tab"
                pillClassName="bg-white/15"
                onClick={() => {
                  // The stage tab is also the stage entrance: clicking
                  // it while already on it enters the 预演台 instead
                  // of re-selecting the same tab (which looked like
                  // the entry was dead — home defaults to this tab).
                  if (key === "stage" && tab === "stage") props.onOpenStage();
                  else setTab(key);
                }}
                className={`h-9 rounded-full px-5 text-sm font-medium transition-colors ${
                  tab === key ? "text-white" : "text-white/55 hover:text-white"
                }`}
              >
                {label}
              </PillTab>
            ))}
          </div>
        </Rise>

        {/* prompt box */}
        <Rise
          delay={0.18}
          className="mx-auto mt-5 max-w-3xl rounded-3xl border border-white/10 bg-[#0a1024]/95 p-4 shadow-2xl transition-[border-color,box-shadow] duration-300 focus-within:border-white/25 focus-within:shadow-[0_24px_60px_rgba(0,0,0,0.55)]"
        >
          <textarea
            aria-label={tab === "stage" ? "预演镜头描述" : "创作描述"}
            value={description}
            rows={3}
            {...FIELDS.planStageScene.description}
            onChange={(e) => setDescription(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
            }}
            placeholder={
              tab === "stage"
                ? "描述场景、人物动作和镜头怎么动，点「进入预演台」在预演台里生成 3D 动画，做好存素材库"
                : "一句话描述想创作的内容，AI 帮你拆成关键帧和视频节点摆到画布"
            }
            className="w-full resize-none bg-transparent text-[15px] leading-relaxed text-white outline-none placeholder:text-white/35"
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="添加参考图片"
              onClick={() => fileRef.current?.click()}
              className="flex h-9 w-9 items-center justify-center rounded-full border border-white/15 text-white/80 hover:bg-white/10"
            >
              <Plus size={17} />
            </button>
            {providerId != null && (
              <ProviderLogo
                src={logoForProvider(
                  textProviders.find((p) => p.config?.id === providerId),
                )}
                size={26}
                className="rounded-full"
              />
            )}
            <select
              aria-label="规划模型"
              value={providerId ?? ""}
              onChange={(e) =>
                setProviderId(e.target.value ? Number(e.target.value) : null)
              }
              className="h-9 max-w-[220px] rounded-full border border-white/15 bg-transparent px-3 text-sm text-white/85 outline-none [&>option]:text-black"
            >
              <option value="">✦ Muse 内置规划</option>
              {textProviders.map((p) => (
                <option key={p.presetId} value={p.config?.id}>
                  ✦ {p.config?.name}
                  {p.config?.textModel ? ` ${p.config.textModel}` : ""}
                </option>
              ))}
            </select>
            <select
              aria-label="画幅"
              value={aspect}
              onChange={(e) => setAspect(e.target.value)}
              className="h-9 rounded-full border border-white/15 bg-transparent px-3 text-sm text-white/85 outline-none [&>option]:text-black"
            >
              {["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].map((a) => (
                <option key={a} value={a}>
                  ▭ {a}
                </option>
              ))}
            </select>
            <select
              aria-label="时长"
              value={duration}
              onChange={(e) => setDuration(Number(e.target.value))}
              className="h-9 rounded-full border border-white/15 bg-transparent px-3 text-sm text-white/85 outline-none [&>option]:text-black"
            >
              <option value={5}>◷ 5 秒</option>
              <option value={10}>◷ 10 秒</option>
              <option value={15}>◷ 15 秒</option>
              <option value={20}>◷ 20 秒</option>
              <option value={30}>◷ 30 秒</option>
            </select>
            {tab === "stage" && (
              <button
                type="button"
                aria-label="直接打开预演台"
                onClick={props.onOpenStage}
                className="ml-auto flex h-9 items-center gap-1.5 rounded-full border border-white/20 px-4 text-sm font-medium text-white/90 hover:bg-white/10"
              >
                <Boxes size={14} /> 打开预演台
              </button>
            )}
            <button
              type="button"
              aria-label={tab === "stage" ? "进入预演台开始规划" : "发送"}
              disabled={!description.trim()}
              onClick={submit}
              className={`${tab === "stage" ? "" : "ml-auto "}flex h-9 items-center gap-1.5 rounded-full bg-[#1e3fd8] px-5 transition-colors hover:bg-[#2b4fe0] text-sm font-semibold text-white disabled:opacity-40`}
            >
              <Send size={14} /> {tab === "stage" ? "进入预演台" : "发送"}
            </button>
          </div>
        </Rise>

        {/* crash-recovery resume: back into the exact 短剧 dialog */}
        {props.dramaResume && props.onResumeDrama && (
          <Rise delay={0.2} className="mx-auto mt-4 max-w-3xl">
            <button
              type="button"
              aria-label={`${props.dramaResume.recovered ? "找回做一半的短剧" : "继续上次短剧"}《${props.dramaResume.title}》`}
              onClick={props.onResumeDrama}
              className="motion-btn flex w-full items-center gap-3 rounded-2xl bg-[#38bdf8]/15 px-4 py-3 text-left ring-2 ring-[#38bdf8]/60 transition hover:bg-[#38bdf8]/25"
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)]">
                <Clapperboard size={18} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold">
                  {props.dramaResume.recovered ? "找回做一半的短剧" : "继续上次短剧"}《{props.dramaResume.title}》
                </span>
                <span className="block truncate text-xs text-white/65">
                  {props.dramaResume.summary} · 点这里回到原来的生产对话框，已生成的全部接回，没做完的接着生成，不重跑
                </span>
              </span>
              <span className="shrink-0 rounded-full bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--on-accent)]">
                继续
              </span>
            </button>
          </Rise>
        )}

        {/* 短剧库 + 新建题材： switching genre never requires
            finishing or deleting the drama in progress */}
        {(props.onOpenDramaLibrary || props.onNewDramaGenre) && (
          <Rise delay={0.22} className="mx-auto mt-2.5 flex max-w-3xl gap-2">
            {props.onOpenDramaLibrary && (
              <button
                type="button"
                aria-label="打开短剧库"
                onClick={props.onOpenDramaLibrary}
                className="motion-btn flex h-11 flex-1 items-center justify-center gap-1.5 rounded-2xl bg-white/8 text-sm font-semibold text-white ring-1 ring-white/20 transition hover:bg-white/15"
              >
                <LibraryBig size={16} /> 短剧库
              </button>
            )}
            {props.onNewDramaGenre && (
              <button
                type="button"
                aria-label="新建题材短剧"
                onClick={props.onNewDramaGenre}
                className="motion-btn flex h-11 flex-1 items-center justify-center gap-1.5 rounded-2xl bg-[var(--accent)] text-sm font-semibold text-[var(--on-accent)] transition hover:brightness-110"
              >
                <Plus size={16} /> 新建题材
              </button>
            )}
          </Rise>
        )}

        {/* skill templates */}
        <Stagger
          delay={0.24}
          step={0.04}
          className="mx-auto mt-4 flex max-w-3xl flex-wrap justify-center gap-1.5"
        >
          {SKILLS.map((skill) => (
            <Item key={skill.name}>
            <button
              key={skill.name}
              type="button"
              aria-label={`模板：${skill.name}`}
              onClick={() => {
                setTab(skill.tab);
                setDescription(skill.prompt);
              }}
              className="flex h-8 items-center gap-1 rounded-full border border-white/12 bg-[#040713]/45 px-3 text-xs text-white/75 hover:border-[var(--accent)] hover:text-white"
            >
              <Wand2 size={12} /> {skill.name}
            </button>
            </Item>
          ))}
        </Stagger>

        {/* entry cards */}
        <Stagger delay={0.3} step={0.07} className="mt-10 grid gap-4 sm:grid-cols-3">
          {[
            {
              img: homeDrama,
              title: "剧情短剧",
              sub: "梗概/剧本 → 大纲 → 分镜 → 对话框一条龙生成成片",
              label: "剧情短剧：打开短剧工作台，梗概或剧本拆大纲、角色、场景、分镜",
              onClick: () => {
                if (description.trim()) props.onDramaSubmit(description.trim());
                else {
                  setTab("free");
                  props.onDramaSubmit("");
                }
              },
            },
            {
              img: homeCanvas,
              title: "无限画布",
              sub: "画布无垠，创作无限",
              label: "进入无限画布",
              onClick: props.onEnterCanvas,
            },
            {
              img: homeStage,
              title: "站位图白模预演",
              sub: "大模型规划走位与运镜",
              label: "站位图白模预演：打开 3D 预演台",
              onClick: () => {
                // Enter the stage for real: with a description typed,
                // plan from it; otherwise open the stage as-is.
                if (description.trim()) {
                  props.onStageSubmit({
                    description: description.trim(),
                    aspect,
                    duration,
                    providerId,
                  });
                } else {
                  props.onOpenStage();
                }
              },
            },
          ].map((card) => (
            <motion.button
              key={card.title}
              type="button"
              aria-label={card.label}
              onClick={card.onClick}
              variants={{
                hidden: { opacity: 0, y: 22, scale: 0.985 },
                show: {
                  opacity: 1,
                  y: 0,
                  scale: 1,
                  transition: { type: "spring", stiffness: 240, damping: 28 },
                },
              }}
              whileHover={{ y: -5, transition: springHover }}
              whileTap={{ scale: 0.985 }}
              className="motion-btn group relative block overflow-hidden rounded-3xl text-left shadow-[0_18px_44px_rgba(0,0,0,0.45)] ring-1 ring-white/10 hover:ring-white/25"
            >
              <img
                src={card.img}
                alt={card.title}
                decoding="async"
                className="aspect-[16/10] w-full object-cover transition duration-700 ease-out group-hover:scale-[1.05]"
              />
              <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/35 to-transparent p-4 pt-10">
                <span className="block text-lg font-semibold">{card.title}</span>
                <span className="block text-xs text-white/65">{card.sub}</span>
              </span>
            </motion.button>
          ))}
        </Stagger>

        {/* works wall */}
        <Rise delay={0.38} className="mt-12 flex flex-wrap items-center gap-2">
          <span className="text-lg font-semibold text-[#7dd3fc]">
            我的作品
          </span>
          {(
            [
              ["warehouse", "生成仓库"],
              ["boards", "画布项目"],
              ["assets", "素材库"],
            ] as const
          ).map(([key, label]) => (
            <PillTab
              key={key}
              role="tab"
              ariaSelected={wallTab === key}
              active={wallTab === key}
              pillId="home-wall-tab"
              pillClassName="bg-white/15"
              onClick={() => setWallTab(key)}
              className={`h-8 rounded-full px-3.5 text-sm transition-colors ${
                wallTab === key
                  ? "font-medium text-white"
                  : "text-white/55 hover:text-white"
              }`}
            >
              {label}
            </PillTab>
          ))}
          <span className="ml-auto hidden items-center gap-1 text-xs text-white/40 sm:flex">
            <Clock size={12} /> 预演动画点开进预演台，其余点开回画布
          </span>
        </Rise>

        {wallTab === "warehouse" &&
          (props.warehouse.length ? (
            <Stagger
              key="wall-warehouse"
              step={0.035}
              className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"
            >
              {props.warehouse.slice(0, 12).map((item) => (
                <Item key={item.jobId} className="min-w-0">
                <button
                  key={item.jobId}
                  type="button"
                  aria-label={`把生成的${item.kind === "video" ? "视频" : "图片"}「${item.prompt}」放到画布`}
                  title={item.prompt}
                  onClick={() => props.onPlaceWarehouse(item)}
                  className="group relative block h-full w-full overflow-hidden rounded-2xl text-left ring-1 ring-white/10 transition hover:ring-white/30"
                >
                  {item.kind === "video" && item.thumbUrl ? (
                    <CanvasImage
                      src={item.thumbUrl}
                      alt={item.prompt}
                      variant="thumb"
                      loading="lazy"
                      className="relative block w-full"
                      imgClassName="aspect-[4/3] w-full object-cover transition duration-500 group-hover:scale-[1.04]"
                    />
                  ) : item.kind === "video" ? (
                    <CanvasVideoThumb
                      src={item.url}
                      label={item.prompt}
                      className="pointer-events-none aspect-[4/3] w-full object-cover"
                    />
                  ) : (
                    <CanvasImage
                      src={item.thumbUrl ?? item.url}
                      alt={item.prompt}
                      variant="thumb"
                      loading="lazy"
                      className="relative block w-full"
                      imgClassName="aspect-[4/3] w-full object-cover transition duration-500 group-hover:scale-[1.04]"
                    />
                  )}
                  <span className="absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/85 to-transparent px-3 pb-2 pt-6 text-xs text-white/85">
                    {item.kind === "video" && (
                      <Clapperboard size={11} className="mr-1 inline" />
                    )}
                    {item.prompt}
                  </span>
                </button>
                </Item>
              ))}
            </Stagger>
          ) : (
            <p className="mt-4 text-sm text-white/45">
              还没有生成成品。用上方输入框创作，或进入画布生图/生视频，成品会自动收进这里。
            </p>
          ))}

        {wallTab === "boards" && (
          <Stagger
            key="wall-boards"
            step={0.035}
            className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"
          >
            {props.boards.map((board) => (
              <Item key={board.id} className="min-w-0">
              <button
                key={board.id}
                type="button"
                aria-label={`打开画布「${board.name}」`}
                onClick={() => props.onOpenBoard(board.id)}
                className="card-lift flex aspect-[4/3] w-full flex-col items-start justify-between rounded-2xl bg-white/6 p-4 text-left ring-1 ring-white/10 hover:bg-white/10"
              >
                <FolderOpen size={22} className="text-[var(--accent)]" />
                <span>
                  <span className="block truncate font-medium">{board.name}</span>
                  <span className="text-xs text-white/45">
                    {board.id === props.currentBoardId ? "当前画布" : "点开继续创作"}
                  </span>
                </span>
              </button>
              </Item>
            ))}
          </Stagger>
        )}

        {wallTab === "assets" &&
          (props.assets.length || props.stageProjects.length ? (
            <Stagger
              key="wall-assets"
              step={0.03}
              className="mt-4 grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6"
            >
              {props.stageProjects.slice(0, 12).map((project) => (
                <Item key={`stage-${project.id}`} className="min-w-0">
                <button
                  key={`stage-${project.id}`}
                  type="button"
                  aria-label={`在预演台打开预演动画「${project.name}」`}
                  title={project.prompt || project.name}
                  onClick={() => props.onOpenStageProject(project)}
                  className="group relative block h-full w-full overflow-hidden rounded-2xl bg-white/6 text-left ring-1 ring-white/10 transition hover:ring-white/30"
                >
                  {project.coverUrl ? (
                    <CanvasImage
                      src={project.coverUrl}
                      alt={project.name}
                      variant="thumb"
                      loading="lazy"
                      className="relative block w-full"
                      imgClassName="aspect-square w-full object-cover transition duration-500 group-hover:scale-[1.05]"
                    />
                  ) : (
                    <span className="flex aspect-square w-full items-center justify-center text-[var(--accent)]">
                      <Boxes size={30} />
                    </span>
                  )}
                  <span className="absolute left-1.5 top-1.5 rounded-md bg-black/65 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    预演动画
                  </span>
                  <span className="absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/85 to-transparent px-2 pb-1.5 pt-5 text-[11px] text-white/85">
                    {project.name}
                  </span>
                </button>
                </Item>
              ))}
              {props.assets.slice(0, 18).map((asset) => (
                <Item key={asset.id} className="min-w-0">
                <button
                  key={asset.id}
                  type="button"
                  aria-label={`把素材「${asset.name}」放到画布`}
                  title={asset.name}
                  onClick={() => props.onPlaceAsset(asset)}
                  className="group relative block h-full w-full overflow-hidden rounded-2xl ring-1 ring-white/10 transition hover:ring-white/30"
                >
                  <CanvasImage
                    src={asset.url}
                    alt={asset.name}
                    variant="thumb"
                    loading="lazy"
                    className="relative block w-full"
                    imgClassName="aspect-square w-full object-cover transition duration-500 group-hover:scale-[1.05]"
                  />
                  <span className="absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/85 to-transparent px-2 pb-1.5 pt-5 text-[11px] text-white/85">
                    {asset.name}
                  </span>
                </button>
                </Item>
              ))}
            </Stagger>
          ) : (
            <p className="mt-4 text-sm text-white/45">
              素材库还是空的。用上方「3D 预演台」做好的动画会默认存到这里；人物图进入画布后从左上角「素材库」添加。
            </p>
          ))}

        {/* feature map */}
        <Rise delay={0.1}>
          <h2 className="mt-14 flex items-center gap-2 text-lg font-semibold">
            <Sparkles size={17} className="text-[var(--accent)]" /> 功能地图
          </h2>
        </Rise>
        <Stagger step={0.04} className="mt-4 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map((f) => (
            <Item key={f.name} className="min-w-0">
            <div className="card-lift h-full rounded-2xl bg-white/5 p-3.5 ring-1 ring-white/8 hover:bg-white/8">
              <div className="flex items-center gap-2">
                <span className="font-medium">{f.name}</span>
                <span
                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                    f.status === "已有"
                      ? "bg-sky-500/20 text-sky-300"
                      : f.status === "基础版"
                        ? "bg-blue-500/25 text-[#a5d8ff]"
                        : "bg-white/10 text-white/50"
                  }`}
                >
                  {f.status}
                </span>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-white/50">
                {f.note}
              </p>
            </div>
            </Item>
          ))}
        </Stagger>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/*,video/mp4,video/webm,video/quicktime"
        multiple
        aria-label="选择要添加的参考图片或视频"
        className="hidden"
        onChange={(e) => {
          props.onAttach(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
    </div>
  );
}
