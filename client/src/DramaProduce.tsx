// 短剧 Agent 生产对话框：写完大纲/分镜后不再摆到画布，而是直接跳到
// 这个对话式分步生成界面，一条龙自动往下走（每步可见进度、单项
// 随时可跳过/重生成，停下后可改提示词再继续）：
//   1. 人物四视图套图：每人一次生成一整套——近脸特写 + 无头
//      三视图（正/侧/背无头全身）在同一张设定图里出齐；
//   2. 场景图：每个场景一张无人物空镜；
//   3. 逐镜视频：每镜以出场人物四视图套图和对应场景图作参考
//      锚定，一点点逐段生成；相邻片段同一场景连续时，上一段
//      尾帧作下一段首帧参考收尾帧对上，换镜头（换场景/无共同
//      出场人物）处不强行衔接；
//   4. 拼接成片：把一集的片段按顺序拼成一集完整视频，可播放、
//      可下载（存入 blob，关掉对话框重开还在），拼接可停止。
// Generation reuses the canvas pipeline (requestGeneration /
// getJobStatuses) with synthetic node ids, so Muse built-in and
// external providers, reference staging and the timeout watchdog all
// behave exactly as on the canvas; results also land in the 仓库.
// The session (plan hash + item states + job ids) persists in the
// drama workspace (localStorage mirror + server drama_sessions, see
// drama-store.ts) and in this dialog's own localStorage slot: closing
// or crashing mid-generation and reopening 短剧 restores this exact
// dialog and step, re-polls in-flight background jobs by id, and
// never re-runs finished items. Background jobs are not cleaned up
// when the page goes away.

import { useEffect, useMemo, useRef, useState } from "react";
import {
Check,
ChevronDown,
ChevronLeft,
Clapperboard,
Download,
LibraryBig,
Loader2,
Play,
Plus,
RefreshCw,
SkipForward,
Square,
X,
} from "lucide-react";
import { api } from "./api";
import {
  mediaStagedExt,
  streamUploadToHost,
  type MediaStagedExt,
} from "./stream-upload";
import { convertStoredVideoToMp4 } from "./mp4";
import { startDownload, type DownloadRecord } from "./download-manager";
import type { DramaPlan } from "./DramaStudio";
import type { ProviderEntry } from "./ProvidersPanel";
import { ProviderLogo, logoForProvider } from "./providerLogos";
import { Rise, Sheet } from "./motion-ui";
import { setCrashContext } from "./crash-log";
import {
retryDramaSave,
subscribeDramaSaveState,
type DramaSaveState,
} from "./drama-store";
import { dramaShotPromptRules } from "../../server/src/drama-skill";

type StepKey = "characters" | "scenes" | "videos" | "final";
type ItemStatus = "pending" | "generating" | "done" | "failed" | "skipped";

interface ProdItem {
  key: string;
  step: Exclude<StepKey, "final">;
  kind: "image" | "video";
  label: string;
  sub: string;
  prompt: string;
  aspect: string;
  durationSec: number | null;
  refKeys: string[];
  episode: number | null;
  /** Video items: previous segment in the same episode, and whether
   * this segment continues it (same scene, shared cast) so its
   * first frame must match the previous segment's tail frame.
   * A shot change （换场景/无共同出场人物） sets chainFromPrev false. */
  prevKey?: string | null;
  chainFromPrev?: boolean;
  status: ItemStatus;
  jobId: string | null;
  blobKey: string | null;
  url: string | null;
  /** Low-res preview stored as its own server blob (≤480px JPEG):
   * the dialog renders ONLY this; the full-res original loads on
   * tap (lightbox) and videos mount only on play. Rendering every
   * finished sheet/scene at full res plus a <video> per segment
   * is what OOM-crashed the phone WebView mid-production.
   * Optional: sessions saved before thumbs existed backfill them
   * one at a time after open. */
  thumbUrl?: string | null;
  thumbBlobKey?: string | null;
  error: string | null;
  progressNote: string | null;
  startedAt: number | null;
}

interface FinalEp {
  episode: number;
  title: string;
  status: "pending" | "concatenating" | "done" | "failed";
  url: string | null;
  blobKey: string | null;
  error: string | null;
  note: string | null;
  progress: string | null;
  /** Real container extension of the finished file. New finals are
   * always "mp4" (recorded as MP4 where possible, else transcoded
   * on the server); older sessions may still carry "webm", which
   * the download path converts to MP4 on demand. Optional:
   * sessions saved before this field derive it from the blob key. */
  ext?: string | null;
}

/** Extension carried by a blob key ("….webm" -> "webm"), else fallback. */
function extFromKey(
  key: string | null | undefined,
  fallback: string,
): string {
  const m = key?.match(/\.([a-z0-9]{2,5})$/i);
  return m?.[1] ? m[1].toLowerCase() : fallback;
}


interface Session {
  v: 1;
  planHash: string;
  sessionId: string;
  aspect: string;
  step: StepKey;
  items: ProdItem[];
  finals: FinalEp[];
  providerId: number | null;
  /** User pressed 停止： the one-stop auto flow stays paused (also
   * across reopen) until they press 继续. Optional for old sessions. */
  autoPaused?: boolean;
  updatedAt: number;
}

export type DramaProduceSession = Session;

const STORE_KEY = "wu-xian-hua-bu-drama-produce-v1";
const STEP_ORDER: StepKey[] = ["characters", "scenes", "videos", "final"];
const STEP_LABEL: Record<StepKey, string> = {
  characters: "人物四视图",
  scenes: "场景图",
  videos: "逐镜视频",
  final: "拼接成片",
};

