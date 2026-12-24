// Real vendor logo marks for external model platforms, shared by the
// 模型 API panel and every canvas surface that names an engine (gen
// node badges, engine/planner selectors, warehouse chips) so the logo
// shows wherever the platform is named — not only inside the panel.
// Owned PNGs under assets/providers/, one per preset id, sourced and
// verified per DATA-PLAN.md; rendered from inlined data URIs
// (providerLogoData.ts) so no per-logo asset request can leave a tile
// blank on the user's phone (2026-12-17 report).

import { useState } from "react";
import { PROVIDER_LOGO_DATA } from "./providerLogoData";

const logoAgnes = PROVIDER_LOGO_DATA.agnes as string;

export const PROVIDER_LOGOS: Record<string, string> = PROVIDER_LOGO_DATA;

export interface ProviderLogoEntry {
  presetId: string;
  config?: {
    name: string;
    baseUrl: string;
    imageModel: string;
    videoModel: string;
    textModel: string;
  } | null;
}

/** Logo for a provider entry. "custom" relays have no vendor — except
 *  Agnes, which the user runs through the custom relay; it is
 *  recognized by config name / base URL / model ids. */
export function logoForProvider(
  p: ProviderLogoEntry | null | undefined,
): string | undefined {
  if (!p) return undefined;
  const preset = PROVIDER_LOGOS[p.presetId];
  if (preset) return preset;
  const cfg = p.config;
  if (
    cfg &&
    (cfg.baseUrl.includes("agnes-ai.com") ||
      cfg.name.toLowerCase().includes("agnes") ||
      cfg.imageModel.toLowerCase().startsWith("agnes-") ||
      cfg.videoModel.toLowerCase().startsWith("agnes-") ||
      cfg.textModel.toLowerCase().startsWith("agnes-"))
  ) {
    return logoAgnes;
  }
  return logoForProviderName(cfg?.name);
}

const NAME_ALIASES: [string, string[]][] = [
  ["meta", ["meta", "muse-video", "muse-image"]],
  ["agnes", ["agnes"]],
  ["openai", ["openai", "gpt", "sora"]],
  ["gemini", ["gemini", "google", "veo", "nano banana"]],
  ["fal", ["fal.ai", "fal "]],
  ["replicate", ["replicate"]],
  ["runway", ["runway"]],
  ["volc", ["火山", "volc", "seedance", "seedream", "方舟"]],
  ["dashscope", ["阿里", "百炼", "dashscope", "通义", "wan"]],
  ["siliconflow", ["硅基", "silicon"]],
  ["minimax", ["minimax", "海螺"]],
  ["kling", ["可灵", "kling"]],
  ["ai302", ["302"]],
  ["dmxapi", ["dmx"]],
  ["openrouter", ["openrouter"]],
  ["deepseek", ["deepseek"]],
  ["runninghub", ["runninghub", "running hub"]],
  ["liblib", ["liblib", "哩布"]],
  ["comfy", ["comfy"]],
  ["jimeng", ["即梦", "jimeng"]],
  ["poe", ["poe"]],
  ["huggingface", ["hugging"]],
  ["together", ["together"]],
  ["groq", ["groq"]],
];

/** Logo by display name alone (warehouse rows / job records only carry
 *  the provider name string). */
export function logoForProviderName(
  name: string | null | undefined,
): string | undefined {
  if (!name) return undefined;
  const n = name.toLowerCase();
  for (const [presetId, aliases] of NAME_ALIASES) {
    if (aliases.some((a) => n.includes(a))) return PROVIDER_LOGOS[presetId];
  }
  return undefined;
}

/** Small square vendor logo; renders nothing when unknown or if the
 *  image somehow fails to decode, so a broken-image glyph never shows. */
export function ProviderLogo({
  src,
  name,
  size = 16,
  className = "",
}: {
  src?: string;
  name?: string;
  size?: number;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) return null;
  return (
    <img
      src={src}
      alt={name ? `${name} logo` : ""}
      draggable={false}
      onError={() => setFailedSrc(src)}
      className={`shrink-0 rounded-[4px] object-cover ring-1 ring-black/15 ${className}`}
      style={{ width: size, height: size }}
    />
  );
}
