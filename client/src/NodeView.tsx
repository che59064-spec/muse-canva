import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
AlertCircle,
Boxes,
Clapperboard,
ImageOff,
Loader2,
RefreshCw,
Scaling,
Sparkles,
Type,
Music,
ZoomIn,
ZoomOut,
} from "lucide-react";
import { nodeResolution, type CanvasNode } from "./canvas";
import { ProviderLogo } from "./providerLogos";

interface Props {
  node: CanvasNode;
  imageUrl?: string;
  /** ≤480px server thumbnail for this node's media, when one exists.
   * While the node is small on screen (useThumb), the thumb renders
   * instead of the full-res original / a live <video> decoder: a
   * zoomed-out board was decoding ~65MP of images (~247MB RGBA)
   * plus 14 video elements while JS heap read ~20MB — media decode,
   * not JS heap, is the WebView memory peak. Selecting the node or
   * zooming in swaps the original back. */
  thumbUrl?: string;
  useThumb?: boolean;
  selected: boolean;
  singleSelected: boolean;
  handMode: boolean;
  zoom: number;
  showPorts: boolean;
  onResizeStep?: (id: string, factor: number) => void;
  onRetryGen?: (id: string) => void;
  /** Opens the 3D 预演台 editor for a stage node. */
  onOpenStage?: (id: string) => void;
  /** Reports a loaded media element's natural pixel size so the app
   *  can refit a window whose shape matches neither the media nor the
   *  node's selected aspect (leftover landscape box, portrait media). */
  onMediaSize?: (id: string, w: number, h: number) => void;
  /** External platform name for a gen node; null/undefined = Muse
   *  built-in. The node face must name the real engine — an agnes
   *  queue wait labeled "Muse 正在生成" read as an internal failure. */
  engineName?: string | null;
  /** Vendor logo for the external engine, shown on the node badge. */
  engineLogo?: string;
  /** Live progress line from the pending job (queue retries…). */
  progressNote?: string | null;
}

