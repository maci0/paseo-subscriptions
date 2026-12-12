/** Paseo's permission tiers for agent modes, most careful first. */
const TIERS = ["planning", "safe", "moderate", "dangerous"] as const;

interface ModeInfo {
  id: string;
  label?: string;
  colorTier?: string | null;
}

function tierOf(mode: ModeInfo | undefined): number {
  return mode?.colorTier ? TIERS.indexOf(mode.colorTier as (typeof TIERS)[number]) : -1;
}

/**
 * The highest target tier at or below the source tier. Within a tier, prefer the named mode,
 * then the first listed. Returns `null` without a known source tier or a suitable target.
 * Paseo's tiers order modes without equating providers' permission policies.
 */
export function equivalentMode(
  sourceModes: readonly ModeInfo[],
  sourceModeId: string | null | undefined,
  targetModes: readonly ModeInfo[],
  preferred?: string,
): string | null {
  const ceiling = tierOf(sourceModes.find((mode) => mode.id === sourceModeId));
  if (ceiling < 0) return null;
  let best: string | null = null;
  let bestTier = -1;
  for (const mode of targetModes) {
    const tier = tierOf(mode);
    if (tier < 0 || tier > ceiling) continue;
    if (tier > bestTier || (tier === bestTier && mode.id === preferred)) {
      best = mode.id;
      bestTier = tier;
    }
  }
  return best;
}

/**
 * Whether `targetModeId`'s Paseo tier is no higher than the source mode's tier, by the same ordering
 * `equivalentMode` picks from. Compares tiers only, not what each provider's policy allows.
 * An unknown mode on either side is never within.
 */
export function withinMode(
  sourceModes: readonly ModeInfo[],
  sourceModeId: string | null | undefined,
  targetModes: readonly ModeInfo[],
  targetModeId: string | null | undefined,
): boolean {
  const ceiling = tierOf(sourceModes.find((mode) => mode.id === sourceModeId));
  const tier = tierOf(targetModes.find((mode) => mode.id === targetModeId));
  return ceiling >= 0 && tier >= 0 && tier <= ceiling;
}
