function rgb(color: string) {
  const hex = color.trim();
  if (/^#[a-f0-9]{3}$/i.test(hex)) return Number.parseInt(hex.slice(1).replace(/./g, "$&$&"), 16);
  return /^#[a-f0-9]{6}(ff)?$/i.test(hex) ? Number.parseInt(hex.slice(1, 7), 16) : null;
}

export function isLight(color: string): boolean {
  const value = rgb(color);
  if (value === null) return true;
  const red = (value >> 16) & 0xff;
  const green = (value >> 8) & 0xff;
  const blue = value & 0xff;
  return 0.299 * red + 0.587 * green + 0.114 * blue > 128;
}

// Quota palette: the plugin's only authored colors, and its identity — warm/cool family hues on
// the host surfaces, square bars, flat bordered cards (RADIUS in ui.tsx), mono numerals for
// codes/percentages. Surfaces come from the host theme; these triples are tuned only for
// near-black (<=47) and near-white (>=228) surfaces, everything between falls back to theme
// colors. Per-family hues (claude/codex/antigravity) precede the shared normal/warn/critical
// scale. Every value clears 4.5:1 on its surface band.
const DARK = {
  claude: "#e39a7e",
  codex: "#74d9ba",
  antigravity: "#8ab4f8",
  normal: "#5aa6e0",
  warn: "#e0a030",
  critical: "#f56b6b",
};
const LIGHT = {
  claude: "#a34624",
  codex: "#08715a",
  antigravity: "#285bb3",
  normal: "#12659b",
  warn: "#905800",
  critical: "#bc3232",
};

export function quotaPalette(surface: string) {
  const value = rgb(surface);
  if (value === null) return null;
  const r = value >> 16,
    g = (value >> 8) & 255,
    b = value & 255;
  // These bounds keep every accent above 4.5:1. Defer other surfaces to the theme.
  if (Math.max(r, g, b) <= 47) return DARK;
  return Math.min(r, g, b) >= 228 ? LIGHT : null;
}

export function quotaColor(palette: ReturnType<typeof quotaPalette>, percent: number, foreground: string): string {
  if (!palette) return foreground;
  const shown = Math.round(percent);
  return shown >= 90 ? palette.critical : shown >= 70 ? palette.warn : palette.normal;
}

/** Mono numerals, shared so the literal is bundled once. */
export const MONO = "monospace" as const;
