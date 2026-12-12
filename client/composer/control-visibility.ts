/**
 * Which running agents' Account controls are on screen, so the account button shows only where the
 * control isn't (see pills.ts). Paseo keeps a control that doesn't fit the toolbar mounted but
 * hidden there, shows it in the composer's sheet, and doesn't tell the plugin; so each control
 * checks itself (see `useControlShown` in composer-item.tsx).
 *
 * One agent's composer can be mounted several times (a kept tab, a split pane, the sheet): each
 * mount reports separately, and the agent counts as shown while any is.
 */
const shown = new Map<string, Set<object>>();
const listeners = new Set<(agentId: string) => void>();

export function setControlShown(agentId: string, mount: object, visible: boolean): void {
  const mounts = shown.get(agentId);
  if (visible) {
    if (mounts) {
      mounts.add(mount);
      return;
    }
    shown.set(agentId, new Set([mount]));
  } else {
    if (!mounts?.delete(mount) || mounts.size > 0) return;
    shown.delete(agentId);
  }
  for (const listener of [...listeners]) listener(agentId);
}

export function controlShown(agentId: string): boolean {
  return shown.has(agentId);
}

export function subscribeControlShown(listener: (agentId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Watches one mount of `agentId`'s control, reporting whether it's on screen (`setControlShown`) and
 * in one of Paseo's dialogs (`inSheet`): now, every `everyMs` (Paseo moves it silently), and on each
 * `check`. Its view calls `check` from `onLayout` so a tab entering or leaving view is seen at once,
 * not up to `everyMs` later with both button and control showing. `stop` reports it gone.
 */
export function watchControl(
  agentId: string,
  node: () => unknown,
  inSheet: (inside: boolean) => void,
  everyMs: number,
): { check(): void; stop(): void } {
  const mount = {};
  let visible = false;
  let inside: boolean | null = null;
  let stopped = false;
  const check = () => {
    if (stopped) return;
    const view = node();
    const nextInside = inDialog(view);
    if (nextInside !== inside) {
      inside = nextInside;
      inSheet(inside);
    }
    const nextVisible = onScreen(view);
    if (nextVisible !== visible) {
      visible = nextVisible;
      setControlShown(agentId, mount, visible);
    }
  };
  check();
  const timer = setInterval(check, everyMs);
  return {
    check,
    stop() {
      stopped = true;
      clearInterval(timer);
      setControlShown(agentId, mount, false);
    },
  };
}

/** For tests. */
export function forgetControlsShown(): void {
  shown.clear();
}

/**
 * Whether a mounted view is on screen. On the web (desktop app included) the element says: Paseo
 * hides a control that doesn't fit with `visibility: hidden` and no opacity. Elsewhere (phone apps)
 * it can't be told and counts as not shown, so the account button stays: a phone's composer never
 * has room for the control.
 */
export function onScreen(node: unknown): boolean {
  const check = (node as { checkVisibility?: (options?: Record<string, boolean>) => boolean } | null)?.checkVisibility;
  if (typeof check !== "function") return false;
  try {
    return check.call(node, { opacityProperty: true, visibilityProperty: true });
  } catch {
    return false;
  }
}

/**
 * Whether a mounted view is inside one of Paseo's dialogs: on desktop, the composer's sheet (the
 * panel the model's name opens), where a control that doesn't fit the toolbar goes. The control's
 * own menu would open over a dialog holding keyboard focus, so there it is Paseo's list. Elsewhere
 * (phone apps) it can't be told and counts as not.
 */
export function inDialog(node: unknown): boolean {
  const closest = (node as { closest?: (selector: string) => unknown } | null)?.closest;
  if (typeof closest !== "function") return false;
  try {
    return closest.call(node, '[role="dialog"], [aria-modal="true"]') != null;
  } catch {
    return false;
  }
}
