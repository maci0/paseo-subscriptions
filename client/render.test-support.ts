import type { ReactElement, ReactNode } from "react";

/**
 * Draws components without a React Native renderer: a component is called as the function it is, with
 * its hooks kept per mounted copy, and the result searched for the Paseo views it returns. Mock React
 * with `hooks`:
 *
 *   vi.mock("react", async (importOriginal) => ({
 *     ...(await importOriginal<typeof import("react")>()),
 *     ...(await import("./render.test-support")).hooks,
 *   }));
 */
export type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

interface Memo {
  deps: readonly unknown[] | undefined;
  value: unknown;
  effect?: boolean;
}

let cells: unknown[] = [];
let index = 0;

function run<T>(own: unknown[], render: () => T): T {
  const outer = { cells, index };
  cells = own;
  index = 0;
  try {
    return render();
  } finally {
    ({ cells, index } = outer);
  }
}

/** The value for these `deps`, made again by `make` once they change. */
function remember(deps: readonly unknown[] | undefined, make: (last: unknown) => unknown): unknown {
  const at = index++;
  const last = cells[at] as Memo | undefined;
  if (last?.deps && deps?.every((dep, i) => Object.is(dep, last.deps?.[i]))) return last.value;
  const value = make(last?.value);
  cells[at] = { deps, value } satisfies Memo;
  return value;
}

export const hooks = {
  useState(initial: unknown) {
    const at = index++;
    const own = cells;
    if (!(at in own)) own[at] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    const set = (next: unknown) => {
      own[at] = typeof next === "function" ? (next as (value: unknown) => unknown)(own[at]) : next;
    };
    return [own[at], set];
  },
  useRef(initial: unknown) {
    const at = index++;
    if (!(at in cells)) cells[at] = { current: initial };
    return cells[at];
  },
  useCallback: (callback: unknown, deps?: readonly unknown[]) => remember(deps, () => callback),
  useMemo: (make: () => unknown, deps?: readonly unknown[]) => remember(deps, make),
  /** Runs while drawing, rather than after. */
  useEffect(effect: () => unknown, deps?: readonly unknown[]) {
    const at = index;
    remember(deps, (stop) => {
      if (typeof stop === "function") stop();
      return effect();
    });
    (cells[at] as Memo).effect = true;
  },
};

/** A component that keeps its state between draws, as a mounted one does, until `unmount`. */
export function mount<Props>(
  component: (props: Props) => ReactNode,
  props: Props,
): (() => Element) & { unmount(): void } {
  const own: unknown[] = [];
  return Object.assign(() => run(own, () => component(props)) as Element, {
    unmount() {
      for (const cell of own) {
        const { value, effect } = (cell ?? {}) as Partial<Memo>;
        if (effect && typeof value === "function") value();
      }
    },
  });
}

/** Every element in a tree. A component is only itself, plus what it was given as children. */
export function* elements(node: ReactNode): Generator<Element> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (node && typeof node === "object" && "props" in node) {
    yield node as Element;
    yield* elements((node as Element).props.children);
  }
}

/** Every element in a tree, with components that take no children drawn too. */
export function* drawn(node: ReactNode): Generator<Element> {
  for (const element of elements(node)) {
    yield element;
    if (typeof element.type === "function" && element.props.children === undefined)
      yield* drawn(run([], () => (element.type as (props: unknown) => ReactNode)(element.props)));
  }
}

export function find(node: ReactNode, match: (element: Element) => boolean, walk = elements): Element {
  for (const element of walk(node)) if (match(element)) return element;
  throw new Error("no such element");
}

/** The text a tree shows, without what its components draw. */
export function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return node && typeof node === "object" && "props" in node ? textOf((node as Element).props.children) : "";
}

export const theme = { colors: new Proxy({}, { get: () => "#000" }) };
