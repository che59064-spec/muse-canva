// 3D 预演台 (white-model previs stage), modeled on Pavo's 3D-Box
// workflow and built as a live model bridge, NOT a preset scene:
// a new stage node is an empty floor; the user describes the shot,
// a large language model (Muse built-in by default, or an external
// text model from the 模型 API panel) plans that exact prompt from
// scratch — environment/lighting, scene elements, each actor's
// action/blocking timeline, and a storyboard of shots each with
// its own camera trajectory — and three.js builds the plan here
// and plays it. Manual tweaks (drag actors, edit props/cameras)
// happen after the model builds. A failed plan shows the real
// error with a retry; nothing ever falls back to a template. The
// scene document is plain JSON. The stage is its own workspace: a
// prompt opens the stage itself (never the canvas), the finished
// animation is saved to the 素材库 by default, and importing it to
// a canvas is an explicit choice made afterwards.

import {
Component,
useCallback,
useEffect,
useRef,
useState,
type ReactNode,
} from "react";
import * as THREE from "three";
import {
Boxes,
Camera,
Check,
Clapperboard,
History,
Loader2,
Pause,
Play,
Sparkles,
Undo2,
Video,
X,
} from "lucide-react";
import { uid } from "./canvas";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import type { ProviderEntry } from "./ProvidersPanel";
import { ProviderLogo, logoForProvider } from "./providerLogos";
import { PillTab, Rise } from "./motion-ui";
import { recordCrashError } from "./crash-log";

const FIELDS = actionFields<typeof Actions>();

export type StagePose =
  | "stand" | "walk" | "run" | "sit" | "crouch" | "lie" | "fall"
  | "point" | "wave" | "crossArms" | "fight" | "lookBack" | "bend" | "fly";

/** Body proportions for the articulated clay mannequin. height in
 * metres; build 0.75 slim .. 1.35 heavy; shoulder/hip are width
 * multipliers (shoulder>hip reads male, hip>=shoulder female);
 * headRatio = heads tall (7.5 adult, 6.5 teen, 5.5 child, 3.8 chibi). */
export interface StageActorBody {
  height: number;
  build: number;
  shoulder: number;
  hip: number;
  headRatio: number;
}
export const BODY_PRESETS: { id: string; label: string; body: StageActorBody }[] = [
  { id: "adult-m", label: "成年男", body: { height: 1.76, build: 1, shoulder: 1.08, hip: 0.92, headRatio: 7.5 } },
  { id: "adult-f", label: "成年女", body: { height: 1.65, build: 0.92, shoulder: 0.9, hip: 1.05, headRatio: 7.5 } },
  { id: "teen", label: "少年", body: { height: 1.52, build: 0.85, shoulder: 0.92, hip: 0.9, headRatio: 6.5 } },
  { id: "child", label: "儿童", body: { height: 1.18, build: 0.8, shoulder: 0.85, hip: 0.88, headRatio: 5.5 } },
  { id: "chibi", label: "Q版", body: { height: 1.05, build: 1.05, shoulder: 0.9, hip: 0.95, headRatio: 3.8 } },
  { id: "heavy", label: "壮硕", body: { height: 1.8, build: 1.3, shoulder: 1.18, hip: 1.02, headRatio: 7.2 } },
];
export function actorBody(actor: StageActor): StageActorBody {
  const b = actor.body;
  if (b && Number.isFinite(b.height)) {
    return {
      height: Math.min(2.4, Math.max(0.7, b.height)),
      build: Math.min(1.5, Math.max(0.65, b.build || 1)),
      shoulder: Math.min(1.4, Math.max(0.7, b.shoulder || 1)),
      hip: Math.min(1.4, Math.max(0.7, b.hip || 1)),
      headRatio: Math.min(8.5, Math.max(3.2, b.headRatio || 7.5)),
    };
  }
  // Legacy scenes: scale was the only size knob (1 = 1.72m adult).
  const h = 1.72 * (actor.scale || 1);
  return { height: h, build: 1, shoulder: 1, hip: 1, headRatio: h < 1.3 ? 5.5 : 7.5 };
}
export type StagePropKind =
  | "box"
  | "wall"
  | "cylinder"
  | "sphere"
  | "table"
  | "tree"
  | "car"
  | "building"
  | "rock"
  | "stairs"
  | "arch"
  | "bridge"
  | "tower"
  | "boat"
  | "cone"
  | "door"
  | "chair"
  | "lamp";

/** One keyframe on an actor's action/blocking timeline. */
export interface StageActorKey {
  t: number;
  x: number;
  z: number;
  y: number;
  rotY: number;
  pose: StagePose;
}

export interface StageActor {
  id: string;
  name: string;
  x: number;
  z: number;
  /** Height above ground (flight); missing = 0. */
  y?: number;
  /** Walk/flight-path end; null = stays at x/z. */
  x2: number | null;
  z2: number | null;
  y2?: number | null;
  rotY: number;
  color: string;
  scale: number;
  /** Articulated-mannequin proportions; absent on legacy scenes. */
  body?: StageActorBody;
  pose: StagePose;
  /** Model-planned action timeline; x/z/x2/z2 mirror its ends. */
  path?: StageActorKey[];
}

export interface StageProp {
  id: string;
  kind: StagePropKind;
  /** What the model said this piece represents （便利店货架…). */
  label?: string;
  x: number;
  z: number;
  /** Height above ground (lamp heads, signs); missing = 0. */
  y?: number;
  rotY: number;
  scale: number;
  /** Non-uniform stretch from the plan; missing = 1. */
  sx?: number;
  sz?: number;
  color: string;
}

/** One storyboard shot: a time slice with its own camera. */
export interface StageShot {
  id: string;
  title: string;
  start: number;
  end: number;
  description: string;
  cameraMove: string;
  cameraId: string;
}

export interface StageEnvironment {
  mood: string;
  skyColor: string;
  groundColor: string;
  lightColor: string;
  lightIntensity: number;
}

export interface StageCamKey {
  t: number;
  x: number;
  y: number;
  z: number;
  tx: number;
  ty: number;
  tz: number;
  fov: number;
}

export interface StageCamera {
  id: string;
  name: string;
  keys: StageCamKey[];
}

export interface StageScene {
  version: 1;
  duration: number;
  aspect: string;
  /** Provenance of a model-planned scene; absent on a fresh stage. */
  prompt?: string;
  engine?: string;
  summary?: string;
  environment?: StageEnvironment;
  actors: StageActor[];
  props: StageProp[];
  cameras: StageCamera[];
  shots?: StageShot[];
  activeCameraId: string;
}


export const POSE_LABELS: Record<StagePose, string> = {
  stand: "站立", walk: "行走", run: "奔跑", sit: "坐姿", crouch: "蹲姿",
  lie: "躺卧", fall: "倒地", point: "指向", wave: "挥手",
  crossArms: "抱臂", fight: "打斗起手", lookBack: "回头", bend: "弯腰拾取",
  fly: "飞行",
};

export const PROP_LABELS: Record<StagePropKind, string> = {
  box: "箱体",
  wall: "墙面",
  cylinder: "柱子",
  sphere: "球体",
  table: "桌子",
  tree: "树",
  car: "汽车",
  building: "楼体",
  rock: "石峰",
  stairs: "台阶",
  arch: "拱门",
  bridge: "桥",
  tower: "塔",
  boat: "船",
  cone: "锥体",
  door: "门",
  chair: "椅子",
  lamp: "路灯",
};

function camKey(
  t: number,
  x: number,
  y: number,
  z: number,
  tx = 0,
  ty = 1,
  tz = 0,
): StageCamKey {
  return { t, x, y, z, tx, ty, tz, fov: 42 };
}

/**
 * A brand-new stage: an empty floor and one neutral camera. There
 * is deliberately no preset cast or set — the scene only exists
 * once the model plans it from the user's prompt (or the user
 * places pieces by hand afterwards).
 */
export function emptyStageScene(): StageScene {
  const camId = uid();
  return {
    version: 1,
    duration: 5,
    aspect: "16:9",
    actors: [],
    props: [],
    cameras: [{ id: camId, name: "机位 1", keys: [camKey(0, 0, 2.4, 9.5)] }],
    shots: [],
    activeCameraId: camId,
  };
}

export function parseStageScene(raw: string | null | undefined): StageScene {
  // Unreadable data repairs to an EMPTY stage, never a preset scene:
  // silently swapping in a canned set is exactly what made the
  // stage look pre-made instead of model-built.
  if (!raw) return emptyStageScene();
  try {
    const v = JSON.parse(raw) as Partial<StageScene>;
    if (
      !Array.isArray(v.actors) ||
      !Array.isArray(v.props) ||
      !Array.isArray(v.cameras) ||
      !v.cameras.length
    ) {
      return emptyStageScene();
    }
    return {
      version: 1,
      duration: [5, 10, 15, 20, 30].includes(v.duration ?? 5)
        ? (v.duration ?? 5)
        : 5,
      aspect: typeof v.aspect === "string" ? v.aspect : "16:9",
      prompt: typeof v.prompt === "string" ? v.prompt : undefined,
      engine: typeof v.engine === "string" ? v.engine : undefined,
      summary: typeof v.summary === "string" ? v.summary : undefined,
      environment:
        v.environment && typeof v.environment === "object"
          ? v.environment
          : undefined,
      actors: v.actors,
      props: v.props,
      cameras: v.cameras,
      shots: Array.isArray(v.shots) ? v.shots : [],
      activeCameraId:
        typeof v.activeCameraId === "string"
          ? v.activeCameraId
          : (v.cameras[0]?.id ?? ""),
    };
  } catch {
    return emptyStageScene();
  }
}

/**
 * Describe the active camera's move + actor blocking in words, so a
 * gen-video node wired from the previs screenshot inherits the shot
 * design as prompt text (the part a still image cannot carry).
 */
export function describeStageShot(scene: StageScene): string {
  const lines: string[] = [];
  if (scene.shots?.length) {
    lines.push(
      `分镜：${scene.shots
        .map(
          (shot, i) =>
            `镜${i + 1}「${shot.title}」(${shot.start.toFixed(1)}-${shot.end.toFixed(1)}s) ${shot.description} 运镜：${shot.cameraMove}`,
        )
        .join("；")}。`,
    );
    return lines.join("");
  }
  const cam =
    scene.cameras.find((c) => c.id === scene.activeCameraId) ??
    scene.cameras[0];
  if (cam && cam.keys.length >= 2) {
    const first = cam.keys[0];
    const last = cam.keys[cam.keys.length - 1];
    if (first && last) {
      const d0 = Math.hypot(first.x - first.tx, first.z - first.tz);
      const d1 = Math.hypot(last.x - last.tx, last.z - last.tz);
      const a0 = Math.atan2(first.x - first.tx, first.z - first.tz);
      const a1 = Math.atan2(last.x - last.tx, last.z - last.tz);
      let da = ((a1 - a0) * 180) / Math.PI;
      while (da > 180) da -= 360;
      while (da < -180) da += 360;
      const moves: string[] = [];
      if (d1 < d0 * 0.8) moves.push("镜头缓缓推近主体");
      else if (d1 > d0 * 1.25) moves.push("镜头缓缓拉远，露出更多环境");
      if (Math.abs(da) > 18) {
        moves.push(
          da > 0 ? "镜头向右环绕主体移动" : "镜头向左环绕主体移动",
        );
      }
      if (Math.abs(last.y - first.y) > 0.8) {
        moves.push(last.y > first.y ? "镜头逐渐升高俯拍" : "镜头逐渐降低到平视");
      }
      if (!moves.length) moves.push("镜头保持稳定，轻微呼吸感移动");
      lines.push(`运镜：${moves.join("，")}，全程 ${scene.duration} 秒一镜到底。`);
    }
  } else {
    lines.push("运镜：固定机位，画面稳定。");
  }
  for (const actor of scene.actors) {
    if (actor.x2 != null && actor.z2 != null) {
      lines.push(
        `${actor.name}从画面${actor.x < actor.x2 ? "左侧走向右侧" : "右侧走向左侧"}，步伐自然。`,
      );
    } else if (actor.pose !== "stand") {
      lines.push(`${actor.name}保持${POSE_LABELS[actor.pose]}姿态。`);
    }
  }
  return lines.join("");
}

/**
 * Keyframe stills to wire into the gen node alongside the previs
 * video: one camera frame at each shot's start （首帧） plus the
 * final frame （尾帧）. A wired video node alone never reached the
 * generator (references are images), which is why results ignored
 * the previs; these stills are the actual visual anchor, capped at
 * 5 so a character reference still fits the 6-reference limit.
 */
export function stageKeyframeTimes(
  scene: StageScene,
): { t: number; label: string }[] {
  const tail = {
    t: Math.max(0, scene.duration - 0.05),
    label: "尾帧",
  };
  const shots = scene.shots ?? [];
  if (!shots.length) {
    return [
      { t: 0.02, label: "首帧" },
      { t: scene.duration / 2, label: "中间帧" },
      tail,
    ];
  }
  const starts = shots
    .slice(0, 4)
    .map((shot, i) => ({
      t: Math.min(scene.duration - 0.05, shot.start + 0.02),
      label: `镜${i + 1}首帧「${shot.title}」`,
    }));
  return [...starts, tail];
}

/**
 * The previs as explicit timeline instructions for the gen prompt:
 * what the references ARE (camera/composition, not style), which
 * reference image is which keyframe, and per-shot time ranges with
 * camera move + actor blocking. This text plus the keyframe stills
 * is the strongest constraint a video model accepts; adherence is
 * still probabilistic, never frame-exact (the UI says so).
 */
export function describeStageTimeline(
  scene: StageScene,
  keyframeLabels: string[],
): string {
  const lines: string[] = [];
  lines.push(
    "【预演参考说明】连线的预演视频与关键帧截图是运镜与构图参考，不是风格参考：只取机位、构图、人物站位与走位、切镜节奏；白模的材质、颜色、简化造型一律忽略，换成真实场景与人物。",
  );
  if (keyframeLabels.length) {
    lines.push(
      `关键帧参考图顺序：${keyframeLabels
        .map((label, i) => `参考图 ${i + 1} = ${label}`)
        .join("；")}。视频首帧构图与参考图 1 一致，尾帧构图与参考图 ${keyframeLabels.length} 一致，各镜首帧与对应关键帧的机位和人物位置对齐。`,
    );
  }
  const shots = scene.shots ?? [];
  if (shots.length) {
    lines.push("【时间轴指令】严格按以下分镜与时间执行，不增减镜头、不改顺序：");
    shots.forEach((shot, i) => {
      const blocking = scene.actors
        .map((actor) => {
          const a = actorAt(actor, shot.start, scene.duration);
          const b = actorAt(actor, shot.end, scene.duration);
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const dy = b.y - a.y;
          const moves: string[] = [];
          if (Math.abs(dx) > 0.6)
            moves.push(dx > 0 ? "向画面右侧移动" : "向画面左侧移动");
          if (dz < -0.6) moves.push("向远处/画面深处移动");
          else if (dz > 0.6) moves.push("向镜头方向靠近");
          if (dy > 0.6) moves.push("升高/腾空");
          else if (dy < -0.6) moves.push("降低/落地");
          const action = moves.length
            ? moves.join("、")
            : `保持${POSE_LABELS[a.pose]}姿态`;
          return `${actor.name}${action}`;
        })
        .join("；");
      lines.push(
        `${shot.start.toFixed(1)}-${shot.end.toFixed(1)}s 镜${i + 1}「${shot.title}」：${shot.description}。运镜：${shot.cameraMove}。人物走位：${blocking || "无人物"}。`,
      );
    });
  } else {
    lines.push(
      `【时间轴指令】全程 ${scene.duration} 秒一镜到底。${describeStageShot(scene)}`,
    );
  }
  lines.push(
    "硬约束：切镜时间点、运镜方向、人物移动方向与预演一致；不要自行添加预演里没有的镜头运动或人物动作。",
  );
  return lines.join("\n");
}

// ------------------------------------------------------------ three bits

function clay(color: string): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.85,
    metalness: 0.02,
  });
}

interface RevealMat {
  mat: THREE.Material & { opacity: number; transparent: boolean };
  baseOpacity: number;
}

/**
 * Cache every material under a group (with its resting opacity) so
 * the build reveal can fade the whole piece in as one. Materials
 * are shared inside a piece （树干/树冠、人物四肢）, so dedupe by
 * identity; the frustum cone's resting opacity is 0.16, not 1, and
 * the reveal multiplies against that instead of overriding it.
 */
function collectMats(group: THREE.Object3D): RevealMat[] {
  const cached = group.userData.revealMats as RevealMat[] | undefined;
  if (cached) return cached;
  const seen = new Set<THREE.Material>();
  const mats: RevealMat[] = [];
  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    const material = mesh.material as
      | THREE.Material
      | THREE.Material[]
      | undefined;
    if (!material) return;
    for (const mat of Array.isArray(material) ? material : [material]) {
      if (seen.has(mat)) continue;
      seen.add(mat);
      const m = mat as THREE.Material & {
        opacity: number;
        transparent: boolean;
      };
      mats.push({ mat: m, baseOpacity: m.opacity });
    }
  });
  group.userData.revealMats = mats;
  return mats;
}

/** Fade a piece to reveal fraction r (0 hidden … 1 fully built). */
function applyReveal(group: THREE.Object3D, r: number) {
  group.visible = r > 0.001;
  if (!group.visible) return;
  // Skip the material churn once a piece is fully built: the render
  // tick calls this for every piece every frame, and rewriting
  // opacity/transparent on dozens of materials at 60fps is pure
  // main-thread/GPU pressure on a phone for zero visual change.
  const applied = group.userData.revealApplied as number | undefined;
  if (applied === r) return;
  group.userData.revealApplied = r;
  for (const { mat, baseOpacity } of collectMats(group)) {
    mat.opacity = baseOpacity * r;
    mat.transparent = r < 0.999 || baseOpacity < 0.999;
  }
}

/**
 * Release every GPU resource under a removed piece. The streaming
 * build rebuilds props/rigs per batch; removing groups from the
 * scene without disposing geometries/materials leaked GPU memory
 * batch after batch until the WebView killed the page near the
 * end of building （快完成时闪退）.
 */
function disposeObject(root: THREE.Object3D) {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.geometry?.userData.shared) mesh.geometry?.dispose();
    const sprite = obj as THREE.Sprite;
    if (sprite.isSprite) sprite.material.map?.dispose();
    const material = mesh.material as
      | THREE.Material
      | THREE.Material[]
      | undefined;
    if (material) {
      for (const mat of Array.isArray(material) ? material : [material]) {
        mat.dispose();
      }
    }
  });
}

// ---------------------------------------------------- crash recovery
//
// Building used to live only in component state: if the page
// crashed/reloaded near the end （最后一批机位同步、播放启动、存素材库
// 那一刻）, everything built was gone and the finished animation
// never reached the 素材库. Now every batch is mirrored into
// localStorage synchronously, and the job row on the server holds
// the same partial scene — on reopen, App restores the stage from
// whichever survives and resumes instead of restarting.

export interface StageRecovery {
  jobId: string | null;
  description: string;
  providerId: number | null;
  /** Completed planning batches 0-4. */
  stage: number;
  status: "planning" | "queued" | "done" | "failed";
  /** Partial/final scene JSON built so far, if any batch landed. */
  scene: string | null;
  updatedAt: number;
  /** Rollback snapshots taken before each AI edit / rebuild. */
  history?: { label: string; scene: string }[];
}

