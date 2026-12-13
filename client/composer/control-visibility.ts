/**
 * Show the account button only where running agents' Account controls are hidden (see pills.ts).
 * Paseo silently keeps overflowing toolbar controls mounted but hidden and shows them in the
 * composer sheet. Each mount checks visibility (see `useControlShown` in composer-item.tsx). Any
 * visible mount counts, including kept tabs, split panes and the sheet.
 */
const shown = new Map<string, Set<object>>();
const listeners = new Set<(agentId: string) => void>();

/** One shared timer for every mount, so kept tabs don't each wake twice a second. Ceiling: all mounts share the first watcher's interval; they all pass 500 ms today. */
interface Watcher {
  check(): void;
  everyMs: number;
}
const watchers = new Set<Watcher>();
let sharedTimer: ReturnType<typeof setInterval> | null = null;

function addSharedWatcher(watcher: Watcher): void {
  watchers.add(watcher);
  sharedTimer ??= setInterval(() => {
    for (const entry of [...watchers]) entry.check();
  }, watcher.everyMs);
}

function removeSharedWatcher(watcher: Watcher): void {
  watchers.delete(watcher);
  if (watchers.size === 0 && sharedTimer !== null) {
    clearInterval(sharedTimer);
    sharedTimer = null;
  }
}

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
 * Report this `agentId` mount's visibility (`setControlShown`) and Paseo dialog placement
 * (`inSheet`) immediately, every `everyMs` for silent moves and on `check`. Calling `check` from
 * `onLayout` detects tab visibility changes immediately, avoiding simultaneous button and control
 * display for up to `everyMs`. `stop` reports removal.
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
  const watcher: Watcher = { check, everyMs };
  addSharedWatcher(watcher);
  return {
    check,
    stop() {
      stopped = true;
      removeSharedWatcher(watcher);
      setControlShown(agentId, mount, false);
    },
  };
}

/** For tests. */
export function forgetControlsShown(): void {
  shown.clear();
}

/**
 * Web and desktop detect overflow hiding via `visibility: hidden` and zero opacity. Elsewhere (phone
 * apps) assume hidden to retain the account button. Phone composers never fit the control.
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
 * Detect Paseo dialogs. On desktop, the model name opens the composer sheet holding overflow
 * controls. Use Paseo's list there because the dialog retains keyboard focus under custom menus.
 * Elsewhere (phone apps) assume no dialog when detection is unavailable.
 */
export function inDialog(node: unknown): boolean {
  const closest = (node as { closest?: (selector: string) => unknown } | null)?.closest;
  if (typeof closest !== "function") return false;
  try {
    // biome-ignore lint/security/noSecrets: CSS selector matched against host DOM, not a credential.
    return closest.call(node, '[role="dialog"], [aria-modal="true"]') != null;
  } catch {
    return false;
  }
}
