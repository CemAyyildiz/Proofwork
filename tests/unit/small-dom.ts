import { vi } from "vitest";

/**
 * A DOM just large enough for the wallet kit's own renderer, with what a
 * visitor does to it: a click, and the keys, which go to the element that has
 * the focus and move it as a browser does unless a handler prevents that.
 */
type Listener = (e: SmallEvent) => void;
export interface SmallEvent {
  type: string;
  target: El;
  key?: string;
  shiftKey?: boolean;
  repeat?: boolean;
  defaultPrevented: boolean;
  preventDefault: () => void;
}

const observers = new Set<{ root: El; told: boolean; tell: () => void }>();

export class El {
  childNodes: El[] = [];
  parentNode: El | null = null;
  attributes: Record<string, string> = {};
  style: Record<string, unknown> = { setProperty(this: Record<string, unknown>, name: string, value: string, priority = "") { this[name] = priority ? `${value} !${priority}` : value; } };
  dataset: Record<string, string> = {};
  listeners = new Map<string, Set<Listener>>();
  sheet = { cssRules: [] as string[], insertRule: () => 0, deleteRule: () => undefined };
  data = "";
  /** The renderer looks for this name to know that the event is spelt "click". */
  onclick = null;
  constructor(readonly nodeType: number, readonly localName: string) {}
  get tagName() { return this.localName.toUpperCase(); }
  get nodeName() { return this.localName.toUpperCase(); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get firstElementChild(): El | null { return this.childNodes.find((c) => c.nodeType === 1) ?? null; }
  get nextSibling(): El | null { const s = this.parentNode?.childNodes ?? []; return s[s.indexOf(this) + 1] ?? null; }
  get nextElementSibling(): El | null { const next = this.nextSibling; return next === null || next.nodeType === 1 ? next : next.nextElementSibling; }
  get parentElement() { return this.parentNode; }
  get textContent(): string { return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(t: string) { this.childNodes = []; if (t) this.appendChild(text(t)); }
  insertBefore(n: El, ref: El | null) { n.parentNode?.removeChild(n); const i = ref ? this.childNodes.indexOf(ref) : -1; if (i < 0) this.childNodes.push(n); else this.childNodes.splice(i, 0, n); n.parentNode = this; this.changed(); return n; }
  appendChild(n: El) { return this.insertBefore(n, null); }
  prepend(n: El) { this.insertBefore(n, this.firstChild); }
  removeChild(n: El) { this.childNodes = this.childNodes.filter((c) => c !== n); n.parentNode = null; this.changed(); return n; }
  remove() { this.parentNode?.removeChild(this); }
  contains(n: El | null): boolean { return n !== null && (n === this || this.contains(n.parentNode)); }
  setAttribute(k: string, v: string) { this.attributes[k] = v; }
  getAttribute(k: string) { return this.attributes[k] ?? null; }
  removeAttribute(k: string) { delete this.attributes[k]; }
  addEventListener(type: string, f: Listener) { const t = type.toLowerCase(); this.listeners.set(t, (this.listeners.get(t) ?? new Set()).add(f)); }
  removeEventListener(type: string, f: Listener) { this.listeners.get(type.toLowerCase())?.delete(f); }
  /** The event goes to this element and up through its parents, as in a browser. */
  dispatch(e: SmallEvent) { for (const f of [...(this.listeners.get(e.type) ?? [])]) f.call(this, e); this.parentNode?.dispatch(e); }
  click() { this.dispatch(event("click", this)); }
  /** A tag, or a class with its dot; several with commas. */
  querySelectorAll(selector: string): El[] {
    const wanted = selector.split(",").map((s) => s.trim());
    return this.all().slice(1).filter((n) => n.nodeType === 1 && wanted.some((w) => (w.startsWith(".") ? n.classes().includes(w.slice(1)) : n.localName === w)));
  }
  querySelector(selector: string): El | null { return this.querySelectorAll(selector)[0] ?? null; }
  matches(selector: string): boolean { return selector === ":focus-visible" && small.active() === this && small.byKey; }
  focus() { if (this.stop() !== null) small.focused = this; }
  /** Its place in the tab order: 0 in it, -1 for a focus by script only, null for none at all. */
  stop(): number | null {
    if (this.attributes["disabled"] !== undefined) return null;
    if (this.attributes["tabindex"] !== undefined) return Number(this.attributes["tabindex"]);
    return this.localName === "button" || this.localName === "a" ? 0 : null;
  }
  all(): El[] { return [this, ...this.childNodes.flatMap((c) => c.all())]; }
  private classes(): string[] { return String((this as { class?: unknown }).class ?? this.attributes["class"] ?? "").split(/\s+/); }
  private changed() { for (const o of observers) if (!o.told && o.root.contains(this)) { o.told = true; queueMicrotask(o.tell); } }
}

const text = (t: string) => Object.assign(new El(3, "#text"), { data: t });
const event = (type: string, target: El, more: Partial<SmallEvent> = {}): SmallEvent => {
  const e: SmallEvent = { type, target, defaultPrevented: false, preventDefault: () => void (e.defaultPrevented = true), ...more };
  return e;
};

export const small = {
  body: new El(1, "body"),
  head: new El(1, "head"),
  focused: null as El | null,
  /** The last thing the visitor used was the keyboard. */
  byKey: false,
  /** What the page keeps in localStorage. */
  kept: new Map<string, string>(),
  /** The element with the focus: the page itself once that element is gone or off. */
  active(): El {
    return this.focused && this.body.contains(this.focused) && this.focused.stop() !== null ? this.focused : this.body;
  },
  press(key: string, { shift = false, repeat = false } = {}): void {
    this.byKey = true;
    const at = this.active();
    const e = event("keydown", at, { key, shiftKey: shift, repeat });
    at.dispatch(e);
    if (e.defaultPrevented) return;
    if (key === "Tab") {
      const order = this.body.all();
      const from = order.indexOf(at);
      const stops = order.filter((n) => n.stop() === 0);
      this.focused = (shift ? stops.filter((n) => order.indexOf(n) < from).at(-1) : stops.find((n) => order.indexOf(n) > from)) ?? null;
    } else if ((key === "Enter" || (key === " " && at.localName === "button")) && (at.localName === "button" || at.localName === "a")) at.click();
  },
  /** An empty page, and the browser's own objects as the kit asks for them. */
  install(): void {
    const { kept } = this;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
    vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 0));
    vi.stubGlobal("cancelAnimationFrame", (t: ReturnType<typeof setTimeout>) => clearTimeout(t));
    vi.stubGlobal(
      "MutationObserver",
      class {
        private readonly mine = new Set<{ root: El; told: boolean; tell: () => void }>();
        constructor(private readonly callback: () => void) {}
        observe(root: El) { const o = { root, told: false, tell: () => { o.told = false; if (this.mine.has(o)) this.callback(); } }; this.mine.add(o); observers.add(o); }
        disconnect() { for (const o of this.mine) observers.delete(o); this.mine.clear(); }
      },
    );
    vi.stubGlobal("document", {
      body: this.body,
      head: this.head,
      documentElement: new El(1, "html"),
      get activeElement() { return small.active(); },
      createElement: (t: string) => new El(1, t),
      createElementNS: (_ns: string, t: string) => new El(1, t),
      createTextNode: text,
      querySelector: (s: string) => this.body.querySelector(s),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
  },
  clear(): void {
    this.body.childNodes = [];
    this.focused = null;
    this.byKey = false;
    this.kept.clear();
  },
};