const RECOVERY_KEY = "wu-xian-hua-bu:stage-recovery-v1";
const RECOVERY_DISMISSED_KEY = "wu-xian-hua-bu:stage-recovery-dismissed-v1";

export function readStageRecovery(): StageRecovery | null {
  try {
    const raw = window.localStorage.getItem(RECOVERY_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<StageRecovery>;
    if (typeof v.description !== "string" || !v.description.trim()) {
      return null;
    }
    return {
      jobId: typeof v.jobId === "string" ? v.jobId : null,
      description: v.description,
      providerId: typeof v.providerId === "number" ? v.providerId : null,
      stage: typeof v.stage === "number" ? v.stage : 0,
      status:
        v.status === "done" ||
        v.status === "failed" ||
        v.status === "queued"
          ? v.status
          : "planning",
      scene: typeof v.scene === "string" ? v.scene : null,
      updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : 0,
      history: Array.isArray(v.history)
        ? v.history.filter(
            (h): h is { label: string; scene: string } =>
              !!h &&
              typeof h === "object" &&
              typeof (h as { label?: unknown }).label === "string" &&
              typeof (h as { scene?: unknown }).scene === "string",
          )
        : undefined,
    };
  } catch {
    return null;
  }
}

export function writeStageRecovery(recovery: StageRecovery) {
  try {
    window.localStorage.setItem(RECOVERY_KEY, JSON.stringify(recovery));
  } catch {
    // Storage full/blocked: the server job row still holds the
    // partial scene, and getLatestStagePlanJob recovers from it.
  }
}

export function clearStageRecovery() {
  try {
    window.localStorage.removeItem(RECOVERY_KEY);
  } catch {
    // ignore
  }
}

/** Remember a job the user closed/saved on purpose: never auto-reopen it. */
export function dismissStageRecovery(jobId: string | null) {
  if (!jobId) return;
  try {
    window.localStorage.setItem(RECOVERY_DISMISSED_KEY, jobId);
  } catch {
    // ignore
  }
}

export function isStageRecoveryDismissed(jobId: string | null): boolean {
  if (!jobId) return false;
  try {
    return window.localStorage.getItem(RECOVERY_DISMISSED_KEY) === jobId;
  } catch {
    return false;
  }
}

/**
 * Error boundary for the stage: a render/lifecycle throw inside
 * the 3D workspace must never white-screen the whole app （闪退）.
 * The built progress is already persisted (recovery marker + job
 * row), so the fallback offers restoring it or closing cleanly,
 * with the verbatim error shown.
 */
export class StageErrorBoundary extends Component<
  {
    children: ReactNode;
    onRecover: () => void;
    onClose: () => void;
  },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#101116] px-6 text-[var(--text)]">
        <div className="w-full max-w-sm rounded-2xl bg-[var(--surface)] p-5 shadow-2xl">
          <p className="text-base font-semibold">预演台画面中断了</p>
          <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
            已搭好的进度已保存，不会丢。点「恢复已搭进度」接着搭，或先关闭回首页。
          </p>
          <p className="mt-3 max-h-28 overflow-y-auto break-all rounded-lg bg-[var(--glass-fill)] px-3 py-2 text-xs leading-relaxed text-[var(--dim)]">
            {this.state.error.message || String(this.state.error)}
          </p>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              aria-label="恢复已搭进度"
              onClick={this.props.onRecover}
              className="flex-1 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)]"
            >
              恢复已搭进度
            </button>
            <button
              type="button"
              aria-label="关闭预演台回首页"
              onClick={this.props.onClose}
              className="rounded-xl bg-[var(--glass-fill)] px-4 py-2.5 text-sm font-medium text-[var(--text)]"
            >
              关闭
            </button>
          </div>
        </div>
      </div>
    );
  }
}

// ------------------------------------------------ articulated mannequin
//
// Reference previs tools (Pavo 3D 导演台 / updream 3D 预演台 /
// FrameForge / ShotPro) all use posable articulated figures, not
// capsule placeholders: blocking only reads if you can see which
// way a person faces, whether they sit/crouch/run, and how tall
// they are next to a door. This rig is a clay mannequin built from
// shared tapered primitives — head/neck/ribcage/pelvis, upper arm/
// forearm/hand, thigh/shin/foot — proportioned in head-heights
// (7.5 adult, fewer for teen/child/chibi), no textures, no face
// (a nose bump + hair cap only, so facing reads at a glance).
// Geometries are cached and shared across actors (marked
// userData.shared so disposeObject leaves them alone): a cast of
// six costs a handful of geometries, not six copies.

interface ActorRig {
  group: THREE.Group;
  hips: THREE.Group;
  torso: THREE.Group;
  head: THREE.Group;
  armL: THREE.Group;
  armR: THREE.Group;
  foreL: THREE.Group;
  foreR: THREE.Group;
  legL: THREE.Group;
  legR: THREE.Group;
  shinL: THREE.Group;
  shinR: THREE.Group;
  footL: THREE.Group;
  footR: THREE.Group;
  label: THREE.Sprite;
  baseHipY: number;
  height: number;
  /** Gait phase accumulated from distance travelled (anti foot-slide). */
  gaitPhase: number;
  lastX: number;
  lastZ: number;
  lastT: number;
}

const geoCache = new Map<string, THREE.BufferGeometry>();
function sharedGeo<T extends THREE.BufferGeometry>(key: string, make: () => T): T {
  const hit = geoCache.get(key) as T | undefined;
  if (hit) return hit;
  const geo = make();
  geo.userData.shared = true;
  geoCache.set(key, geo);
  return geo;
}
const q = (v: number) => Math.round(v * 200) / 200;
function sphereGeo(r: number, seg: number): THREE.BufferGeometry {
  return sharedGeo(`s${q(r)}:${seg}`, () => new THREE.SphereGeometry(r, seg, Math.max(8, seg - 4)));
}
/** Tapered limb segment hanging down -y from its joint pivot. */
function limbGeo(rTop: number, rBottom: number, len: number, seg: number): THREE.BufferGeometry {
  return sharedGeo(`l${q(rTop)}:${q(rBottom)}:${q(len)}:${seg}`, () => {
    const geo = new THREE.CylinderGeometry(rTop, rBottom, len, seg, 1);
    geo.translate(0, -len / 2, 0);
    return geo;
  });
}
function capsuleGeo(r: number, len: number, seg: number): THREE.BufferGeometry {
  return sharedGeo(`c${q(r)}:${q(len)}:${seg}`, () => new THREE.CapsuleGeometry(r, len, 4, seg));
}

function shade(color: string, f: number): THREE.Color {
  return new THREE.Color(color).multiplyScalar(f);
}

/** Name tag for director view (hidden in camera view and exports). */
function makeLabelSprite(name: string, color: string): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 80;
  const ctx2d = canvas.getContext("2d");
  if (ctx2d) {
    ctx2d.fillStyle = "rgba(12,13,18,0.78)";
    ctx2d.beginPath();
    ctx2d.roundRect(6, 14, 308, 52, 26);
    ctx2d.fill();
    ctx2d.fillStyle = color;
    ctx2d.beginPath();
    ctx2d.arc(40, 40, 13, 0, Math.PI * 2);
    ctx2d.fill();
    ctx2d.fillStyle = "#ffffff";
    ctx2d.font = "600 30px system-ui, sans-serif";
    ctx2d.textBaseline = "middle";
    const label = name.length > 9 ? `${name.slice(0, 9)}…` : name;
    ctx2d.fillText(label, 66, 42, 238);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }),
  );
  sprite.scale.set(0.95, 0.24, 1);
  sprite.renderOrder = 20;
  return sprite;
}

function buildActor(
  color: string,
  body: StageActorBody,
  name: string,
  detail = 1,
): ActorRig {
  const H = body.height;
  const build = body.build;
  const headH = H / body.headRatio;
  const seg = detail > 0 ? 14 : 9;
  const mat = clay(color);
  const darkMat = new THREE.MeshStandardMaterial({
    color: shade(color, 0.42),
    roughness: 0.9,
    metalness: 0.02,
  });
  const group = new THREE.Group();
  const add = (parent: THREE.Object3D, geo: THREE.BufferGeometry, m: THREE.Material, x = 0, y = 0, z = 0) => {
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    parent.add(mesh);
    return mesh;
  };

  // Landmarks (metres). Legs are ~half the figure at 7.5 heads and
  // proportionally shorter as headRatio drops (child/chibi).
  const hipY = H * (0.52 - (7.5 - body.headRatio) * 0.027);
  const kneeY = hipY * 0.54;
  const ankleY = H * 0.045;
  const shoulderY = H - headH * 1.18;
  const neckY = H - headH * 0.92;
  const shoulderHalf = H * 0.128 * body.shoulder * Math.sqrt(build);
  const hipHalf = H * 0.088 * body.hip * Math.sqrt(build);
  const chestR = H * 0.105 * build;
  const thighLen = hipY - kneeY;
  const shinLen = kneeY - ankleY;
  const upperArmLen = H * 0.165;
  const foreArmLen = H * 0.145;

  const hips = new THREE.Group();
  hips.position.y = hipY;
  group.add(hips);
  // Pelvis bucket + ribcage egg + waist: two masses and the soft
  // gap between them is what makes a blockout read as a body.
  const pelvis = add(hips, sphereGeo(H * 0.095, seg), mat, 0, H * 0.01, 0);
  pelvis.scale.set((hipHalf + H * 0.045) / (H * 0.095), 0.78, 0.82 * build);
  const torso = new THREE.Group();
  torso.position.y = H * 0.03;
  hips.add(torso);
  const waist = add(torso, capsuleGeo(chestR * 0.7, H * 0.09, seg), mat, 0, H * 0.09, 0);
  waist.scale.set(1.05, 1, 0.8);
  const chest = add(torso, sphereGeo(chestR, seg + 2), mat, 0, shoulderY - hipY - H * 0.07, 0);
  chest.scale.set((shoulderHalf + H * 0.01) / chestR, 1.18, 0.8 * build);
  // Shoulder bar so arms attach to a girdle, not floating balls.
  const girdle = add(torso, capsuleGeo(H * 0.045 * build, shoulderHalf * 1.5, seg), mat, 0, shoulderY - hipY - H * 0.015, 0);
  girdle.rotation.z = Math.PI / 2;
  girdle.scale.set(1, 1, 0.85);

  // Neck + head: egg skull, jaw mass, nose bump, hair cap, ears.
  add(torso, capsuleGeo(H * 0.034 * build, headH * 0.3, seg), mat, 0, neckY - hipY + headH * 0.12, 0);
  const head = new THREE.Group();
  head.position.y = neckY - hipY;
  torso.add(head);
  const skullR = headH * 0.5;
  const skull = add(head, sphereGeo(skullR, seg + 4), mat, 0, headH * 0.42, 0);
  skull.scale.set(0.78, 1.02, 0.88);
  const jaw = add(head, sphereGeo(skullR * 0.72, seg), mat, 0, headH * 0.1, headH * 0.1);
  jaw.scale.set(0.82, 0.78, 0.9);
  const nose = add(head, sphereGeo(headH * 0.09, 8), mat, 0, headH * 0.34, headH * 0.42);
  nose.scale.set(0.7, 1.15, 0.9);
  const cap = new THREE.Mesh(
    sharedGeo(`cap${q(skullR)}:${seg}`, () =>
      new THREE.SphereGeometry(skullR * 1.04, seg + 4, Math.max(6, seg - 4), 0, Math.PI * 2, 0, Math.PI * 0.52),
    ),
    darkMat,
  );
  cap.position.set(0, headH * 0.46, -headH * 0.03);
  cap.scale.set(0.8, 1.02, 0.9);
  cap.rotation.x = -0.18;
  cap.castShadow = true;
  head.add(cap);
  for (const side of [-1, 1]) {
    const ear = add(head, sphereGeo(headH * 0.1, 8), mat, side * headH * 0.38, headH * 0.36, 0);
    ear.scale.set(0.35, 0.8, 0.55);
  }

  const makeArm = (side: -1 | 1) => {
    const arm = new THREE.Group();
    arm.position.set(side * (shoulderHalf + H * 0.035), shoulderY - hipY - H * 0.01, 0);
    torso.add(arm);
    add(arm, sphereGeo(H * 0.052 * build, seg), mat); // deltoid
    add(arm, limbGeo(H * 0.046 * build, H * 0.036 * build, upperArmLen, seg), mat);
    const fore = new THREE.Group();
    fore.position.y = -upperArmLen;
    arm.add(fore);
    add(fore, sphereGeo(H * 0.037 * build, seg), mat); // elbow
    add(fore, limbGeo(H * 0.037 * build, H * 0.027 * build, foreArmLen, seg), mat);
    const hand = add(fore, sphereGeo(H * 0.042, seg), mat, 0, -foreArmLen - H * 0.035, H * 0.008);
    hand.scale.set(0.72, 1.35, 0.42);
    return { arm, fore };
  };
  const { arm: armL, fore: foreL } = makeArm(-1);
  const { arm: armR, fore: foreR } = makeArm(1);

  const makeLeg = (side: -1 | 1) => {
    const leg = new THREE.Group();
    leg.position.set(side * hipHalf * 0.72, -H * 0.015, 0);
    hips.add(leg);
    add(leg, limbGeo(H * 0.074 * build, H * 0.052 * build, thighLen, seg), mat);
    const shin = new THREE.Group();
    shin.position.y = -thighLen;
    leg.add(shin);
    add(shin, sphereGeo(H * 0.05 * build, seg), mat); // knee
    add(shin, limbGeo(H * 0.052 * build, H * 0.033 * build, shinLen, seg), mat);
    const foot = new THREE.Group();
    foot.position.y = -shinLen;
    shin.add(foot);
    const shoe = add(foot, sphereGeo(H * 0.05, seg), darkMat, 0, -ankleY + H * 0.028, H * 0.045);
    shoe.scale.set(0.78, 0.52, 2.15);
    return { leg, shin, foot };
  };
  const { leg: legL, shin: shinL, foot: footL } = makeLeg(-1);
  const { leg: legR, shin: shinR, foot: footR } = makeLeg(1);

  const label = makeLabelSprite(name, color);
  label.position.y = H + 0.3;
  group.add(label);

  return {
    group, hips, torso, head, armL, armR, foreL, foreR,
    legL, legR, shinL, shinR, footL, footR, label,
    baseHipY: hipY, height: H, gaitPhase: 0, lastX: 0, lastZ: 0, lastT: -1,
  };
}

type JointPose = {
  hipsY: number;
  hips: [number, number, number]; torso: [number, number, number];
  head: [number, number, number];
  armL: [number, number, number]; armR: [number, number, number];
  foreL: [number, number, number]; foreR: [number, number, number];
  legL: [number, number, number]; legR: [number, number, number];
  shinL: [number, number, number]; shinR: [number, number, number];
  footL: [number, number, number]; footR: [number, number, number];
};

/** Joint targets for one pose. phase = gait phase (walk/run/wave),
 * speed = m/s for gait amplitude, time = wall clock for idle sway. */