function NodeViewInner({
  node,
  imageUrl,
  thumbUrl,
  useThumb,
  selected,
  singleSelected,
  handMode,
  zoom,
  showPorts,
  onResizeStep,
  onRetryGen,
  onOpenStage,
  onMediaSize,
  engineName,
  engineLogo,
  progressNote,
}: Props) {
  const [sizeMenuOpen, setSizeMenuOpen] = useState(false);

  useEffect(() => {
    if (!singleSelected) setSizeMenuOpen(false);
  }, [singleSelected]);

  const cursor = handMode ? "grab" : "move";

  return (
    <div
      data-node-root={node.id}
      className="absolute left-0 top-0"
      style={{
        width: node.w,
        height: node.h,
        zIndex: node.z,
        transform: `translate(${node.x}px, ${node.y}px) rotate(${node.rotation}deg)`,
        cursor,
      }}
    >
      <div className="node-in h-full w-full">
      {node.type === "image" &&
        (imageUrl ? (
          <CanvasImage
            src={useThumb && thumbUrl ? thumbUrl : imageUrl}
            eager
            onLoadSize={
              useThumb && thumbUrl
                ? undefined
                : (w, h) => onMediaSize?.(node.id, w, h)
            }
            imgClassName="block h-full w-full rounded-[6px] bg-[var(--matte)] object-contain shadow-[0_10px_30px_var(--media-shadow)] ring-1 ring-[var(--media-ring)]"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center glass-card rounded-[6px] text-[var(--dim)]">
            <ImageOff size={22} />
          </div>
        ))}

      {node.type === "video" && (
        <div className="relative h-full w-full overflow-hidden rounded-[6px] bg-[var(--matte)] shadow-[0_10px_30px_var(--media-shadow)] ring-1 ring-[var(--media-ring)]">
          <div
            aria-hidden
            className="absolute inset-x-0 top-0 z-10 flex h-6 items-center gap-1 bg-black/55 px-2 text-[11px] font-medium text-white/85"
            style={{ cursor: handMode ? "grab" : "move" }}
          >
            <Clapperboard size={12} /> 视频 · 顶部拖动
          </div>
          {imageUrl && useThumb && thumbUrl ? (
            <CanvasImage
              src={thumbUrl}
              imgClassName="block h-full w-full object-contain"
            />
          ) : imageUrl ? (
            <CanvasVideo
              src={imageUrl}
              className="h-full w-full object-contain"
              onMeta={(w, h) => onMediaSize?.(node.id, w, h)}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[var(--dim)]">
              <ImageOff size={22} />
            </div>
          )}
        </div>
      )}

      {node.type === "gen" && (
        <GenNodeBody
          node={node}
          mediaUrl={imageUrl}
          thumbUrl={thumbUrl}
          useThumb={useThumb}
          onRetryGen={onRetryGen}
          onMediaSize={onMediaSize}
          engineName={engineName}
          engineLogo={engineLogo}
          progressNote={progressNote}
        />
      )}

      {node.type === "text" && (
        <div className="glass-card flex h-full w-full flex-col overflow-hidden rounded-[10px] p-3">
          <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--accent)]">
            <Type size={12} /> 文本
          </div>
          <p className="min-h-0 flex-1 overflow-hidden whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--text)]">
            {node.text || "（空文本，选中后在下方编辑；连到生成节点作提示词参考）"}
          </p>
        </div>
      )}

      {node.type === "audio" && (
        <div className="glass-card flex h-full w-full flex-col justify-center gap-2 overflow-hidden rounded-[10px] p-3">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--accent)]">
            <Music size={12} /> 音频
          </div>
          <p className="truncate text-[13px] text-[var(--text)]">
            {node.text || "音频节点"}
          </p>
          {imageUrl ? (
            <audio
              src={imageUrl}
              controls
              preload="metadata"
              aria-label={node.text || "音频"}
              className="w-full"
              onPointerDown={(e) => e.stopPropagation()}
            />
          ) : (
            <p className="text-xs text-[var(--dim)]">音频加载中…</p>
          )}
        </div>
      )}

      {node.type === "stage" && (
        <StageNodeBody
          node={node}
          imageUrl={imageUrl}
          onOpenStage={onOpenStage}
        />
      )}
      </div>

      {selected && (
        <div
          aria-hidden
          className="node-ring-in pointer-events-none absolute rounded-[6px]"
          style={{
            inset: -4 / zoom,
            border: `${1.5 / zoom}px solid var(--accent)`,
          }}
        />
      )}

      {singleSelected && (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute left-1/2 w-px bg-[var(--accent)]"
            style={{
              top: -26 / zoom,
              height: 26 / zoom,
              transform: "translateX(-0.5px)",
            }}
          />
          <div
            data-rotate="1"
            role="button"
            aria-label="旋转节点"
            className="absolute flex items-center justify-center rounded-full border border-[var(--accent)] bg-[var(--glass-strong)] backdrop-blur-md"
            style={{
              left: "50%",
              top: -26 / zoom,
              width: 15 / zoom,
              height: 15 / zoom,
              transform: "translate(-50%, -50%)",
              cursor: "grab",
            }}
          >
            <div
              className="rounded-full bg-[var(--accent)]"
              style={{ width: 5 / zoom, height: 5 / zoom }}
            />
          </div>
          {/* Sizing is a BUTTON, not a drag handle: tapping the corner
              button opens a small menu with 放大 / 缩小 steps. There is
              deliberately no always-on drag handle — the old corner drag
              target was easy to grab by accident and fought with node
              dragging on touch. */}
          <button
            type="button"
            data-size-toggle="1"
            aria-label="调整节点大小"
            aria-expanded={sizeMenuOpen}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setSizeMenuOpen((v) => !v);
            }}
            className="absolute z-20 flex items-center justify-center rounded-full border border-[var(--accent)] bg-[var(--glass-strong)] text-[var(--accent)] shadow-md backdrop-blur-md"
            style={{
              left: "100%",
              top: "100%",
              width: 26 / zoom,
              height: 26 / zoom,
              minHeight: 0,
              transform: "translate(-50%, -50%)",
              cursor: "pointer",
            }}
          >
            <Scaling size={Math.max(10, 14 / zoom)} />
          </button>
          {sizeMenuOpen && onResizeStep && (
            <div
              className="absolute z-30 flex items-center gap-1 glass rounded-xl p-1"
              style={{
                left: "100%",
                top: "100%",
                transform: `translate(-100%, ${10 / zoom}px) scale(${1 / zoom})`,
                transformOrigin: "100% 0",
              }}
            >
              <button
                type="button"
                aria-label="放大节点"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onResizeStep(node.id, 1.25);
                }}
                className="flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
              >
                <ZoomIn size={15} /> 放大
              </button>
              <button
                type="button"
                aria-label="缩小节点"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onResizeStep(node.id, 0.8);
                }}
                className="flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-sm font-medium text-[var(--text)] hover:bg-[var(--glass-fill)]"
              >
                <ZoomOut size={15} /> 缩小
              </button>
            </div>
          )}
        </>
      )}

      {showPorts && (
        <>
          {(
            [
              { side: "in", label: "连线入口：拖到这里作为参考目标" },
              { side: "out", label: "连线出口：从这里拖出连线" },
            ] as const
          ).map(({ side, label }) => {
            // The grab target stays thumb-sized on screen at any zoom.
            // The visible dot alone is 16/zoom world px — at the zoom
            // levels users actually work at that shrinks to ~10 screen
            // px, so a connect drag almost always missed the dot and
            // silently turned into a node drag instead (a real cause of
            // "外部图片连不上节点"). The visible ring stays small; an
            // invisible hit area of at least ~38 screen px around it
            // does the catching. data-port stays on the outer element
            // so the canvas gesture handler finds it via closest().
            const hit = Math.max(20, 38 / zoom);
            const dot = 16 / zoom;
            return (
              <div
                key={side}
                data-port={side}
                role="button"
                aria-label={label}
                className="absolute z-20 flex items-center justify-center"
                style={{
                  left: side === "in" ? 0 : "100%",
                  top: "50%",
                  width: hit,
                  height: hit,
                  transform: "translate(-50%, -50%)",
                  cursor: "crosshair",
                }}
              >
                <div
                  className="flex items-center justify-center rounded-full border-2 border-[var(--accent)] bg-[var(--glass-strong)] backdrop-blur-md"
                  style={{ width: dot, height: dot }}
                >
                  <div
                    className="rounded-full bg-[var(--accent)]"
                    style={{ width: 6 / zoom, height: 6 / zoom }}
                  />
                </div>
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}

/**
 * Memoized: a pan/zoom re-renders App every frame, and without
 * this every node body (media, badges, ports) re-rendered with
 * it. `zoom` only counter-scales the selection chrome and ports,
 * so an unselected node ignores zoom changes entirely — during a
 * pan nothing about it changes and React skips it. Node object
 * identity is stable across pan/zoom (drag replaces only the
 * dragged nodes), so the shallow compare is exact.
 */
export const NodeView = memo(NodeViewInner, (prev, next) => {
  if (
    prev.node !== next.node ||
    prev.imageUrl !== next.imageUrl ||
    prev.thumbUrl !== next.thumbUrl ||
    prev.useThumb !== next.useThumb ||
    prev.selected !== next.selected ||
    prev.singleSelected !== next.singleSelected ||
    prev.handMode !== next.handMode ||
    prev.showPorts !== next.showPorts ||
    prev.engineName !== next.engineName ||
    prev.engineLogo !== next.engineLogo ||
    prev.progressNote !== next.progressNote ||
    prev.onResizeStep !== next.onResizeStep ||
    prev.onRetryGen !== next.onRetryGen ||
    prev.onOpenStage !== next.onOpenStage ||
    prev.onMediaSize !== next.onMediaSize
  ) {
    return false;
  }
  if ((next.selected || next.showPorts) && prev.zoom !== next.zoom) {
    return false;
  }
  return true;
});

/**
 * Video player for canvas nodes, with a loading fallback.
 *
 * Why the fallback exists: the media bytes and the blob URL are fine
 * (ffprobe-clean H.264/AAC MP4s, and the same URL reads fine through
 * fetch — the reference-image chain depends on that), yet on the user's
 * device the <video> element sat on a black box that never loaded. Some
 * WebView media stacks cannot drive playback off the blob endpoint's
 * responses (range/media handling differs from a plain fetch), so the
 * direct <video src> load stalls forever with no error surfaced. This
 * component therefore:
 * - starts with the direct URL (progressive playback where it works);
 * - if metadata has not arrived within 6s, or the element errors,
 *   downloads the file with fetch() and plays it from an object URL,
 *   which bypasses the media-loading path entirely;
 * - if that also fails, shows a visible error state with a retry
 *   button instead of a silent black rectangle;
 * - sets playsInline so iOS/WebView playback stays inline instead of
 *   handing off to a fullscreen player that may never appear.
 */
function CanvasVideo({
  src,
  className,
  onMeta,
}: {
  src: string;
  className?: string;
  /** Called with the video's natural pixel size once metadata loads. */
  onMeta?: (w: number, h: number) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const blobTriedRef = useRef(false);
  const [activeSrc, setActiveSrc] = useState(src);
  const [status, setStatus] = useState<
    "loading" | "ready" | "fetching" | "error"
  >("loading");

  const clearObjectUrl = useCallback(() => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  }, []);

  const blobFallback = useCallback(async () => {
    blobTriedRef.current = true;
    setStatus("fetching");
    try {
      const resp = await fetch(src);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (blob.size === 0) throw new Error("empty video");
      clearObjectUrl();
      const url = URL.createObjectURL(blob);
      objectUrlRef.current = url;
      setActiveSrc(url);
      setStatus("loading");
    } catch {
      setStatus("error");
    }
  }, [src, clearObjectUrl]);

  // A new source starts over from the direct URL.
  useEffect(() => {
    blobTriedRef.current = false;
    clearObjectUrl();
    setActiveSrc(src);
    setStatus("loading");
  }, [src, clearObjectUrl]);

  useEffect(() => clearObjectUrl, [clearObjectUrl]);

  // Stall watchdog for the direct path: with faststart MP4s the
  // metadata (and first frame) normally arrives within a couple of
  // seconds even on mobile data. Still nothing after 6s means this
  // player cannot use the endpoint's media responses — switch to the
  // fetch/object-URL path instead of spinning on black. (Was 10s:
  // with every video on the board black for that long, the canvas
  // read as "everything is broken" before the fallback even fired.)
  useEffect(() => {
    if (status !== "loading" || blobTriedRef.current) return;
    const t = window.setTimeout(() => {
      if (videoRef.current && videoRef.current.readyState < 1) {
        void blobFallback();
      }
    }, 6000);
    return () => window.clearTimeout(t);
  }, [status, activeSrc, blobFallback]);

  const retry = () => {
    if (objectUrlRef.current) {
      // The object-URL path failed too; one more direct attempt.
      clearObjectUrl();
      blobTriedRef.current = false;
      setActiveSrc(src);
      setStatus("loading");
    } else {
      void blobFallback();
    }
  };

  return (
    <>
      <video
        key={activeSrc}
        ref={videoRef}
        src={activeSrc}
        controls
        playsInline
        preload="metadata"
        className={className}
        onPointerDown={(e) => e.stopPropagation()}
        onLoadedMetadata={(e) => {
          setStatus("ready");
          const el = e.currentTarget;
          if (el.videoWidth && el.videoHeight)
            onMeta?.(el.videoWidth, el.videoHeight);
        }}
        onError={() => {
          if (!blobTriedRef.current) void blobFallback();
          else setStatus("error");
        }}
      />
      {status === "fetching" && (
        <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-black/60 px-4 text-center">
          <Loader2 size={22} className="animate-spin text-[var(--accent)]" />
          <p className="text-xs leading-relaxed text-white/85">
            正在换一种方式加载视频…
          </p>
        </div>
      )}
      {status === "error" && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-black/70 px-4 text-center">
          <AlertCircle size={22} className="text-[var(--danger)]" />
          <p className="text-xs leading-relaxed text-white/85">
            视频加载失败，文件本身是好的，可能是当前网络或播放器没接上。
          </p>
          <button
            type="button"
            aria-label="重新加载视频"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              retry();
            }}
            className="mt-1 flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--accent-ink)]"
          >
            <RefreshCw size={13} /> 重新加载
          </button>
        </div>
      )}
    </>
  );
}

/**
 * Face of a 3D 预演台 node: the last exported previs screenshot (if
 * any) under a dark header bar, with an explicit 打开预演台 button —
 * tapping the node body itself stays a select/drag gesture, same as
 * every other node. Deliberately reports no media size: the box is
 * the user's chosen stage window, not fitted to the screenshot.
 */
function StageNodeBody({
  node,
  imageUrl,
  onOpenStage,
}: {
  node: CanvasNode;
  imageUrl?: string;
  onOpenStage?: (id: string) => void;
}) {
  let summary = "模型按提示词现搭场景与分镜";
  let plannedPrompt = "";
  try {
    const scene = JSON.parse(node.stageData ?? "") as {
      actors?: unknown[];
      shots?: unknown[];
      duration?: number;
      aspect?: string;
      prompt?: string;
    };
    const actors = Array.isArray(scene.actors) ? scene.actors.length : 0;
    const shots = Array.isArray(scene.shots) ? scene.shots.length : 0;
    if (shots) {
      summary = `分镜 ${shots} · 演员 ${actors} · ${scene.duration ?? 5}秒 · ${scene.aspect ?? "16:9"}`;
    } else if (actors) {
      summary = `演员 ${actors} · 尚未生成模型分镜 · ${scene.duration ?? 5}秒`;
      plannedPrompt = `已有 ${actors} 名演员（旧场景/手动摆放），打开预演台写提示词，模型会重新拆分镜搭建`;
    }
    if (typeof scene.prompt === "string") plannedPrompt = scene.prompt;
  } catch {
    // Keep the generic summary; the editor repairs the scene on open.
  }
  return (
    <div className="relative h-full w-full overflow-hidden rounded-[6px] bg-[#17191f] shadow-[0_10px_30px_var(--media-shadow)] ring-1 ring-[var(--media-ring)]">
      {imageUrl ? (
        <CanvasImage
          src={imageUrl}
          eager
          imgClassName="block h-full w-full object-cover"
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center">
          <Boxes size={30} className="text-[var(--accent)]" />
          <p className="line-clamp-3 text-xs leading-relaxed text-white/60">
            {plannedPrompt.startsWith("已有")
              ? plannedPrompt
              : plannedPrompt
                ? `已按提示词现搭：「${plannedPrompt}」`
                : "还没有场景，打开预演台写提示词，模型现场拆分镜搭白模"}
          </p>
        </div>
      )}
      <div className="absolute inset-x-0 top-0 z-10 flex h-7 items-center gap-1.5 bg-black/60 px-2 text-[11px] font-medium text-white/90">
        <Boxes size={12} className="shrink-0 text-[var(--accent)]" />
        <span className="shrink-0 font-semibold">3D 预演台</span>
        <span className="truncate text-white/60">{summary}</span>
      </div>
      <button
        type="button"
        aria-label="打开预演台"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onOpenStage?.(node.id);
        }}
        className="absolute bottom-2 left-1/2 z-10 flex h-9 -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--accent)] px-3.5 text-xs font-semibold text-[var(--on-accent)] shadow-lg"
      >
        <Boxes size={14} /> 打开预演台
      </button>
    </div>
  );
}

