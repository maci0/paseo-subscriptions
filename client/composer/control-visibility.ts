/** Show the account button only where running agents' Account controls are hidden. */
/** Per agent, its visible controls, and whether each opens the account button's whole menu. */
const shown = new Map<string, Map<object, boolean>>();
const listeners = new Set<(agentId: string) => void>();

interface Watcher {
  check(): void;
  everyMs: number;
}
const watchers = new Set<Watcher>();
/** One timer for every mount, at the first one's interval, so kept tabs don't each wake up. */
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

export function setControlShown(agentId: string, mount: object, visible: boolean, fullMenu = false): void {
  const before = controlShown(agentId);
  const mounts = shown.get(agentId) ?? new Map<object, boolean>();
  if (visible) mounts.set(mount, fullMenu);
  else mounts.delete(mount);
  if (mounts.size > 0) shown.set(agentId, mounts);
  else shown.delete(agentId);
  if (controlShown(agentId) === before) return;
  for (const listener of [...listeners]) listener(agentId);
}

/** The agent's visible control: `menu` with the account button's whole menu, `list` with accounts only. */
export function controlShown(agentId: string): "menu" | "list" | null {
  const mounts = shown.get(agentId);
  if (!mounts) return null;
  return [...mounts.values()].includes(true) ? "menu" : "list";
}

export function subscribeControlShown(listener: (agentId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Report a mount's visibility and sheet placement now, every `everyMs`, and on `check`. */
export function watchControl(
  agentId: string,
  node: () => unknown,
  inSheet: (inside: boolean) => void,
  everyMs: number,
  /** Whether the mount opens the whole menu, outside the sheet. */
  hasMenu: () => boolean = () => false,
): { check(): void; stop(): void } {
  const mount = {};
  let visible = false;
  let full = false;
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
    const nextFull = !nextInside && hasMenu();
    if (nextVisible !== visible || nextFull !== full) {
      visible = nextVisible;
      full = nextFull;
      setControlShown(agentId, mount, visible, full);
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
 * Detect Paseo dialogs. Desktop: the model name opens the composer sheet holding overflow controls;
 * use Paseo's list there (the dialog keeps keyboard focus under custom menus). Elsewhere (phone),
 * assume no dialog when detection is unavailable.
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