export function planHash(plan: DramaPlan, aspect: string): string {
  // Only production-relevant fields: editing the outline/logline
  // wording must not throw away already-generated 四视图/场景/视频.
  // "set2" = 四视图套图 one-shot flow; sessions from the old
  // face-then-body two-item flow do not restore into it.
  const raw = `set2|${aspect}|${JSON.stringify({
    title: plan.title,
    style: plan.style,
    episodes: plan.episodes.map((e) => [e.episode, e.title]),
    characters: plan.characters,
    scenes: plan.scenes,
    shots: plan.shots,
  })}`;
  let h = 5381;
  for (let i = 0; i < raw.length; i++) {
    h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}

function buildItems(plan: DramaPlan, aspect: string): ProdItem[] {
  const items: ProdItem[] = [];
  const base = {
    status: "pending" as ItemStatus,
    jobId: null,
    blobKey: null,
    url: null,
    error: null,
    progressNote: null,
    startedAt: null,
  };
  plan.characters.forEach((c, i) => {
    const anchor = (c.appearance || c.threeViewPrompt || c.role).trim();
    // One item, one generation, the whole set on one sheet: close
    // face + headless front/side/back. Not face first, then a
    // second generation referencing it.
    items.push({
      ...base,
      key: `char-${i}-set`,
      step: "characters",
      kind: "image",
      label: `${c.name} · 人物四视图套图`,
      sub: c.role
        ? `${c.role} · 近脸 + 无头三视图一套`
        : "近脸特写 + 无头三视图（正/侧/背）一套",
      prompt:
        `短剧人物四视图设定套图「${c.name}」，一整套在一张图里出齐：${anchor}。` +
        `画面左侧是一张头肩近脸特写，面部是主体、五官清晰、正面微侧看向镜头，` +
        `这张脸是该角色后续所有镜头的唯一长相标准；画面右侧并排同一角色的无头三视图——` +
        `正面、侧面、背面三个全身站姿，全部无头（脖子以上完全不出现，不画脸不画头发），` +
        `服装鞋履完整清晰。近脸与三视图必须是同一个人、同一套服装配饰、同一体型，` +
        `纯色背景，${plan.style}。不要多余人物，不要拼贴边框，不要文字。`,
      aspect: "16:9",
      durationSec: null,
      refKeys: [],
      episode: null,
    });
  });
  plan.scenes.forEach((s, i) => {
    items.push({
      ...base,
      key: `scene-${i}`,
      step: "scenes",
      kind: "image",
      label: `场景 · ${s.name}`,
      sub: s.description.slice(0, 60) || "无人物空镜",
      prompt:
        `短剧场景图「${s.name}」（无人物空镜）：${s.imagePrompt}。${s.description}。` +
        `${plan.style}，空间结构和光线交代清楚，后续镜头以这张图为场景标准。不要人物，不要文字。`,
      aspect,
      durationSec: null,
      refKeys: [],
      episode: null,
    });
  });
  const charIndex = new Map(plan.characters.map((c, i) => [c.name, i]));
  const sceneIndex = new Map(plan.scenes.map((s, i) => [s.name, i]));
  const shots = [...plan.shots].sort(
    (a, b) => a.episode - b.episode || a.shot - b.shot,
  );
  shots.forEach((s, i) => {
    // Reference order: character set sheets first (identity +
    // costume), then the scene — capped at the pipeline's 6. The
    // previous segment's tail frame, when chained, is prepended
    // at generation time.
    const sets: string[] = [];
    for (const name of s.characters) {
      const ci = charIndex.get(name);
      if (ci != null) sets.push(`char-${ci}-set`);
    }
    const si = sceneIndex.get(s.scene);
    const refKeys = [
      ...sets,
      ...(si != null ? [`scene-${si}`] : []),
    ].slice(0, 6);
    // Tail-frame chaining: a segment that continues the previous
    // one in the same episode and scene with shared cast starts
    // from the previous segment's tail frame. A shot change —
    // new episode, new scene, or no shared character (cutaway) —
    // is exempt and starts clean.
    const prev = i > 0 ? shots[i - 1] : undefined;
    const chainFromPrev = Boolean(
      prev &&
        prev.episode === s.episode &&
        prev.scene === s.scene &&
        ((s.characters.length === 0 && prev.characters.length === 0) ||
          s.characters.some((name) => prev.characters.includes(name))),
    );
    items.push({
      ...base,
      key: `shot-${i}`,
      step: "videos",
      kind: "video",
      label: `第${s.episode}集 · 镜${s.shot}「${s.title}」`,
      sub:
        `${s.scene} · ${s.characters.join("、") || "空镜"} · ${s.camera}` +
        (chainFromPrev ? " · 接上一段尾帧" : ""),
      prompt:
        `短剧第${s.episode}集镜${s.shot}「${s.title}」：${s.videoPrompt}。` +
        (s.action ? `动作：${s.action}。` : "") +
        `运镜：${s.camera}。` +
        (s.dialogue ? `台词（人物开口说）：${s.dialogue}。` : "") +
        `画面构图参考：${s.keyframePrompt}。` +
        `严格按参考图锚定：人物长相、服装和体型以人物四视图套图为准` +
        `（套图里近脸定长相、无头三视图定服装体型），场景以场景图为准，` +
        `跨镜保持一致。风格：${plan.style}。` +
        // 短剧连贯编排 Skill at segment scale: dialogue volume and
        // pause rhythm matched to the 10s segment, continuity with
        // the neighbouring segments, hard-cut stitching with no
        // black/fade at either end (drama-skill.ts).
        dramaShotPromptRules({
          durationSec: s.durationSec || 10,
          dialogue: s.dialogue,
          timing: s.timing,
          continuity: s.continuity,
          prevTitle:
            prev && prev.episode === s.episode ? prev.title : undefined,
          prevDialogue:
            prev && prev.episode === s.episode
              ? prev.dialogue.slice(0, 120)
              : undefined,
          nextTitle:
            shots[i + 1] && shots[i + 1]?.episode === s.episode
              ? shots[i + 1]?.title
              : undefined,
        }),
      aspect,
      // Segment length from the plan (Skill, Video 2): same-scene
      // shots merge into 20-30s multi-shot segments, 10s for scene
      // changes/complex action. Old 10s plans keep 10s.
      durationSec: s.durationSec || 10,
      refKeys,
      episode: s.episode,
      prevKey: prev ? `shot-${i - 1}` : null,
      chainFromPrev,
    });
  });
  return items;
}

function buildFinals(plan: DramaPlan): FinalEp[] {
  const eps = plan.episodes.length
    ? plan.episodes
    : [{ episode: 1, title: plan.title, summary: "" }];
  return eps.map((e) => ({
    episode: e.episode,
    title: e.title,
    status: "pending" as const,
    url: null,
    blobKey: null,
    error: null,
    note: null,
    progress: null,
    ext: null,
  }));
}

/** One production item's latest server generation job, as returned
 * by recoverDramaWork for rebuilding an orphaned session. */
export interface RecoveredDramaJob {
  key: string;
  jobId: string;
  status: "queued" | "generating" | "done" | "failed" | "cancelled";
  resultBlobKey: string | null;
  resultUrl: string | null;
  error: string | null;
  progressNote: string | null;
  createdAt: number;
}

/**
 * Rebuild a production session from the server alone — plan +
 * latest job per item — for work whose workspace save never landed
 * (made before persistence existed, crashed before the first save,
 * or local storage lost). Finished items come back done with their
 * results, in-flight jobs come back generating with their job ids
 * so the dialog re-polls them, and pending items are picked up by
 * the one-stop auto flow. An existing local session for the same
 * production (legacy slot / older workspace) contributes its
 * edited prompts, skips and finals; server job states overlay it,
 * since jobs kept running after the page went away.
 */
export function buildRecoveredProduceSession(
  plan: DramaPlan,
  aspect: string,
  sessionId: string,
  jobs: RecoveredDramaJob[],
  existing?: DramaProduceSession | null,
): DramaProduceSession {
  const hash = planHash(plan, aspect);
  const existingUsable =
    existing &&
    existing.sessionId === sessionId &&
    existing.items.some((i) => i.key.endsWith("-set"));
  const base = existingUsable ? existing.items : buildItems(plan, aspect);
  const byKey = new Map(jobs.map((j) => [j.key, j]));
  const items = base.map((item) => {
    const job = byKey.get(item.key);
    if (!job) return item;
    if (job.status === "done") {
      return {
        ...item,
        status:
          item.status === "skipped" ? ("skipped" as ItemStatus) : ("done" as ItemStatus),
        jobId: job.jobId,
        blobKey: job.resultBlobKey ?? item.blobKey,
        url: job.resultUrl ?? item.url,
        error: null,
        progressNote: null,
      };
    }
    if (job.status === "queued" || job.status === "generating") {
      if (item.status === "done" || item.status === "skipped") return item;
      return {
        ...item,
        status: "generating" as ItemStatus,
        jobId: job.jobId,
        error: null,
        progressNote: job.progressNote,
        startedAt: item.startedAt ?? job.createdAt,
      };
    }
    if (job.status === "failed") {
      if (item.status === "done" || item.status === "skipped") return item;
      return {
        ...item,
        status: "failed" as ItemStatus,
        jobId: job.jobId,
        error: job.error ?? "生成失败，点重新生成再试",
        progressNote: null,
      };
    }
    // cancelled
    if (item.status === "done" || item.status === "skipped") return item;
    return { ...item, status: "pending" as ItemStatus, error: null, progressNote: null };
  });
  const finals = (
    existingUsable && existing.finals.length
      ? existing.finals
      : buildFinals(plan)
  ).map((f) =>
    f.status === "concatenating" ||
    (f.status === "done" && f.url?.startsWith("blob:"))
      ? { ...f, status: "pending" as const, url: null, progress: null }
      : f,
  );
  const step: StepKey =
    STEP_ORDER.find(
      (s) =>
        s !== "final" &&
        !items
          .filter((i) => i.step === s)
          .every((i) => i.status === "done" || i.status === "skipped"),
    ) ?? "final";
  return {
    v: 1,
    planHash: hash,
    sessionId,
    aspect,
    step,
    items,
    finals,
    providerId: existing?.providerId ?? null,
    autoPaused: existing?.autoPaused ?? false,
    updatedAt: Date.now(),
  };
}

function loadSession(hash: string): Session | null {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Session;
    if (s.v !== 1 || s.planHash !== hash) return null;
    // An item left "generating" without a job id (dialog closed
    // while its request was still in flight) has nothing to poll:
    // back to pending so 继续生成 can pick it up.
    s.items = s.items.map((i) =>
      i.status === "generating" && !i.jobId
        ? { ...i, status: "pending" as ItemStatus, startedAt: null }
        : i,
    );
    // A final kept only as a blob: object URL does not survive reload.
    s.finals = s.finals.map((f) =>
      f.status === "concatenating" ||
      (f.status === "done" && f.url?.startsWith("blob:"))
        ? { ...f, status: "pending" as const, url: null, progress: null }
        : f,
    );
    return s;
  } catch {
    return null;
  }
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** Self-ticking elapsed-seconds label: only this span re-renders
 * each second, not the whole dialog with all its media cards. */
function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  return <>{Math.max(0, Math.floor((now - startedAt) / 1000))}</>;
}

/** Prompt editor with local state, committing on blur: patching
 * the session on every keystroke re-rendered every card and
 * re-persisted the whole workspace per character. */
function PromptEditor({
  label,
  value,
  disabled,
  onCommit,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onCommit: (v: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(value);
  }, [value, focused]);
  return (
    <textarea
      aria-label={`${label}提示词`}
      value={draft}
      rows={3}
      disabled={disabled}
      onFocus={() => setFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        setFocused(false);
        if (draft !== value) onCommit(draft);
      }}
      className="mt-1.5 w-full resize-y rounded-lg bg-[var(--input-bg)] px-2.5 py-2 text-xs leading-relaxed text-[var(--text)] outline-none ring-1 ring-[var(--input-border)]"
    />
  );
}

/** Internal-engine quota exhaustion （额度用完 / HTTP 429): the one
 * failure where continuing on the same engine is pointless and the
 * fix is switching to an external model API. */
const QUOTA_ERROR =
  /429|额度|quota|budget_exhausted|rate.?limit|limit for the last/i;

function isQuotaError(error: string | null | undefined): boolean {
  return !!error && QUOTA_ERROR.test(error);
}

const CHANNEL_RANK: Record<ProviderEntry["adaptation"]["video"], number> = {
  verified: 0,
  adapted: 1,
  partial: 2,
  unverified: 3,
  unsupported: 4,
};

/**
 * Best configured external provider to continue this production
 * with: has a saved key, a model id for every kind still remaining,
 * and that channel is verified/adapted (workflow-style partial
 * channels are excluded — they need extra setup, not a silent
 * switch). Verified channels rank first, so a real-key-proven
 * platform (Agnes) wins over merely adapted ones. Null when the
 * user has no usable external channel yet.
 */
function bestExternalProvider(
  providers: ProviderEntry[],
  items: ProdItem[],
): ProviderEntry | null {
  const remaining = items.filter(
    (i) => i.status !== "done" && i.status !== "skipped",
  );
  const needVideo = remaining.some((i) => i.kind === "video");
  const needImage = remaining.some((i) => i.kind === "image");
  const usable = (status: ProviderEntry["adaptation"]["video"]) =>
    status === "verified" || status === "adapted";
  const candidates = providers.filter((p) => {
    if (!p.config) return false;
    if (
      needVideo &&
      !(p.supportsVideo && p.config.videoModel.trim() && usable(p.adaptation.video))
    )
      return false;
    if (
      needImage &&
      !(p.supportsImage && p.config.imageModel.trim() && usable(p.adaptation.image))
    )
      return false;
    return needVideo || needImage;
  });
  candidates.sort((a, b) => {
    const rank = (p: ProviderEntry) =>
      Math.max(
        needVideo ? CHANNEL_RANK[p.adaptation.video] : 0,
        needImage ? CHANNEL_RANK[p.adaptation.image] : 0,
      );
    return rank(a) - rank(b);
  });
  return candidates[0] ?? null;
}

/** Failed items back to pending for an automatic retry, in place
 * in the item order so chained segments regenerate in sequence. */
function resetFailedItems(items: ProdItem[]): ProdItem[] {
  return items.map((i) =>
    i.status === "failed"
      ? {
          ...i,
          status: "pending" as ItemStatus,
          jobId: null,
          error: null,
          progressNote: null,
          startedAt: null,
        }
      : i,
  );
}

function earliestIncompleteStep(items: ProdItem[], fallback: StepKey): StepKey {
  return (
    STEP_ORDER.find(
      (s) =>
        s !== "final" &&
        items.some(
          (i) => i.step === s && i.status !== "done" && i.status !== "skipped",
        ),
    ) ?? fallback
  );
}

function engineSwitchNotice(name: string, items: ProdItem[]): string {
  const done = items.filter((i) => i.status === "done").length;
  const failed = items.filter((i) => i.status === "failed");
  const first = failed[0];
  return (
    `内部生成额度已用完，已改用外接 API「${name}」继续生成：` +
    `已完成的 ${done} 项不重跑，失败的 ${failed.length} 项自动重试` +
    (first ? `，从「${first.label}」接着` : "") +
    `一条龙生成到拼接成片。`
  );
}

interface Props {
  plan: DramaPlan;
  aspect: string;
  boardId: number | null;
  providers: ProviderEntry[];
  /** Open the 模型 API panel to fill an external platform key
   * (shown when quota is exhausted and no external channel is
   * configured yet). */
  onOpenProviders?: () => void;
  /** Session restored from the persisted drama workspace (crash /
   * reopen recovery). Wins over the legacy localStorage slot when it
   * belongs to this plan. */
  initialSession?: DramaProduceSession | null;
  /** Every session change, for workspace persistence. */
  onSessionChange?: (session: DramaProduceSession) => void;
  /** Back to the plan editor （大纲/分镜）. */
  onBack: () => void;
  /** Leave to the 短剧库 to switch / continue another drama. The
   * current drama is saved first; background jobs keep running. */
  onOpenLibrary?: () => void;
  /** Start a new 题材： leaves to the genre picker, this drama
   * stays saved in the library. */
  onNewDrama?: () => void;
  /** Close the whole drama studio. */
  onClose: () => void;
}

