import { useRef } from "react";
import type * as React from "react";
import { nodeAabb, type CanvasNode, type Viewport } from "./canvas";

interface Props {
  nodes: CanvasNode[];
  viewport: Viewport;
  size: { w: number; h: number };
  onJump: (worldX: number, worldY: number) => void;
}

const W = 176;
const H = 124;

export function Minimap({ nodes, viewport, size, onJump }: Props) {
  const dragRef = useRef(false);

  const view = {
    minX: -viewport.x / viewport.zoom,
    minY: -viewport.y / viewport.zoom,
    maxX: (size.w - viewport.x) / viewport.zoom,
    maxY: (size.h - viewport.y) / viewport.zoom,
  };

  let minX = view.minX;
  let minY = view.minY;
  let maxX = view.maxX;
  let maxY = view.maxY;
  for (const n of nodes) {
    const b = nodeAabb(n);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  const pad = 120;
  minX -= pad;
  minY -= pad;
  maxX += pad;
  maxY += pad;
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const scale = Math.min(W / bw, H / bh);
  const ox = (W - bw * scale) / 2 - minX * scale;
  const oy = (H - bh * scale) / 2 - minY * scale;
  const mx = (wx: number) => wx * scale + ox;
  const my = (wy: number) => wy * scale + oy;

  const jumpFromEvent = (e: React.PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const lx = e.clientX - rect.left;
    const ly = e.clientY - rect.top;
    onJump((lx - ox) / scale, (ly - oy) / scale);
  };

  return (
    <div
      role="application"
      aria-label="小地图，点击或拖动跳转视图"
      className="relative overflow-hidden glass rounded-xl"
      style={{ width: W, height: H, touchAction: "none" }}
      onPointerDown={(e) => {
        dragRef.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        jumpFromEvent(e);
      }}
      onPointerMove={(e) => {
        if (dragRef.current) jumpFromEvent(e);
      }}
      onPointerUp={() => {
        dragRef.current = false;
      }}
      onPointerCancel={() => {
        dragRef.current = false;
      }}
    >
      {nodes.map((n) => {
        const b = nodeAabb(n);
        return (
          <div
            key={n.id}
            className="absolute rounded-[2px]"
            style={{
              left: mx(b.minX),
              top: my(b.minY),
              width: Math.max(3, (b.maxX - b.minX) * scale),
              height: Math.max(3, (b.maxY - b.minY) * scale),
              background:
                n.type === "image"
                  ? "var(--minimap-node-image)"
                  : "var(--minimap-node-gen)",
            }}
          />
        );
      })}
      <div
        className="pointer-events-none absolute rounded-[3px] border border-[var(--accent)] bg-[var(--accent)]/10"
        style={{
          left: mx(view.minX),
          top: my(view.minY),
          width: Math.max(8, (view.maxX - view.minX) * scale),
          height: Math.max(8, (view.maxY - view.minY) * scale),
        }}
      />
    </div>
  );
}
