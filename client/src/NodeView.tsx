import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Clapperboard,
  ImageOff,
  Loader2,
  RefreshCw,
  Scaling,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { CanvasNode } from "./canvas";

interface Props {
  node: CanvasNode;
  imageUrl?: string;
  selected: boolean;
  singleSelected: boolean;
  handMode: boolean;
  zoom: number;
  showPorts: boolean;
  onResizeStep?: (id: string, factor: number) => void;
  onRetryGen?: (id: string) => void;
  /** Reports a loaded media element's natural pixel size so the app
   *  can refit a window whose shape matches neither the media nor the
   *  node's selected aspect (leftover landscape box, portrait media). */
  onMediaSize?: (id: string, w: number, h: number) => void;
}

export function NodeView({
  node,
  imageUrl,
  selected,
  singleSelected,
  handMode,
  zoom,
  showPorts,
  onResizeStep,
  onRetryGen,
  onMediaSize,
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
      {node.type === "image" &&
        (imageUrl ? (
          <img
            src={imageUrl}
            alt=""
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth && el.naturalHeight)
                onMediaSize?.(node.id, el.naturalWidth, el.naturalHeight);
            }}
            className="block h-full w-full rounded-[6px] bg-[var(--matte)] object-contain shadow-[0_10px_30px_var(--media-shadow)] ring-1 ring-[var(--media-ring)]"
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
          {imageUrl ? (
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
          onRetryGen={onRetryGen}
          onMediaSize={onMediaSize}
        />
      )}

      {selected && (
        <div
          aria-hidden
          className="pointer-events-none absolute rounded-[6px]"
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
 * - if metadata has not arrived within 10s, or the element errors,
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
  // seconds even on mobile data. Still nothing after 10s means this
  // player cannot use the endpoint's media responses — switch to the
  // fetch/object-URL path instead of spinning on black forever.
  useEffect(() => {
    if (status !== "loading" || blobTriedRef.current) return;
    const t = window.setTimeout(() => {
      if (videoRef.current && videoRef.current.readyState < 1) {
        void blobFallback();
      }
    }, 10000);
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

function GenNodeBody({
  node,
  mediaUrl,
  onRetryGen,
  onMediaSize,
}: {
  node: CanvasNode;
  mediaUrl?: string;
  onRetryGen?: (id: string) => void;
  onMediaSize?: (id: string, w: number, h: number) => void;
}) {
  const kind = node.genKind ?? "image";
  const status = node.genStatus ?? "idle";
  const aspect = node.aspect ?? "16:9";
  const hasMedia = !!mediaUrl && status !== "generating";
  const paramLabel =
    kind === "video"
      ? `${aspect} · ${node.durationSec ?? 5}s`
      : aspect;

  return (
    <div className="relative h-full w-full glass-card overflow-hidden rounded-[10px]">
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
            <CanvasVideo
              src={mediaUrl}
              className="h-full w-full bg-[var(--matte)] object-contain"
              onMeta={(w, h) => onMediaSize?.(node.id, w, h)}
            />
          </>
        ) : (
          <img
            src={mediaUrl}
            alt={node.text ?? ""}
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth && el.naturalHeight)
                onMediaSize?.(node.id, el.naturalWidth, el.naturalHeight);
            }}
            className="block h-full w-full bg-[var(--matte)] object-contain"
          />
        ))}

      {!hasMedia && (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center">
          {status === "generating" ? (
            <>
              <Loader2 size={26} className="animate-spin text-[var(--accent)]" />
              <p className="text-sm font-medium text-[var(--text)]">
                {kind === "video" ? "Muse 正在生成视频…" : "正在生成图片…"}
              </p>
              <p className="text-xs leading-relaxed text-[var(--dim)]">
                {kind === "video"
                  ? "视频由 Muse 在后台生成，通常要几分钟，可以先做别的。超过 15 分钟会自动结束，到时可重新生成。"
                  : "有连线参考图时，参考图会作为图片输入一并交给生图模型（后台生成，约一两分钟）；没有参考图时马上就好。"}
              </p>
            </>
          ) : status === "failed" ? (
            <>
              <AlertCircle size={24} className="text-[var(--danger)]" />
              <p className="text-sm font-medium text-[var(--text)]">生成失败</p>
              <p className="line-clamp-3 text-xs leading-relaxed text-[var(--dim)]">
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
              <p className="line-clamp-3 text-xs leading-relaxed text-[var(--dim)]">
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
          {kind === "video" ? <Clapperboard size={11} /> : <Sparkles size={11} />}
          {paramLabel}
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
