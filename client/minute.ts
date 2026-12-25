import { useEffect, useState } from "react";

const listeners = new Set<() => void>();
/** One timer for every listener; none while there are no listeners. */
let timer: ReturnType<typeof setInterval> | null = null;

/** Calls `listener` every minute until the returned function is called. */
export function everyMinute(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(() => {
    for (const each of [...listeners]) each();
  }, 60_000);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || timer === null) return;
    clearInterval(timer);
    timer = null;
  };
}

/** Redraws a component every minute: the store doesn't publish unchanged state, but countdowns and ages move on. */
export function useMinute(): void {
  const [, redraw] = useState(0);
  useEffect(() => everyMinute(() => redraw((count) => count + 1)), []);
}