export function DramaProduce(props: Props) {
  const { plan, aspect } = props;
  const hash = useMemo(() => planHash(plan, aspect), [plan, aspect]);
  const [initial] = useState<Session | null>(() => {
    const restored = props.initialSession;
    if (restored && restored.v === 1 && restored.planHash === hash) {
      // Same repair as loadSession: in-flight without a job id has
      // nothing to poll; a blob:-only final does not survive reload.
      return {
        ...restored,
        items: restored.items.map((i) =>
          i.status === "generating" && !i.jobId
            ? { ...i, status: "pending" as ItemStatus, startedAt: null }
            : i,
        ),
        finals: restored.finals.map((f) =>
          f.status === "concatenating" ||
          (f.status === "done" && f.url?.startsWith("blob:"))
            ? { ...f, status: "pending" as const, url: null, progress: null }
            : f,
        ),
      };
    }
    return loadSession(hash);
  });
  const fresh = initial == null;
  // 改用外接模型 API 继续生成： a restored session whose items
  // failed on the internal engine's quota (429) switches to the
  // best configured external provider right here, synchronously,
  // before the auto flow can burn more internal quota on later
  // segments or break the tail-frame chain by skipping ahead.
  // Failed items reset to pending (automatic retry, in order);
  // finished items are reused, never re-run. When the provider
  // list has not loaded yet, the effect below makes the same
  // decision as soon as it arrives.
  const [autoSwitch] = useState<ProviderEntry | null>(() => {
    if (!initial || initial.providerId != null) return null;
    if (
      !initial.items.some(
        (i) => i.status === "failed" && isQuotaError(i.error),
      )
    )
      return null;
    return bestExternalProvider(props.providers, initial.items);
  });
  const [sessionId] = useState(
    () =>
      initial?.sessionId ??
      `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
  );
  const [step, setStep] = useState<StepKey>(() =>
    autoSwitch && initial
      ? earliestIncompleteStep(resetFailedItems(initial.items), initial.step)
      : (initial?.step ?? "characters"),
  );
  const [items, setItems] = useState<ProdItem[]>(() =>
    autoSwitch && initial
      ? resetFailedItems(initial.items)
      : (initial?.items ?? buildItems(plan, aspect)),
  );
  const [finals, setFinals] = useState<FinalEp[]>(
    () => initial?.finals ?? buildFinals(plan),
  );
  const [providerId, setProviderId] = useState<number | null>(
    autoSwitch?.config?.id ?? initial?.providerId ?? null,
  );
  const [engineNotice, setEngineNotice] = useState<string | null>(() =>
    autoSwitch?.config && initial
      ? engineSwitchNotice(autoSwitch.config.name, initial.items)
      : null,
  );
  // The quota auto-switch fires at most once per dialog open:
  // switching back to the internal engine afterwards is the
  // user's explicit choice and must not bounce.
  const autoSwitchDoneRef = useRef(autoSwitch != null);
  const [running, setRunning] = useState(false);
  const [saveState, setSaveState] = useState<DramaSaveState>("idle");
  useEffect(
    () => subscribeDramaSaveState((state) => setSaveState(state)),
    [],
  );
  const [concatenating, setConcatenating] = useState(false);
  // Download-time MP4 conversion in flight, keyed by item key /
  // `final-<episode>`: label shown on the button while the server
  // transcodes an older WebM (new finals/segments are already MP4
  // and download instantly).
  const [converting, setConverting] = useState<Record<string, string>>({});
  const [autoPaused, setAutoPaused] = useState(
    autoSwitch ? false : (initial?.autoPaused ?? false),
  );
  // Low-memory mode: starts on for small-RAM / few-core devices and
  // switches on automatically under JS-heap pressure. It collapses
  // finished steps to summary rows, slows polling, shrinks thumbs
  // and the concat canvas. The thumb-only / single-video rules
  // below apply on every device, low-memory or not.
  const [lowMem, setLowMem] = useState(() => {
    const nav = navigator as Navigator & { deviceMemory?: number };
    return (
      (nav.deviceMemory != null && nav.deviceMemory <= 4) ||
      (navigator.hardwareConcurrency || 8) <= 4
    );
  });
  const lowMemRef = useRef(lowMem);
  lowMemRef.current = lowMem;
  // Exactly one <video> may exist in the dialog: the segment/final
  // the user tapped play on. Everything else shows its cover thumb.
  const [playingKey, setPlayingKey] = useState<string | null>(null);
  // Full-res image lightbox (one original at a time, on tap only).
  const [viewing, setViewing] = useState<ProdItem | null>(null);
  // Finished steps collapse to a summary strip; expanding is opt-in.
  const [expandedSteps, setExpandedSteps] = useState<Set<StepKey>>(
    new Set(),
  );
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const finalsRef = useRef(finals);
  finalsRef.current = finals;
  const runningRef = useRef(false);
  const concatRef = useRef(false);
  const concatAbortRef = useRef<AbortController | null>(null);
  const cancelRef = useRef(false);
  // Skipped keys, mirrored synchronously: a skip clicked while the
  // queue is mid-flight must take effect before the next item starts
  // and must not be overwritten when the in-flight job settles —
  // React state alone lands a render too late for both.
  const skippedRef = useRef<Set<string>>(
    new Set(
      (initial?.items ?? [])
        .filter((i) => i.status === "skipped")
        .map((i) => i.key),
    ),
  );
  const currentJobRef = useRef<{ key: string; jobId: string } | null>(null);
  const startedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const boardIdRef = useRef(props.boardId);
  boardIdRef.current = props.boardId;
  const providerRef = useRef(providerId);
  providerRef.current = providerId;

  // Configured external platforms usable for generation. A
  // video-only (or image-only) platform still belongs here:
  // continuing a production whose remaining items are all videos
  // must not hide it. Picking one for the other kind surfaces the
  // server's clear 「不支持生图/生视频」 error, never a silent fail.
  const genProviders = props.providers.filter(
    (p) => p.config && (p.supportsImage || p.supportsVideo),
  );
  const providersLoaded = props.providers.length > 0;
  const failedItems = items.filter((i) => i.status === "failed");
  const quotaFailed = failedItems.filter((i) => isQuotaError(i.error));
  const externalCandidate =
    providerId == null ? bestExternalProvider(props.providers, items) : null;

  // Persist the session on every change so closing mid-generation
  // (or a reload) resumes instead of losing finished steps.
  useEffect(() => {
    try {
      const s: Session = {
        v: 1,
        planHash: hash,
        sessionId,
        aspect,
        step,
        items,
        finals,
        providerId,
        autoPaused,
        updatedAt: Date.now(),
      };
      window.localStorage.setItem(STORE_KEY, JSON.stringify(s));
      props.onSessionChange?.(s);
    } catch {
      // Session-only then; generation itself is unaffected.
    }
    // onSessionChange is a stable-enough callback from the studio;
    // re-running on its identity would loop persistence.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hash, sessionId, aspect, step, items, finals, providerId, autoPaused]);

  // No whole-dialog 1s ticker: it re-rendered every item card (and
  // every mounted video) each second. Elapsed labels tick inside
  // their own tiny component instead (see Elapsed below).

  // Memory-pressure degrade: if the JS heap is nearly full, drop
  // to low-memory mode and unmount any playing video before the
  // WebView kills the page outright.
  useEffect(() => {
    const check = () => {
      const mem = (
        performance as Performance & {
          memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
        }
      ).memory;
      if (
        mem &&
        mem.jsHeapSizeLimit > 0 &&
        mem.usedJSHeapSize / mem.jsHeapSizeLimit > 0.75
      ) {
        setLowMem(true);
        setPlayingKey(null);
      }
    };
    check();
    const t = window.setInterval(check, 15000);
    return () => window.clearInterval(t);
  }, []);

  // Crash forensics: keep the heartbeat record pointed at the exact
  // step/item in flight, so a killed WebView leaves a usable trace.
  useEffect(() => {
    const generating = items.find((i) => i.status === "generating");
    const done = items.filter(
      (i) => i.status === "done" || i.status === "skipped",
    ).length;
    setCrashContext(
      "drama",
      `短剧生产 ${step} · ${done}/${items.length} 项 · ${
        concatenating
          ? "拼接中"
          : generating
            ? `生成中 ${generating.label}`
            : running
              ? "生成队列运行中"
              : "待机"
      }`,
    );
  }, [step, items, running, concatenating]);

  // Revoke >20MB final-film object URLs on unmount (they pin the
  // whole recording in memory until revoked).
  useEffect(
    () => () => {
      for (const f of finalsRef.current) {
        if (f.url?.startsWith("blob:")) URL.revokeObjectURL(f.url);
      }
    },
    [],
  );

  // Thumbnail backfill, strictly one at a time, SERVER-made: the
  // original is streamed up in ≤450KB slices and ffmpeg on the
  // host extracts/scales the ≤480px preview. The phone never
  // decodes the original (that decode, stacked on generation, was
  // a crash peak). Paused while hidden, concatenating, or while
  // any generation runs — previews are not worth competing with
  // production. Until its thumb lands an item shows a matte
  // placeholder, never the full-res original. Failures retry next
  // open.
  const thumbBusyRef = useRef(false);
  const thumbFailedRef = useRef<Set<string>>(new Set());
  const [thumbTick, setThumbTick] = useState(0);
  useEffect(() => {
    if (thumbBusyRef.current || concatRef.current || runningRef.current)
      return;
    if (document.hidden) {
      const t = window.setTimeout(() => setThumbTick((n) => n + 1), 5000);
      return () => window.clearTimeout(t);
    }
    const item = items.find(
      (i) =>
        i.url &&
        !i.thumbUrl &&
        (i.status === "done" || i.status === "skipped") &&
        !thumbFailedRef.current.has(`${i.key}|${i.url}`),
    );
    if (!item?.url) return;
    thumbBusyRef.current = true;
    const url = item.url;
    void (async () => {
      try {
        const staged = await streamUploadToHost(
          url,
          item.blobKey,
          item.kind === "video" ? "mp4" : "jpg",
        );
        const saved = await api.makeMediaThumb({
          uploadId: staged.uploadId,
          ext: mediaStagedExt(staged.ext, item.kind === "video" ? "mp4" : "jpg"),
          jobId: item.jobId,
        });
        // Only adopt if the item still points at the same result
        // (a regeneration may have replaced it meanwhile).
        const cur = itemsRef.current.find((i) => i.key === item.key);
        if (cur?.url === url) {
          patchItem(item.key, {
            thumbUrl: saved.url,
            thumbBlobKey: saved.blobKey,
          });
        }
      } catch {
        thumbFailedRef.current.add(`${item.key}|${url}`);
      } finally {
        thumbBusyRef.current = false;
        window.setTimeout(() => setThumbTick((n) => n + 1), 350);
      }
    })();
    // patchItem is a plain setter wrapper; items/thumbTick drive it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, thumbTick, running, concatenating]);

  const patchItem = (key: string, patch: Partial<ProdItem>) =>
    setItems((prev) =>
      prev.map((i) => (i.key === key ? { ...i, ...patch } : i)),
    );
  const patchFinal = (episode: number, patch: Partial<FinalEp>) =>
    setFinals((prev) =>
      prev.map((f) => (f.episode === episode ? { ...f, ...patch } : f)),
    );

  const nodeIdFor = (key: string) => `drama-${sessionId}-${key}`.slice(0, 64);

  const cancelJob = async (key: string, jobId: string) => {
    const boardId = boardIdRef.current;
    if (boardId == null) return;
    try {
      await api.cancelGeneration({
        boardId,
        nodeId: nodeIdFor(key),
        jobId,
      });
    } catch {
      // The poll loop settles the item either way; a skipped item
      // stays skipped regardless of the job's final state.
    }
  };

  /** Skip one item at any moment — pending in the queue, currently
   * generating (its job is cancelled), already done (excluded from
   * references and the concat), or failed. */
  const skipItem = (key: string) => {
    skippedRef.current.add(key);
    patchItem(key, { status: "skipped", error: null, progressNote: null });
    const cur = currentJobRef.current;
    if (cur?.key === key) void cancelJob(key, cur.jobId);
  };

  const unskipItem = (key: string) => {
    skippedRef.current.delete(key);
    const item = itemsRef.current.find((i) => i.key === key);
    patchItem(key, {
      status: item?.url ? "done" : "pending",
      error: null,
    });
  };

  /** Poll one job to a terminal state, patching the item as it goes. */
  const pollJob = async (key: string, jobId: string) => {
    const deadline = Date.now() + 65 * 60 * 1000;
    for (;;) {
      // Poll cadence: 6s visible (10s low-memory), 25s while the
      // page is hidden — the job runs server-side either way, and
      // recovery re-polls by id after a crash. Chunked wait so
      // skipping the generating item settles within a beat.
      const interval = document.hidden
        ? 25000
        : lowMemRef.current
          ? 10000
          : 6000;
      for (let waited = 0; waited < interval; waited += 400) {
        if (skippedRef.current.has(key)) return;
        await sleep(400);
      }
      if (skippedRef.current.has(key)) return;
      let job;
      try {
        const res = await api.getJobStatuses({ jobIds: [jobId] });
        job = res.jobs[0];
      } catch {
        if (Date.now() > deadline) break;
        continue;
      }
      if (skippedRef.current.has(key)) return;
      if (!job) break;
      if (job.status === "done") {
        patchItem(key, {
          status: "done",
          url: job.resultUrl,
          blobKey: job.resultBlobKey,
          // New result: the old preview no longer matches; adopt
          // the server thumb when the job already has one.
          thumbUrl: job.thumbUrl,
          thumbBlobKey: job.thumbBlobKey,
          error: null,
          progressNote: null,
        });
        return;
      }
      if (job.status === "failed") {
        patchItem(key, {
          status: "failed",
          error: job.error ?? "生成失败，点重新生成再试",
          progressNote: null,
        });
        return;
      }
      if (job.status === "cancelled") {
        patchItem(key, { status: "pending", error: null, progressNote: null });
        return;
      }
      // Only patch on change: an identical progressNote still
      // re-rendered every card and re-persisted the whole session.
      if (
        job.progressNote &&
        itemsRef.current.find((i) => i.key === key)?.progressNote !==
          job.progressNote
      ) {
        patchItem(key, { progressNote: job.progressNote });
      }
      if (Date.now() > deadline) break;
    }
    if (skippedRef.current.has(key)) return;
    patchItem(key, {
      status: "failed",
      error: "等待超过 65 分钟，任务可能还在后台跑；关掉重开会接着查，结果也可在仓库里找",
      progressNote: null,
    });
  };

  const generateItem = async (key: string, force: boolean) => {
    const item = itemsRef.current.find((i) => i.key === key);
    if (!item) return;
    // Skipped while waiting in the queue: never starts, even on a
    // force run (retry / 继续生成）. Regenerating a skipped item
    // un-skips it first, in the button handler.
    if (skippedRef.current.has(key) || item.status === "skipped") return;
    if (!force && item.status === "done") return;
    const boardId = boardIdRef.current;
    if (boardId == null) {
      patchItem(key, {
        status: "failed",
        error: "画布还没加载好，稍等几秒再点继续生成",
      });
      return;
    }
    patchItem(key, {
      status: "generating",
      error: null,
      progressNote: null,
      startedAt: Date.now(),
      jobId: null,
    });
    try {
      // References must really be delivered: a missing/failed anchor
      // stops this item loudly instead of generating unanchored.
      // Delivery is byte-streaming only: each original is sliced
      // up to the host (≤450KB at a time, never decoded here) and
      // ffmpeg server-side downscales it / extracts the tail frame.
      // The old fetch-whole + decode + canvas-encode + hold-7-
      // base64 path was the per-item crash peak on phones.
      const stagedRefs: { uploadId: string; ext: MediaStagedExt }[] = [];
      let tailFrameUpload: { uploadId: string; ext: "webm" | "mp4" | "mov" } | null =
        null;
      let prompt = item.prompt;
      for (const refKey of item.refKeys) {
        if (skippedRef.current.has(key)) return;
        const ref = itemsRef.current.find((i) => i.key === refKey);
        if (!ref || ref.status === "skipped" || skippedRef.current.has(refKey))
          continue;
        if (ref.status !== "done" || !ref.url) {
          throw new Error(`参考「${ref.label}」还没生成好，先完成它再生成这一项`);
        }
        patchItem(key, { progressNote: `传参考「${ref.label}」到服务端…` });
        try {
          const stagedRef = await streamUploadToHost(
            ref.url,
            ref.blobKey,
            "jpg",
          );
          stagedRefs.push({
            uploadId: stagedRef.uploadId,
            ext: mediaStagedExt(stagedRef.ext, "jpg"),
          });
        } catch {
          throw new Error(`参考「${ref.label}」读取失败`);
        }
      }
      if (skippedRef.current.has(key)) return;
      // Tail-frame chaining （收尾帧对上）: a continuing segment
      // takes the previous segment's last frame as its first-frame
      // reference, ahead of the character/scene anchors. Shot
      // changes carry chainFromPrev=false and skip this entirely;
      // a skipped previous segment breaks the chain by user choice.
      // The segment video is streamed up and ffmpeg extracts the
      // tail frame server-side — no video decoder on the phone.
      if (
        item.kind === "video" &&
        item.chainFromPrev &&
        item.prevKey &&
        !skippedRef.current.has(item.prevKey)
      ) {
        const prev = itemsRef.current.find((i) => i.key === item.prevKey);
        if (!prev || prev.status !== "done" || !prev.url) {
          throw new Error(
            "上一段还没生成好，这一段要接它的尾帧，先完成上一段（或跳过上一段）再生成",
          );
        }
        patchItem(key, { progressNote: "传上一段到服务端取尾帧衔接首帧…" });
        try {
          const staged = await streamUploadToHost(
            prev.url,
            prev.blobKey,
            "mp4",
          );
          if (
            staged.ext !== "mp4" &&
            staged.ext !== "webm" &&
            staged.ext !== "mov"
          ) {
            throw new Error("上一段不是视频文件");
          }
          tailFrameUpload = { uploadId: staged.uploadId, ext: staged.ext };
        } catch {
          throw new Error(
            "上一段尾帧读取失败，没法衔接首帧；重试这一段，或跳过上一段",
          );
        }
        if (skippedRef.current.has(key)) return;
        prompt +=
          `首帧衔接：第一张参考图是上一段视频的尾帧，本段第一帧必须与它完全一致——` +
          `人物位置与姿态、构图、景别、光线和场景都不变，从这一帧无缝继续动作，` +
          `不要跳切，不要重新构图，不要换机位。`;
      }
      patchItem(key, { progressNote: "服务端准备参考图并提交生成…" });
      const job = await api.requestGeneration({
        boardId,
        nodeId: nodeIdFor(key),
        kind: item.kind,
        prompt: prompt.slice(0, 4000),
        aspect: item.aspect as "16:9" | "9:16" | "1:1" | "4:3" | "3:4" | "21:9",
        resolution: "standard",
        durationSec: item.kind === "video" ? (item.durationSec ?? 5) : null,
        refTexts: [],
        refImages: [],
        stagedRefs: stagedRefs.slice(0, tailFrameUpload ? 5 : 6),
        tailFrameUpload,
        providerId: providerRef.current,
      });
      patchItem(key, { jobId: job.id });
      currentJobRef.current = { key, jobId: job.id };
      // Skipped while the request was in flight (no job id existed
      // to cancel yet): cancel the job just created and stay skipped.
      if (skippedRef.current.has(key)) {
        if (job.status !== "done" && job.status !== "failed") {
          await cancelJob(key, job.id);
        }
        return;
      }
      if (job.status === "done") {
        patchItem(key, {
          status: "done",
          url: job.resultUrl,
          blobKey: job.resultBlobKey,
          thumbUrl: job.thumbUrl,
          thumbBlobKey: job.thumbBlobKey,
          error: null,
        });
      } else if (job.status === "failed" || job.status === "cancelled") {
        patchItem(key, {
          status: job.status === "failed" ? "failed" : "pending",
          error: job.error,
        });
      } else {
        await pollJob(key, job.id);
      }
    } catch (err) {
      if (!skippedRef.current.has(key)) {
        patchItem(key, {
          status: "failed",
          error: err instanceof Error ? err.message : "生成请求失败，再试一次",
          progressNote: null,
        });
      }
    } finally {
      if (currentJobRef.current?.key === key) currentJobRef.current = null;
    }
  };

  /** Generate the given items one by one （一点点来）, in order. */
  const runKeys = async (keys: string[], force = false) => {
    if (runningRef.current || !keys.length) return;
    runningRef.current = true;
    cancelRef.current = false;
    setRunning(true);
    try {
      for (const key of keys) {
        if (cancelRef.current) break;
        await generateItem(key, force);
      }
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };

  const stopRunning = async () => {
    // Stopping also pauses the one-stop auto flow, so the dialog
    // does not immediately restart what the user just stopped.
    setAutoPaused(true);
    cancelRef.current = true;
    const cur = currentJobRef.current;
    if (cur) await cancelJob(cur.key, cur.jobId);
  };

  /**
   * Switch the generation engine （内部 ⇄ 外接 API) and keep going:
   * every failed item resets to pending for an automatic retry in
   * item order, finished items are reused, and the one-stop flow
   * resumes from the earliest incomplete step. A queue still
   * running on the old engine is stopped first (its in-flight job
   * cancelled) so later segments never generate ahead of the
   * failed ones they chain from.
   */
  const switchEngine = (id: number | null, notice?: string) => {
    if (runningRef.current) {
      cancelRef.current = true;
      const cur = currentJobRef.current;
      if (cur) void cancelJob(cur.key, cur.jobId);
    }
    providerRef.current = id;
    setProviderId(id);
    setAutoPaused(false);
    const cur = itemsRef.current;
    if (cur.some((i) => i.status === "failed")) {
      const next = resetFailedItems(cur);
      setItems(next);
      setStep(earliestIncompleteStep(next, step));
    }
    if (notice) setEngineNotice(notice);
  };

  // Quota auto-switch for the cases the synchronous initial
  // decision could not cover: the provider list arrived after
  // mount, the user just filled a key in the 模型 API panel, or a
  // segment hit the internal quota mid-production. Fires once;
  // with no usable external channel it stays quiet and the banner
  // below tells the user exactly which key to fill.
  useEffect(() => {
    if (autoSwitchDoneRef.current) return;
    if (providerId != null) {
      autoSwitchDoneRef.current = true;
      return;
    }
    if (!providersLoaded || quotaFailed.length === 0) return;
    const candidate = bestExternalProvider(props.providers, itemsRef.current);
    if (!candidate?.config) return;
    autoSwitchDoneRef.current = true;
    switchEngine(
      candidate.config.id,
      engineSwitchNotice(candidate.config.name, itemsRef.current),
    );
    // switchEngine reads current state via refs/setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providersLoaded, providerId, quotaFailed.length, props.providers]);

  const isAbort = (err: unknown) =>
    err instanceof Error && err.name === "AbortError";

  const concatEpisode = async (episode: number, signal: AbortSignal) => {
    const prevFinal = finalsRef.current.find((f) => f.episode === episode);
    const segments = itemsRef.current.filter(
      (i) => i.step === "videos" && i.episode === episode && i.status === "done" && i.url,
    );
    if (!segments.length) {
      patchFinal(episode, {
        status: "failed",
        error: "这一集没有可用的视频片段，先在上一步生成或取消跳过",
        progress: null,
      });
      return;
    }
    patchFinal(episode, { status: "concatenating", error: null, note: null, progress: "准备拼接…" });
    try {
      if (segments.length === 1) {
        const only = segments[0];
        // Single-segment final is still an MP4: convert on the
        // server when the segment itself is WebM/MOV.
        const mp4 = await convertStoredVideoToMp4(
          { blobKey: only?.blobKey ?? null, url: only?.url ?? "" },
          (label) => patchFinal(episode, { progress: label }),
          signal,
        );
        if (signal.aborted) throw new DOMException("已停止拼接", "AbortError");
        patchFinal(episode, {
          status: "done",
          url: mp4.url,
          blobKey: mp4.blobKey,
          progress: null,
          note: "这一集只有一段，成片就是这一段（MP4）",
          ext: "mp4",
        });
        return;
      }
      // Server-side concat: stream each segment up in ≤450KB
      // slices (never decoded here), ffmpeg on the host hard-cuts
      // them together (black head/tail frames trimmed, no 黑幕
      // inserted) into one MP4, and this dialog only polls. The
      // old client MediaRecorder re-record decoded every segment
      // on the phone for the whole episode — the heaviest crash
      // peak in production.
      setPlayingKey(null);
      const stagedSegments: { uploadId: string; ext: "webm" | "mp4" | "mov" }[] =
        [];
      for (let i = 0; i < segments.length; i++) {
        if (signal.aborted) throw new DOMException("已停止拼接", "AbortError");
        const seg = segments[i];
        if (!seg?.url) throw new Error(`第 ${i + 1} 段片段没有文件`);
        patchFinal(episode, {
          progress: `传片段 ${i + 1}/${segments.length} 到服务端…`,
        });
        const staged = await streamUploadToHost(
          seg.url,
          seg.blobKey,
          "mp4",
          signal,
        );
        if (
          staged.ext !== "mp4" &&
          staged.ext !== "webm" &&
          staged.ext !== "mov"
        ) {
          throw new Error(`第 ${i + 1} 段不是视频文件`);
        }
        stagedSegments.push({ uploadId: staged.uploadId, ext: staged.ext });
      }
      if (signal.aborted) throw new DOMException("已停止拼接", "AbortError");
      patchFinal(episode, { progress: "服务端拼接中（硬切直连）…" });
      const { concatId } = await api.startDramaConcat({
        segments: stagedSegments,
      });
      for (;;) {
        if (signal.aborted) throw new DOMException("已停止拼接", "AbortError");
        await sleep(3000);
        if (signal.aborted) throw new DOMException("已停止拼接", "AbortError");
        const res = await api.finishDramaConcat({ concatId });
        if (res.status === "running") {
          if (res.note) patchFinal(episode, { progress: res.note });
          continue;
        }
        if (res.status === "failed") {
          throw new Error(res.error ?? "拼接失败，再试一次");
        }
        patchFinal(episode, {
          status: "done",
          url: res.url,
          blobKey: res.blobKey,
          progress: null,
          note: null,
          ext: "mp4",
        });
        return;
      }
    } catch (err) {
      if (isAbort(err)) {
        // Stopped by the user: discard the partial concat. An
        // earlier finished film stays playable; otherwise back to
        // waiting so 重新拼接 can run it again.
        patchFinal(episode, {
          status: prevFinal?.url ? "done" : "pending",
          progress: null,
          error: null,
          note: prevFinal?.url ? "已停止拼接，保留上一版成片" : "已停止拼接",
        });
        return;
      }
      patchFinal(episode, {
        status: "failed",
        error: err instanceof Error ? err.message : "拼接失败，再试一次",
        progress: null,
      });
    }
  };

  /** Run a concat job (one episode or all) under one abort signal
   * so the 停止拼接 button can cut recording mid-segment. */
  const runConcat = async (work: (signal: AbortSignal) => Promise<void>) => {
    if (concatRef.current) return;
    const controller = new AbortController();
    concatAbortRef.current = controller;
    concatRef.current = true;
    setConcatenating(true);
    try {
      await work(controller.signal);
    } finally {
      concatRef.current = false;
      if (concatAbortRef.current === controller) {
        concatAbortRef.current = null;
      }
      setConcatenating(false);
    }
  };

  const stopConcat = () => {
    setAutoPaused(true);
    concatAbortRef.current?.abort();
  };

  const runConcatAll = async (force = false) => {
    await runConcat(async (signal) => {
      for (const f of finalsRef.current) {
        if (signal.aborted) break;
        if (!force && f.status === "done") continue;
        await concatEpisode(f.episode, signal);
      }
    });
  };

  // On open: a fresh session starts step 1 immediately （写完直接跳
  // 对话框一条龙生成）; a restored session (crash / close / reopen)
  // reconciles EVERY item that has a job id against the server:
  // background jobs kept running while the page was gone, so an item
  // saved as generating/failed may already be done — adopt its
  // result instead of re-running it — and a still-running job is
  // re-polled. Finished items only get fresh display URLs. Then the
  // auto-flow effect below carries on unless the user had pressed
  // 停止. Nothing already generated is ever regenerated by recovery.
  useEffect(() => {
    if (startedRef.current) return;
    if (fresh) {
      if (props.boardId == null) return;
      startedRef.current = true;
      void runKeys(
        itemsRef.current.filter((i) => i.step === "characters").map((i) => i.key),
      );
      return;
    }
    startedRef.current = true;
    void (async () => {
      const withJobs = itemsRef.current.filter((i) => i.jobId);
      const stillRunning: ProdItem[] = [];
      for (let off = 0; off < withJobs.length; off += 50) {
        const chunk = withJobs.slice(off, off + 50);
        let jobs;
        try {
          jobs = (
            await api.getJobStatuses({
              jobIds: chunk.map((i) => i.jobId ?? "").filter(Boolean),
            })
          ).jobs;
        } catch {
          // Server unreachable right now: keep saved states; items
          // saved as generating are re-polled below, which retries.
          for (const item of chunk) {
            if (item.status === "generating") stillRunning.push(item);
          }
          continue;
        }
        for (const job of jobs) {
          const item = itemsRef.current.find((i) => i.jobId === job.id);
          if (!item || skippedRef.current.has(item.key)) continue;
          if (job.status === "done" && job.resultUrl) {
            patchItem(item.key, {
              status: "done",
              url: job.resultUrl,
              blobKey: job.resultBlobKey,
              thumbUrl:
                job.thumbUrl ??
                (item.blobKey === job.resultBlobKey ? item.thumbUrl : null),
              thumbBlobKey:
                job.thumbBlobKey ??
                (item.blobKey === job.resultBlobKey
                  ? item.thumbBlobKey
                  : null),
              error: null,
              progressNote: null,
            });
          } else if (job.status === "queued" || job.status === "generating") {
            if (item.status !== "done") {
              patchItem(item.key, {
                status: "generating",
                error: null,
                progressNote: job.progressNote,
                startedAt: item.startedAt ?? job.createdAt,
              });
              stillRunning.push(item);
            }
          } else if (job.status === "failed" && item.status === "generating") {
            patchItem(item.key, {
              status: "failed",
              error: job.error ?? "生成失败，点重新生成再试",
              progressNote: null,
            });
          } else if (job.status === "cancelled" && item.status === "generating") {
            patchItem(item.key, {
              status: "pending",
              error: null,
              progressNote: null,
            });
          }
        }
      }
      if (stillRunning.length) {
        runningRef.current = true;
        setRunning(true);
        try {
          for (const item of stillRunning) {
            if (item.jobId) await pollJob(item.key, item.jobId);
          }
        } finally {
          runningRef.current = false;
          setRunning(false);
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.boardId]);

  // Keep the newest message in view while generating, unless the
  // user scrolled up to read.
  const doneCount = items.filter((i) => i.status === "done").length;
  useEffect(() => {
    const el = scrollRef.current;
    if (el && nearBottomRef.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
  }, [step, doneCount, finals]);

  const stepItems = (s: StepKey) => items.filter((i) => i.step === s);
  const stepDone = (s: StepKey) =>
    s === "final"
      ? finals.length > 0 && finals.every((f) => f.status === "done")
      : stepItems(s).every((i) => i.status === "done" || i.status === "skipped");
  const reached = (s: StepKey) =>
    STEP_ORDER.indexOf(s) <= STEP_ORDER.indexOf(step);

  const advance = () => {
    const idx = STEP_ORDER.indexOf(step);
    const next = STEP_ORDER[idx + 1];
    if (!next) return;
    setStep(next);
    nearBottomRef.current = true;
    if (next === "final") {
      void runConcatAll();
    } else {
      void runKeys(
        itemsRef.current
          .filter((i) => i.step === next && i.status === "pending")
          .map((i) => i.key),
      );
    }
  };

  // 一条龙自动往下走： no confirmation gates. When a step is fully
  // done/skipped the next step starts by itself; pending items in
  // the current step (restored session, an un-skipped item) run by
  // themselves, strictly in item order; the final step concats by
  // itself. A failed (or still-generating) item blocks the queue
  // behind it — later segments chain from earlier ones' tail
  // frames, so generating ahead of a failure only cascades.
  // Failed items retry automatically when the engine switches
  // (switchEngine resets them to pending); on the same engine
  // they wait for retry/skip, so this cannot loop. While the
  // internal quota is exhausted the flow holds entirely until the
  // external switch lands (or the user fills a key — the banner
  // says which), instead of burning later segments into the same
  // 429. Pressing 停止 sets autoPaused and holds everything
  // until 继续.
  useEffect(() => {
    if (autoPaused || running || concatenating) return;
    if (runningRef.current || concatRef.current) return;
    if (props.boardId == null) return;
    if (step === "final") {
      // Never auto-concat an episode with failed segments missing.
      if (items.some((i) => i.kind === "video" && i.status === "failed"))
        return;
      if (finals.some((f) => f.status === "pending")) {
        void runConcatAll();
      }
      return;
    }
    if (providerId == null && quotaFailed.length > 0) return;
    const firstIncomplete = stepItems(step).find(
      (i) => i.status !== "done" && i.status !== "skipped",
    );
    if (!firstIncomplete) {
      advance();
      return;
    }
    if (firstIncomplete.status !== "pending") return;
    const pending = stepItems(step).filter((i) => i.status === "pending");
    if (pending.length) {
      void runKeys(pending.map((i) => i.key));
    }
    // stepDone/stepItems/advance/runKeys read current state via
    // refs and the values above; re-running on their identity
    // would restart the flow every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    autoPaused,
    running,
    concatenating,
    step,
    items,
    finals,
    props.boardId,
    providerId,
    quotaFailed.length,
  ]);

  // Downloads go through the unified download manager (immediate
  // feedback, save-location picker where allowed, persistent
  // 下载中心 record): MP4 for video always — a stored WebM/MOV
  // segment or older WebM final transcodes first, shown as its own
  // phase separate from the download progress — and the session is
  // patched to the MP4 copy so it never converts twice. Images
  // download as-is. The button mirrors the live phase label.
  const setConvertingLabel = (key: string, label: string | null) =>
    setConverting((prev) => {
      const next = { ...prev };
      if (label) next[key] = label;
      else delete next[key];
      return next;
    });

  const mirrorDownloadLabel = (key: string) => (r: DownloadRecord) => {
    if (r.status === "preparing") setConvertingLabel(key, "准备中…");
    else if (r.status === "transcoding")
      setConvertingLabel(key, "转码中…");
    else if (r.status === "downloading") {
      const pct =
        r.totalBytes && r.totalBytes > 0
          ? ` ${Math.min(100, Math.round((r.receivedBytes / r.totalBytes) * 100))}%`
          : "";
      setConvertingLabel(key, `下载中${pct}…`);
    } else setConvertingLabel(key, null);
  };

  const downloadItem = (item: ProdItem) => {
    if (!item.url || converting[item.key]) return;
    setConvertingLabel(item.key, "准备中…");
    void startDownload({
      fileName:
        item.kind === "video"
          ? `${plan.title}-${item.label}.mp4`
          : `${plan.title}-${item.label}.${extFromKey(item.blobKey, "jpg")}`,
      kind: item.kind,
      blobKey: item.blobKey,
      url: item.url,
      convertToMp4: item.kind === "video",
      onUpdate: mirrorDownloadLabel(item.key),
      onConverted: (mp4) => {
        if (mp4.blobKey !== item.blobKey) {
          patchItem(item.key, { blobKey: mp4.blobKey, url: mp4.url });
        }
      },
    }).catch((err: unknown) => {
      const message =
        err instanceof Error ? err.message : "下载失败，再试一次";
      if (!/已取消/.test(message)) {
        patchItem(item.key, { progressNote: message });
      }
    });
  };

  const downloadFinal = (f: FinalEp) => {
    const key = `final-${f.episode}`;
    if (!f.url || converting[key]) return;
    setConvertingLabel(key, "准备中…");
    void startDownload({
      fileName: `${plan.title}-第${f.episode}集.mp4`,
      kind: "video",
      blobKey: f.blobKey,
      url: f.url,
      convertToMp4: true,
      onUpdate: mirrorDownloadLabel(key),
      onConverted: (mp4) => {
        if (mp4.blobKey !== f.blobKey) {
          patchFinal(f.episode, {
            blobKey: mp4.blobKey,
            url: mp4.url,
            ext: "mp4",
            note: null,
          });
        }
      },
    }).catch((err: unknown) => {
      const message =
        err instanceof Error ? err.message : "下载失败，再试一次";
      if (!/已取消/.test(message)) {
        patchFinal(f.episode, { note: message });
      }
    });
  };

  const current = stepItems(step);
  const failedNow = current.filter((i) => i.status === "failed");
  const pendingNow = current.filter((i) => i.status === "pending");
  const generatingNow = current.find((i) => i.status === "generating");

  const agentBubble = (text: string) => (
    <div className="flex gap-2.5">
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)]">
        <Clapperboard size={14} />
      </span>
      <div className="min-w-0 flex-1 rounded-2xl rounded-tl-md bg-[var(--glass-fill)] px-3.5 py-2.5 text-sm leading-relaxed">
        {text}
      </div>
    </div>
  );

  const renderItem = (item: ProdItem) => {
    return (
      <div
        key={item.key}
        style={{ contentVisibility: "auto", containIntrinsicSize: "auto 320px" }}
        className="overflow-hidden rounded-2xl bg-[var(--glass-fill)] ring-1 ring-transparent transition-[box-shadow] duration-300 hover:ring-[var(--glass-border)]"
      >
        <div
          className="relative w-full bg-[var(--matte)]"
          style={{
            aspectRatio: item.aspect.replace(":", " / "),
            maxHeight: item.kind === "video" ? 420 : 340,
          }}
        >
          {/* Preview only: the ≤480px thumb (image) / cover frame
              (video). Full-res originals load on tap; a <video>
              mounts only for the one segment being played. */}
          {item.url && item.thumbUrl && playingKey !== item.key && (
            <button
              type="button"
              aria-label={
                item.kind === "video"
                  ? `播放${item.label}`
                  : `查看原图${item.label}`
              }
              onClick={() =>
                item.kind === "video"
                  ? setPlayingKey(item.key)
                  : setViewing(item)
              }
              className="absolute inset-0 block h-full w-full"
            >
              <img
                src={item.thumbUrl}
                alt={item.label}
                loading="lazy"
                decoding="async"
                className={`h-full w-full object-contain ${item.status === "skipped" ? "opacity-50" : ""}`}
              />
              {item.kind === "video" && (
                <span className="absolute inset-0 flex items-center justify-center">
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/55 text-white">
                    <Play size={20} className="ml-0.5" />
                  </span>
                </span>
              )}
            </button>
          )}
          {item.url && !item.thumbUrl && playingKey !== item.key && (
            <button
              type="button"
              aria-label={
                item.kind === "video"
                  ? `播放${item.label}`
                  : `查看原图${item.label}`
              }
              onClick={() =>
                item.kind === "video"
                  ? setPlayingKey(item.key)
                  : setViewing(item)
              }
              className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-[var(--dim)]"
            >
              {item.kind === "video" ? (
                <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/55 text-white">
                  <Play size={20} className="ml-0.5" />
                </span>
              ) : (
                <Loader2 size={18} className="animate-spin" />
              )}
              <span className="text-[11px]">
                {item.kind === "video"
                  ? "点按播放这一段"
                  : "预览生成中，点按看原图"}
              </span>
            </button>
          )}
          {item.url && item.kind === "video" && playingKey === item.key && (
            <video
              src={item.url}
              controls
              autoPlay
              playsInline
              preload="metadata"
              aria-label={item.label}
              onEnded={() => setPlayingKey(null)}
              className="absolute inset-0 h-full w-full object-contain"
            />
          )}
          {!item.url && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
              {item.status === "generating" ? (
                <>
                  <Loader2 size={22} className="animate-spin text-[var(--accent)]" />
                  <p className="text-xs text-[var(--dim)]">
                    生成中
                    {item.startedAt ? (
                      <>
                        {" · 已等 "}
                        <Elapsed startedAt={item.startedAt} /> 秒
                      </>
                    ) : (
                      ""
                    )}
                    {item.progressNote ? ` · ${item.progressNote}` : ""}
                  </p>
                </>
              ) : item.status === "skipped" ? (
                <p className="text-xs text-[var(--dim)]">已跳过这一项</p>
              ) : item.status === "failed" ? (
                <p className="text-xs text-[var(--error-text)]">{item.error}</p>
              ) : (
                <p className="text-xs text-[var(--dim)]">排队中，按顺序一点点生成</p>
              )}
            </div>
          )}
          {item.url && item.status === "generating" && (
            <span className="absolute left-2 top-2 flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-medium text-white">
              <Loader2 size={12} className="animate-spin" /> 重新生成中
              {item.startedAt ? (
                <>
                  {" · "}
                  <Elapsed startedAt={item.startedAt} /> 秒
                </>
              ) : (
                ""
              )}
            </span>
          )}
          {item.status === "done" && (
            <span className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)]">
              <Check size={13} />
            </span>
          )}
          {item.status === "skipped" && item.url && (
            <span className="absolute left-2 top-2 flex items-center gap-1 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-medium text-white">
              <SkipForward size={12} /> 已跳过，不参与后续
            </span>
          )}
        </div>
        <div className="px-3 py-2.5">
          <p className="text-sm font-medium">{item.label}</p>
          <p className="truncate text-xs text-[var(--dim)]">{item.sub}</p>
          {item.status === "failed" && item.url && (
            <p className="mt-1 text-xs text-[var(--error-text)]">
              重新生成失败：{item.error}（上一版还在）
            </p>
          )}
          <details className="mt-1.5">
            <summary className="cursor-pointer text-xs text-[var(--dim)]">
              提示词（可改，改完点重新生成）
            </summary>
            <PromptEditor
              label={item.label}
              value={item.prompt}
              disabled={running}
              onCommit={(v) => patchItem(item.key, { prompt: v })}
            />
          </details>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <button
              type="button"
              aria-label={`重新生成${item.label}`}
              disabled={running || concatenating}
              onClick={() => {
                if (item.status === "skipped") unskipItem(item.key);
                void runKeys([item.key], true);
              }}
              className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill-hover)] px-2.5 text-xs font-medium text-[var(--text)] disabled:opacity-50"
            >
              <RefreshCw size={12} />
              {item.status === "done" || item.url ? "重新生成" : "生成这一项"}
            </button>
            {item.status === "failed" && item.url && (
              <button
                type="button"
                aria-label={`保留上一版${item.label}`}
                disabled={running}
                onClick={() =>
                  patchItem(item.key, { status: "done", error: null })
                }
                className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-medium text-[var(--text)] disabled:opacity-50"
              >
                <Check size={12} /> 保留上一版
              </button>
            )}
            {item.status !== "skipped" ? (
              <button
                type="button"
                aria-label={`跳过${item.label}`}
                onClick={() => skipItem(item.key)}
                className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-medium text-[var(--dim)]"
              >
                <SkipForward size={12} /> 跳过此项
              </button>
            ) : (
              <button
                type="button"
                aria-label={`取消跳过${item.label}`}
                onClick={() => unskipItem(item.key)}
                className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-medium text-[var(--text)]"
              >
                取消跳过
              </button>
            )}
            {item.url && (
              <button
                type="button"
                aria-label={`下载${item.label}${item.kind === "video" ? "（MP4）" : ""}`}
                disabled={!!converting[item.key]}
                onClick={() => downloadItem(item)}
                className="flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-medium text-[var(--dim)] disabled:opacity-60"
              >
                {converting[item.key] ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Download size={12} />
                )}{" "}
                {converting[item.key] ??
                  (item.kind === "video" ? "下载 MP4" : "下载")}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderStep = (
    s: Exclude<StepKey, "final">,
    agentText: string,
    gridCls: string,
  ) => {
    if (!reached(s)) return null;
    const list = stepItems(s);
    // A finished step behind the current one collapses to a
    // summary strip (mini thumbs + counts): keeping every step's
    // full cards mounted was the dialog's standing memory load.
    // Expanding is one tap and still thumb-only.
    const collapsed =
      s !== step && stepDone(s) && !expandedSteps.has(s);
    if (collapsed) {
      const doneN = list.filter((i) => i.status === "done").length;
      const skipN = list.filter((i) => i.status === "skipped").length;
      return (
        <div key={s} className="space-y-2">
          <div className="ml-9 flex items-center gap-2 rounded-2xl bg-[var(--glass-fill)] px-3 py-2.5">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)]">
              <Check size={13} />
            </span>
            <p className="min-w-0 flex-1 truncate text-sm font-medium">
              {STEP_LABEL[s]}已完成
              <span className="ml-2 text-xs font-normal text-[var(--dim)]">
                {doneN} 项{skipN ? ` · 跳过 ${skipN} 项` : ""}
              </span>
            </p>
            <span className="hidden shrink-0 gap-1 sm:flex">
              {list
                .filter((i) => i.thumbUrl)
                .slice(0, 6)
                .map((i) => (
                  <img
                    key={i.key}
                    src={i.thumbUrl ?? ""}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    className="h-9 w-9 rounded-md object-cover"
                  />
                ))}
            </span>
            <button
              type="button"
              aria-label={`展开查看${STEP_LABEL[s]}`}
              onClick={() =>
                setExpandedSteps((prev) => new Set(prev).add(s))
              }
              className="flex h-8 shrink-0 items-center gap-0.5 rounded-lg bg-[var(--glass-fill-hover)] px-2.5 text-xs font-medium text-[var(--text)]"
            >
              查看 <ChevronDown size={12} />
            </button>
          </div>
        </div>
      );
    }
    return (
      <Rise key={s} className="space-y-3">
        {agentBubble(agentText)}
        <div className={`grid gap-3 pl-9 ${gridCls}`}>
          {list.map(renderItem)}
        </div>
        {s !== step && stepDone(s) && (
          <div className="pl-9">
            <button
              type="button"
              aria-label={`收起${STEP_LABEL[s]}`}
              onClick={() => {
                setPlayingKey(null);
                setExpandedSteps((prev) => {
                  const next = new Set(prev);
                  next.delete(s);
                  return next;
                });
              }}
              className="flex h-8 items-center gap-0.5 rounded-lg bg-[var(--glass-fill)] px-2.5 text-xs font-medium text-[var(--dim)]"
            >
              收起这一步 <ChevronDown size={12} className="rotate-180" />
            </button>
          </div>
        )}
      </Rise>
    );
  };

  return (
    <Sheet
      label="短剧 Agent 分步生成"
      backdropClassName="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-4"
      panelClassName="glass-lite flex max-h-[94dvh] w-full max-w-3xl flex-col overflow-hidden rounded-t-3xl sm:rounded-3xl"
    >
      <div className="border-b border-[var(--divider)] px-4 py-3">
        <div className="flex items-center gap-2">
          <Clapperboard size={18} className="shrink-0 text-[var(--accent)]" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold">短剧 Agent · 《{plan.title}》</p>
            <p className="truncate text-xs text-[var(--dim)]">
              一条龙自动生成：人物四视图套图 → 场景图 → 逐镜视频 → 拼接成片
              {lowMem ? " · 省内存模式" : ""}
            </p>
          </div>
          <label className="flex shrink-0 items-center gap-1.5 text-xs text-[var(--dim)]">
            {providerId != null && (
              <ProviderLogo
                src={logoForProvider(
                  genProviders.find((p) => p.config?.id === providerId),
                )}
                size={16}
              />
            )}
            <select
              aria-label="生成模型"
              value={providerId ?? ""}
              disabled={running || concatenating}
              onChange={(e) => {
                // Switching engine retries failed items
                // automatically and resumes the one-stop flow;
                // finished items are never re-run.
                const id = e.target.value ? Number(e.target.value) : null;
                if (id === providerId) return;
                autoSwitchDoneRef.current = true;
                const name = genProviders.find((p) => p.config?.id === id)
                  ?.config?.name;
                switchEngine(
                  id,
                  id != null && name
                    ? engineSwitchNotice(name, itemsRef.current)
                    : undefined,
                );
              }}
              className="h-9 max-w-[9.5rem] rounded-lg bg-[var(--input-bg)] px-2 text-xs text-[var(--text)] outline-none ring-1 ring-[var(--input-border)] disabled:opacity-50"
            >
              <option value="">✦ Muse 内置生成（Video 2 长段）</option>
              {genProviders.map((p) => (
                <option key={p.presetId} value={p.config?.id}>
                  ✦ {p.config?.name}
                  {p.supportsVideo && !p.supportsImage
                    ? "（仅视频）"
                    : p.supportsImage && !p.supportsVideo
                      ? "（仅图片）"
                      : ""}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            aria-label="关闭短剧 Agent 对话框"
            onClick={props.onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill)] hover:text-[var(--text)]"
          >
            <X size={17} />
          </button>
        </div>
        {(props.onOpenLibrary || props.onNewDrama) && (
          <div className="mt-3 flex gap-1.5">
            {props.onOpenLibrary && (
              <button
                type="button"
                aria-label="打开短剧库切换短剧"
                disabled={concatenating}
                onClick={props.onOpenLibrary}
                className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg text-xs font-semibold text-[var(--text)] ring-1 ring-[var(--input-border)] hover:bg-[var(--glass-fill)] disabled:opacity-50"
              >
                <LibraryBig size={14} /> 短剧库 · 切换/继续其他短剧
              </button>
            )}
            {props.onNewDrama && (
              <button
                type="button"
                aria-label="新建其他题材短剧"
                disabled={concatenating}
                onClick={props.onNewDrama}
                className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] text-xs font-semibold text-[var(--on-accent)] disabled:opacity-50"
              >
                <Plus size={14} /> 新建其他题材
              </button>
            )}
          </div>
        )}
        {concatenating && (
          <p className="mt-1.5 text-[11px] text-[var(--dim)]">
            服务端拼接中，可以切走，拼完会保存在库里。
          </p>
        )}
        {saveState === "failed" && (
          <button
            type="button"
            aria-label="保存到服务端失败，点按重试"
            onClick={() => retryDramaSave()}
            className="mt-2 flex h-9 w-full items-center justify-center rounded-lg bg-[var(--notice-bg)] px-3 text-xs font-medium text-[var(--notice-text)]"
          >
            保存到服务端失败，正在自动重试（本地镜像还在）· 点按立即重试
          </button>
        )}
        {engineNotice && (
          <div className="mt-2 flex items-start gap-2 rounded-lg bg-[var(--glass-fill)] px-3 py-2 ring-1 ring-[var(--input-border)]">
            <p className="min-w-0 flex-1 text-xs leading-relaxed text-[var(--text)]">
              {engineNotice}
            </p>
            <button
              type="button"
              aria-label="关闭引擎切换提示"
              onClick={() => setEngineNotice(null)}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--glass-fill-hover)]"
            >
              <X size={14} />
            </button>
          </div>
        )}
        {providerId == null && quotaFailed.length > 0 && providersLoaded && (
          <div className="mt-2 rounded-lg bg-[var(--notice-bg)] px-3 py-2.5">
            <p className="text-xs leading-relaxed text-[var(--notice-text)]">
              内部生成额度已用完（{quotaFailed.length} 项失败），已暂停一条龙，
              不会拿后面的镜头继续撞额度。已完成的{" "}
              {items.filter((i) => i.status === "done").length} 项保留不重跑。
              {externalCandidate?.config
                ? `改用已配置的外接 API「${externalCandidate.config.name}」即可接着生成，失败项自动重试。`
                : "还没有可用的外接视频通道：去「模型 API」面板填一家视频已适配的平台 Key（推荐自定义中转 Agnes，视频已实测；或 fal.ai、火山方舟、可灵 Kling、阿里百炼），填完回来会自动切过去接着生成。"}
            </p>
            {externalCandidate?.config ? (
              <button
                type="button"
                aria-label={`改用外接 API ${externalCandidate.config.name} 继续生成`}
                onClick={() => {
                  autoSwitchDoneRef.current = true;
                  switchEngine(
                    externalCandidate.config?.id ?? null,
                    engineSwitchNotice(
                      externalCandidate.config?.name ?? "",
                      itemsRef.current,
                    ),
                  );
                }}
                className="mt-2 flex h-10 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)]"
              >
                <Clapperboard size={15} /> 改用外接 API「
                {externalCandidate.config.name}」继续生成
              </button>
            ) : (
              props.onOpenProviders && (
                <button
                  type="button"
                  aria-label="打开模型 API 面板填写外接平台 Key"
                  onClick={props.onOpenProviders}
                  className="mt-2 flex h-10 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)]"
                >
                  去「模型 API」面板填 Key
                </button>
              )
            )}
          </div>
        )}
        {providerId == null &&
          quotaFailed.length === 0 &&
          failedItems.length > 0 &&
          externalCandidate?.config && (
            <button
              type="button"
              aria-label={`改用外接 API ${externalCandidate.config.name} 重试失败项`}
              onClick={() => {
                autoSwitchDoneRef.current = true;
                switchEngine(
                  externalCandidate.config?.id ?? null,
                  engineSwitchNotice(
                    externalCandidate.config?.name ?? "",
                    itemsRef.current,
                  ),
                );
              }}
              className="mt-2 flex h-10 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--glass-fill)] px-3 text-sm font-semibold text-[var(--text)] ring-1 ring-[var(--input-border)]"
            >
              <RefreshCw size={14} /> 改用外接 API「
              {externalCandidate.config.name}」重试失败的 {failedItems.length}{" "}
              项并继续
            </button>
          )}
        <ol className="mt-3 flex gap-1.5" aria-label="生成进度">
          {STEP_ORDER.map((s, i) => {
            const done = stepDone(s);
            const active = s === step;
            return (
              <li
                key={s}
                className={`flex flex-1 items-center justify-center gap-1 rounded-full px-2 py-1.5 text-[11px] font-medium ${
                  active
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : done
                      ? "bg-[var(--glass-fill-hover)] text-[var(--text)]"
                      : "bg-[var(--glass-fill)] text-[var(--dim)]"
                }`}
              >
                {done && !active ? <Check size={11} /> : <span>{i + 1}</span>}
                {STEP_LABEL[s]}
              </li>
            );
          })}
        </ol>
      </div>

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottomRef.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 160;
        }}
        className="scroll-slim min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4"
      >
        {agentBubble(
          `大纲和分镜写好了：《${plan.title}》${plan.logline ? `——${plan.logline}` : ""}` +
            `共 ${plan.episodes.length} 集、${plan.characters.length} 个人物、` +
            `${plan.scenes.length} 个场景、${plan.shots.length} 个镜头。` +
            `不摆画布了，就在这个对话框里一条龙自动生成：先每人一整套人物四视图` +
            `（近脸特写 + 无头三视图一次出齐），再场景图，然后拿这些参考逐镜生成视频，` +
            `相邻片段接上一段尾帧衔接首帧（换镜头处除外），最后自动拼成一集成片。` +
            `不用逐步确认；哪一项不满意随时可跳过，或点停止后改提示词单独重生成。` +
            (fresh ? "现在开始第一步。" : "已恢复上次进度，接着往下做。"),
        )}

        {renderStep(
          "characters",
          `第一步，人物四视图套图：每人一次生成一整套，近脸特写定长相、无头三视图` +
            `（正/侧/背无头全身）定服装体型，都在同一张设定图里。后面所有镜头拿套图锚定人物，不会换脸换装。`,
          "sm:grid-cols-2",
        )}
        {renderStep(
          "scenes",
          `第二步，场景图：每个场景一张无人物空镜，定空间和光线，后面逐镜视频以它为场景标准。`,
          "sm:grid-cols-2",
        )}
        {renderStep(
          "videos",
          `第三步，逐段生成视频：每段把出场人物四视图套图和对应场景图一起作参考，` +
            `同场景已合并成 20-30 秒多镜头长段（段内切镜、台词与声音同步，一条出完少接缝）；` +
            `同一场景连续的相邻片段，上一段尾帧作下一段首帧参考收尾帧对上，` +
            `换场处不强行衔接。哪一段不满意，改提示词单独重生成那一段。`,
          "sm:grid-cols-2",
        )}

        {reached("final") && (
          <Rise className="space-y-3">
            {agentBubble(
              `最后一步，把每集的片段按顺序直接拼接成一集完整成片（MP4，硬切无黑幕、无淡入淡出）。拼接是实时录制，` +
                `一集多长就录多久，录的时候别关这个对话框；要停随时点停止拼接。`,
            )}
            <div className="space-y-3 pl-9">
              {finals.map((f) => {
                const segs = items.filter(
                  (i) => i.step === "videos" && i.episode === f.episode,
                );
                const usable = segs.filter((i) => i.status === "done").length;
                return (
                  <div
                    key={f.episode}
                    className="overflow-hidden rounded-2xl bg-[var(--glass-fill)]"
                  >
                    <div
                      className="relative w-full bg-[var(--matte)]"
                      style={{
                        aspectRatio: aspect.replace(":", " / "),
                        maxHeight: 460,
                      }}
                    >
                      {f.url && playingKey === `final-${f.episode}` ? (
                        <video
                          src={f.url}
                          controls
                          autoPlay
                          playsInline
                          preload="metadata"
                          aria-label={`第${f.episode}集成片`}
                          onEnded={() => setPlayingKey(null)}
                          className="absolute inset-0 h-full w-full object-contain"
                        />
                      ) : f.url ? (
                        <button
                          type="button"
                          aria-label={`播放第${f.episode}集成片`}
                          onClick={() =>
                            setPlayingKey(`final-${f.episode}`)
                          }
                          className="absolute inset-0 block h-full w-full"
                        >
                          {segs.find((i) => i.thumbUrl)?.thumbUrl && (
                            <img
                              src={
                                segs.find((i) => i.thumbUrl)?.thumbUrl ?? ""
                              }
                              alt={`第${f.episode}集成片封面`}
                              loading="lazy"
                              decoding="async"
                              className="h-full w-full object-contain"
                            />
                          )}
                          <span className="absolute inset-0 flex flex-col items-center justify-center gap-2">
                            <span className="flex h-14 w-14 items-center justify-center rounded-full bg-black/55 text-white">
                              <Play size={24} className="ml-0.5" />
                            </span>
                            <span className="text-xs text-white/85">
                              点按播放成片
                            </span>
                          </span>
                        </button>
                      ) : (
                        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
                          {f.status === "concatenating" ? (
                            <>
                              <Loader2
                                size={22}
                                className="animate-spin text-[var(--accent)]"
                              />
                              <p className="text-xs text-[var(--dim)]">
                                {f.progress ?? "拼接中…"}
                              </p>
                            </>
                          ) : f.status === "failed" ? (
                            <p className="text-xs text-[var(--error-text)]">
                              {f.error}
                            </p>
                          ) : (
                            <p className="text-xs text-[var(--dim)]">
                              等待拼接（{usable}/{segs.length} 段可用）
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
                      <p className="min-w-0 flex-1 truncate text-sm font-medium">
                        第{f.episode}集《{f.title}》成片
                        <span className="ml-2 text-xs font-normal text-[var(--dim)]">
                          {usable} 段拼接
                          {f.status === "done"
                            ? ` · MP4`
                            : ""}
                        </span>
                      </p>
                      {f.note && (
                        <span className="text-xs text-[var(--dim)]">{f.note}</span>
                      )}
                      {f.url && (
                        <button
                          type="button"
                          aria-label={`下载第${f.episode}集成片（MP4）`}
                          disabled={!!converting[`final-${f.episode}`]}
                          onClick={() => downloadFinal(f)}
                          className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--on-accent)] disabled:opacity-60"
                        >
                          {converting[`final-${f.episode}`] ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Download size={13} />
                          )}{" "}
                          {converting[`final-${f.episode}`] ?? "下载成片 MP4"}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`重新拼接第${f.episode}集`}
                        disabled={concatenating || running}
                        onClick={() => {
                          setAutoPaused(false);
                          void runConcat((signal) =>
                            concatEpisode(f.episode, signal),
                          );
                        }}
                        className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--glass-fill-hover)] px-3 text-xs font-medium text-[var(--text)] disabled:opacity-50"
                      >
                        <RefreshCw size={13} /> 重新拼接
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </Rise>
        )}
      </div>

      <div className="border-t border-[var(--divider)] px-4 py-3 pb-safe">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="返回修改大纲和分镜"
            disabled={running || concatenating}
            onClick={props.onBack}
            className="flex h-11 shrink-0 items-center gap-1 rounded-xl border border-[var(--input-border)] px-3 text-sm font-medium text-[var(--text)] disabled:opacity-50"
          >
            <ChevronLeft size={15} /> 改大纲
          </button>
          {running ? (
            <>
              <p className="min-w-0 flex-1 truncate text-xs text-[var(--dim)]">
                一条龙自动生成中{generatingNow ? `：${generatingNow.label}` : "…"}
                ，本步好了自动进下一步；单项随时可跳过
              </p>
              <button
                type="button"
                aria-label="停止本步生成"
                onClick={() => void stopRunning()}
                className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-[var(--danger)] px-4 text-sm font-semibold text-[var(--danger)]"
              >
                <Square size={14} /> 停止
              </button>
            </>
          ) : concatenating ? (
            <>
              <p className="flex min-w-0 flex-1 items-center gap-2 text-xs text-[var(--dim)]">
                <Loader2 size={14} className="animate-spin text-[var(--accent)]" />
                正在拼接成片，实时录制中，别关对话框
              </p>
              <button
                type="button"
                aria-label="停止拼接"
                onClick={stopConcat}
                className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-[var(--danger)] px-4 text-sm font-semibold text-[var(--danger)]"
              >
                <Square size={14} /> 停止拼接
              </button>
            </>
          ) : step === "final" ? (
            <>
              <p className="min-w-0 flex-1 text-xs text-[var(--dim)]">
                {stepDone("final")
                  ? "成片拼好了，可播放、可下载；片段和成片也都在仓库里"
                  : autoPaused
                    ? "拼接已停止，点重新拼接继续"
                    : "有集没拼好，点对应集的重新拼接再试"}
              </p>
              {!stepDone("final") && (
                <button
                  type="button"
                  aria-label="重新拼接全部集"
                  onClick={() => {
                    setAutoPaused(false);
                    void runConcatAll(true);
                  }}
                  className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
                >
                  <RefreshCw size={15} /> 重新拼接
                </button>
              )}
              {stepDone("final") && (
                <button
                  type="button"
                  aria-label="完成并关闭"
                  onClick={props.onClose}
                  className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
                >
                  <Check size={15} /> 完成
                </button>
              )}
            </>
          ) : failedNow.length > 0 && pendingNow.length === 0 ? (
            <>
              <p className="hidden min-w-0 flex-1 text-xs text-[var(--dim)] min-[480px]:block">
                本步有 {failedNow.length} 项失败，可重试、跳过，或改提示词单独重生成
              </p>
              <button
                type="button"
                aria-label="跳过失败项进入下一步"
                onClick={() => {
                  setAutoPaused(false);
                  failedNow.forEach((i) => skipItem(i.key));
                }}
                className="flex h-11 shrink-0 items-center gap-1 rounded-xl border border-[var(--input-border)] px-3 text-sm font-medium text-[var(--dim)]"
              >
                <SkipForward size={14} /> 跳过进入下一步
              </button>
              <button
                type="button"
                aria-label="重试失败项"
                onClick={() => {
                  setAutoPaused(false);
                  void runKeys(
                    failedNow.map((i) => i.key),
                    true,
                  );
                }}
                className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
              >
                <RefreshCw size={15} /> 重试 {failedNow.length} 项
              </button>
            </>
          ) : pendingNow.length > 0 || failedNow.length > 0 || !stepDone(step) ? (
            <>
              <p className="min-w-0 flex-1 text-xs text-[var(--dim)]">
                {autoPaused
                  ? "已暂停一条龙，可改提示词、单项重生成或跳过"
                  : `本步还剩 ${pendingNow.length + failedNow.length} 项没生成`}
              </p>
              <button
                type="button"
                aria-label="继续生成本步剩余项"
                onClick={() => {
                  setAutoPaused(false);
                  // Item order, failed interleaved where they
                  // belong: a later segment chains from the
                  // earlier one's tail frame, so pending must
                  // never jump ahead of a failed predecessor.
                  void runKeys(
                    current
                      .filter(
                        (i) =>
                          i.status === "pending" || i.status === "failed",
                      )
                      .map((i) => i.key),
                    true,
                  );
                }}
                className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
              >
                <Clapperboard size={15} /> {autoPaused ? "继续一条龙" : "继续生成本步"}
              </button>
            </>
          ) : (
            <>
              <p className="min-w-0 flex-1 text-xs text-[var(--dim)]">
                {autoPaused
                  ? `已暂停一条龙：「${STEP_LABEL[step]}」好了，可先单项重生成`
                  : `「${STEP_LABEL[step]}」好了，自动进下一步…`}
              </p>
              <button
                type="button"
                aria-label={`继续生成${STEP_LABEL[STEP_ORDER[STEP_ORDER.indexOf(step) + 1] ?? "final"]}`}
                onClick={() => {
                  setAutoPaused(false);
                  advance();
                }}
                className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
              >
                <Check size={15} />
                继续，生成{STEP_LABEL[STEP_ORDER[STEP_ORDER.indexOf(step) + 1] ?? "final"]}
              </button>
            </>
          )}
        </div>
      </div>
      {/* Full-res original, one at a time, only while viewing. */}
      {viewing?.url && (
        <div
          role="dialog"
          aria-label={`原图：${viewing.label}`}
          className="fixed inset-0 z-[60] flex flex-col bg-black/92 p-4"
          onClick={() => setViewing(null)}
        >
          <div className="flex items-center gap-2 pb-3">
            <p className="min-w-0 flex-1 truncate text-sm font-medium text-white">
              {viewing.label}
            </p>
            <button
              type="button"
              aria-label="关闭原图"
              onClick={() => setViewing(null)}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/10 text-white"
            >
              <X size={17} />
            </button>
          </div>
          <img
            src={viewing.url}
            alt={viewing.label}
            decoding="async"
            className="min-h-0 w-full flex-1 object-contain"
          />
        </div>
      )}
    </Sheet>
  );
}