function GenNodeBody({
  node,
  mediaUrl,
  thumbUrl,
  useThumb,
  onRetryGen,
  onMediaSize,
  engineName,
  engineLogo,
  progressNote,
}: {
  node: CanvasNode;
  mediaUrl?: string;
  thumbUrl?: string;
  useThumb?: boolean;
  onRetryGen?: (id: string) => void;
  onMediaSize?: (id: string, w: number, h: number) => void;
  engineName?: string | null;
  engineLogo?: string;
  progressNote?: string | null;
}) {
  const kind = node.genKind ?? "image";
  const status = node.genStatus ?? "idle";
  const aspect = node.aspect ?? "16:9";
  const hasMedia = !!mediaUrl && status !== "generating";
  const resolution = nodeResolution(node, kind);
  const paramLabel =
    kind === "video"
      ? `${aspect} · ${node.durationSec ?? 5}s${resolution !== "standard" ? " · 放大1080p" : " · 720p"}`
      : `${aspect}${resolution !== "standard" ? ` · ${resolution === "ultra" ? "4K" : "2K"}` : ""}`;

  return (
    <div className="relative h-full w-full glass-card overflow-hidden rounded-[10px]">
      {status === "generating" && (
        <div aria-hidden className="gen-shimmer pointer-events-none absolute inset-0" />
      )}
      {hasMedia &&
        (kind === "video" ? (
          <>
            <div
              aria-hidden
              className="absolute inset-x-0 top-0 z-10 flex h-6 items-center gap-1 bg-black/55 px-2 text-[11px] font-medium text-white/85"
              style={{ cursor: "move" }}
            >
              <Clapperboard size={12} /> 视频 · 顶部拖动
            </div>
            {useThumb && thumbUrl ? (
              <CanvasImage
                src={thumbUrl}
                imgClassName="block h-full w-full bg-[var(--matte)] object-contain"
              />
            ) : (
              <CanvasVideo
                src={mediaUrl}
                className="h-full w-full bg-[var(--matte)] object-contain"
                onMeta={(w, h) => onMediaSize?.(node.id, w, h)}
              />
            )}
          </>
        ) : (
          <CanvasImage
            src={useThumb && thumbUrl ? thumbUrl : mediaUrl}
            alt={node.text ?? ""}
            eager
            onLoadSize={
              useThumb && thumbUrl
                ? undefined
                : (w, h) => onMediaSize?.(node.id, w, h)
            }
            imgClassName="block h-full w-full bg-[var(--matte)] object-contain"
          />
        ))}

      {!hasMedia && (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center">
          {status === "generating" ? (
            <>
              {engineLogo ? (
                <ProviderLogo src={engineLogo} name={engineName ?? undefined} size={34} className="rounded-lg" />
              ) : (
                <Loader2 size={26} className="animate-spin text-[var(--accent)]" />
              )}
              <p className="text-sm font-medium text-[var(--text)]">
                {engineName
                  ? `${engineName} 正在生成${kind === "video" ? "视频" : "图片"}…`
                  : kind === "video"
                    ? "Muse 正在生成视频…"
                    : "正在生成图片…"}
              </p>
              <p className="text-xs leading-relaxed text-[var(--dim)]">
                {progressNote
                  ? progressNote
                  : engineName
                    ? `外接平台 ${engineName} 生成中（不是 Muse 内置），平台排队时可能要十几分钟，可以先做别的。超过 30 分钟会自动结束，到时可重新生成。`
                    : kind === "video"
                      ? "视频由 Muse 在后台生成（长段更久），通常要几分钟，可以先做别的。超过 60 分钟会自动结束，到时可重新生成。"
                      : "有连线参考图时，参考图会作为图片输入一并交给生图模型（后台生成，约一两分钟）；没有参考图时马上就好。"}
              </p>
            </>
          ) : status === "failed" ? (
            <>
              <AlertCircle size={24} className="text-[var(--danger)]" />
              <p className="text-sm font-medium text-[var(--text)]">生成失败</p>
              <p title={node.genError ?? undefined} className="line-clamp-3 text-xs leading-relaxed text-[var(--dim)]">
                {node.genError ?? "请改一下提示词再试"}
              </p>
              {onRetryGen && (
                <button
                  type="button"
                  aria-label="重新生成"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRetryGen(node.id);
                  }}
                  className="mt-1 flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--accent-ink)]"
                >
                  <RefreshCw size={13} /> 重新生成
                </button>
              )}
            </>
          ) : (
            <>
              <Sparkles size={24} className="text-[var(--accent)]" />
              <p className="text-sm font-medium text-[var(--text)]">
                {kind === "video" ? "生成视频" : "生成图片"}
              </p>
              <p title={node.genError ?? undefined} className="line-clamp-3 text-xs leading-relaxed text-[var(--dim)]">
                {node.text
                  ? node.text
                  : "选中这个节点，在下方写提示词、设参数，点生成。"}
              </p>
            </>
          )}
        </div>
      )}

      <div className="pointer-events-none absolute bottom-1.5 left-1.5 z-10 flex items-center gap-1">
        <span className="flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[11px] font-medium text-white/90">
          {engineLogo ? (
            <ProviderLogo src={engineLogo} name={engineName ?? undefined} size={14} />
          ) : kind === "video" ? (
            <Clapperboard size={11} />
          ) : (
            <Sparkles size={11} />
          )}
          {paramLabel} · {engineName ?? "Muse 内置"}
        </span>
        {status === "generating" && (
          <span className="flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)]">
            <Loader2 size={11} className="animate-spin" /> 生成中
          </span>
        )}
        {status === "failed" && (
          <span className="rounded-md bg-black/60 px-1.5 py-0.5 text-[11px] font-medium text-[#ff9d9d]">
            失败
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Image renderer with the same loading fallback as CanvasVideo.
 *
 * Why it exists: the media bytes and blob URLs are verifiably fine
 * (the audit browser renders every image, and a plain fetch() of the
 * same URL succeeds on the user's device — the generation
 * reference-image chain depends on that), yet on the user's device
 * WebView the plain <img> loads from the blob endpoint stall or fail
 * the same way <video> loads did before CanvasVideo: an <img> that
 * never loads paints nothing at all — no error, no UI, just the empty
 * matte box — so when the endpoint's media responses stopped working
 * for images too, EVERY picture on the canvas read as broken at once
 * ("画布视频图片全断了"). This component therefore mirrors the video
 * treatment:
 * - starts with the direct URL;
 * - on error — and, for canvas images (eager), when the element is
 *   still incomplete after 6s — downloads the file with fetch() and
 *   shows it from an object URL, bypassing the media-loading path;
 * - if that also fails, shows a visible error state with a retry
 *   control instead of a silent empty box.
 *
 * Panel thumbnails pass variant="thumb": a compact overlay, no stall
 * watchdog (they are lazy-loaded, so "not loaded yet" is normal), and
 * the retry target is the overlay itself — the thumbnail sits inside
 * a <button>, so it cannot nest another button. Object URLs are
 * revoked on source change/unmount.
 */
export function CanvasImage({
  src,
  alt,
  className,
  imgClassName,
  eager = false,
  variant = "full",
  loading,
  onLoadSize,
}: {
  src: string;
  alt?: string;
  /** Wrapper classes (the positioning context for the overlays). */
  className?: string;
  /** Classes for the <img> itself. */
  imgClassName?: string;
  /** Canvas images: also fall back when the direct load stalls. */
  eager?: boolean;
  variant?: "full" | "thumb";
  loading?: "lazy" | "eager";
  /** Called with the image's natural pixel size once it loads. */
  onLoadSize?: (w: number, h: number) => void;
}) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  // Thumbnails are original-resolution files shown small: a wall of
  // them decodes dozens of full-size bitmaps. Mount the <img> only
  // near the viewport and unmount it when scrolled away so the
  // decoded bitmap is released instead of accumulating.
  const [near, setNear] = useState(variant !== "thumb");
  useEffect(() => {
    if (variant !== "thumb") {
      setNear(true);
      return;
    }
    const el = wrapRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => setNear(entries.some((e) => e.isIntersecting)),
      { rootMargin: "240px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [variant]);
  const objectUrlRef = useRef<string | null>(null);
  const blobTriedRef = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [activeSrc, setActiveSrc] = useState(src);
  const [status, setStatus] = useState<
    "loading" | "ready" | "fetching" | "error"
  >("loading");

  const clearObjectUrl = useCallback(() => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  }, []);

  const blobFallback = useCallback(async () => {
    if (blobTriedRef.current) return;
    blobTriedRef.current = true;
    setStatus("fetching");
    try {
      const resp = await fetch(src);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (blob.size === 0) throw new Error("empty image");
      clearObjectUrl();
      const url = URL.createObjectURL(blob);
      objectUrlRef.current = url;
      setActiveSrc(url);
      setStatus("loading");
    } catch {
      setStatus("error");
    }
  }, [src, clearObjectUrl]);

  // A new source starts over from the direct URL.
  useEffect(() => {
    blobTriedRef.current = false;
    clearObjectUrl();
    setActiveSrc(src);
    setStatus("loading");
  }, [src, clearObjectUrl]);

  useEffect(() => clearObjectUrl, [clearObjectUrl]);

  // Stall watchdog (canvas images only): a healthy load off the blob
  // endpoint finishes in well under a second on this device class;
  // 6s with the element still incomplete means this loader cannot
  // use the endpoint's responses — switch to the fetch path.
  useEffect(() => {
    if (!eager || status !== "loading" || blobTriedRef.current) return;
    const t = window.setTimeout(() => {
      const el = imgRef.current;
      if (el && !el.complete) void blobFallback();
    }, 6000);
    return () => window.clearTimeout(t);
  }, [eager, status, activeSrc, blobFallback]);

  const retry = () => {
    clearObjectUrl();
    blobTriedRef.current = false;
    setAttempt((a) => a + 1);
    setActiveSrc(src);
    setStatus("loading");
  };

  return (
    <div ref={wrapRef} className={className ?? "relative block h-full w-full"}>
      {!near ? (
        <div aria-hidden className={`${imgClassName ?? ""} bg-[var(--thumb-bg)]`} />
      ) : (
      <img
        key={attempt}
        ref={imgRef}
        src={activeSrc}
        alt={alt ?? ""}
        draggable={false}
        loading={loading}
        decoding="async"
        onLoad={(e) => {
          setStatus("ready");
          const el = e.currentTarget;
          if (el.naturalWidth && el.naturalHeight)
            onLoadSize?.(el.naturalWidth, el.naturalHeight);
        }}
        onError={() => {
          // Thumbnails never download the whole file as fallback:
          // a wall of them doing so at once was a memory spike.
          // The retry overlay re-tries the direct URL instead.
          if (variant !== "thumb" && !blobTriedRef.current)
            void blobFallback();
          else setStatus("error");
        }}
        className={imgClassName}
      />
      )}
      {near && status === "fetching" &&
        (variant === "thumb" ? (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/45">
            <Loader2 size={16} className="animate-spin text-white" />
          </div>
        ) : (
          <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-black/60 px-4 text-center">
            <Loader2 size={22} className="animate-spin text-[var(--accent)]" />
            <p className="text-xs leading-relaxed text-white/85">
              正在换一种方式加载图片…
            </p>
          </div>
        ))}
      {near && status === "error" &&
        (variant === "thumb" ? (
          <div
            role="button"
            tabIndex={0}
            aria-label="图片加载失败，点按重新加载"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              retry();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                retry();
              }
            }}
            className="absolute inset-0 z-10 flex cursor-pointer flex-col items-center justify-center gap-1 bg-black/60 px-1 text-center text-white/85"
          >
            <ImageOff size={16} />
            <span className="text-[10px] leading-tight">加载失败，点按重试</span>
          </div>
        ) : (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-black/70 px-4 text-center">
            <AlertCircle size={22} className="text-[var(--danger)]" />
            <p className="text-xs leading-relaxed text-white/85">
              图片加载失败，文件本身是好的，可能是当前网络或浏览器没接上。
            </p>
            <button
              type="button"
              aria-label="重新加载图片"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                retry();
              }}
              className="mt-1 flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--accent-ink)]"
            >
              <RefreshCw size={13} /> 重新加载
            </button>
          </div>
        ))}
    </div>
  );
}