function poseTargets(rig: ActorRig, pose: StagePose, phase: number, speed: number, time: number): JointPose {
  const H = rig.height;
  const p: JointPose = {
    hipsY: rig.baseHipY,
    hips: [0, 0, 0], torso: [0, 0, 0], head: [0, 0, 0],
    armL: [0, 0, 0.15], armR: [0, 0, -0.15],
    foreL: [-0.18, 0, 0.04], foreR: [-0.18, 0, -0.04],
    legL: [0, 0, 0.03], legR: [0, 0, -0.03],
    shinL: [0.04, 0, 0], shinR: [0.04, 0, 0],
    footL: [-0.04, 0, 0], footR: [-0.04, 0, 0],
  };
  if (pose === "walk" || pose === "run") {
    const run = pose === "run";
    const amp = Math.min(1, 0.35 + speed / (run ? 3.2 : 1.5));
    const swing = (run ? 0.95 : 0.62) * amp;
    const s = Math.sin(phase);
    const c = Math.cos(phase);
    p.legL = [s * swing, 0, 0.03];
    p.legR = [-s * swing, 0, -0.03];
    // Knee bends most while the leg swings through (recovery).
    p.shinL = [Math.max(0.06, -c * 0.5 + 0.35) * (run ? 1.5 : 1) * amp, 0, 0];
    p.shinR = [Math.max(0.06, c * 0.5 + 0.35) * (run ? 1.5 : 1) * amp, 0, 0];
    p.footL = [-(p.legL[0] + p.shinL[0]) * 0.55 + Math.max(0, c) * 0.35, 0, 0];
    p.footR = [-(p.legR[0] + p.shinR[0]) * 0.55 + Math.max(0, -c) * 0.35, 0, 0];
    p.armL = [-s * swing * 0.72, 0, 0.12];
    p.armR = [s * swing * 0.72, 0, -0.12];
    p.foreL = [-(run ? 1.15 : 0.55) - Math.max(0, -s) * 0.35, 0, 0.05];
    p.foreR = [-(run ? 1.15 : 0.55) - Math.max(0, s) * 0.35, 0, -0.05];
    p.hipsY = rig.baseHipY + Math.abs(Math.cos(phase)) * H * (run ? 0.045 : 0.02) - (run ? H * 0.02 : 0);
    p.hips = [0, s * 0.09, c * 0.045];
    p.torso = [run ? 0.34 : 0.09, -s * 0.11, 0];
    p.head = [run ? -0.26 : -0.05, s * 0.05, 0];
  } else if (pose === "sit") {
    p.hipsY = rig.baseHipY * 0.58;
    p.legL = [-1.5, 0, 0.09]; p.legR = [-1.5, 0, -0.09];
    p.shinL = [1.45, 0, 0]; p.shinR = [1.45, 0, 0];
    p.footL = [0.05, 0, 0]; p.footR = [0.05, 0, 0];
    p.torso = [0.1, 0, 0];
    p.armL = [-0.5, 0, 0.16]; p.armR = [-0.5, 0, -0.16];
    p.foreL = [-0.45, 0, 0]; p.foreR = [-0.45, 0, 0];
  } else if (pose === "crouch") {
    p.hipsY = rig.baseHipY * 0.52;
    p.legL = [-2.05, 0, 0.22]; p.legR = [-2.05, 0, -0.22];
    p.shinL = [2.15, 0, 0]; p.shinR = [2.15, 0, 0];
    p.footL = [-0.1, 0, 0]; p.footR = [-0.1, 0, 0];
    p.torso = [0.62, 0, 0];
    p.head = [-0.42, 0, 0];
    p.armL = [-0.85, 0, 0.2]; p.armR = [-0.85, 0, -0.2];
    p.foreL = [-0.25, 0, 0]; p.foreR = [-0.25, 0, 0];
  } else if (pose === "lie" || pose === "fall") {
    const fall = pose === "fall";
    p.hipsY = H * 0.14;
    p.hips = [fall ? -1.35 : -1.52, fall ? 0.25 : 0, fall ? 0.18 : 0];
    p.torso = [0.06, 0, 0];
    p.head = [0.35, fall ? 0.5 : 0.12, 0];
    p.legL = [fall ? -0.25 : 0.04, 0, 0.1];
    p.legR = [fall ? 0.3 : -0.03, 0, -0.08];
    p.shinL = [fall ? 0.55 : 0.08, 0, 0];
    p.shinR = [fall ? 0.15 : 0.05, 0, 0];
    p.armL = [fall ? -2.4 : -0.25, 0, 0.75];
    p.armR = [fall ? 0.6 : 0.2, 0, -0.85];
    p.foreL = [fall ? -0.5 : -0.9, 0, 0];
    p.foreR = [-0.3, 0, 0];
  } else if (pose === "point") {
    p.armR = [-1.52, 0, -0.04];
    p.foreR = [-0.04, 0, 0];
    p.armL = [0.18, 0, 0.22];
    p.torso = [0.04, -0.22, 0];
    p.head = [0, 0.18, 0];
    p.legL = [0.12, 0, 0.05]; p.legR = [-0.14, 0, -0.05];
  } else if (pose === "wave") {
    p.armR = [-0.25, 0, -2.75];
    p.foreR = [0, 0, Math.sin(time * 7) * 0.55 - 0.25];
    p.head = [0, 0.1, 0.09];
    p.torso = [0, -0.08, -0.04];
  } else if (pose === "crossArms") {
    p.armL = [-0.62, 0.55, 0.28];
    p.armR = [-0.72, -0.55, -0.28];
    p.foreL = [-1.15, 0, -1.15];
    p.foreR = [-1.15, 0, 1.15];
    p.torso = [-0.05, 0.06, 0];
    p.head = [0.06, -0.14, 0];
    p.legL = [0.06, 0, 0.14]; p.legR = [-0.06, 0, -0.14];
  } else if (pose === "fight") {
    p.hipsY = rig.baseHipY * 0.9;
    p.hips = [0.08, 0.42, 0];
    p.torso = [0.3, 0.3, 0];
    p.head = [-0.18, -0.35, 0];
    p.armL = [-1.05, 0.25, 0.35];
    p.foreL = [-1.85, 0, 0];
    p.armR = [-0.75, -0.2, -0.4];
    p.foreR = [-2.05, 0, 0];
    p.legL = [-0.55, 0, 0.12]; p.legR = [0.5, 0, -0.12];
    p.shinL = [0.7, 0, 0]; p.shinR = [0.45, 0, 0];
    p.footL = [-0.15, 0, 0]; p.footR = [0.5, 0, 0];
  } else if (pose === "lookBack") {
    p.torso = [0, 0.55, 0];
    p.head = [0, 0.85, 0.06];
    p.armL = [0.25, 0, 0.3];
    p.armR = [-0.35, 0, -0.18];
    p.foreR = [-0.7, 0, 0];
    p.legL = [0.16, 0, 0.05]; p.legR = [-0.18, 0, -0.05];
    p.shinR = [0.3, 0, 0];
  } else if (pose === "bend") {
    p.hipsY = rig.baseHipY * 0.94;
    p.torso = [1.05, 0, 0];
    p.head = [-0.55, 0, 0];
    p.armR = [-1.15, 0, -0.12];
    p.foreR = [-0.12, 0, 0];
    p.armL = [0.35, 0, 0.3];
    p.legL = [0.1, 0, 0.06]; p.legR = [-0.22, 0, -0.06];
    p.shinL = [0.12, 0, 0]; p.shinR = [0.35, 0, 0];
  } else if (pose === "fly") {
    p.hipsY = rig.baseHipY * 1.02;
    p.hips = [1.22, 0, 0];
    p.torso = [0.12, 0, 0];
    p.head = [-1.12, 0, 0];
    p.armL = [0.95, 0, 0.5];
    p.armR = [0.95, 0, -0.5];
    p.foreL = [0.18, 0, 0.1];
    p.foreR = [0.18, 0, -0.1];
    p.legL = [0.14, 0, 0.05]; p.legR = [-0.05, 0, -0.05];
    p.shinL = [0.18, 0, 0]; p.shinR = [0.06, 0, 0];
    p.footL = [0.7, 0, 0]; p.footR = [0.7, 0, 0];
  } else {
    // Idle stand: weight on one leg, faint breathing sway.
    const sway = Math.sin(time * 1.6) * 0.012;
    p.hips = [0, 0, 0.035 + sway];
    p.torso = [0.02, 0.05, -0.03];
    p.head = [0, Math.sin(time * 0.5) * 0.06, 0];
    p.legL = [0.03, 0, 0.05]; p.legR = [-0.05, 0, -0.09];
    p.shinR = [0.14, 0, 0];
  }
  return p;
}

const JOINTS = [
  "hips", "torso", "head", "armL", "armR", "foreL", "foreR",
  "legL", "legR", "shinL", "shinR", "footL", "footR",
] as const;

function poseActor(
  rig: ActorRig,
  pose: StagePose,
  phase: number,
  speed = 0,
  time = 0,
  blendPose?: StagePose,
  blend = 0,
) {
  const a = poseTargets(rig, pose, phase, speed, time);
  const b = blendPose && blend > 0 ? poseTargets(rig, blendPose, phase, speed, time) : null;
  const k = b ? Math.min(1, Math.max(0, blend)) : 0;
  rig.hips.position.y = a.hipsY + ((b?.hipsY ?? a.hipsY) - a.hipsY) * k;
  for (const joint of JOINTS) {
    const target = rig[joint];
    const va = a[joint] ?? [0, 0, 0];
    const vb = b?.[joint] ?? va;
    target.rotation.set(
      va[0] + (vb[0] - va[0]) * k,
      va[1] + (vb[1] - va[1]) * k,
      va[2] + (vb[2] - va[2]) * k,
    );
  }
}

function buildProp(prop: StageProp): THREE.Group {
  const mat = clay(prop.color);
  const g = new THREE.Group();
  const add = (mesh: THREE.Mesh, x = 0, y = 0, z = 0) => {
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    g.add(mesh);
    return mesh;
  };
  switch (prop.kind) {
    case "box":
      add(new THREE.Mesh(new THREE.BoxGeometry(1.1, 1.1, 1.1), mat), 0, 0.55);
      break;
    case "wall":
      add(new THREE.Mesh(new THREE.BoxGeometry(4.4, 2.9, 0.18), mat), 0, 1.45);
      break;
    case "cylinder":
      add(
        new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.36, 3.1, 20), mat),
        0,
        1.55,
      );
      break;
    case "sphere":
      add(new THREE.Mesh(new THREE.SphereGeometry(0.62, 24, 18), mat), 0, 0.62);
      break;
    case "table": {
      add(new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.09, 0.95), mat), 0, 0.76);
      for (const [x, z] of [
        [-0.85, -0.38],
        [0.85, -0.38],
        [-0.85, 0.38],
        [0.85, 0.38],
      ] as const) {
        add(
          new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.76, 8), mat),
          x,
          0.38,
          z,
        );
      }
      break;
    }
    case "tree": {
      add(
        new THREE.Mesh(
          new THREE.CylinderGeometry(0.09, 0.13, 1.5, 10),
          clay("#6b5744"),
        ),
        0,
        0.75,
      );
      const leaf = clay("#7fae7a");
      add(new THREE.Mesh(new THREE.SphereGeometry(0.85, 18, 14), leaf), 0, 2.1);
      add(new THREE.Mesh(new THREE.SphereGeometry(0.6, 16, 12), leaf), 0.5, 1.7, 0.2);
      add(new THREE.Mesh(new THREE.SphereGeometry(0.55, 16, 12), leaf), -0.5, 1.8, -0.15);
      break;
    }
    case "car": {
      const body = add(
        new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.52, 4.1), mat),
        0,
        0.52,
      );
      body.geometry.translate(0, 0, 0);
      add(new THREE.Mesh(new THREE.BoxGeometry(1.55, 0.48, 2.1), clay("#2c2e35")), 0, 1.0, -0.15);
      const wheel = clay("#17181c");
      for (const [x, z] of [
        [-0.82, 1.35],
        [0.82, 1.35],
        [-0.82, -1.35],
        [0.82, -1.35],
      ] as const) {
        const w = add(
          new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.34, 0.22, 18), wheel),
          x,
          0.34,
          z,
        );
        w.rotation.z = Math.PI / 2;
      }
      break;
    }
    case "rock": {
      const peak = add(
        new THREE.Mesh(new THREE.ConeGeometry(1.15, 5.2, 7), mat),
        0,
        2.6,
      );
      peak.rotation.y = 0.4;
      const shoulder = add(
        new THREE.Mesh(new THREE.ConeGeometry(0.75, 3.1, 6), mat),
        0.85,
        1.55,
        0.35,
      );
      shoulder.rotation.z = -0.14;
      add(new THREE.Mesh(new THREE.ConeGeometry(0.5, 1.9, 6), mat), -0.8, 0.95, -0.2);
      break;
    }
    case "stairs": {
      for (let i = 0; i < 5; i++) {
        add(
          new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.18, 0.34), mat),
          0,
          0.09 + i * 0.18,
          0.68 - i * 0.34,
        );
      }
      break;
    }
    case "arch": {
      add(new THREE.Mesh(new THREE.BoxGeometry(0.42, 3.4, 0.42), mat), -1.3, 1.7);
      add(new THREE.Mesh(new THREE.BoxGeometry(0.42, 3.4, 0.42), mat), 1.3, 1.7);
      add(new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.5, 0.5), mat), 0, 3.55);
      const arc = add(
        new THREE.Mesh(
          new THREE.TorusGeometry(1.3, 0.14, 10, 24, Math.PI),
          mat,
        ),
        0,
        2.1,
      );
      arc.rotation.z = 0;
      break;
    }
    case "bridge": {
      add(new THREE.Mesh(new THREE.BoxGeometry(6.4, 0.28, 1.7), mat), 0, 1.05);
      for (const z of [-0.78, 0.78]) {
        add(new THREE.Mesh(new THREE.BoxGeometry(6.4, 0.09, 0.09), mat), 0, 1.72, z);
        for (let i = 0; i < 7; i++) {
          add(
            new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.55, 8), mat),
            -3 + i,
            1.45,
            z,
          );
        }
      }
      for (const x of [-2.4, 2.4]) {
        add(new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.0, 1.5), mat), x, 0.5);
      }
      break;
    }
    case "tower": {
      add(
        new THREE.Mesh(new THREE.CylinderGeometry(0.85, 1.15, 5.6, 14), mat),
        0,
        2.8,
      );
      add(new THREE.Mesh(new THREE.ConeGeometry(1.25, 1.7, 14), clay("#3a3d45")), 0, 6.45);
      add(
        new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.8, 0.08), clay("#2c2e35")),
        0,
        4.4,
        0.92,
      );
      break;
    }
    case "boat": {
      const hull = add(
        new THREE.Mesh(new THREE.CylinderGeometry(0.85, 0.35, 4.6, 10), mat),
        0,
        0.55,
      );
      hull.rotation.x = Math.PI / 2;
      hull.scale.set(1, 1, 0.72);
      add(new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.14, 4.2), mat), 0, 0.95);
      add(
        new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 3.4, 8), clay("#6b5744")),
        0,
        2.6,
        0.2,
      );
      const sail = add(
        new THREE.Mesh(new THREE.ConeGeometry(1.05, 2.6, 4), clay("#e8e4da")),
        0.55,
        2.75,
        0.2,
      );
      sail.scale.set(0.16, 1, 1);
      sail.rotation.y = Math.PI / 4;
      break;
    }
    case "cone":
      add(new THREE.Mesh(new THREE.ConeGeometry(1.5, 2.2, 18), mat), 0, 1.1);
      break;
    case "door": {
      // Real door 0.95 x 2.1m in a frame: the scale reference a
      // person walks through without ducking or clipping.
      const frame = clay("#3a3d45");
      add(new THREE.Mesh(new THREE.BoxGeometry(0.09, 2.16, 0.14), frame), -0.52, 1.08);
      add(new THREE.Mesh(new THREE.BoxGeometry(0.09, 2.16, 0.14), frame), 0.52, 1.08);
      add(new THREE.Mesh(new THREE.BoxGeometry(1.13, 0.09, 0.14), frame), 0, 2.16);
      add(new THREE.Mesh(new THREE.BoxGeometry(0.92, 2.08, 0.06), mat), 0, 1.04);
      add(new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 8), frame), 0.36, 1.02, 0.07);
      break;
    }
    case "chair": {
      // Seat height 0.45m matches the sit pose's hip height.
      add(new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.06, 0.46), mat), 0, 0.45);
      add(new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.55, 0.06), mat), 0, 0.78, -0.21);
      for (const [x, z] of [[-0.2, -0.19], [0.2, -0.19], [-0.2, 0.19], [0.2, 0.19]] as const) {
        add(new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.45, 8), mat), x, 0.225, z);
      }
      break;
    }
    case "lamp": {
      add(new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.06, 3.4, 10), clay("#3a3d45")), 0, 1.7);
      const arm = add(new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.9, 8), clay("#3a3d45")), 0.4, 3.42);
      arm.rotation.z = Math.PI / 2.25;
      add(new THREE.Mesh(new THREE.SphereGeometry(0.14, 14, 10), mat), 0.78, 3.55);
      break;
    }
    case "building": {
      add(new THREE.Mesh(new THREE.BoxGeometry(3.4, 6.4, 3), mat), 0, 3.2);
      const win = clay("#3a3d45");
      for (let floor = 0; floor < 5; floor++) {
        for (let col = 0; col < 3; col++) {
          add(
            new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.8, 0.06), win),
            -1.05 + col * 1.05,
            1.1 + floor * 1.15,
            1.52,
          );
        }
      }
      break;
    }
  }
  g.position.set(prop.x, prop.y ?? 0, prop.z);
  g.rotation.y = (prop.rotY * Math.PI) / 180;
  // The plan's sx/sz stretch one primitive into counters, facades,
  // dunes…; userData keeps the base scale for the build reveal.
  g.scale.set(prop.scale * (prop.sx ?? 1), prop.scale, prop.scale * (prop.sz ?? 1));
  g.userData.baseScale = g.scale.clone();
  return g;
}

