// GradientASCII background (React Bits style): a WebGL2 ASCII
// gradient field — an animated blue "horizon" glow rendered as a
// grid of monospace glyphs whose density and color follow the
// field. Used as the home screen's background layer only: it is
// pointer-events-none, renders at 1x device pixels capped to
// ~30fps (the field drifts slowly; 60fps full-screen fbm was a
// measurable main/GPU load on the home screen), pauses while the
// tab is hidden or the hero is scrolled off-screen, renders a
// single static frame only when the user manually picks the
// static background (no prefers-reduced-motion gate — same
// always-on policy as the jelly press / panel pop in theme.css,
// after the user reported effects silently not playing),
// auto-degrades further if
// frames run long, and falls back to a plain blue gradient when
// WebGL2 is unavailable.

import { useEffect, useRef } from "react";
import { recordCrashError } from "./crash-log";

export interface GradientASCIIProps {
  /** Gradient ramp, low field value -> high. */
  colors?: [string, string, string, string];
  shape?: "horizon";
  /** Glyph ramp, sparse -> dense. First char is usually a space. */
  characters?: string;
  /** Cell size in CSS pixels. */
  cellSize?: number;
  /** 0..1, how much of the glyph ramp the field reaches. */
  density?: number;
  /** Render one settled frame and stop (user's 流畅优先 choice). */
  staticFrame?: boolean;
  className?: string;
}

const VERT = `#version 300 es
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform vec2 uResolution;
uniform float uTime;
uniform float uCellSize;
uniform float uDensity;
uniform float uCharCount;
uniform vec3 uColors[4];
uniform sampler2D uAtlas;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.55;
  for (int i = 0; i < 3; i++) {
    v += amp * noise(p);
    p = p * 2.03 + vec2(17.3, 9.1);
    amp *= 0.5;
  }
  return v;
}

// Horizon field: a glowing band across the upper third, stirred by
// slow fbm waves, with a faint wash below it so the glyphs thin out
// toward the bottom of the hero instead of cutting off.
float field(vec2 uv, float t) {
  // Time coefficients are deliberately brisk: the first version
  // drifted at t*0.045, which read as a still image at a glance
  // (the user asked why the background was not animated). The
  // band also breathes vertically so the horizon visibly moves.
  float bandY = 0.68 + 0.035 * sin(t * 0.55);
  float band = exp(-pow((uv.y - bandY) * 3.6, 2.0));
  float waves = fbm(vec2(uv.x * 3.2 + t * 0.16, uv.y * 2.4 - t * 0.1));
  float drift = fbm(uv * 4.5 - vec2(t * 0.07, t * 0.045));
  float v = band * (0.35 + 0.8 * waves) + 0.18 * drift * band
    + smoothstep(0.7, 0.0, uv.y) * 0.05 * (0.5 + drift);
  // Power curve thins the sparse areas so glyphs gather at the
  // horizon instead of carpeting the whole hero.
  return clamp(pow(v, 1.5), 0.0, 1.0);
}

vec3 ramp(float v) {
  vec3 c = mix(uColors[0], uColors[1], smoothstep(0.05, 0.48, v));
  c = mix(c, uColors[2], smoothstep(0.48, 0.78, v));
  c = mix(c, uColors[3], smoothstep(0.78, 1.0, v));
  return c;
}

void main() {
  vec2 px = vUv * uResolution;
  vec2 cell = floor(px / uCellSize);
  vec2 cellUv = fract(px / uCellSize);
  vec2 cellCenter = (cell + 0.5) * uCellSize / uResolution;
  float v = field(cellCenter, uTime);
  // Glyph flicker (the React Bits original's character swap):
  // lit cells wobble +-1 glyph step a few times a second, which
  // is what makes the field read as alive even where the slow
  // gradient barely changes. Dark cells stay put.
  float tick = floor(uTime * 7.0);
  float fh = hash(cell * 1.73 + vec2(tick * 0.37, tick * 0.91));
  float vv = clamp(v + (fh - 0.5) * 0.16 * smoothstep(0.04, 0.4, v), 0.0, 1.0);
  float idx = floor(clamp(vv * uDensity, 0.0, 0.999) * uCharCount);
  vec2 atlasUv = vec2((idx + cellUv.x) / uCharCount, 1.0 - cellUv.y);
  float glyph = texture(uAtlas, atlasUv).a;
  vec3 color = ramp(v);
  float alpha = glyph * (0.08 + 0.72 * v);
  fragColor = vec4(color, alpha);
}`;

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace("#", ""), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function makeAtlas(characters: string): HTMLCanvasElement {
  const cell = 64;
  const canvas = document.createElement("canvas");
  canvas.width = cell * characters.length;
  canvas.height = cell;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 ${cell * 0.82}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < characters.length; i++) {
      ctx.fillText(characters[i] ?? "", (i + 0.5) * cell, cell * 0.54);
    }
  }
  return canvas;
}