/**
 * Warehouse video thumbnail: shows the video's first frame.
 *
 * Same endpoint caveat as CanvasVideo: a bare <video
 * preload="metadata"> on the user's device stalls on the blob
 * endpoint's media responses and the thumbnail stays a black square
 * forever, with no error and no recovery. On error — or when no
 * metadata has arrived within 6s — it downloads the file with
 * fetch() and points the element at an object URL instead (seeking
 * to 0.1s once metadata lands, since the #t= fragment only exists
 * on the direct URL). If that also fails it degrades to a plain
 * matte tile with an icon rather than a misleading black frame.
 */
export function CanvasVideoThumb({
  src,
  label,
  className,
}: {
  src: string;
  label: string;
  className?: string;
}) {
  // Mount near the viewport, UNMOUNT when scrolled away, and never
  // download the whole video as a fallback. The old version latched
  // "near" forever: every thumbnail ever scrolled past kept a live
  // <video> decoder + first-frame texture for the life of the page,
  // and a wall/panel of them stacked up until the WebView was
  // killed. A stalled/failed thumb degrades to a matte tile with an
  // icon; tapping the card still opens the video.
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [near, setNear] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => setNear(entries.some((e) => e.isIntersecting)),
      { rootMargin: "240px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);


  return (
    <span ref={wrapRef} className="block w-full">
      {near && !failed ? (
        <video
          ref={(v) => {
            // Release the decoder explicitly when the element goes
            // away: dropping it alone lets some WebViews hold the
            // media pipeline until GC.
            const prev = videoRef.current;
            if (prev && prev !== v) {
              prev.pause();
              prev.removeAttribute("src");
              prev.load();
            }
            videoRef.current = v;
          }}
          src={`${src}#t=0.1`}
          preload="metadata"
          muted
          playsInline
          aria-label={label}
          className={className}
          onError={() => setFailed(true)}
        />
      ) : (
        <span
          aria-label={label}
          className={`${className ?? "aspect-[4/3] w-full"} pointer-events-none flex items-center justify-center bg-[var(--matte)] text-[var(--dim)]`}
        >
          <Clapperboard size={18} />
        </span>
      )}
    </span>
  );
}