/** A visible camera in the 3D view: body, lens, frustum cone (+z). */
function buildCameraRig(active: boolean): THREE.Group {
  const g = new THREE.Group();
  const bodyMat = clay(active ? "#38bdf8" : "#4a4d57");
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.26, 0.52), bodyMat);
  body.castShadow = true;
  g.add(body);
  const lens = new THREE.Mesh(
    new THREE.CylinderGeometry(0.1, 0.13, 0.24, 16),
    clay("#17181c"),
  );
  lens.rotation.x = Math.PI / 2;
  lens.position.z = 0.36;
  g.add(lens);
  const cone = new THREE.Mesh(
    new THREE.ConeGeometry(0.85, 2.1, 24, 1, true),
    new THREE.MeshBasicMaterial({
      color: active ? "#38bdf8" : "#8e929c",
      transparent: true,
      opacity: active ? 0.16 : 0.07,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  cone.rotation.x = -Math.PI / 2;
  cone.position.z = 1.5;
  g.add(cone);
  const handle = new THREE.Mesh(
    new THREE.BoxGeometry(0.08, 0.16, 0.3),
    bodyMat,
  );
  handle.position.y = 0.2;
  g.add(handle);
  return g;
}

function smoothstep(v: number): number {
  const t = Math.min(1, Math.max(0, v));
  return t * t * (3 - 2 * t);
}

/** Camera pose at time t from keyframes (eased segment lerp). */
function cameraAt(cam: StageCamera, t: number): StageCamKey {
  const keys = [...cam.keys].sort((a, b) => a.t - b.t);
  const first = keys[0] ?? camKey(0, 0, 2.2, 8.5);
  if (t <= first.t) return first;
  const last = keys[keys.length - 1] ?? first;
  if (t >= last.t) return last;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (!a || !b || t < a.t || t > b.t) continue;
    const k = smoothstep((t - a.t) / Math.max(0.001, b.t - a.t));
    const lerp = (u: number, v: number) => u + (v - u) * k;
    return {
      t,
      x: lerp(a.x, b.x),
      y: lerp(a.y, b.y),
      z: lerp(a.z, b.z),
      tx: lerp(a.tx, b.tx),
      ty: lerp(a.ty, b.ty),
      tz: lerp(a.tz, b.tz),
      fov: lerp(a.fov, b.fov),
    };
  }
  return last;
}

function actorAt(actor: StageActor, t: number, duration: number) {
  const y0 = actor.y ?? 0;
  const still = (x: number, z: number, y: number, rotY: number, pose: StagePose) => ({
    x, z, y, rotY, moving: false, pose, speed: 0,
    blendPose: undefined as StagePose | undefined, blend: 0,
  });
  // Model-planned action timeline: interpolate between path keys.
  // Pose comes from the segment's starting key and blends into the
  // next key's pose over the last 0.35s, so walk->stand / stand->sit
  // settle instead of snapping. Speed (m/s, eased derivative) drives
  // gait amplitude/frequency and auto walk-vs-run.
  if (actor.path?.length) {
    const keys = [...actor.path].sort((a, b) => a.t - b.t);
    const first = keys[0];
    const last = keys[keys.length - 1];
    if (!first || !last) return still(actor.x, actor.z, y0, actor.rotY, actor.pose);
    if (t <= first.t) return still(first.x, first.z, first.y, first.rotY, first.pose);
    if (t >= last.t) return still(last.x, last.z, last.y, last.rotY, last.pose);
    for (let i = 0; i < keys.length - 1; i++) {
      const a = keys[i];
      const b = keys[i + 1];
      if (!a || !b || t < a.t || t > b.t) continue;
      const segDur = Math.max(0.001, b.t - a.t);
      const u = (t - a.t) / segDur;
      const k = smoothstep(u);
      const lerp = (m: number, n: number) => m + (n - m) * k;
      let dRot = b.rotY - a.rotY;
      while (dRot > 180) dRot -= 360;
      while (dRot < -180) dRot += 360;
      const dist = Math.hypot(b.x - a.x, b.z - a.z);
      const moving = dist > 0.05;
      const speed = moving ? (dist / segDur) * 6 * u * (1 - u) * 1.0 + (dist / segDur) * 0.25 : 0;
      let rotY = a.rotY + dRot * k;
      // Locomotion faces travel direction unless the plan clearly
      // asks for a deliberate angle (backward/sideways walk <=75deg).
      if (moving && (a.pose === "walk" || a.pose === "run" || a.pose === "stand")) {
        const desired = (Math.atan2(b.x - a.x, b.z - a.z) * 180) / Math.PI;
        let diff = desired - rotY;
        while (diff > 180) diff -= 360;
        while (diff < -180) diff += 360;
        if (Math.abs(diff) > 75) rotY = desired;
      }
      let pose = a.pose;
      if (moving && pose === "stand") pose = speed > 2.1 ? "run" : "walk";
      if (moving && pose === "walk" && speed > 2.6) pose = "run";
      const blendWindow = Math.min(0.35, segDur * 0.4);
      const blend =
        b.pose !== pose && b.t - t < blendWindow
          ? smoothstep(1 - (b.t - t) / blendWindow)
          : 0;
      return {
        x: lerp(a.x, b.x), z: lerp(a.z, b.z), y: lerp(a.y, b.y),
        rotY, moving, pose, speed,
        blendPose: blend > 0 ? b.pose : undefined, blend,
      };
    }
    return still(last.x, last.z, last.y, last.rotY, last.pose);
  }
  if (actor.x2 == null || actor.z2 == null) {
    return still(actor.x, actor.z, y0, actor.rotY, actor.pose);
  }
  const u = Math.min(1, Math.max(0, t / Math.max(0.001, duration)));
  const k = smoothstep(u);
  const dx = actor.x2 - actor.x;
  const dz = actor.z2 - actor.z;
  const dist = Math.hypot(dx, dz);
  const moving = dist > 0.05 && u > 0 && u < 1;
  const speed = moving ? (dist / Math.max(0.001, duration)) * (6 * u * (1 - u) + 0.25) : 0;
  const rotY = dist > 0.05 ? (Math.atan2(dx, dz) * 180) / Math.PI : actor.rotY;
  let pose = actor.pose;
  if (moving && pose === "stand") pose = speed > 2.1 ? "run" : "walk";
  return {
    x: actor.x + dx * k, z: actor.z + dz * k,
    y: y0 + ((actor.y2 ?? y0) - y0) * k,
    rotY, moving, pose, speed,
    blendPose: undefined as StagePose | undefined, blend: 0,
  };
}

/**
 * Camera pose at time t. With a storyboard, the shot covering t
 * owns the camera and cuts are hard (no interpolation across a
 * cut — that is what makes it a storyboard, not one long move).
 * Without shots, the active camera's keys drive the move.
 */
function cameraPoseAt(scene: StageScene, t: number): StageCamKey | null {
  const shots = scene.shots ?? [];
  if (shots.length) {
    const shot =
      shots.find((sh) => t >= sh.start && t < sh.end) ??
      shots[shots.length - 1];
    const cam = scene.cameras.find((c) => c.id === shot?.cameraId);
    if (cam) return cameraAt(cam, t);
  }
  const cam =
    scene.cameras.find((c) => c.id === scene.activeCameraId) ??
    scene.cameras[0];
  return cam ? cameraAt(cam, t) : null;
}

// -------------------------------------------------------------- component

export type StageExportKind = "image" | "video" | "gen" | "shots" | "stage" | "depth";

/** A library asset the user can attach as the character reference. */
export interface StageCharacterAsset {
  id: number;
  name: string;
  blobKey: string;
  url: string;
  collection: string;
}

interface Props {
  initialScene: StageScene;
  onClose: (scene: StageScene) => void;
  /**
   * 用到画布： blobs are [screenshot] / [previs video] / one frame
   * per storyboard shot; "gen" carries the recorded previs video
   * plus the optionally picked character reference asset.
   */
  onExport: (
    kind: StageExportKind,
    scene: StageScene,
    blobs: Blob[],
    character?: StageCharacterAsset | null,
  ) => void;
  /**
   * Default home for a finished previs: save the animation (scene
   * document + camera-frame cover) into the 素材库, creating no
   * canvas node. Called automatically when planning/building
   * finishes, and from the explicit 保存到素材库 button.
   */
  onSaveToLibrary?: (
    scene: StageScene,
    coverBlob: Blob | null,
  ) => Promise<void>;
  /** 素材库 entries for the character-reference picker. */
  assets?: StageCharacterAsset[];
  /** External platforms; text-capable ones can run the LLM planner. */
  providers?: ProviderEntry[];
  /** Shot description handed in from the home screen: plan on open. */
  initialDescription?: string;
  initialProviderId?: number | null;
  /**
   * Fired once the handed-in description has actually started
   * planning, so the parent can drop its pending hand-off — without
   * this, reopening the same stage node later would re-plan over
   * the scene the user already has.
   */
  onAutoPlanConsumed?: () => void;
  /**
   * Crash/reload recovery: an unfinished or finished-but-unsaved
   * build restored on open. Unfinished resumes planning from the
   * batch it stopped at; done replays and saves to the 素材库.
   */
  initialResume?: StageRecovery | null;
}

/** Visible planning pipeline: model planning -> three.js building -> done. */
type PlanPhase = "idle" | "planning" | "building" | "done" | "error";

export function Stage3D({
  initialScene,
  onClose,
  onExport,
  onSaveToLibrary,
  providers = [],
  initialDescription,
  initialProviderId,
  onAutoPlanConsumed,
  initialResume,
}: Props) {
  const [scene, setScene] = useState<StageScene>(initialScene);
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  // Director (3D overview + camera PiP) is the home view: you watch
  // blocking, camera rigs and trajectories in 3D while the PiP
  // window shows what the shot camera actually frames.
  const [viewMode, setViewMode] = useState<"director" | "camera">("director");
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const [playing, setPlaying] = useState(false);
  const playingRef = useRef(false);
  const [time, setTime] = useState(0);
  const timeRef = useRef(0);
  const seekRef = useRef((t: number) => {
    const clamped = Math.max(0, t);
    timeRef.current = clamped;
    setTime(clamped);
  });
  const [recording, setRecording] = useState(false);
  const [librarySave, setLibrarySave] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [notice, setNotice] = useState<string | null>(null);
  // LLM scene planner （自然语言搭景）: description in, structured
  // white-model scene out — Muse built-in by default, or a text
  // model from the user's external provider configs.
  const [description, setDescription] = useState(
    initialResume?.description ?? initialDescription ?? "",
  );
  // WebGL context epoch: bumped to rebuild the renderer on a fresh
  // canvas after a context loss instead of dying with it.
  const [glEpoch, setGlEpoch] = useState(0);
  const [glLost, setGlLost] = useState(false);
  const planJobIdRef = useRef<string | null>(initialResume?.jobId ?? null);
  // A handed-in description starts in "planning", never idle: the
  // home-screen send must visibly be building from the first frame,
  // not sit on an empty floor waiting for a second click. The
  // mount effect below fires the actual request (with a watchdog
  // retry if that first fire is ever missed).
  const [planPhase, setPlanPhase] = useState<PlanPhase>(
    initialResume?.status === "done"
      ? "done"
      : initialResume || initialDescription?.trim()
        ? "planning"
        : "idle",
  );
  const planning = planPhase === "planning" || planPhase === "building";
  const [planElapsed, setPlanElapsed] = useState(0);
  const [planError, setPlanError] = useState<{
    message: string;
    description: string;
    providerId: number | null;
    // Streaming build: the failed job + completed batches, so
    // 「继续补齐」resumes from the failed batch and keeps every
    // piece already built instead of restarting from an empty stage.
    jobId: string | null;
    stage: number;
  } | null>(null);
  const [planStageLabel, setPlanStageLabel] = useState<string>("");
  const [planProviderId, setPlanProviderId] = useState<number | null>(
    initialResume?.providerId ?? initialProviderId ?? null,
  );
  const [planSummary, setPlanSummary] = useState<string | null>(
    initialResume?.status === "done"
      ? "已恢复上次搭建完成的动画，正在播放并存入素材库。"
      : initialResume
        ? `已恢复上次搭建进度（已完成 ${initialResume.stage}/4 步），接着搭。`
        : null,
  );
  // 修改历史：a snapshot of the scene before every AI edit /
  // rebuild, newest first, so any version can be rolled back to.
  const [history, setHistory] = useState<{ label: string; scene: string }[]>(
    initialResume?.history ?? [],
  );
  const historyRef = useRef(history);
  historyRef.current = history;
  const pushHistory = useCallback((label: string) => {
    const sc = sceneRef.current;
    if (!sc.actors.length && !sc.props.length) return;
    const entry = { label, scene: JSON.stringify(sc) };
    setHistory((prev) => {
      // Identical consecutive snapshots (same label + scene, e.g. a
      // double-fired edit) collapse into one entry.
      if (prev[0] && prev[0].label === entry.label && prev[0].scene === entry.scene) {
        return prev;
      }
      const next = [entry, ...prev].slice(0, 12);
      historyRef.current = next;
      return next;
    });
  }, []);
  const rollbackTo = useCallback(
    (entry: { label: string; scene: string }) => {
      pushHistory("回退前");
      const restored = parseStageScene(entry.scene);
      setScene(restored);
      seekRef.current(0);
      setPlanError(null);
      setPlanSummary(`已回退到「${entry.label}」，正在播放并存入素材库。`);
      setPanelMode("edit");
      // planPhase done re-triggers the library auto-save.
      setPlanPhase("done");
      playingRef.current = true;
      setPlaying(true);
    },
    [pushHistory],
  );
  // Prompt panel mode: build a new scene, or AI-edit the built one.
  const [panelMode, setPanelMode] = useState<"build" | "edit">(
    initialScene.actors.length ? "edit" : "build",
  );
  const [editInstruction, setEditInstruction] = useState("");
  // Piece-by-piece build: after the plan returns, every prop, shot,
  // actor and camera rig gets a slot in one ordered sequence and
  // rises/fades in on its slot, while the overlay reports
  // 正在搭建 X/Y：<piece name>. buildScheduleRef maps piece id ->
  // slot start (seconds after build start); the render tick reads
  // it, runPlan's loop drives the progress readout on the same
  // clock, so what the text says and what the 3D view shows agree.
  const buildStartRef = useRef(0);
  const buildScheduleRef = useRef<Map<string, number>>(new Map());
  const [buildProgress, setBuildProgress] = useState<{
    done: number;
    total: number;
    label: string;
  } | null>(null);
  // Which planning step is being built right now (0 理解场景 /
  // 1 拆分镜 / 2 人物走位 / 3 机位运镜); null outside building.
  const [planStep, setPlanStep] = useState<number | null>(null);
  const planPhaseRef = useRef<PlanPhase>(planPhase);
  planPhaseRef.current = planPhase;
  // In-flight / started guards as refs, not state closures: the
  // auto-plan effect captures runPlan from the mount render, and a
  // stale `planning` boolean there must never veto the one request
  // the user is waiting for.
  const planInFlightRef = useRef(false);
  const planStartedRef = useRef(false);
  const pipRef = useRef<HTMLDivElement | null>(null);
  // Character panel + helper visibility. Name tags show in director
  // view only; exports hide tags/grid/trajectories by default (the
  // updream previs tutorial's explicit warning), opt-in to include.
  const [selectedActorId, setSelectedActorId] = useState<string | null>(null);
  const [showLabels, setShowLabels] = useState(true);
  const showLabelsRef = useRef(true);
  showLabelsRef.current = showLabels;
  const [exportHelpers, setExportHelpers] = useState(false);
  const exportHelpersRef = useRef(false);
  exportHelpersRef.current = exportHelpers;
  const [drawMode, setDrawMode] = useState<"off" | "stroke" | "points">("off");
  const drawModeRef = useRef<"off" | "stroke" | "points">("off");
  drawModeRef.current = drawMode;
  const [drawPointCount, setDrawPointCount] = useState(0);
  const drawPointsRef = useRef<{ x: number; z: number }[]>([]);
  const textProviders = providers.filter((p) => p.config && p.supportsText);

  const mountRef = useRef<HTMLDivElement | null>(null);
  const threeRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene3d: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    floor: THREE.Mesh;
    grid: THREE.GridHelper;
    hemi: THREE.HemisphereLight;
    sun: THREE.DirectionalLight;
    actorRigs: Map<string, ActorRig>;
    propGroups: Map<string, THREE.Group>;
    /** Camera rigs + trajectory lines (director view only). */
    rigGroup: THREE.Group;
    camRigs: Map<string, THREE.Group>;
    /** Actor blocking path lines (director view only). */
    pathGroup: THREE.Group;
    pipCamera: THREE.PerspectiveCamera;
    orbit: { theta: number; phi: number; radius: number; tx: number; ty: number; tz: number };
  } | null>(null);

  const shots = scene.shots ?? [];
  const currentShot =
    shots.find((sh) => time >= sh.start && time < sh.end) ??
    shots[shots.length - 1];
  const currentShotIndex = currentShot ? shots.indexOf(currentShot) : -1;
  const isEmptyStage = !scene.actors.length && !scene.props.length;
  const planEngineLabel =
    planProviderId != null
      ? (textProviders.find((p) => p.config?.id === planProviderId)?.config
          ?.name ?? "外部文本模型")
      : "Muse 内置模型";
  const patchScene = useCallback((patch: Partial<StageScene>) => {
    setScene((prev) => ({ ...prev, ...patch }));
    setLibrarySave((prev) => (prev === "saved" ? "idle" : prev));
  }, []);

  // ---- manual character editing (right rail) -------------------------------
  const selectedActor =
    scene.actors.find((a) => a.id === selectedActorId) ?? scene.actors[0] ?? null;
  const patchActor = useCallback((id: string, patch: Partial<StageActor>) => {
    setScene((prev) => ({
      ...prev,
      actors: prev.actors.map((a) => (a.id === id ? { ...a, ...patch } : a)),
    }));
    setLibrarySave((prev) => (prev === "saved" ? "idle" : prev));
  }, []);
  const patchActorBody = useCallback(
    (id: string, patch: Partial<StageActorBody>) => {
      setScene((prev) => ({
        ...prev,
        actors: prev.actors.map((a) => {
          if (a.id !== id) return a;
          const body = { ...actorBody(a), ...patch };
          return { ...a, body, scale: body.height / 1.72 };
        }),
      }));
      setLibrarySave((prev) => (prev === "saved" ? "idle" : prev));
    },
    [],
  );
  /** Set a pose at the current timeline moment (keyframe insert). */
  const applyPoseAtTime = useCallback(
    (actor: StageActor, pose: StagePose) => {
      const sc = sceneRef.current;
      const t = Math.round(timeRef.current * 20) / 20;
      const at = actorAt(actor, t, sc.duration);
      const base: StageActorKey[] = actor.path?.length
        ? [...actor.path]
        : [
            { t: 0, x: actor.x, z: actor.z, y: actor.y ?? 0, rotY: actor.rotY, pose: actor.pose },
            ...(actor.x2 != null && actor.z2 != null
              ? [{ t: sc.duration, x: actor.x2, z: actor.z2, y: actor.y2 ?? actor.y ?? 0, rotY: at.rotY, pose: actor.pose }]
              : []),
          ];
      const key: StageActorKey = { t, x: at.x, z: at.z, y: at.y, rotY: at.rotY, pose };
      const existing = base.findIndex((k) => Math.abs(k.t - t) < 0.03);
      if (existing >= 0) base[existing] = { ...base[existing], ...key } as StageActorKey;
      else base.push(key);
      base.sort((a, b) => a.t - b.t);
      patchActor(actor.id, { pose, path: base.slice(0, 16) });
      setNotice(`${actor.name} 在 ${t.toFixed(1)}s 设为「${POSE_LABELS[pose]}」`);
    },
    [patchActor],
  );
  const addActor = useCallback(() => {
    const sc = sceneRef.current;
    const colors = ["#ffb020", "#4da3ff", "#ff6b6b", "#51cf66", "#b197fc", "#63e6be"];
    const i = sc.actors.length;
    const actor: StageActor = {
      id: uid(),
      name: `演员 ${i + 1}`,
      x: (i % 3 - 1) * 1.6, z: 0.5, y: 0, x2: null, z2: null, y2: null,
      rotY: 0,
      color: colors[i % colors.length] ?? "#ffb020",
      scale: 1,
      body: { height: 1.76, build: 1, shoulder: 1.08, hip: 0.92, headRatio: 7.5 },
      pose: "stand",
      path: [{ t: 0, x: (i % 3 - 1) * 1.6, z: 0.5, y: 0, rotY: 0, pose: "stand" }],
    };
    patchScene({ actors: [...sc.actors, actor] });
    setSelectedActorId(actor.id);
  }, [patchScene]);
  /** Turn drawn ground points into a blocking path with keyframes. */
  const applyTrajectory = useCallback(
    (actorId: string, points: { x: number; z: number }[]) => {
      const sc = sceneRef.current;
      const actor = sc.actors.find((a) => a.id === actorId);
      if (!actor || points.length < 2) return;
      // Resample by arc length to at most 7 movement keys.
      const cum = [0];
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        if (!a || !b) continue;
        cum.push((cum[i - 1] ?? 0) + Math.hypot(b.x - a.x, b.z - a.z));
      }
      const total = cum[cum.length - 1] ?? 0;
      if (total < 0.3) {
        setNotice("轨迹太短，画长一点再松手");
        return;
      }
      const moveEnd = sc.duration * 0.92;
      const speed = total / moveEnd;
      const pose: StagePose = speed > 2.1 ? "run" : "walk";
      const keyCount = Math.min(7, Math.max(2, Math.round(total / 1.2) + 1));
      const keys: StageActorKey[] = [];
      for (let i = 0; i < keyCount; i++) {
        const d = (total * i) / (keyCount - 1);
        let j = 1;
        while (j < cum.length - 1 && (cum[j] ?? 0) < d) j++;
        const segLen = Math.max(0.001, (cum[j] ?? 0) - (cum[j - 1] ?? 0));
        const f = Math.min(1, Math.max(0, (d - (cum[j - 1] ?? 0)) / segLen));
        const a = points[j - 1] ?? points[0] ?? { x: 0, z: 0 };
        const b = points[j] ?? a;
        const x = a.x + (b.x - a.x) * f;
        const z = a.z + (b.z - a.z) * f;
        const rotY = (Math.atan2(b.x - a.x, b.z - a.z) * 180) / Math.PI;
        keys.push({ t: (moveEnd * i) / (keyCount - 1), x, z, y: 0, rotY, pose });
      }
      const last = keys[keys.length - 1] ?? { t: sc.duration, x: 0, z: 0, y: 0, rotY: 0, pose };
      keys.push({ ...last, t: sc.duration, pose: "stand" });
      patchActor(actorId, {
        x: keys[0]?.x ?? actor.x, z: keys[0]?.z ?? actor.z, y: 0,
        x2: last.x, z2: last.z, y2: 0,
        rotY: keys[0]?.rotY ?? actor.rotY, pose, path: keys,
      });
      setNotice(`${actor.name} 轨迹已生成：${total.toFixed(1)} 米 · ${POSE_LABELS[pose]} · ${keys.length} 个关键帧`);
      seekRef.current(0);
      playingRef.current = true;
      setPlaying(true);
    },
    [patchActor],
  );
  /** Preset camera move on the current shot (whitebox-stage style). */
  const applyCameraPreset = useCallback(
    (kind: "push" | "pull" | "orbit" | "track" | "rise" | "follow") => {
      const sc = sceneRef.current;
      const shot = (sc.shots ?? []).find(
        (sh) => timeRef.current >= sh.start && timeRef.current < sh.end,
      ) ?? sc.shots?.[0];
      const camId = shot?.cameraId ?? sc.activeCameraId;
      const start = shot?.start ?? 0;
      const end = shot?.end ?? sc.duration;
      const centroid = (t: number) => {
        if (!sc.actors.length) return { x: 0, z: 0 };
        const pts = sc.actors.map((a) => actorAt(a, t, sc.duration));
        return {
          x: pts.reduce((sum, p) => sum + p.x, 0) / pts.length,
          z: pts.reduce((sum, p) => sum + p.z, 0) / pts.length,
        };
      };
      const c0 = centroid(start);
      const c1 = centroid(end);
      const mk = (t: number, x: number, y: number, z: number, c: { x: number; z: number }): StageCamKey => ({
        t, x, y, z, tx: c.x, ty: 1.05, tz: c.z, fov: 42,
      });
      let keys: StageCamKey[];
      if (kind === "push") keys = [mk(start, c0.x, 1.7, c0.z + 7.5, c0), mk(end, c1.x, 1.55, c1.z + 3.6, c1)];
      else if (kind === "pull") keys = [mk(start, c0.x, 1.55, c0.z + 3.6, c0), mk(end, c1.x, 2.1, c1.z + 8.5, c1)];
      else if (kind === "orbit") keys = [
        mk(start, c0.x - 5.5, 1.9, c0.z + 4.5, c0),
        mk((start + end) / 2, c0.x, 1.9, c0.z + 7, c0),
        mk(end, c1.x + 5.5, 1.9, c1.z + 4.5, c1),
      ];
      else if (kind === "track") keys = [mk(start, c0.x - 3.2, 1.6, c0.z + 6, c0), mk(end, c1.x + 3.2, 1.6, c1.z + 6, c1)];
      else if (kind === "rise") keys = [mk(start, c0.x, 0.8, c0.z + 6.5, c0), mk(end, c1.x, 5.5, c1.z + 7.5, c1)];
      else keys = [mk(start, c0.x + 2.6, 1.7, c0.z + 5.5, c0), mk(end, c1.x + 2.6, 1.7, c1.z + 5.5, c1)];
      patchScene({
        cameras: sc.cameras.map((c) => (c.id === camId ? { ...c, keys } : c)),
        activeCameraId: camId,
      });
      const labels = { push: "推镜", pull: "拉镜", orbit: "环绕", track: "横移", rise: "升降", follow: "跟拍" } as const;
      setNotice(`当前镜头已设为「${labels[kind]}」预设运镜`);
      seekRef.current(start + 0.01);
      playingRef.current = true;
      setPlaying(true);
    },
    [patchScene],
  );
  // ---- three setup (once) -------------------------------------------------
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    });
    // Phones render the stage + PiP double-pass; a full 2x pixel
    // ratio plus 2048px shadows is what pushed the WebView GPU
    // process over the edge near the end of building. White-model
    // previs reads the same at 1.25x (small) / 1.75x (desktop),
    // and the double pass gets proportionally cheaper.
    const smallScreen = Math.min(window.innerWidth, window.innerHeight) < 640;
    renderer.setPixelRatio(
      Math.min(window.devicePixelRatio, smallScreen ? 1.25 : 1.75),
    );
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    mount.appendChild(renderer.domElement);
    renderer.domElement.style.display = "block";
    renderer.domElement.style.touchAction = "none";
    // GPU context loss (memory pressure) used to take the whole
    // page down with it. Catch it, keep the built scene in state,
    // and offer rebuilding the renderer on a fresh canvas.
    const onContextLost = (e: Event) => {
      e.preventDefault();
      recordCrashError("3D 预演台 WebGL context lost (GPU pressure)");
      playingRef.current = false;
      setPlaying(false);
      setGlLost(true);
    };
    renderer.domElement.addEventListener("webglcontextlost", onContextLost);

    const scene3d = new THREE.Scene();
    scene3d.background = new THREE.Color("#17191f");
    scene3d.fog = new THREE.Fog("#17191f", 18, 42);

    const camera = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100);

    const hemi = new THREE.HemisphereLight("#dfe6f2", "#2a2c33", 0.95);
    scene3d.add(hemi);
    const sun = new THREE.DirectionalLight("#fff2dd", 2.4);
    sun.position.set(6, 10, 4);
    sun.castShadow = true;
    sun.shadow.mapSize.set(smallScreen ? 1024 : 2048, smallScreen ? 1024 : 2048);
    sun.shadow.camera.left = -12;
    sun.shadow.camera.right = 12;
    sun.shadow.camera.top = 12;
    sun.shadow.camera.bottom = -12;
    scene3d.add(sun);
    const rim = new THREE.DirectionalLight("#7fb2ff", 0.8);
    rim.position.set(-7, 5, -8);
    scene3d.add(rim);

    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(16, 48),
      new THREE.MeshStandardMaterial({ color: "#22242b", roughness: 0.95 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    scene3d.add(floor);
    const grid = new THREE.GridHelper(24, 24, "#3d4049", "#2e3038");
    grid.position.y = 0.01;
    scene3d.add(grid);

    const state = {
      renderer,
      scene3d,
      camera,
      floor,
      grid,
      hemi,
      sun,
      actorRigs: new Map<string, ActorRig>(),
      propGroups: new Map<string, THREE.Group>(),
      rigGroup: new THREE.Group(),
      camRigs: new Map<string, THREE.Group>(),
      pathGroup: new THREE.Group(),
      pipCamera: new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100),
      orbit: { theta: 0.35, phi: 1.12, radius: 11, tx: 0, ty: 1, tz: 0 },
    };
    scene3d.add(state.rigGroup, state.pathGroup);
    threeRef.current = state;

    const resize = () => {
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(mount);

    let raf = 0;
    let last = performance.now();
    let lastUiTime = 0;
    let lastIdleSig = "";
    let lastIdleScene: unknown = null;
    // Tick-error latch: a scene that throws in render (e.g. during
    // the building reveal, where the idle-skip never engages) must
    // report once and stop, not setState 60x/second.
    let failedScene: unknown = null;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      try {
      const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
      last = now;
      const sc = sceneRef.current;
      if (failedScene === sc && !playingRef.current) return;
      if (playingRef.current) {
        let t = Math.max(0, timeRef.current + dt);
        if (t >= sc.duration) {
          t = sc.duration;
          playingRef.current = false;
          setPlaying(false);
        }
        timeRef.current = t;
        // Timeline UI at ~10fps, not 60: setTime re-renders this
        // whole panel tree, and doing that every frame while the
        // GPU double-renders stage+PiP starved the main thread.
        if (now - lastUiTime > 100 || t >= sc.duration) {
          lastUiTime = now;
          setTime(t);
        }
      }
      const t = timeRef.current;
      // Piece-by-piece build reveal: runPlan schedules every prop,
      // actor and camera rig at its own slot (buildScheduleRef);
      // each piece rises from below its resting spot while fading
      // in over ~0.45s, so the scene visibly assembles one block
      // at a time and the already-built part stays on screen.
      // Outside the building phase reveal is 1 and every transform
      // below writes the resting value, so nothing stays faded.
      const buildElapsed = buildStartRef.current
        ? (now - buildStartRef.current) / 1000
        : 99;
      const building =
        planPhaseRef.current === "building" ||
        planPhaseRef.current === "planning";
      // Idle skip: paused + not building + nothing moved since the
      // last rendered frame -> don't re-render the whole scene
      // (main + PiP double pass) 60x/second for a still picture.
      // Any orbit drag, scrub, scene patch, resize or view switch
      // changes the signature and renders immediately.
      if (!playingRef.current && !building) {
        const o = state.orbit;
        const sig = [
          t.toFixed(3),
          viewModeRef.current,
          o.theta.toFixed(4),
          o.phi.toFixed(4),
          o.radius.toFixed(3),
          o.tx.toFixed(3),
          o.ty.toFixed(3),
          o.tz.toFixed(3),
          mount.clientWidth,
          mount.clientHeight,
          sc.actors.length,
          showLabelsRef.current ? 1 : 0,
          sc.props.length,
          sc.cameras.length,
        ].join("|");
        if (sig === lastIdleSig && sc === lastIdleScene) return;
        lastIdleSig = sig;
        lastIdleScene = sc;
      } else {
        lastIdleSig = "";
        lastIdleScene = null;
      }
      const reveal = (id: string) => {
        if (!building) return 1;
        const startAt = buildScheduleRef.current.get(id);
        if (startAt == null) return 1;
        const k = Math.min(
          1,
          Math.max(0, (buildElapsed - startAt) / 0.45),
        );
        return 1 - Math.pow(1 - k, 3);
      };
      for (const prop of sc.props) {
        const group = state.propGroups.get(prop.id);
        const base = group?.userData.baseScale as THREE.Vector3 | undefined;
        if (!group || !base) continue;
        const r = reveal(prop.id);
        const s = 0.82 + 0.18 * r;
        group.scale.set(base.x * s, base.y * s, base.z * s);
        group.position.y = (prop.y ?? 0) - (1 - r) * 0.7;
        applyReveal(group, r);
      }
      // Actors. Gait phase accumulates from distance travelled, so
      // feet plant instead of sliding at any speed; scrubbing or a
      // cut resets the accumulator instead of spinning the legs.
      for (const actor of sc.actors) {
        const rig = state.actorRigs.get(actor.id);
        if (!rig) continue;
        const at = actorAt(actor, t, sc.duration);
        const r = reveal(actor.id);
        rig.group.position.set(at.x, at.y - (1 - r) * 0.7, at.z);
        rig.group.rotation.y = (at.rotY * Math.PI) / 180;
        rig.group.scale.setScalar(0.85 + 0.15 * r);
        applyReveal(rig.group, r);
        rig.label.visible =
          viewModeRef.current === "director" && showLabelsRef.current;
        if (rig.lastT >= 0 && t >= rig.lastT && t - rig.lastT < 0.5) {
          const travelled = Math.hypot(at.x - rig.lastX, at.z - rig.lastZ);
          if (travelled < 1.2) {
            const cycle = (at.pose === "run" ? 2.7 : 1.45) * (rig.height / 1.72);
            rig.gaitPhase += (travelled / Math.max(0.3, cycle)) * Math.PI * 2;
          }
        }
        rig.lastX = at.x;
        rig.lastZ = at.z;
        rig.lastT = t;
        poseActor(rig, at.pose, rig.gaitPhase, at.speed, t, at.blendPose, at.blend);
      }
      // Camera
      if (viewModeRef.current === "camera") {
        const pose = cameraPoseAt(sc, t);
        if (pose) {
          camera.position.set(pose.x, pose.y, pose.z);
          camera.fov = pose.fov;
          camera.lookAt(pose.tx, pose.ty, pose.tz);
          camera.updateProjectionMatrix();
        }
      } else {
        const o = state.orbit;
        camera.position.set(
          o.tx + o.radius * Math.sin(o.phi) * Math.sin(o.theta),
          o.ty + o.radius * Math.cos(o.phi),
          o.tz + o.radius * Math.sin(o.phi) * Math.cos(o.theta),
        );
        camera.fov = 42;
        camera.lookAt(o.tx, o.ty, o.tz);
        camera.updateProjectionMatrix();
      }
      // Camera rigs ride their planned trajectories in director
      // view; path/trajectory lines hide in camera view and in the
      // PiP framing so the shot picture stays clean.
      const director = viewModeRef.current === "director";
      state.pathGroup.visible = director;
      state.rigGroup.visible = director;
      state.grid.visible = director;
      if (director) {
        // Trajectory / blocking lines fade in on their owner's
        // build slot, same as the pieces themselves.
        for (const group of [state.rigGroup, state.pathGroup]) {
          for (const child of group.children) {
            const revealId = child.userData.revealId as string | undefined;
            if (revealId) applyReveal(child, reveal(revealId));
          }
        }
        for (const cam of sc.cameras) {
          const rig = state.camRigs.get(cam.id);
          if (!rig) continue;
          const pose = cameraAt(cam, t);
          const r = reveal(cam.id);
          rig.position.set(pose.x, pose.y - (1 - r) * 0.5, pose.z);
          rig.lookAt(pose.tx, pose.ty, pose.tz);
          rig.scale.setScalar(0.85 + 0.15 * r);
          applyReveal(rig, r);
        }
      }
      renderer.setScissorTest(false);
      renderer.render(scene3d, camera);
      // 机位画面 PiP: the same scene rendered from the current
      // shot's camera into the preview window's rect, in sync with
      // the overview, the timeline and the actor blocking.
      const pip = pipRef.current;
      const mountEl = mountRef.current;
      // PiP renders every frame: the main pass clears the whole
      // canvas, so skipping a frame leaves the PiP window blank.
      if (director && pip && mountEl && sc.actors.length) {
        const pose = cameraPoseAt(sc, t);
        if (pose) {
          const pw = pip.clientWidth;
          const ph = pip.clientHeight;
          if (pw > 40 && ph > 30) {
            state.rigGroup.visible = false;
            state.pathGroup.visible = false;
            for (const rig of state.actorRigs.values()) rig.label.visible = false;
            state.pipCamera.position.set(pose.x, pose.y, pose.z);
            state.pipCamera.fov = pose.fov;
            state.pipCamera.aspect = pw / ph;
            state.pipCamera.lookAt(pose.tx, pose.ty, pose.tz);
            state.pipCamera.updateProjectionMatrix();
            renderer.setScissorTest(true);
            renderer.setScissor(
              mountEl.clientWidth - 12 - pw,
              12,
              pw,
              ph,
            );
            renderer.setViewport(
              mountEl.clientWidth - 12 - pw,
              12,
              pw,
              ph,
            );
            renderer.render(scene3d, state.pipCamera);
            renderer.setScissorTest(false);
            renderer.setViewport(
              0,
              0,
              mountEl.clientWidth,
              mountEl.clientHeight,
            );
          }
        }
      }
      } catch (err) {
        // A bad frame must not throw 60x/second and freeze the
        // page: stop playback, surface the reason once per scene.
        playingRef.current = false;
        setPlaying(false);
        if (failedScene !== sceneRef.current) {
          failedScene = sceneRef.current;
          recordCrashError(
            `3D 预演台 render error: ${err instanceof Error ? err.message : String(err)}`,
          );
          setNotice(
            `3D 画面渲染中断：${err instanceof Error ? err.message : String(err)}。已搭进度已保存，点播放重试或关闭重开。`,
          );
        }
      }
    };
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      renderer.domElement.removeEventListener(
        "webglcontextlost",
        onContextLost,
      );
      disposeObject(scene3d);
      renderer.dispose();
      // Actually release the GL context: browsers cap live WebGL
      // contexts, and reopening the stage repeatedly without this
      // eventually fails context creation / crashes the GPU proc.
      renderer.forceContextLoss();
      if (renderer.domElement.parentElement === mount) {
        mount.removeChild(renderer.domElement);
      }
      threeRef.current = null;
    };
    // glEpoch rebuilds the renderer after a context loss.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [glEpoch]);

  // ---- sync actors/props into the 3D scene --------------------------------
  // Rebuild a rig only when its baked-in look changes (color, body
  // proportions, name tag); path/pose edits reuse the rig. Detail
  // drops when the cast is large so six mannequins stay cheap.
  const actorVisualKey = JSON.stringify(
    scene.actors.map((a) => [a.id, a.color, a.name, actorBody(a)]),
  );
  useEffect(() => {
    const state = threeRef.current;
    if (!state) return;
    const actors = sceneRef.current.actors;
    const detail = actors.length > 4 ? 0 : 1;
    const seen = new Set<string>();
    for (const actor of actors) {
      seen.add(actor.id);
      const key = JSON.stringify([actor.color, actor.name, actorBody(actor), detail]);
      const existing = state.actorRigs.get(actor.id);
      if (existing && existing.group.userData.rigKey === key) continue;
      if (existing) {
        state.scene3d.remove(existing.group);
        disposeObject(existing.group);
      }
      const rig = buildActor(actor.color, actorBody(actor), actor.name, detail);
      rig.group.userData.actorId = actor.id;
      rig.group.userData.rigKey = key;
      if (existing) {
        rig.gaitPhase = existing.gaitPhase;
        rig.lastX = existing.lastX;
        rig.lastZ = existing.lastZ;
        rig.lastT = existing.lastT;
      }
      state.actorRigs.set(actor.id, rig);
      state.scene3d.add(rig.group);
    }
    for (const [id, rig] of state.actorRigs) {
      if (!seen.has(id)) {
        state.scene3d.remove(rig.group);
        disposeObject(rig.group);
        state.actorRigs.delete(id);
      }
    }
  }, [actorVisualKey, glEpoch]);

  const propKey = JSON.stringify(scene.props);
  useEffect(() => {
    const state = threeRef.current;
    if (!state) return;
    for (const group of state.propGroups.values()) {
      state.scene3d.remove(group);
      disposeObject(group);
    }
    state.propGroups.clear();
    for (const prop of sceneRef.current.props) {
      const group = buildProp(prop);
      group.userData.propId = prop.id;
      state.propGroups.set(prop.id, group);
      state.scene3d.add(group);
    }
  }, [propKey, glEpoch]);

  // ---- environment: the model's planned sky/ground/light -------------------
  const envKey = JSON.stringify(scene.environment ?? null);
  useEffect(() => {
    const state = threeRef.current;
    if (!state) return;
    const env = sceneRef.current.environment;
    const sky = env?.skyColor ?? "#17191f";
    state.scene3d.background = new THREE.Color(sky);
    state.scene3d.fog = new THREE.Fog(sky, 18, 42);
    (state.floor.material as THREE.MeshStandardMaterial).color.set(
      env?.groundColor ?? "#22242b",
    );
    state.sun.color.set(env?.lightColor ?? "#fff2dd");
    state.sun.intensity = env ? 1.1 * env.lightIntensity : 2.4;
    state.hemi.intensity = env ? 0.45 + 0.3 * env.lightIntensity : 0.95;
  }, [envKey, glEpoch]);

  // ---- camera rigs, trajectory lines, actor path lines ---------------------
  const rigKey = JSON.stringify({
    cameras: scene.cameras,
    shots: scene.shots ?? [],
    paths: scene.actors.map((a) => ({
      color: a.color,
      path: a.path ?? null,
      x: a.x,
      z: a.z,
      x2: a.x2,
      z2: a.z2,
    })),
    duration: scene.duration,
  });
  useEffect(() => {
    const state = threeRef.current;
    if (!state) return;
    const sc = sceneRef.current;
    for (const group of [state.rigGroup, state.pathGroup]) {
      while (group.children.length) {
        const child = group.children[0];
        if (child) {
          group.remove(child);
          disposeObject(child);
        }
      }
    }
    state.camRigs.clear();
    const shotCameraIds = new Set((sc.shots ?? []).map((sh) => sh.cameraId));
    for (const cam of sc.cameras) {
      const isShotCam = shotCameraIds.has(cam.id);
      // Trajectory: sampled camera positions across its keys.
      const keys = [...cam.keys].sort((a, b) => a.t - b.t);
      const t0 = keys[0]?.t ?? 0;
      const t1 = keys[keys.length - 1]?.t ?? t0;
      const points: THREE.Vector3[] = [];
      const samples = Math.max(2, Math.round((t1 - t0) * 16));
      for (let i = 0; i <= samples; i++) {
        const pose = cameraAt(cam, t0 + ((t1 - t0) * i) / samples);
        points.push(new THREE.Vector3(pose.x, pose.y, pose.z));
      }
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(points),
        new THREE.LineBasicMaterial({
          color: isShotCam ? "#38bdf8" : "#6d7078",
          transparent: true,
          opacity: isShotCam ? 0.95 : 0.55,
        }),
      );
      line.userData.revealId = cam.id;
      state.rigGroup.add(line);
      for (const key of keys) {
        const dot = new THREE.Mesh(
          new THREE.SphereGeometry(0.07, 10, 8),
          new THREE.MeshBasicMaterial({
            color: isShotCam ? "#38bdf8" : "#8e929c",
          }),
        );
        dot.position.set(key.x, key.y, key.z);
        dot.userData.revealId = cam.id;
        state.rigGroup.add(dot);
      }
      const rig = buildCameraRig(isShotCam);
      state.camRigs.set(cam.id, rig);
      state.rigGroup.add(rig);
    }
    // Actor blocking paths, in each actor's color.
    for (const actor of sc.actors) {
      if (!actor.path?.length && actor.x2 == null) continue;
      const points: THREE.Vector3[] = [];
      const samples = 48;
      for (let i = 0; i <= samples; i++) {
        const at = actorAt(actor, (sc.duration * i) / samples, sc.duration);
        points.push(new THREE.Vector3(at.x, at.y + 0.06, at.z));
      }
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(points),
        new THREE.LineBasicMaterial({
          color: actor.color,
          transparent: true,
          opacity: 0.85,
        }),
      );
      line.userData.revealId = actor.id;
      state.pathGroup.add(line);
      for (const key of actor.path ?? []) {
        const dot = new THREE.Mesh(
          new THREE.SphereGeometry(0.06, 10, 8),
          new THREE.MeshBasicMaterial({ color: actor.color }),
        );
        dot.position.set(key.x, key.y + 0.06, key.z);
        dot.userData.revealId = actor.id;
        state.pathGroup.add(dot);
      }
    }
  }, [rigKey, glEpoch]);

  // ---- pointer interaction: orbit / pinch / drag actor --------------------
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<
    | { kind: "orbit"; x: number; y: number }
    | { kind: "pan"; x: number; y: number }
    | { kind: "pinch"; dist: number }
    | null
  >(null);

  /** Ground-plane point under the pointer (trajectory drawing). */
  const groundPoint = (e: React.PointerEvent<HTMLDivElement>) => {
    const state = threeRef.current;
    const mount = mountRef.current;
    if (!state || !mount) return null;
    const rect = mount.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, state.camera);
    const hit = new THREE.Vector3();
    if (!ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit)) return null;
    return {
      x: Math.min(9, Math.max(-9, hit.x)),
      z: Math.min(7, Math.max(-9, hit.z)),
    };
  };
  const drawLineRef = useRef<THREE.Line | null>(null);
  const refreshDrawPreview = () => {
    const state = threeRef.current;
    if (!state) return;
    if (drawLineRef.current) {
      state.scene3d.remove(drawLineRef.current);
      disposeObject(drawLineRef.current);
      drawLineRef.current = null;
    }
    const pts = drawPointsRef.current;
    if (pts.length < 2) return;
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(
        pts.map((pt) => new THREE.Vector3(pt.x, 0.07, pt.z)),
      ),
      new THREE.LineBasicMaterial({ color: "#38bdf8", transparent: true, opacity: 0.95 }),
    );
    drawLineRef.current = line;
    state.scene3d.add(line);
  };
  const clearDraw = () => {
    drawPointsRef.current = [];
    setDrawPointCount(0);
    refreshDrawPreview();
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (drawModeRef.current !== "off" && e.button === 0) {
      const pt = groundPoint(e);
      if (pt) {
        if (drawModeRef.current === "stroke") drawPointsRef.current = [pt];
        else drawPointsRef.current = [...drawPointsRef.current, pt];
        setDrawPointCount(drawPointsRef.current.length);
        refreshDrawPreview();
      }
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      dragRef.current = null;
      return;
    }
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      if (a && b) {
        dragRef.current = {
          kind: "pinch",
          dist: Math.hypot(a.x - b.x, a.y - b.y),
        };
      }
      return;
    }
    dragRef.current =
      e.button === 2 || e.button === 1
        ? { kind: "pan", x: e.clientX, y: e.clientY }
        : { kind: "orbit", x: e.clientX, y: e.clientY };
    if (viewMode === "camera") setViewMode("director");
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (drawModeRef.current === "stroke" && pointersRef.current.has(e.pointerId)) {
      const pt = groundPoint(e);
      const pts = drawPointsRef.current;
      const lastPt = pts[pts.length - 1];
      if (pt && (!lastPt || Math.hypot(pt.x - lastPt.x, pt.z - lastPt.z) > 0.22)) {
        drawPointsRef.current = [...pts, pt];
        setDrawPointCount(drawPointsRef.current.length);
        refreshDrawPreview();
      }
      return;
    }
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const state = threeRef.current;
    const drag = dragRef.current;
    if (!state || !drag) return;
    if (drag.kind === "pinch") {
      if (pointersRef.current.size !== 2) return;
      const [a, b] = [...pointersRef.current.values()];
      if (a && b) {
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist > 0) {
          state.orbit.radius = Math.min(
            30,
            Math.max(3, state.orbit.radius * (drag.dist / dist)),
          );
          drag.dist = dist;
        }
      }
      return;
    }
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (drag.kind === "orbit") {
      state.orbit.theta -= dx * 0.005;
      state.orbit.phi = Math.min(
        1.52,
        Math.max(0.15, state.orbit.phi - dy * 0.005),
      );
    } else {
      const scale = state.orbit.radius * 0.0016;
      const sin = Math.sin(state.orbit.theta);
      const cos = Math.cos(state.orbit.theta);
      state.orbit.tx -= (dx * cos - dy * sin) * scale;
      state.orbit.tz += (dx * sin + dy * cos) * scale;
    }
  };

  const endPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size === 0) dragRef.current = null;
    // Stroke mode: releasing the pen bakes the trajectory + keyframes.
    if (drawModeRef.current === "stroke" && drawPointsRef.current.length >= 2) {
      const actor =
        sceneRef.current.actors.find((a) => a.id === selectedActorId) ??
        sceneRef.current.actors[0];
      if (actor) applyTrajectory(actor.id, drawPointsRef.current);
      clearDraw();
      setDrawMode("off");
    }
  };

  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const state = threeRef.current;
    if (!state) return;
    state.orbit.radius = Math.min(
      30,
      Math.max(3, state.orbit.radius * (e.deltaY > 0 ? 1.1 : 0.9)),
    );
    if (viewMode === "camera") setViewMode("director");
  };

  // ---- playback / export ----------------------------------------------------
  const seek = (t: number) => {
    const clamped = Math.min(scene.duration, Math.max(0, t));
    timeRef.current = clamped;
    setTime(clamped);
  };
  const togglePlay = () => {
    if (playing) {
      playingRef.current = false;
      setPlaying(false);
      return;
    }
    if (timeRef.current >= scene.duration - 0.01) seek(0);
    playingRef.current = true;
    setPlaying(true);
  };

  const runPlan = useCallback(
    async (
      desc: string,
      providerId: number | null,
      resume?: { jobId: string; stage: number } | null,
      opts?: { edit?: boolean },
    ) => {
      const text = desc.trim();
      // Ref guard, not the `planning` state: callers captured at
      // mount (the auto-plan effect) must never be vetoed by a
      // stale closure, and a double fire must never double-plan.
      if (!text || planInFlightRef.current) return;
      planInFlightRef.current = true;
      planStartedRef.current = true;
      const isEdit = !!opts?.edit && !resume;
      // Snapshot before replacing anything: 修改历史可回退.
      if (!resume) {
        pushHistory(
          isEdit ? `修改前 · ${text.slice(0, 20)}` : "重新搭建前",
        );
      }
      // Streaming build: the model plans in 4 batches （分镜骨架 ->
      // 场景元素 -> 人物走位 -> 机位运镜） in a background job; each
      // batch lands on the stage as soon as it exists, so the user
      // watches the set grow while the model is still thinking —
      // never wait-for-everything-then-pop-in, and a mid-way
      // failure keeps every piece already built for resume.
      setPlanPhase("planning");
      setPlanError(null);
      setPlanSummary(null);
      setBuildProgress(null);
      setPlanStep(resume ? Math.min(resume.stage, 3) : 0);
      setPlanStageLabel(
        resume
          ? `继续补齐第 ${resume.stage + 1}/4 步…`
          : "第 1/4 步：拆分镜骨架",
      );
      setPlanElapsed(0);
      const startedAt = Date.now();
      const timer = window.setInterval(
        () => setPlanElapsed(Math.floor((Date.now() - startedAt) / 1000)),
        250,
      );
      // Pieces already on stage (resume keeps them; a fresh plan
      // starts empty and replaces the scene batch by batch).
      const appliedIds = new Set<string>(
        resume || isEdit
          ? [
              ...sceneRef.current.props.map((p) => p.id),
              ...sceneRef.current.actors.map((a) => a.id),
              ...sceneRef.current.cameras.map((c) => c.id),
              ...(sceneRef.current.shots ?? []).map((sh) => sh.id),
            ]
          : [],
      );
      let appliedStage = resume?.stage ?? 0;
      let lastBatchPieces: { id: string; label: string; step: number }[] =
        [];
      let currentJobId: string | null = resume?.jobId ?? null;
      let currentStage = appliedStage;
      planJobIdRef.current = currentJobId;
      // Mirror every step into localStorage synchronously: if the
      // page crashes/reloads mid-build (the reported 闪退）, reopening
      // restores this exact progress and resumes the same job.
      const persist = (
        status: StageRecovery["status"],
        sceneJson: string | null,
      ) =>
        writeStageRecovery({
          jobId: currentJobId,
          description: text,
          providerId,
          stage: currentStage,
          status,
          scene: sceneJson,
          updatedAt: Date.now(),
          history: historyRef.current,
        });
      persist(
        "planning",
        resume || isEdit ? JSON.stringify(sceneRef.current) : null,
      );

      const applyPartial = (job: {
        scene: string | null;
        stage: number;
        stageLabel: string;
      }) => {
        setPlanStageLabel(job.stageLabel);
        currentStage = job.stage;
        if (job.scene) persist("planning", job.scene);
        if (!job.scene || job.stage <= appliedStage) return;
        const partial = parseStageScene(job.scene);
        const pieces: { id: string; label: string; step: number }[] = [
          ...(partial.shots ?? []).map((shot, i) => ({
            id: shot.id,
            label: `镜${i + 1}「${shot.title}」`,
            step: 0,
          })),
          ...partial.props.map((prop) => ({
            id: prop.id,
            label: prop.label?.trim() || PROP_LABELS[prop.kind],
            step: 1,
          })),
          ...partial.actors.map((actor) => ({
            id: actor.id,
            label: actor.name,
            step: 2,
          })),
          // Camera rigs only count as built once stage 4 gave them
          // real trajectories (before that they are placeholders).
          ...(job.stage >= 4
            ? partial.cameras.map((cam) => ({
                id: cam.id,
                label: cam.name,
                step: 3,
              }))
            : []),
        ];
        const fresh = pieces.filter((piece) => !appliedIds.has(piece.id));
        fresh.forEach((piece) => appliedIds.add(piece.id));
        lastBatchPieces = fresh;
        // Rise/fade the new batch in one by one on the render tick.
        buildStartRef.current = performance.now();
        buildScheduleRef.current = new Map(
          fresh.map((piece, i) => [piece.id, i * 0.16]),
        );
        setScene(partial);
        setViewMode("director");
        viewModeRef.current = "director";
        setPlanStep(Math.min(job.stage, 3));
        if (fresh.length) {
          setBuildProgress({
            done: appliedIds.size,
            total: Math.max(appliedIds.size, pieces.length),
            label: fresh[fresh.length - 1]?.label ?? "",
          });
        }
        appliedStage = job.stage;
      };

      try {
        const sc = sceneRef.current;
        // Background job + short polls: the old single long-held
        // request died on the daemon's 30s wall / mobile gateway
        // timeouts. Poll failures are tolerated and retried; only
        // the job's own failed status (verbatim reason, partial
        // scene retained) ends planning as an error.
        const aspect = (["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].includes(
          sc.aspect,
        )
          ? sc.aspect
          : "16:9") as "16:9" | "9:16" | "1:1" | "4:3" | "3:4" | "21:9";
        const duration = [5, 10, 15, 20, 30].includes(sc.duration)
          ? sc.duration
          : 5;
        const started = resume
          ? await api.resumeStagePlan({ jobId: resume.jobId })
          : isEdit
            ? await api.startStageEdit({
                instruction: text,
                scene: JSON.stringify(sc),
                duration,
                aspect,
                providerId,
              })
            : await api.startStagePlan({
                description: text,
                duration,
                aspect,
                providerId,
              });
        currentJobId = started.jobId;
        planJobIdRef.current = started.jobId;
        persist(
          "planning",
          started.scene ??
            (resume || isEdit ? JSON.stringify(sceneRef.current) : null),
        );
        let job = started;
        let pollFailures = 0;
        for (;;) {
          applyPartial(job);
          if (job.status === "done" && job.scene) break;
          if (job.status === "failed") {
            throw new Error(
              job.error ??
                "规划失败，但后台没有留下具体原因，点「继续补齐」再试一次",
            );
          }
          if (Date.now() - startedAt > 11 * 60 * 1000) {
            throw new Error(
              `规划等待超过 11 分钟还没有新进展（任务 ${job.jobId}，已完成 ${job.stage}/4 步，引擎 ${job.engine}）。已搭好的部分保留，点「继续补齐」接着搭，或换个规划模型。`,
            );
          }
          await new Promise((r) => window.setTimeout(r, 2000));
          try {
            job = await api.getStagePlanJob({ jobId: started.jobId });
            pollFailures = 0;
          } catch (pollErr) {
            pollFailures += 1;
            if (pollFailures >= 15) {
              throw new Error(
                `规划任务已启动（${started.jobId}，已完成 ${currentStage}/4 步），但连续 ${pollFailures} 次查询状态都失败：${pollErr instanceof Error ? pollErr.message : String(pollErr)}。已搭好的部分保留，网络恢复后点「继续补齐」。`,
              );
            }
          }
        }
        currentStage = 4;
        persist("done", job.scene);
        const planned = parseStageScene(job.scene);
        if (!planned.actors.length || !planned.cameras.length) {
          throw new Error("模型返回的规划是空的，没有人物或机位，换个描述再试");
        }
        // Final batch settle: let the last pieces finish rising,
        // then play the storyboard from the top.
        setScene(planned);
        seek(0);
        setPlanPhase("building");
        const settleMs = Math.min(
          4000,
          Math.max(600, lastBatchPieces.length * 160 + 500),
        );
        await new Promise((r) => window.setTimeout(r, settleMs));
        setPlanStep(null);
        setBuildProgress(null);
        setPlanPhase("done");
        playingRef.current = true;
        setPlaying(true);
        setPlanSummary(
          isEdit
            ? `已按「${text}」增量修改：${planned.shots?.length ?? 0} 个分镜 · ${planned.actors.length} 个人物 · ${planned.props.length} 件场景元素。改得不对可在修改历史里回退。`
            : `${job.engine} 已根据提示词现搭：${planned.shots?.length ?? 0} 个分镜 · ${planned.actors.length} 个人物 · ${planned.props.length} 件场景元素。${job.summary ?? ""}`,
        );
        setPanelMode("edit");
        if (isEdit) setEditInstruction("");
      } catch (err) {
        // Honest failure, partial build retained: whatever batches
        // already landed stay on stage, the verbatim reason shows,
        // and「继续补齐」resumes from the failed batch.
        persist("failed", JSON.stringify(sceneRef.current));
        setPlanStep(null);
        setBuildProgress(null);
        setPlanPhase("error");
        setPlanError({
          message:
            err instanceof Error ? err.message : "场景规划失败，再试一次",
          description: text,
          providerId,
          jobId: currentJobId,
          stage: currentStage,
        });
      } finally {
        planInFlightRef.current = false;
        window.clearInterval(timer);
      }
    },
    // seek is a plain setter wrapper; everything else is refs/setState.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Home screen hand-off: a description typed there plans on open,
  // exactly once. planPhase already starts at "planning" for a
  // handed-in description, so the stage never sits idle on an
  // empty floor; this effect fires the request, tells the parent
  // the hand-off is consumed (so reopening this node later does
  // not re-plan over the built scene), and arms a watchdog that
  // re-fires if the first attempt somehow never started — the
  // in-flight ref makes a double fire harmless.
  const autoPlannedForRef = useRef<string | null>(null);
  useEffect(() => {
    // Recovered build: done replays + auto-saves (planPhase starts
    // at "done"); unfinished resumes the same job from its batch.
    if (initialResume) {
      if (autoPlannedForRef.current === initialResume.description) return;
      autoPlannedForRef.current = initialResume.description;
      if (initialResume.status === "done") {
        seek(0);
        playingRef.current = true;
        setPlaying(true);
      } else {
        void runPlan(
          initialResume.description,
          initialResume.providerId,
          initialResume.jobId
            ? { jobId: initialResume.jobId, stage: initialResume.stage }
            : null,
        );
      }
      return;
    }
    const text = initialDescription?.trim();
    if (!text || autoPlannedForRef.current === text) return;
    autoPlannedForRef.current = text;
    void runPlan(text, initialProviderId ?? null);
    onAutoPlanConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDescription]);

  // Watchdog, independent of the effect above: if a handed-in
  // description still has not started planning shortly after
  // mount, fire it from here. planStartedRef / the in-flight ref
  // make this a no-op when the normal path already ran.
  useEffect(() => {
    const text = (initialResume?.description ?? initialDescription)?.trim();
    if (!text || initialResume?.status === "done") return;
    const watchdog = window.setTimeout(() => {
      if (!planStartedRef.current) {
        autoPlannedForRef.current = text;
        void runPlan(
          text,
          initialResume?.providerId ?? initialProviderId ?? null,
          initialResume?.jobId
            ? { jobId: initialResume.jobId, stage: initialResume.stage }
            : null,
        );
        onAutoPlanConsumed?.();
      }
    }, 1500);
    return () => window.clearTimeout(watchdog);
    // Mount only: the hand-off is fixed at open time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const exportSize = () => {
    const [a = 16, b = 9] = scene.aspect.split(":").map(Number);
    const long = 1600;
    if (a >= b) return { w: long, h: Math.round((long * b) / a) };
    return { w: Math.round((long * a) / b), h: long };
  };

  /** Render one frame at export size in camera view; returns canvas. */
  const renderExportFrame = useCallback(
    (longEdge = 1600): HTMLCanvasElement | null => {
    const state = threeRef.current;
    const mount = mountRef.current;
    if (!state || !mount) return null;
    const sc = sceneRef.current;
    const [a = 16, b = 9] = sc.aspect.split(":").map(Number);
    const long = longEdge;
    const w = a >= b ? long : Math.round((long * a) / b);
    const h = a >= b ? Math.round((long * b) / a) : long;
    const pose = cameraPoseAt(sc, timeRef.current);
    if (pose) {
      state.camera.position.set(pose.x, pose.y, pose.z);
      state.camera.fov = pose.fov;
      state.camera.lookAt(pose.tx, pose.ty, pose.tz);
    }
    // Export is the clean shot by default: no name tags, grid or
    // trajectory helpers unless the user opted to include them.
    const helpers = exportHelpersRef.current;
    state.rigGroup.visible = helpers;
    state.pathGroup.visible = helpers;
    state.grid.visible = helpers;
    for (const rig of state.actorRigs.values()) {
      rig.label.visible = helpers && showLabelsRef.current;
    }
    state.renderer.setSize(w, h, false);
    state.camera.aspect = w / h;
    state.camera.updateProjectionMatrix();
      state.renderer.render(state.scene3d, state.camera);
      return state.renderer.domElement;
    },
    [],
  );

  const restoreSize = useCallback(() => {
    const state = threeRef.current;
    const mount = mountRef.current;
    if (!state || !mount) return;
    state.grid.visible = viewModeRef.current === "director";
    state.renderer.setSize(mount.clientWidth, mount.clientHeight);
    state.camera.aspect = mount.clientWidth / mount.clientHeight;
    state.camera.updateProjectionMatrix();
  }, []);

  /** Import the previs itself to the canvas as a stage node (cover = face). */
  const exportStageNode = () => {
    const canvas = renderExportFrame();
    if (!canvas) return;
    canvas.toBlob((blob) => {
      restoreSize();
      if (blob) onExport("stage", sceneRef.current, [blob]);
      else setNotice("导入画布失败，再试一次");
    }, "image/png");
  };

  /**
   * Depth reference frame （深度图）: same camera, depth material
   * override — whitebox-stage style control signal for video models
   * that accept depth/motion reference. Exported as an image node.
   */
  const exportDepthFrame = () => {
    const state = threeRef.current;
    if (!state) return;
    const prevBg = state.scene3d.background;
    const prevFog = state.scene3d.fog;
    state.scene3d.overrideMaterial = new THREE.MeshDepthMaterial();
    state.scene3d.background = new THREE.Color("#000000");
    state.scene3d.fog = null;
    const canvas = renderExportFrame(1280);
    if (!canvas) {
      state.scene3d.overrideMaterial = null;
      state.scene3d.background = prevBg;
      state.scene3d.fog = prevFog;
      return;
    }
    canvas.toBlob((blob) => {
      state.scene3d.overrideMaterial = null;
      state.scene3d.background = prevBg;
      state.scene3d.fog = prevFog;
      restoreSize();
      if (blob) {
        onExport("depth", sceneRef.current, [blob]);
        setNotice("深度参考帧已导入画布（图片节点）");
      } else setNotice("深度帧导出失败，再试一次");
    }, "image/png");
  };

  /**
   * Save this animation to the 素材库 (the default — no canvas node
   * is created): scene document plus a camera-frame cover so the
   * library entry shows what the previs looks like and can reopen
   * here to replay. Importing to a canvas stays a separate choice.
   */
  const saveToLibrary = useCallback(async () => {
    if (!onSaveToLibrary) return;
    const sc = sceneRef.current;
    if (!sc.actors.length && !sc.props.length) return;
    setLibrarySave("saving");
    // Cover is best-effort and light (960px JPEG): rendering a
    // 1600px PNG + base64-uploading it in the same moment playback
    // started was part of the end-of-build crash spike. A cover
    // failure must never block saving the scene itself.
    let cover: Blob | null = null;
    try {
      const canvas = renderExportFrame(960);
      if (canvas) {
        cover = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, "image/jpeg", 0.85),
        );
      }
    } catch {
      cover = null;
    } finally {
      restoreSize();
    }
    try {
      await onSaveToLibrary(sc, cover);
      setLibrarySave("saved");
      // Safely in the library: the recovery marker has done its job.
      clearStageRecovery();
      dismissStageRecovery(planJobIdRef.current);
    } catch {
      setLibrarySave("error");
      setNotice("存入素材库失败，动画还在预演台里，点「保存到素材库」再试一次");
    }
  }, [onSaveToLibrary, renderExportFrame, restoreSize]);

  // Animation finished building → straight into the 素材库 by
  // default. The user never has to import it to a canvas to keep
  // it; closing the stage leaves it in the library, replayable.
  const autoSavedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (planPhase !== "done") return;
    const sc = sceneRef.current;
    const raw = JSON.stringify(sc);
    let hash = 0;
    for (let i = 0; i < raw.length; i++) {
      hash = (hash * 31 + raw.charCodeAt(i)) | 0;
    }
    const key = `${sc.prompt ?? ""}|${raw.length}|${hash}`;
    if (autoSavedKeyRef.current === key) return;
    autoSavedKeyRef.current = key;
    // Let playback actually start first; cover render + upload a
    // beat later instead of stacking every spike on the same frame.
    const t = window.setTimeout(() => void saveToLibrary(), 1200);
    return () => window.clearTimeout(t);
  }, [planPhase, saveToLibrary]);

  /**
   * Record the camera-view previs (the 机位画面, full duration) and
   * hand it to the canvas: as a plain video node ("video"), or
   * wired into a gen-video node as the camera-move reference with
   * the original prompt and optional character reference ("gen").
   */
  const exportVideo = async (kind: "video" | "gen") => {
    const state = threeRef.current;
    if (!state || recording) return;
    if (typeof MediaRecorder === "undefined") {
      setNotice("这台设备不支持录制预演视频，可以先导出机位截图或分镜图");
      return;
    }
    setRecording(true);
    // Gen export also captures per-shot keyframe stills （首帧/尾帧）:
    // references reach the generator as images, so the stills are
    // what actually anchors composition; the video alone was wired
    // but never consumed. Captured before recording, light JPEGs.
    const keyframes: Blob[] = [];
    if (kind === "gen") {
      setNotice("正在截取分镜关键帧（首帧/尾帧构图参考）…");
      setViewMode("camera");
      viewModeRef.current = "camera";
      try {
        for (const frame of stageKeyframeTimes(sceneRef.current)) {
          seek(frame.t);
          // Let the tick pose actors/camera at this time first.
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          const canvas = renderExportFrame(1280);
          if (canvas) {
            const blob = await new Promise<Blob | null>((resolve) =>
              canvas.toBlob(resolve, "image/jpeg", 0.88),
            );
            if (blob) keyframes.push(blob);
          }
        }
      } catch {
        // Keyframes are strengthening, not blocking: the video +
        // timeline prompt still export without them.
      } finally {
        restoreSize();
      }
    }
    setNotice(
      kind === "gen"
        ? `正在录制机位画面作运镜参考（${scene.duration} 秒），录完自动建生成节点…`
        : `正在录制机位画面（${scene.duration} 秒）…`,
    );
    setViewMode("camera");
    viewModeRef.current = "camera";
    const { w, h } = exportSize();
    state.renderer.setSize(w, h, false);
    state.camera.aspect = w / h;
    state.camera.updateProjectionMatrix();
    seek(0);
    const stream = state.renderer.domElement.captureStream(30);
    // MP4 (H.264) first — exported videos are MP4; a WebM fallback
    // is transcoded to MP4 on the server at upload (mp4.ts). VP8
    // over VP9 there: realtime software VP9 next to the three.js
    // double-pass is a phone GPU/CPU spike.
    const mime =
      [
        'video/mp4;codecs="avc1.640028"',
        "video/mp4;codecs=avc1",
        "video/mp4",
        "video/webm;codecs=vp8",
        "video/webm",
      ].find((c) => MediaRecorder.isTypeSupported(c)) ?? "video/webm";
    const recorder = new MediaRecorder(stream, {
      mimeType: mime,
      videoBitsPerSecond: 5_000_000,
    });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data.size) chunks.push(ev.data);
    };
    const done = new Promise<Blob>((resolve) => {
      recorder.onstop = () =>
        resolve(
          new Blob(chunks, {
            type: mime.split(";")[0]?.trim() || "video/webm",
          }),
        );
    });
    recorder.start(200);
    playingRef.current = true;
    setPlaying(true);
    await new Promise((r) =>
      window.setTimeout(r, scene.duration * 1000 + 250),
    );
    playingRef.current = false;
    setPlaying(false);
    recorder.stop();
    const blob = await done;
    restoreSize();
    setRecording(false);
    if (blob.size) {
      onExport(kind, sceneRef.current, [blob, ...keyframes], null);
    } else setNotice("录制失败，再试一次");
  };

  // ---- editing helpers ------------------------------------------------------
  const chip = (active: boolean) =>
    `flex h-8 shrink-0 items-center rounded-lg px-2.5 text-xs font-medium transition-colors ${
      active
        ? "text-[var(--on-accent)]"
        : "bg-[var(--glass-fill)] text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
    }`;

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-[#101116] text-[var(--text)]">
      {/* top bar */}
      <Rise
        y={-12}
        className="flex flex-wrap items-center gap-2 px-3 py-2"
        style={{ paddingTop: "max(8px, env(safe-area-inset-top))" }}
      >
        <span className="flex items-center gap-1.5 text-sm font-semibold">
          <Clapperboard size={16} className="text-[var(--accent)]" />
          3D 预演台
        </span>
        {scene.environment?.mood && (
          <span className="rounded-full bg-[var(--glass-fill)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
            {scene.environment.mood}
          </span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].map((a) => (
            <PillTab
              key={a}
              ariaLabel={`预演画幅 ${a}`}
              ariaPressed={scene.aspect === a}
              active={scene.aspect === a}
              pillId="stage-aspect"
              pillClassName="bg-[var(--accent)]"
              onClick={() => patchScene({ aspect: a })}
              className={chip(scene.aspect === a)}
            >
              {a}
            </PillTab>
          ))}
          {[5, 10, 15, 20, 30].map((d) => (
            <PillTab
              key={d}
              ariaLabel={`预演时长 ${d} 秒`}
              ariaPressed={scene.duration === d}
              active={scene.duration === d}
              pillId="stage-duration"
              pillClassName="bg-[var(--accent)]"
              onClick={() => {
                patchScene({ duration: d });
                seek(0);
              }}
              className={chip(scene.duration === d)}
            >
              {d}秒
            </PillTab>
          ))}
          <button
            type="button"
            aria-label="关闭预演台"
            onClick={() => onClose(sceneRef.current)}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--glass-fill)] text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
          >
            <X size={16} />
          </button>
        </div>
      </Rise>

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* viewport */}
        <div className="relative min-h-[36dvh] flex-1 lg:min-h-0">
          <div
            key={glEpoch}
            ref={mountRef}
            className="absolute inset-0 cursor-grab active:cursor-grabbing"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endPointer}
            onPointerCancel={endPointer}
            onWheel={onWheel}
            onContextMenu={(e) => e.preventDefault()}
          />
          <div className="pointer-events-none absolute left-3 top-3 flex gap-1.5">
            <PillTab
              ariaLabel="三维俯瞰视角"
              ariaPressed={viewMode === "director"}
              active={viewMode === "director"}
              pillId="stage-view"
              pillClassName="bg-[var(--accent)]"
              onClick={() => setViewMode("director")}
              className={`pointer-events-auto ${chip(viewMode === "director")}`}
            >
              三维俯瞰
            </PillTab>
            <PillTab
              ariaLabel="机位画面全屏"
              ariaPressed={viewMode === "camera"}
              active={viewMode === "camera"}
              pillId="stage-view"
              pillClassName="bg-[var(--accent)]"
              onClick={() => setViewMode("camera")}
              className={`pointer-events-auto ${chip(viewMode === "camera")}`}
            >
              <Camera size={13} /> 机位全屏
            </PillTab>
          </div>
          <p className="pointer-events-none absolute bottom-2 left-3 text-[11px] text-white/50">
            三维场景 · 拖动转视角，黄色摄像机沿轨迹线运动
          </p>
          {(planPhase === "planning" || planPhase === "building") && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-start justify-start p-3">
              <Rise y={14} className="scroll-slim max-h-full w-full max-w-xs overflow-y-auto rounded-2xl bg-black/75 p-3.5 text-white shadow-2xl">
                <p className="text-sm font-semibold">
                  {planPhase === "planning"
                    ? `${planEngineLabel} 边规划边搭建…`
                    : "搭建完成，马上播放"}
                </p>
                <p className="mt-0.5 text-[11px] text-white/60">
                  {planStageLabel}
                  {planPhase === "planning" ? ` · 已用 ${planElapsed}s` : ""}
                  {buildProgress
                    ? ` · 已上台 ${buildProgress.done} 件：${buildProgress.label}`
                    : ""}
                </p>
                <div
                  className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/15"
                  role="progressbar"
                  aria-label="搭建进度"
                  aria-valuenow={Math.min((planStep ?? 0) + (planPhase === "building" ? 1 : 0), 4)}
                  aria-valuemax={4}
                >
                  <div
                    className="h-full rounded-full bg-[var(--accent)] transition-all duration-500"
                    style={{
                      width: `${Math.round(
                        (Math.min(
                          (planStep ?? 0) + (planPhase === "building" ? 1 : 0),
                          4,
                        ) /
                          4) *
                          100,
                      )}%`,
                    }}
                  />
                </div>
                <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-white/60">
                  「{description.trim()}」
                </p>
                <ol className="mt-2.5 space-y-2">
                  {(
                    [
                      {
                        title: "拆分镜骨架",
                        detail: shots.length
                          ? `${scene.environment?.mood ?? ""} · ${shots
                              .map(
                                (shot, i) =>
                                  `镜${i + 1}「${shot.title}」${shot.start.toFixed(1)}–${shot.end.toFixed(1)}s`,
                              )
                              .join(" · ")}`
                          : "读提示词，定氛围、光色与分镜",
                      },
                      {
                        title: "搭场景元素",
                        detail: scene.props.length
                          ? `${scene.props.length} 件已上台：${scene.props
                              .map((prop) => prop.label)
                              .filter(Boolean)
                              .slice(0, 6)
                              .join("、")}${scene.props.length > 6 ? "…" : ""}`
                          : "按地点一件一件摆白模元素",
                      },
                      {
                        title: "定人物走位",
                        detail: scene.actors.length
                          ? scene.actors
                              .map(
                                (actor) =>
                                  `${actor.name}（${actor.path?.length ?? 1} 个动作关键帧）`,
                              )
                              .join(" · ")
                          : "给每个人物排动作与走位时间轴",
                      },
                      {
                        title: "定机位运镜",
                        detail:
                          planPhase === "building" && shots.length
                            ? shots
                                .map(
                                  (shot, i) =>
                                    `镜${i + 1} ${shot.cameraMove}`,
                                )
                                .join(" · ")
                            : "给每一镜定机位位置与运镜轨迹",
                      },
                    ] as const
                  ).map((step, i) => {
                    const done =
                      planStep != null &&
                      (i < planStep || planPhase === "building");
                    const active = !done && planStep === i;
                    return (
                      <li key={step.title} className="flex gap-2">
                        <span
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] ${
                            done
                              ? "bg-[#38bdf8] text-[#032a42]"
                              : active
                                ? "animate-pulse bg-[var(--accent)] text-black"
                                : "bg-white/20 text-white/60"
                          }`}
                        >
                          {done ? "✓" : i + 1}
                        </span>
                        <span className="min-w-0">
                          <span
                            className={`block text-xs font-medium ${active || done ? "text-white" : "text-white/50"}`}
                          >
                            {step.title}
                            {active ? "（进行中）" : ""}
                          </span>
                          <span
                            className={`block text-[11px] leading-relaxed ${done || active ? "text-white/75" : "text-white/40"}`}
                          >
                            {step.detail}
                          </span>
                        </span>
                      </li>
                    );
                  })}
                </ol>
                <p className="mt-2.5 text-[11px] text-white/50">
                  模型规划出一点，场景就同步搭一点；中途失败已搭好的部分保留，可继续补齐。
                </p>
              </Rise>
            </div>
          )}
          {isEmptyStage && planPhase !== "planning" && planPhase !== "building" && (
            <Rise className="pointer-events-none absolute inset-0 flex items-center justify-center px-6">
              <div className="max-w-xs text-center">
                <Sparkles size={26} className="mx-auto text-[var(--accent)]" />
                <p className="mt-2 text-sm font-medium text-white/85">
                  还没有场景
                </p>
                <p className="mt-1 text-xs leading-relaxed text-white/55">
                  在描述框里写下场景、人物动作和镜头怎么动，点「AI 规划搭建」，模型会根据你的提示词现场拆分镜、搭场景。
                </p>
              </div>
            </Rise>
          )}
          {viewMode === "director" && scene.actors.length > 0 && (
            <div
              ref={pipRef}
              className="node-in absolute bottom-3 right-3 w-[min(440px,52%)] overflow-hidden rounded-xl shadow-2xl ring-2 ring-[var(--accent)]"
              style={{
                aspectRatio: scene.aspect.replace(":", " / "),
              }}
            >
              <span className="pointer-events-none absolute left-2 top-2 z-10 flex max-w-[calc(100%-68px)] items-center gap-1 truncate rounded-md bg-black/70 px-2 py-1 text-[11px] font-semibold text-white">
                <Camera size={12} className="text-[var(--accent)]" />
                摄影机视角
                {currentShot
                  ? ` · 镜${currentShotIndex + 1}「${currentShot.title}」`
                  : ""}
              </span>
              <button
                type="button"
                aria-label="摄影机视角全屏"
                onClick={() => setViewMode("camera")}
                className="absolute right-2 top-2 z-10 flex h-7 items-center rounded-md bg-black/70 px-2 text-[11px] font-medium text-white hover:bg-black/85"
              >
                全屏
              </button>
            </div>
          )}
          {currentShot && viewMode === "camera" && !planning && (
            <div className="pointer-events-none absolute bottom-8 left-3 max-w-[70%] rounded-lg bg-black/60 px-2.5 py-1.5 text-[11px] leading-relaxed text-white/85">
              <span className="font-semibold text-[var(--accent)]">
                镜{currentShotIndex + 1}「{currentShot.title}」
              </span>{" "}
              {currentShot.cameraMove}
            </div>
          )}
          {recording && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/45">
              <p className="flex items-center gap-2 rounded-xl bg-black/70 px-4 py-2.5 text-sm text-white">
                <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" />
                正在录制预演视频（{scene.duration} 秒实时录制）…
              </p>
            </div>
          )}
          {notice && (
            <div className="absolute bottom-8 left-1/2 max-w-[92%] -translate-x-1/2 rounded-lg bg-black/75 px-3 py-1.5 text-center text-xs text-white">
              {notice}
            </div>
          )}
          {glLost && (
            <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/70 px-6">
              <div className="max-w-xs text-center">
                <p className="text-sm font-semibold text-white">
                  3D 画面中断了（显存不足）
                </p>
                <p className="mt-1 text-xs leading-relaxed text-white/65">
                  已搭好的进度已保存。点恢复重建画面，接着播放或继续搭建。
                </p>
                <button
                  type="button"
                  aria-label="恢复 3D 画面"
                  onClick={() => {
                    setGlLost(false);
                    setGlEpoch((v) => v + 1);
                  }}
                  className="mt-3 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)]"
                >
                  恢复画面
                </button>
              </div>
            </div>
          )}
        </div>

        {/* control panel: prompt -> AI build/edit -> timeline -> import.
            Nothing else lives here; the stage's job is modeling the
            animation and handing it to the canvas. */}
        <Rise
          x={20}
          y={0}
          delay={0.08}
          className="flex min-h-0 w-full flex-1 flex-col border-t border-[var(--border)] bg-[var(--surface)] lg:w-[340px] lg:flex-none lg:border-l lg:border-t-0"
        >
          <div className="scroll-slim min-h-0 flex-1 overflow-y-auto p-3 pb-2.5">
            <div
              className="mb-2 flex gap-1"
              role="tablist"
              aria-label="搭建或修改"
            >
              <PillTab
                role="tab"
                ariaSelected={panelMode === "build"}
                active={panelMode === "build"}
                pillId="stage-panel-mode"
                pillClassName="bg-[var(--accent)]"
                onClick={() => setPanelMode("build")}
                className={`flex-1 justify-center ${chip(panelMode === "build")}`}
              >
                AI 搭建
              </PillTab>
              <PillTab
                role="tab"
                ariaSelected={panelMode === "edit"}
                active={panelMode === "edit"}
                pillId="stage-panel-mode"
                pillClassName="bg-[var(--accent)]"
                disabled={isEmptyStage}
                onClick={() => setPanelMode("edit")}
                className={`flex-1 justify-center ${chip(panelMode === "edit")} disabled:opacity-40`}
              >
                AI 修改
              </PillTab>
            </div>
            <Rise key={panelMode} y={8}>
            {panelMode === "build" ? (
              <>
                <label
                  className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]"
                  htmlFor="stage-plan-desc"
                >
                  <Sparkles size={13} className="text-[var(--accent)]" />
                  描述镜头，AI 现场建模搭建
                </label>
                <textarea
                  id="stage-plan-desc"
                  aria-label="镜头描述"
                  value={description}
                  rows={2}
                  {...FIELDS.planStageScene.description}
                  disabled={planning}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="描述场景、人物动作和镜头怎么动，AI 边思考边一块一块搭出来"
                  className="w-full resize-none rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-2 text-sm leading-relaxed text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)] disabled:opacity-50"
                />
              </>
            ) : (
              <>
                <label
                  className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]"
                  htmlFor="stage-edit-desc"
                >
                  <Sparkles size={13} className="text-[var(--accent)]" />
                  继续改：说一句，AI 在当前场景上增量修改
                </label>
                <textarea
                  id="stage-edit-desc"
                  aria-label="修改指令"
                  value={editInstruction}
                  rows={2}
                  {...FIELDS.startStageEdit.instruction}
                  disabled={planning}
                  onChange={(e) => setEditInstruction(e.target.value)}
                  placeholder="如：人物改成从左侧入画、把石峰换成竹林、第二镜改成环绕跟拍、加一个面部特写分镜…"
                  className="w-full resize-none rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-2 text-sm leading-relaxed text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)] disabled:opacity-50"
                />
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
                  只改你说的部分，其余人物、元素、分镜、机位原样保留，边改边同步到场景；改错了可在下方修改历史回退。
                </p>
              </>
            )}
            </Rise>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {planProviderId != null && (
                <ProviderLogo
                  src={logoForProvider(
                    textProviders.find((p) => p.config?.id === planProviderId),
                  )}
                  size={22}
                  className="rounded-md"
                />
              )}
              <select
                aria-label="规划模型"
                value={planProviderId ?? ""}
                disabled={planning}
                onChange={(e) =>
                  setPlanProviderId(
                    e.target.value ? Number(e.target.value) : null,
                  )
                }
                className="h-8 min-w-0 max-w-[170px] rounded-lg bg-[var(--glass-fill)] px-2 text-xs font-medium text-[var(--text)] outline-none disabled:opacity-40"
              >
                <option value="">Muse 内置规划</option>
                {textProviders.map((p) => (
                  <option key={p.presetId} value={p.config?.id}>
                    {p.config?.name}
                    {p.config?.textModel ? ` · ${p.config.textModel}` : ""}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label={panelMode === "edit" ? "AI 修改场景" : "AI 规划场景"}
                disabled={
                  planning ||
                  (panelMode === "edit"
                    ? !editInstruction.trim() || isEmptyStage
                    : !description.trim())
                }
                onClick={() =>
                  panelMode === "edit"
                    ? void runPlan(editInstruction, planProviderId, null, {
                        edit: true,
                      })
                    : void runPlan(description, planProviderId)
                }
                className="ml-auto flex h-9 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-40"
              >
                {planPhase === "planning" ? (
                  <>
                    <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                    AI 思考搭建中 {planElapsed}s
                  </>
                ) : planPhase === "building" ? (
                  <>
                    <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                    {buildProgress
                      ? `搭建中 ${buildProgress.done}/${buildProgress.total}`
                      : "搭建中…"}
                  </>
                ) : (
                  <>
                    <Sparkles size={15} />
                    {panelMode === "edit" ? "AI 修改" : "AI 规划搭建"}
                  </>
                )}
              </button>
            </div>
            {planSummary && (
              <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--accent)]">
                {planSummary}
              </p>
            )}
            {planPhase === "error" && planError && (
              <div className="mt-2 rounded-xl border border-[var(--danger)]/50 bg-[var(--notice-bg)] p-2.5">
                <p className="text-xs font-semibold text-[var(--notice-text)]">
                  搭建中断（已完成 {planError.stage}/4 步，已搭好的保留）
                </p>
                <p className="mt-0.5 break-words text-[11px] leading-relaxed text-[var(--notice-text)]">
                  {planError.message}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {planError.jobId && (
                    <button
                      type="button"
                      aria-label="继续补齐搭建"
                      onClick={() =>
                        void runPlan(
                          planError.description,
                          planError.providerId,
                          {
                            jobId: planError.jobId as string,
                            stage: planError.stage,
                          },
                        )
                      }
                      className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--danger)] px-3 text-xs font-semibold text-white"
                    >
                      继续补齐
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="重新规划"
                    onClick={() =>
                      void runPlan(planError.description, planError.providerId)
                    }
                    className="flex h-8 items-center gap-1.5 rounded-lg bg-white/10 px-3 text-xs font-semibold text-[var(--notice-text)]"
                  >
                    重新规划
                  </button>
                </div>
              </div>
            )}
            {history.length > 0 && (
              <div className="mt-3">
                <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
                  <History size={13} className="text-[var(--accent)]" />
                  修改历史（可回退）
                </p>
                <div className="space-y-1">
                  {history.map((entry, i) => (
                    <div
                      key={`${i}-${entry.label}`}
                      className="flex items-center gap-2 rounded-lg bg-[var(--glass-fill)] px-2.5 py-1.5"
                    >
                      <span className="min-w-0 flex-1 truncate text-xs text-[var(--text)]">
                        {entry.label}
                      </span>
                      <button
                        type="button"
                        aria-label={`回退到第 ${i + 1} 条历史：${entry.label}`}
                        disabled={planning}
                        onClick={() => rollbackTo(entry)}
                        className="flex h-7 shrink-0 items-center gap-1 rounded-md bg-[var(--glass-fill-hover)] px-2 text-[11px] font-medium text-[var(--text)] disabled:opacity-40"
                      >
                        <Undo2 size={12} /> 回退
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {/* character panel: body proportions, pose library,
                trajectory drawing, camera presets (previs workflow:
                人 -> 走位 -> 机位 -> 小窗) */}
            <div className="mt-3 border-t border-[var(--border)] pt-3">
              <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
                人物与走位
                <span className="font-normal text-[var(--dim)]">关节白模 · 名牌只在俯瞰显示</span>
                <button
                  type="button"
                  aria-label="添加人物"
                  disabled={planning || scene.actors.length >= 8}
                  onClick={addActor}
                  className="ml-auto flex h-7 items-center rounded-md bg-[var(--glass-fill)] px-2 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
                >
                  + 加人物
                </button>
              </p>
              {scene.actors.length === 0 ? (
                <p className="text-[11px] leading-relaxed text-[var(--dim)]">
                  还没有人物。AI 搭建会自动放人，也可以点「+ 加人物」手动放一个，再画轨迹、摆姿势。
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="选择人物">
                    {scene.actors.map((actor) => (
                      <button
                        key={actor.id}
                        type="button"
                        aria-label={`选择人物 ${actor.name}`}
                        aria-pressed={selectedActor?.id === actor.id}
                        onClick={() => setSelectedActorId(actor.id)}
                        className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium ${
                          selectedActor?.id === actor.id
                            ? "bg-[var(--accent)] text-[var(--on-accent)]"
                            : "bg-[var(--glass-fill)] text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                        }`}
                      >
                        <span className="h-2.5 w-2.5 rounded-full" style={{ background: actor.color }} />
                        {actor.name}
                      </button>
                    ))}
                  </div>
                  {selectedActor && (
                    <div className="mt-2.5 space-y-2.5">
                      <div className="flex flex-wrap gap-1.5" role="group" aria-label="体型预设">
                        {BODY_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            aria-label={`${selectedActor.name} 体型 ${preset.label}`}
                            onClick={() => patchActorBody(selectedActor.id, { ...preset.body })}
                            className="flex h-7 items-center rounded-md bg-[var(--glass-fill)] px-2 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                          >
                            {preset.label}
                          </button>
                        ))}
                        <button
                          type="button"
                          aria-label={`删除人物 ${selectedActor.name}`}
                          onClick={() => {
                            patchScene({ actors: scene.actors.filter((a) => a.id !== selectedActor.id) });
                            setSelectedActorId(null);
                          }}
                          className="flex h-7 items-center rounded-md bg-[var(--glass-fill)] px-2 text-[11px] font-medium text-[var(--danger)] hover:bg-[var(--glass-fill-hover)]"
                        >
                          删除
                        </button>
                      </div>
                      {(
                        [
                          { key: "height", label: "身高", min: 0.8, max: 2.2, step: 0.01, fmt: (v: number) => `${v.toFixed(2)}m` },
                          { key: "build", label: "胖瘦", min: 0.7, max: 1.45, step: 0.01, fmt: (v: number) => v.toFixed(2) },
                          { key: "shoulder", label: "肩宽", min: 0.75, max: 1.35, step: 0.01, fmt: (v: number) => v.toFixed(2) },
                          { key: "headRatio", label: "头身比", min: 3.5, max: 8.2, step: 0.1, fmt: (v: number) => `${v.toFixed(1)}头` },
                        ] as const
                      ).map((field) => {
                        const body = actorBody(selectedActor);
                        const value = body[field.key];
                        return (
                          <label key={field.key} className="flex items-center gap-2 text-[11px] text-[var(--dim)]">
                            <span className="w-10 shrink-0">{field.label}</span>
                            <input
                              type="range"
                              aria-label={`${selectedActor.name} ${field.label}`}
                              min={field.min}
                              max={field.max}
                              step={field.step}
                              value={value}
                              onChange={(e) =>
                                patchActorBody(selectedActor.id, { [field.key]: Number(e.target.value) })
                              }
                              className="min-w-0 flex-1 accent-[var(--accent)]"
                            />
                            <span className="w-12 shrink-0 text-right tabular-nums text-[var(--text)]">
                              {field.fmt(value)}
                            </span>
                          </label>
                        );
                      })}
                      <div>
                        <p className="mb-1 text-[11px] text-[var(--dim)]">
                          姿势库（打在当前时间 {time.toFixed(1)}s 的关键帧上）
                        </p>
                        <div className="flex flex-wrap gap-1.5" role="group" aria-label="姿势库">
                          {(Object.keys(POSE_LABELS) as StagePose[]).map((pose) => (
                            <button
                              key={pose}
                              type="button"
                              aria-label={`${selectedActor.name} 姿势 ${POSE_LABELS[pose]}`}
                              onClick={() => applyPoseAtTime(selectedActor, pose)}
                              className="flex h-7 items-center rounded-md bg-[var(--glass-fill)] px-2 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                            >
                              {POSE_LABELS[pose]}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div>
                        <p className="mb-1 text-[11px] text-[var(--dim)]">走位轨迹（在俯瞰地面上画）</p>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            aria-label="画一笔画轨迹"
                            aria-pressed={drawMode === "stroke"}
                            onClick={() => {
                              setViewMode("director");
                              setDrawMode(drawMode === "stroke" ? "off" : "stroke");
                              drawPointsRef.current = [];
                              setDrawPointCount(0);
                            }}
                            className={`flex h-8 items-center rounded-lg px-2.5 text-xs font-medium ${
                              drawMode === "stroke"
                                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                                : "bg-[var(--glass-fill)] text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                            }`}
                          >
                            画一笔
                          </button>
                          <button
                            type="button"
                            aria-label="逐点点击轨迹"
                            aria-pressed={drawMode === "points"}
                            onClick={() => {
                              setViewMode("director");
                              setDrawMode(drawMode === "points" ? "off" : "points");
                              drawPointsRef.current = [];
                              setDrawPointCount(0);
                            }}
                            className={`flex h-8 items-center rounded-lg px-2.5 text-xs font-medium ${
                              drawMode === "points"
                                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                                : "bg-[var(--glass-fill)] text-[var(--text)] hover:bg-[var(--glass-fill-hover)]"
                            }`}
                          >
                            逐点点击{drawMode === "points" && drawPointCount ? `（${drawPointCount} 点）` : ""}
                          </button>
                          {drawMode === "points" && drawPointCount >= 2 && (
                            <button
                              type="button"
                              aria-label="完成逐点轨迹"
                              onClick={() => {
                                applyTrajectory(selectedActor.id, drawPointsRef.current);
                                drawPointsRef.current = [];
                                setDrawPointCount(0);
                                setDrawMode("off");
                              }}
                              className="flex h-8 items-center rounded-lg bg-[var(--accent)] px-2.5 text-xs font-semibold text-[var(--on-accent)]"
                            >
                              完成轨迹
                            </button>
                          )}
                        </div>
                        {drawMode !== "off" && (
                          <p className="mt-1 text-[11px] leading-relaxed text-[var(--accent)]">
                            {drawMode === "stroke"
                              ? `在左侧地面上拖一笔，松手自动生成 ${selectedActor.name} 的走位关键帧。`
                              : `在左侧地面逐点点击路线，点「完成轨迹」生成关键帧。`}
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
              <div className="mt-3">
                <p className="mb-1 text-[11px] text-[var(--dim)]">预设运镜（当前镜头）</p>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="预设运镜">
                  {(
                    [
                      ["push", "推镜"], ["pull", "拉镜"], ["orbit", "环绕"],
                      ["track", "横移"], ["rise", "升降"], ["follow", "跟拍"],
                    ] as const
                  ).map(([kind, label]) => (
                    <button
                      key={kind}
                      type="button"
                      aria-label={`预设运镜 ${label}`}
                      disabled={isEmptyStage}
                      onClick={() => applyCameraPreset(kind)}
                      className="flex h-7 items-center rounded-md bg-[var(--glass-fill)] px-2 text-[11px] font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5">
                <label className="flex items-center gap-1.5 text-[11px] text-[var(--dim)]">
                  <input
                    type="checkbox"
                    aria-label="俯瞰显示人物名牌"
                    checked={showLabels}
                    onChange={(e) => setShowLabels(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  俯瞰名牌
                </label>
                <label className="flex items-center gap-1.5 text-[11px] text-[var(--dim)]">
                  <input
                    type="checkbox"
                    aria-label="导出带名牌和辅助线"
                    checked={exportHelpers}
                    onChange={(e) => setExportHelpers(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  导出带名牌/辅助线（默认关）
                </label>
              </div>
            </div>
          </div>

          {/* import to canvas */}
          <div className="border-t border-[var(--border)] p-3">
            <p className="mb-1.5 mt-2 flex items-center gap-1.5 text-[11px] text-[var(--dim)]">
              {librarySave === "saving" ? (
                <>
                  <Loader2 size={12} className="animate-spin" />
                  正在存入素材库…
                </>
              ) : librarySave === "saved" ? (
                <>
                  <Check size={12} className="text-[var(--accent)]" />
                  已自动存入素材库 · 预演动画
                </>
              ) : librarySave === "error" ? (
                <button
                  type="button"
                  aria-label="重试保存到素材库"
                  onClick={() => void saveToLibrary()}
                  className="font-medium text-[var(--danger)]"
                >
                  存入素材库失败，点这里重试
                </button>
              ) : (
                "搭建完成会自动存入素材库"
              )}
            </p>
            <button
              type="button"
              aria-label="一键生成正式视频到画布"
              disabled={recording || isEmptyStage || planning}
              onClick={() => void exportVideo("gen")}
              className="flex h-11 w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] text-sm font-semibold text-[var(--on-accent)] disabled:opacity-40"
            >
              <Sparkles size={15} />
              {recording
                ? "录制预演中…"
                : "导入画布 · 一键生成正式视频（预演作运镜参考）"}
            </button>
            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
              附分镜关键帧 + 运镜走位指令作参考；模型遵循是概率性的，贴近预演但不保证逐帧一致。
            </p>
            <div className="mt-1.5 grid grid-cols-2 gap-1.5">
              <button
                type="button"
                aria-label="导入预演台节点到画布"
                disabled={recording || isEmptyStage || planning}
                onClick={exportStageNode}
                className="flex h-10 items-center justify-center gap-1 rounded-xl bg-[var(--glass-fill)] px-1 text-xs font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
              >
                <Boxes size={14} /> 导入预演台节点
              </button>
              <button
                type="button"
                aria-label="导入预演视频到画布"
                disabled={recording || isEmptyStage || planning}
                onClick={() => void exportVideo("video")}
                className="flex h-10 items-center justify-center gap-1 rounded-xl bg-[var(--glass-fill)] px-1 text-xs font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
              >
                <Video size={14} /> 导入预演视频
              </button>
            </div>
            <button
              type="button"
              aria-label="导出深度参考帧到画布"
              disabled={recording || isEmptyStage || planning}
              onClick={exportDepthFrame}
              className="mt-1.5 flex h-9 w-full items-center justify-center gap-1 rounded-xl bg-[var(--glass-fill)] px-1 text-xs font-medium text-[var(--text)] hover:bg-[var(--glass-fill-hover)] disabled:opacity-40"
            >
              导出深度参考帧（深度图控制信号）
            </button>
          </div>
        </Rise>
      </div>

      {/* timeline: shot strip + scrubber, full width under scene+rail */}
      <Rise
        y={16}
        delay={0.14}
        className="border-t border-[var(--border)] bg-[var(--surface)] px-3 pt-2"
        style={{ paddingBottom: "max(10px, env(safe-area-inset-bottom))" }}
      >
            {shots.length > 0 && (
              <div className="mb-2 flex gap-1" role="group" aria-label="分镜条">
                {shots.map((shot, i) => (
                  <button
                    key={shot.id}
                    type="button"
                    aria-label={`分镜 ${i + 1} ${shot.title} ${shot.start.toFixed(1)} 到 ${shot.end.toFixed(1)} 秒`}
                    aria-pressed={shot.id === currentShot?.id}
                    onClick={() => {
                      seek(shot.start + 0.01);
                      patchScene({ activeCameraId: shot.cameraId });
                      setViewMode("director");
                      playingRef.current = true;
                      setPlaying(true);
                    }}
                    style={{
                      flexGrow: Math.max(0.4, shot.end - shot.start),
                      flexBasis: 0,
                    }}
                    className={`min-w-0 truncate rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors duration-200 ${
                      shot.id === currentShot?.id
                        ? "bg-[var(--accent)] text-[var(--on-accent)]"
                        : "bg-[var(--glass-fill)] text-[var(--dim)] hover:text-[var(--text)]"
                    }`}
                  >
                    镜{i + 1} {shot.title}
                  </button>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label={playing ? "暂停预演" : "播放预演"}
                onClick={togglePlay}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--accent)] text-[var(--on-accent)]"
              >
                {playing ? <Pause size={17} /> : <Play size={17} />}
              </button>
              <input
                type="range"
                aria-label="预演时间轴"
                min={0}
                max={scene.duration}
                step={0.05}
                value={time}
                onChange={(e) => seek(Number(e.target.value))}
                className="min-w-0 flex-1 accent-[var(--accent)]"
              />
              <span className="shrink-0 text-xs tabular-nums text-[var(--dim)]">
                {time.toFixed(1)} / {scene.duration}s
              </span>
            </div>
      </Rise>
    </div>
  );
}
