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

// Quota palette: the only colors the plugin sets itself. Backgrounds come from the host theme.
// These values are tuned only for near-black (<=47) and near-white (>=228) backgrounds, and theme
// colors apply on everything between. The first three are per family (claude, codex, antigravity),
// the rest a shared normal/warn/critical scale. Every value clears 4.5:1 on its backgrounds.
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
  // These bounds keep every accent above 4.5:1. Other backgrounds use theme colors.
  if (Math.max(r, g, b) <= 47) return DARK;
  return Math.min(r, g, b) >= 228 ? LIGHT : null;
}

export function quotaColor(palette: ReturnType<typeof quotaPalette>, percent: number, foreground: string): string {
  if (!palette) return foreground;
  const shown = Math.round(percent);
  return shown >= 90 ? palette.critical : shown >= 70 ? palette.warn : palette.normal;
}

/** For what's typed or copied: codes, paths and shell lines. */
export const MONO = "monospace" as const;

/** Equal-width digits for figures that change or line up. */
export const NUMERALS: "tabular-nums"[] = ["tabular-nums"];

/** Paseo's shadow under popovers and tooltips. */
export const popoverShadow = (colors: { surface0: string }) =>
  isLight(colors.surface0) ? "0px 4px 16px rgba(0, 0, 0, 0.04)" : "0px 4px 8px rgba(0, 0, 0, 0.2)";

/** Paseo's tooltips: the page's own color in a light theme, a step up from it in a dark one. */
export const tooltipBox = (colors: { surface0: string; surface2: string; border: string }) => ({
  paddingVertical: 4,
  paddingHorizontal: 8,
  borderRadius: 12,
  borderWidth: 1,
  borderColor: colors.border,
  backgroundColor: isLight(colors.surface0) ? colors.surface0 : colors.surface2,
  boxShadow: popoverShadow(colors),
});