export function GradientASCII({
  colors = ["#1e3fd8", "#f6f8ff", "#a5d8ff", "#38bdf8"],
  shape = "horizon",
  characters = " =+xX0S8#@",
  cellSize = 18,
  density = 0.8,
  staticFrame = false,
  className,
}: GradientASCIIProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const colorsKey = colors.join(",");
  void shape; // only "horizon" exists today; prop kept for parity

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
    });
    if (!gl) return; // wrapper gradient shows through
    // A context the GPU took away (memory pressure) is a crash
    // precursor worth logging; our own cleanup loseContext is not.
    let disposing = false;
    const onContextLost = () => {
      if (!disposing)
        recordCrashError("GradientASCII WebGL context lost (GPU pressure)");
    };
    canvas.addEventListener("webglcontextlost", onContextLost);

    const compile = (type: number, src: string) => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };
    const vert = compile(gl.VERTEX_SHADER, VERT);
    const frag = compile(gl.FRAGMENT_SHADER, FRAG);
    const program = gl.createProgram();
    if (!vert || !frag || !program) return;
    gl.attachShader(program, vert);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
    gl.useProgram(program);

    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const atlas = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlas);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      makeAtlas(characters),
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const loc = (name: string) => gl.getUniformLocation(program, name);
    const uResolution = loc("uResolution");
    const uTime = loc("uTime");
    const uCellSize = loc("uCellSize");
    const uDensity = loc("uDensity");
    const uCharCount = loc("uCharCount");
    const uAtlas = loc("uAtlas");
    gl.uniform1i(uAtlas, 0);
    gl.uniform1f(uDensity, density);
    gl.uniform1f(uCharCount, characters.length);
    colors.forEach((hex, i) => {
      const [r, g, b] = hexToRgb(hex);
      gl.uniform3f(loc(`uColors[${i}]`), r, g, b);
    });
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);

    let raf = 0;
    let running = false;
    const start = performance.now();

    // Glyph field is soft by design: 1x pixels look the same and
    // quarter the fragment work vs a 2x phone panel. Auto-degrade
    // drops to 0.75x if frames still run long (see loop).
    let dprCap = 1;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
      const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
      const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(uResolution, canvas.width, canvas.height);
      gl.uniform1f(uCellSize, cellSize * dpr);
    };

    const draw = (now: number) => {
      gl.uniform1f(uTime, (now - start) / 1000);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    // ~30fps is plenty for a slow drift and halves GPU + the
    // backdrop-blur repaints of the panels floating over it.
    let frameMs = 1000 / 30;
    let lastDraw = 0;
    let slowFrames = 0;
    let onScreen = true;
    const loop = (now: number) => {
      if (!running) return;
      raf = requestAnimationFrame(loop);
      if (now - lastDraw < frameMs) return;
      const gap = lastDraw ? now - lastDraw : frameMs;
      lastDraw = now;
      draw(now);
      // Auto-degrade once: sustained long frames -> 20fps at
      // 0.75x pixels instead of competing with scrolling/input.
      if (gap > frameMs * 1.9 && frameMs < 50) {
        if (++slowFrames >= 24) {
          frameMs = 50;
          dprCap = 0.75;
          resize();
        }
      } else if (slowFrames > 0) {
        slowFrames--;
      }
    };
    const play = () => {
      if (running || staticFrame || !onScreen) return;
      running = true;
      lastDraw = 0;
      raf = requestAnimationFrame(loop);
    };
    const pause = () => {
      running = false;
      cancelAnimationFrame(raf);
    };
    const onVisibility = () => {
      if (document.hidden) pause();
      else play();
    };

    resize();
    if (staticFrame) {
      draw(start + 12000); // one settled static frame
    } else {
      play();
    }
    const ro = new ResizeObserver(() => {
      resize();
      if (staticFrame) draw(start + 12000);
    });
    ro.observe(canvas);
    // The hero is 660px tall on a scrolling page: once it leaves
    // the viewport the field must not keep rendering under the
    // cards/wall below.
    const io = new IntersectionObserver(
      (entries) => {
        onScreen = entries.some((e) => e.isIntersecting);
        if (onScreen) play();
        else pause();
      },
      { rootMargin: "80px" },
    );
    io.observe(canvas);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      disposing = true;
      canvas.removeEventListener("webglcontextlost", onContextLost);
      pause();
      ro.disconnect();
      io.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      gl.deleteTexture(atlas);
      gl.deleteBuffer(vbo);
      gl.deleteProgram(program);
      gl.deleteShader(vert);
      gl.deleteShader(frag);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
    // colorsKey stands in for the colors tuple identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colorsKey, characters, cellSize, density, staticFrame]);

  return (
    <div
      aria-hidden
      className={className}
      style={{
        background:
          "radial-gradient(ellipse 70% 60% at 50% 30%, rgba(30,63,216,0.55), rgba(56,189,248,0.18) 55%, transparent 75%)",
      }}
    >
      <canvas
        key={`${colorsKey}|${characters}|${cellSize}|${density}|${staticFrame ? "static" : "live"}`}
        ref={canvasRef}
        className="block h-full w-full"
      />
    </div>
  );
}
