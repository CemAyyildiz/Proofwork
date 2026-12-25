"use client";

import type { ModuleInterface } from "@creit.tech/stellar-wallets-kit/types";
import { ask, type Ask } from "./ask";
import { messageOf } from "./errors";

/**
 * What the wallets do that a page cannot live with: a wait that never ends, a failure
 * without a word, a request the visitor does not see. Each guard here mends one wallet.
 * They wrap a module in place, before the kit gets it.
 */

/** The visitor turned back: not an error, the button just resets. */
export class WalletCancelled extends Error {
  constructor() {
    super("wallet connection cancelled");
    this.name = "WalletCancelled";
  }
}

type Call = (...args: unknown[]) => Promise<unknown>;

function wrap(module: ModuleInterface, methods: readonly (keyof ModuleInterface)[], around: (call: () => Promise<unknown>, name: keyof ModuleInterface, args: unknown[]) => Promise<unknown>): void {
  const m = module as unknown as Record<string, Call>;
  for (const name of methods) {
    const original = m[name]!.bind(module);
    m[name] = (...args) => around(() => original(...args), name, args);
  }
}

const SIGNING = ["signTransaction", "signMessage", "signAuthEntry"] as const;

/** How long a wallet's own window goes unanswered before the page says where to look for it. */
export const WINDOW_WAIT_MS = 20_000;

/**
 * An extension asks in a window of its own, and its library waits for the answer without end.
 * With that window lost behind the browser the page waited too, and so did every connect
 * button on it. After a while a dialog says where to look, and its Cancel ends the wait.
 */
export function guardWindow(module: ModuleInterface): void {
  wrap(module, SIGNING, (call) => besideDialog(call, () => lostWindow(module.productName), WINDOW_WAIT_MS));
}

const lostWindow = (wallet: string): Ask => ({
  title: `Waiting for ${wallet}`,
  text: `${wallet} asks for your approval in a window of its own. It may be behind this one. Approve it there, or cancel here and try again.`,
});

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
  wrap(module, ["getAddress", ...SIGNING], async (call, name) => {
    try {
      return await call();
    } catch (e) {
      // HOT's own error has no message; what the wallet answered, if anything, is in its payload.
      if (e instanceof Error && e.message) throw e;
      const said = e instanceof Error && "payload" in e ? e.payload : e;
      const text = typeof said === "string" && said.trim() ? said : messageOf(said);
      throw new Error(text ?? `HOT Wallet did not ${name === "getAddress" ? "connect" : "sign"}. Try again.`, { cause: e });
    }
  });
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

/** What LOBSTR's extension says to a tab it has no key for. */
const LOBSTR_UNKNOWN_TAB = /connection key is missing|reconnect the wallet to continue/i;

/**
 * LOBSTR's extension knows a page by a key that it keeps per tab and gives out with the
 * address. A sign-in is shared by every tab and outlives them, so in a new one the first
 * signature was refused: ask for the address again there, and sign.
 */
export function guardLobstr(module: ModuleInterface): void {
  wrap(module, ["signTransaction", "signMessage"], async (call, _name, args) => {
    try {
      return await call();
    } catch (e) {
      if (!LOBSTR_UNKNOWN_TAB.test(messageOf(e) ?? "")) throw e;
      const { address } = await module.getAddress();
      const wanted = (args[1] as { address?: string } | undefined)?.address;
      // LOBSTR signs with the account it has open, whatever it is asked for.
      if (wanted && address !== wanted) throw new Error("LOBSTR is on another account. Open the account you signed in with in LOBSTR, then try again.");
      return call();
    }
  });
}

/** A sentence about a transaction that needs one before it is approved, or null. */
export type Note = (unsignedXdr: unknown) => string | null;

/** Runs a signature with a dialog beside it from `afterMs` on, whose Cancel ends the wait. */
async function besideDialog(call: () => Promise<unknown>, dialog: () => Ask, afterMs = 0): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let close: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    const show = () => {
      const prompt = ask(dialog());
      close = prompt.close;
      void prompt.answer.then((a) => a === "cancel" && reject(new WalletCancelled()));
    };
    if (afterMs > 0) timer = setTimeout(show, afterMs);
    else show();
  });
  return Promise.race([call(), cancelled]).finally(() => {
    clearTimeout(timer);
    close?.();
  });
}

/** Hana signs in with a transaction, which its own window shows without saying what it is for. */
export function guardHana(module: ModuleInterface, note: Note): void {
  wrap(module, ["signTransaction"], (call, _name, args) => {
    const text = note(args[0]);
    return text === null
      ? besideDialog(call, () => lostWindow(module.productName), WINDOW_WAIT_MS)
      : besideDialog(call, () => ({ title: `Approve in ${module.productName}`, text }));
  });
}

/** How long a signature waits for the wallet app before the page says where it is waiting. */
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
 * Over WalletConnect the wallet is another app, on this phone or on another device, and
 * nothing brings the visitor to it for a signature: the page just waited, for up to five
 * minutes. Now it says where the request is and can be cancelled. On a phone it also offers
 * the app they picked. An approval that comes after a cancel is dropped: the wallet only
 * signs, the page is what sends.
 */
export function guardWalletConnect(module: ModuleInterface, { phone, note }: { phone: boolean; note: Note }): void {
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
  wrap(module, SIGNING, async (call, name, args) => {
    // The wallet's own browser shows the request over the page.
    if (await module.isPlatformWrapper?.()) return call();
    const dialog = (): Ask => {
      const href = phone ? savedLink() : undefined;
      const where = !phone
        ? "Open your wallet app on your phone and approve the request there."
        : href
          ? "The request is waiting in your wallet app. Approve it there, then come back to this page."
          : "The request is waiting in your wallet app. Open the app, approve it there, then come back to this page.";
      const about = name === "signTransaction" ? note(args[0]) : null;
      return { title: "Approve in your wallet", text: about ? `${where} ${about}` : where, ...(href ? { action: "Open wallet", href } : {}) };
    };
    return besideDialog(call, dialog, WC_PROMPT_MS);
  });
}
