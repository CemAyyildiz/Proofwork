"use client";

import type { ModuleInterface } from "@creit.tech/stellar-wallets-kit/types";
import { ask } from "./ask";

/**
 * Three wallets could leave a page on "Waiting for wallet…" for good, with nothing said:
 * each guard here bounds one of those waits. They wrap a module in place, before the kit
 * gets it.
 */

/** The visitor turned back: not an error, the button just resets. */
export class WalletCancelled extends Error {
  constructor() {
    super("wallet connection cancelled");
    this.name = "WalletCancelled";
  }
}

type Call = (...args: unknown[]) => Promise<unknown>;

function wrap(module: ModuleInterface, methods: readonly (keyof ModuleInterface)[], around: (call: () => Promise<unknown>) => Promise<unknown>): void {
  const m = module as unknown as Record<string, Call>;
  for (const name of methods) {
    const original = m[name]!.bind(module);
    m[name] = (...args) => around(() => original(...args));
  }
}

const SIGNING = ["signTransaction", "signMessage", "signAuthEntry"] as const;

const messageOf = (e: unknown) => (e && typeof e === "object" ? (e as { message?: unknown }).message : undefined);

/**
 * xBull signs in a window of its own. A browser opens one only right after a tap, and the
 * signature that ends a sign-in comes long after it, so the window is often blocked; xBull's
 * library does not notice and waits without end. Then the visitor is asked for the tap.
 */
export function guardXBull(module: ModuleInterface): void {
  wrap(module, ["getAddress", "signTransaction", "signMessage"], async (call) => {
    let tried = tryOpening(call);
    if (tried.blocked) {
      tried.result.catch(() => undefined);
      const { answer } = ask({ title: "Continue in xBull", text: "Your browser needs a tap from you to open the xBull window.", action: "Open xBull" });
      if ((await answer) === "cancel") throw new WalletCancelled();
      tried = tryOpening(call);
      if (tried.blocked) {
        tried.result.catch(() => undefined);
        throw new Error("Your browser blocked the xBull window. Allow pop-ups for this site, then try again.");
      }
    }
    return tried.result.catch((e: unknown) => {
      // What the library's stream says when its window was closed without an answer.
      throw messageOf(e) === "no elements in sequence" ? new WalletCancelled() : e;
    });
  });
}

/** The library opens its window before its first await, so `window.open` is watched for that long only. */
function tryOpening(call: () => Promise<unknown>): { result: Promise<unknown>; blocked: boolean } {
  const open = window.open;
  let blocked = false;
  window.open = (...args) => {
    const opened = open.apply(window, args);
    if (opened && !opened.closed) return opened;
    blocked = true;
    // Read as closed, the library ends its own wait and cleans up; null would leave it waiting.
    return { closed: true, close: () => undefined } as unknown as Window;
  };
  try {
    return { result: call(), blocked };
  } finally {
    window.open = open;
  }
}

const HOT_WIDGET = 'iframe[src^="https://hot-labs.org/hot-widget/"]';

/** How long an answer may still come after HOT's widget closed: it is polled for every 3 s. */
export const HOT_CLOSED_MS = 15_000;

/**
 * HOT keeps polling for an answer after its widget was closed. Only signatures are bounded:
 * while connecting, the wallet list is still open under the widget and another wallet may
 * have been picked since, which a late failure here would end.
 */
export function guardHot(module: ModuleInterface): void {
  wrap(module, SIGNING, (call) => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const closed = new Promise<never>((_, reject) => {
      let seen = false;
      let goneAt: number | null = null;
      timer = setInterval(() => {
        if (document.querySelector(HOT_WIDGET)) {
          seen = true;
          goneAt = null;
        } else if (seen) {
          goneAt ??= Date.now();
          if (Date.now() - goneAt >= HOT_CLOSED_MS) reject(new WalletCancelled());
        }
      }, 500);
    });
    return Promise.race([call(), closed]).finally(() => clearInterval(timer));
  });
}

/** How long a signature waits for a phone's wallet app before the page offers a way into it. */
export const WC_PROMPT_MS = 1500;

/** The link of the wallet app this browser last paired with, kept for later visits. */
const APP_LINK = "proofwork:wallet-app";

function savedLink(): string | undefined {
  try {
    return localStorage.getItem(APP_LINK) ?? undefined;
  } catch {
    return undefined;
  }
}

function saveLink(link: string | null): void {
  try {
    if (link) localStorage.setItem(APP_LINK, link);
    else localStorage.removeItem(APP_LINK);
  } catch {
    // Storage is off: the prompt then names no app.
  }
}

/** `varial://` out of `varial://wc?uri=…`, the link WalletConnect's list opens for a pairing. */
function appLink(url: string): string | null {
  const link = /^(.+?\/)wc\?uri=/.exec(url)?.[1];
  return link && !/^(javascript|data|vbscript|blob|file):/i.test(link) ? link : null;
}

/**
 * Over WalletConnect the wallet is another app, and nothing brings the visitor back into it
 * for a signature: the page just waited. On a phone it now offers the app they picked.
 */
export function guardWalletConnect(module: ModuleInterface): void {
  wrap(module, ["getAddress"], async (call) => {
    saveLink(null);
    const open = window.open;
    const watching: typeof window.open = (...args) => {
      const link = appLink(String(args[0] ?? ""));
      if (link) saveLink(link);
      return open.apply(window, args);
    };
    window.open = watching;
    try {
      return await call();
    } finally {
      if (window.open === watching) window.open = open;
    }
  });
  wrap(module, SIGNING, async (call) => {
    // The wallet's own browser shows the request over the page.
    if (await module.isPlatformWrapper?.()) return call();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let close: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const href = savedLink();
        const prompt = ask({
          title: "Approve in your wallet",
          text: href
            ? "The request is waiting in your wallet app. Approve it there, then come back to this page."
            : "The request is waiting in your wallet app. Open the app, approve it there, then come back to this page.",
          ...(href ? { action: "Open wallet", href } : {}),
        });
        close = prompt.close;
        void prompt.answer.then((a) => a === "cancel" && reject(new WalletCancelled()));
      }, WC_PROMPT_MS);
    });
    return Promise.race([call(), cancelled]).finally(() => {
      clearTimeout(timer);
      close?.();
    });
  });
}
