import * as React from "react";

/**
 * Drives client components without a DOM: they run with a small store for
 * their hooks, their handlers are called, and they are drawn again. `mount`
 * runs one component; the ones inside it are not run, so a `Button` is found
 * by the props it was given. `screen` runs a whole tree.
 */
export type Props = Record<string, unknown>;

const internals = (React as unknown as Record<string, { H: unknown }>)["__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"]!;

interface Options {
  /** Run effects after a draw, as React does: when a dependency changed, or each time without any. */
  effects?: boolean;
  /** A transition started by a handler never ends: the refreshed page is not here yet. */
  refreshing?: boolean;
}

/** Draws the component, and again with the props that changed, until its state settles. */
export function mount<P>(Component: (props: P) => unknown, first: P, { effects = false, refreshing = false }: Options = {}): (next?: Partial<P>) => unknown {
  const cells: unknown[] = [];
  let props = first;
  let i = 0;
  let dirty = false;
  let due: Array<() => unknown> = [];
  const cell = (init: unknown) => {
    const k = i++;
    if (!(k in cells)) cells[k] = typeof init === "function" ? (init as () => unknown)() : init;
    const set = (v: unknown) => {
      cells[k] = typeof v === "function" ? (v as (was: unknown) => unknown)(cells[k]) : v;
      dirty = true;
    };
    return [cells[k], set] as const;
  };
  const effect = (run: () => unknown, deps?: readonly unknown[]) => {
    const k = i++;
    const was = cells[k] as readonly unknown[] | undefined;
    if (!was || !deps || deps.some((d, n) => !Object.is(d, was[n]))) due.push(run);
    cells[k] = deps ?? [];
  };
  const H = {
    useState: cell,
    useTransition: () => {
      const [pending, set] = cell(false);
      return [pending, (run: () => void) => (refreshing ? set(true) : undefined, run())];
    },
    useRef: (init: unknown) => (cells[i] ??= { current: init }) && cells[i++],
    useCallback: (f: unknown) => (i++, f),
    useMemo: (f: () => unknown) => (i++, f()),
    useEffect: effect,
    useLayoutEffect: effect,
    useContext: () => null,
    useId: () => `id${i++}`,
    useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => (i++, get()),
  };
  return (next = {}) => {
    props = { ...props, ...next };
    let tree: unknown;
    do {
      dirty = false;
      due = [];
      i = 0;
      const before = internals.H;
      internals.H = H;
      try {
        tree = Component(props);
      } finally {
        internals.H = before;
      }
    } while (dirty);
    if (effects) for (const run of due) run();
    return tree;
  };
}

/** The props of every element in the tree, those handed over as props included. */
export function elements(node: unknown, out: Props[] = []): Props[] {
  if (Array.isArray(node)) for (const n of node) elements(n, out);
  else if (React.isValidElement(node)) {
    const props = node.props as Props;
    out.push(props);
    for (const v of Object.values(props)) if (typeof v === "object") elements(v, out);
  }
  return out;
}

/** The text of a tree, without what the components inside it would add. */
export function words(node: unknown): string {
  if (Array.isArray(node)) return node.map(words).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return React.isValidElement(node) ? words((node.props as Props)["children"]) : "";
}

/** The button with this text, or undefined. */
export const button = (tree: unknown, label: string): Props | undefined => elements(tree).find((p) => typeof p["onClick"] === "function" && words(p["children"]) === label);

export function press(tree: unknown, label: string): void {
  const found = button(tree, label);
  if (!found) throw new Error(`no button "${label}"`);
  (found["onClick"] as () => void)();
}

/** What a screen reader is told by itself: the text of every alert and status. */
export const said = (tree: unknown): string =>
  elements(tree)
    .filter((p) => p["role"] === "alert" || p["role"] === "status")
    .map((p) => words(p["children"]))
    .join(" ");

/** An element of the page, as the browser gets it, and its text. */
export type Host = { type: string; props: Props; children: Drawn[] };
export type Drawn = Host | string;

/**
 * Draws a whole tree, the components inside included. Each keeps its state by
 * its place in the tree, so what was pressed or typed is there the next time.
 */
export function screen(tree: () => unknown, options: Options = {}): () => Drawn[] {
  const mounted = new Map<string, (next?: Props) => unknown>();
  const draw = (node: unknown, path: string): Drawn[] => {
    if (Array.isArray(node)) return node.flatMap((n, i) => draw(n, `${path}.${i}`));
    if (typeof node === "string" || typeof node === "number") return [String(node)];
    if (!React.isValidElement(node)) return [];
    const { type, key } = node;
    const props = node.props as Props;
    if (typeof type === "function") {
      const id = `${path}/${type.name}${key ?? ""}`;
      let component = mounted.get(id);
      if (!component) mounted.set(id, (component = mount(type as (p: Props) => unknown, props, options)));
      return draw(component(props), id);
    }
    if (typeof type !== "string") return draw(props["children"], path);
    return [{ type, props, children: draw(props["children"], `${path}/${type}`) }];
  };
  return () => draw(tree(), "");
}

/** The names a page gives to more than one of the parts that a screen reader lists. */
export const namedTwice = (html: string): string[] => {
  const names = [...html.matchAll(/<(?:section|nav|aside|form)\b[^>]*?\baria-label="([^"]+)"/g)].map(([, name]) => name!);
  return [...new Set(names.filter((name, i) => names.indexOf(name) !== i))];
};

/** Every element of a drawn page, in order. */
export const hosts = (page: Drawn[]): Host[] => page.flatMap((n) => (typeof n === "string" ? [] : [n, ...hosts(n.children)]));

export const textOf = (page: Drawn[]): string => page.map((n) => (typeof n === "string" ? n : textOf(n.children))).join("");

/** What each button is called: its label, or its text. */
export const buttons = (page: Drawn[]): string[] => hosts(page).filter((h) => h.type === "button").map(nameOf);
const nameOf = (h: Host): string => (h.props["aria-label"] as string | undefined) ?? textOf(h.children);

/** Presses the button of this name; what its handler returns is given back, so an async one can be waited for. */
export function tap(page: Drawn[], name: string): unknown {
  const found = hosts(page).find((h) => h.type === "button" && nameOf(h) === name);
  if (!found) throw new Error(`no button "${name}" among ${buttons(page).join(", ")}`);
  return (found.props["onClick"] as () => unknown)();
}
