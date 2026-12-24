// Shared motion kit (React `motion`): one spring language for every
// surface — home, canvas chrome, 3D 预演台， 剧情短剧工作台 and the
// 模型 API panel — so entrances, sheets, tab pills and list staggers
// all move the same way: a soft macOS-style spring with a barely-there
// overshoot, never bouncy or cheap. The CSS half of the language
// (jelly press, glass sheen, focus ring, node entrance) lives in
// theme.css; buttons whose transform motion drives per-frame take
// .motion-btn so the global CSS transform transition doesn't fight it.
//
// Animation is always on, matching the existing jelly/pop behavior:
// no reduced-motion gate hides it.

import { motion, type Transition } from "motion/react";
import {
createContext,
useContext,
useRef,
useState,
type CSSProperties,
type ReactNode,
} from "react";

export { motion };

/** Section entrances: settles like a macOS window, no visible bounce. */
export const springSoft: Transition = {
  type: "spring",
  stiffness: 260,
  damping: 30,
  mass: 0.9,
};

/** Sheets/dialogs: a touch firmer so big surfaces feel planted. */
export const springSheet: Transition = {
  type: "spring",
  stiffness: 320,
  damping: 34,
  mass: 0.95,
};

/** Sliding tab pill / chip indicator. */
export const springPill: Transition = {
  type: "spring",
  stiffness: 520,
  damping: 40,
  mass: 0.8,
};

/** Card hover lift. */
export const springHover: Transition = {
  type: "spring",
  stiffness: 300,
  damping: 24,
  mass: 0.8,
};

export const EASE_OUT: [number, number, number, number] = [0.22, 1, 0.36, 1];

/**
 * Fade-and-rise entrance for one block. `delay` staggers siblings by
 * hand where a Stagger parent doesn't fit (mixed section types).
 */
export function Rise({
  delay = 0,
  y = 14,
  x = 0,
  className,
  style,
  children,
}: {
  delay?: number;
  y?: number;
  x?: number;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <div
      className={`${className ?? ""} rise-in`}
      style={
        {
          ...style,
          animationDelay: `${delay}s`,
          "--rise-x": `${x}px`,
          "--rise-y": `${y}px`,
        } as CSSProperties
      }
    >
      {children}
    </div>
  );
}

/**
 * Staggered list/grid entrance: wrap the container in Stagger and
 * each card/row in Item. With `layout`, filtering lists reflow
 * smoothly; removals are instant.
 */
const StaggerContext = createContext<{
  next: () => number;
  delay: number;
  step: number;
} | null>(null);

export function Stagger({
  delay = 0,
  step = 0.045,
  className,
  children,
}: {
  delay?: number;
  step?: number;
  className?: string;
  children: ReactNode;
}) {
  const counter = useRef(0);
  counter.current = 0;
  return (
    <StaggerContext.Provider
      value={{ next: () => counter.current++, delay, step }}
    >
      <div className={className}>{children}</div>
    </StaggerContext.Provider>
  );
}

export function Item({
  className,
  children,
}: {
  className?: string;
  /** Accepted for call-site compatibility; reflow is instant. */
  layout?: boolean;
  children: ReactNode;
}) {
  const ctx = useContext(StaggerContext);
  const [index] = useState(() => (ctx ? ctx.next() : 0));
  const delay = ctx ? Math.min(ctx.delay + index * ctx.step, 0.4) : 0;
  return (
    <div
      className={`${className ?? ""} rise-in`}
      style={{ animationDelay: `${delay}s` }}
    >
      {children}
    </div>
  );
}

/**
 * Modal shell shared by the sheets （短剧 / Skill / Agent — bottom
 * sheet on phones) and dialogs （模型 API）: backdrop fades in, the
 * glass panel pops with the macOS pop-in. CSS animations on
 * purpose: they run on wall-clock time, so the panel is visible
 * even if JS frames stall. Enter-only by design: closing unmounts
 * immediately (the pre-existing behavior), so a panel can never
 * linger half-exited over the canvas intercepting taps. Panel
 * content and layout stay the caller's.
 */
export function Sheet({
  label,
  onClose,
  variant = "sheet",
  backdropClassName,
  panelClassName,
  panelStyle,
  children,
}: {
  label: string;
  /** When set, clicking the backdrop closes (panel clicks don't). */
  onClose?: () => void;
  variant?: "sheet" | "dialog";
  backdropClassName: string;
  panelClassName: string;
  panelStyle?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <div className={`${backdropClassName} fade-in`} onClick={onClose}>
      <div
        role="dialog"
        aria-label={label}
        className={`${panelClassName} pop-in`}
        style={{
          transformOrigin: variant === "sheet" ? "50% 100%" : "50% 42%",
          ...panelStyle,
        }}
        onClick={onClose ? (e) => e.stopPropagation() : undefined}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * A tab/chip button whose active background is a pill that slides
 * between siblings (shared layoutId per group). Text color stays the
 * caller's conditional className; pillClassName paints the pill.
 * The jelly press and glass sheen still apply — motion only moves
 * the pill, never the button itself.
 */
export function PillTab({
  active,
  pillId,
  pillClassName,
  className,
  onClick,
  ariaLabel,
  role,
  ariaSelected,
  ariaPressed,
  title,
  disabled,
  style,
  children,
}: {
  active: boolean;
  pillId: string;
  pillClassName: string;
  className: string;
  onClick: () => void;
  ariaLabel?: string;
  role?: string;
  ariaSelected?: boolean;
  ariaPressed?: boolean;
  title?: string;
  disabled?: boolean;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-label={ariaLabel}
      aria-selected={ariaSelected}
      aria-pressed={ariaPressed}
      title={title}
      disabled={disabled}
      style={style}
      onClick={onClick}
      className={`relative ${className}`}
    >
      {active && (
        <motion.span
          layoutId={pillId}
          transition={springPill}
          className={`absolute inset-0 rounded-[inherit] ${pillClassName}`}
        />
      )}
      <span className="relative z-10 flex items-center justify-center gap-1.5">
        {children}
      </span>
    </button>
  );
}

/**
 * Height-animated disclosure (provider config form, inline replies):
 * expands/collapses smoothly instead of snapping the layout. Pure
 * CSS grid-rows transition — no JS animation loop to stall — and
 * the content stays mounted (visibility:hidden when closed, so it
 * leaves the tab order) so form state survives a collapse.
 */
export function Expand({
  open,
  className,
  children,
}: {
  open: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      aria-hidden={!open}
      className="grid transition-[grid-template-rows,opacity] duration-300 ease-out"
      style={{
        gridTemplateRows: open ? "1fr" : "0fr",
        opacity: open ? 1 : 0,
      }}
    >
      <div
        className={`min-h-0 overflow-hidden ${open ? "" : "invisible"}`}
      >
        <div className={className}>{children}</div>
      </div>
    </div>
  );
}
