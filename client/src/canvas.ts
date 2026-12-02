import type { ApiResponse } from "./api";
import type { api } from "./api";

export type CanvasNode = ApiResponse<typeof api, "getBoard">["nodes"][number];
export type NodeType = CanvasNode["type"];
export type CanvasEdge = ApiResponse<typeof api, "getBoard">["edges"][number];
export type GenJob = ApiResponse<typeof api, "getBoard">["jobs"][number];

export const ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4"] as const;
export type Aspect = (typeof ASPECTS)[number];
export const VIDEO_DURATIONS = [5, 10] as const;

/** Width/height ratio for an aspect label like "16:9". */
export function aspectRatio(aspect: string): number {
  const [a, b] = aspect.split(":").map(Number);
  if (!a || !b) return 1;
  return a / b;
}

/** Default node size whose media area matches the aspect ratio. */
export function sizeForAspect(aspect: string): { w: number; h: number } {
  const r = aspectRatio(aspect);
  if (r >= 1) {
    const w = 340;
    return { w, h: Math.round(w / r) };
  }
  const h = 340;
  return { w: Math.round(h * r), h };
}

/**
 * Refit a box to a new width/height ratio, preserving its long edge:
 * flipping 16:9 ↔ 9:16 keeps the window the same overall size, just
 * reoriented. The caller re-centers using the returned w/h.
 */
export function refitBoxToRatio(
  cur: { w: number; h: number },
  ratio: number,
): { w: number; h: number } {
  const long = Math.max(cur.w, cur.h);
  if (ratio >= 1) return { w: Math.round(long), h: Math.round(long / ratio) };
  return { w: Math.round(long * ratio), h: Math.round(long) };
}

/**
 * The long edge a newly added picture/video should land at: the median
 * long edge of the media/gen nodes already on the board, so an added
 * picture arrives at the same scale as the work around it ("参考我现在的
 * 大小") instead of at its raw pixel size — a 2000px character sheet
 * used to land as a 2000px node dwarfing every ~200–340px neighbour.
 * Falls back to the gen-node default (340) on an empty board and stays
 * inside a sane band, so one stray huge or tiny node can't drag every
 * new arrival with it.
 */
export function typicalLongEdge(nodes: { w: number; h: number }[]): number {
  const edges = nodes
    .map((n) => Math.max(n.w, n.h))
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  if (!edges.length) return 340;
  const mid = edges[Math.floor(edges.length / 2)] ?? 340;
  return clamp(Math.round(mid), 180, 480);
}

/** Uniformly scale a media size so its long edge becomes `longEdge`. */
export function fitToLongEdge(
  dims: { w: number; h: number },
  longEdge: number,
): { w: number; h: number } {
  const scale = longEdge / Math.max(dims.w, dims.h);
  return { w: dims.w * scale, h: dims.h * scale };
}

/** True when two width/height ratios differ by more than `tol` (relative). */
export function ratioMismatch(a: number, b: number, tol = 0.02): boolean {
  if (!a || !b) return false;
  return Math.abs(a / b - 1) > tol;
}

/** Out port (right-middle) of a node, in world coords, rotation ignored. */
export function nodeOutPort(n: CanvasNode): { x: number; y: number } {
  return { x: n.x + n.w, y: n.y + n.h / 2 };
}

/** In port (left-middle) of a node, in world coords, rotation ignored. */
export function nodeInPort(n: CanvasNode): { x: number; y: number } {
  return { x: n.x, y: n.y + n.h / 2 };
}

/** Cubic bezier path between two world points with horizontal handles. */
export function edgePath(
  a: { x: number; y: number },
  b: { x: number; y: number },
): string {
  const dx = Math.max(48, Math.abs(b.x - a.x) / 2);
  return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
}

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

/** Human wait time for a pending generation job: "不到 1 分钟" / "约 N 分钟". */
export function formatWait(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return "不到 1 分钟";
  return `约 ${Math.floor(sec / 60)} 分钟`;
}

export function uid(): string {
  return (
    Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4)
  );
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function nodeCenter(n: CanvasNode): { x: number; y: number } {
  return { x: n.x + n.w / 2, y: n.y + n.h / 2 };
}

/** Axis-aligned bounding box of a (possibly rotated) node, in world coords. */
export function nodeAabb(n: CanvasNode): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  const c = nodeCenter(n);
  const theta = (n.rotation * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const dx of [-n.w / 2, n.w / 2]) {
    for (const dy of [-n.h / 2, n.h / 2]) {
      const px = c.x + dx * cos - dy * sin;
      const py = c.y + dx * sin + dy * cos;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
  }
  return { minX, minY, maxX, maxY };
}
