import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => ({
  prompts: [] as { title: string; action?: string; href?: string }[],
  /** What the visitor taps; a promise that never resolves = nothing yet. */
  answer: Promise.resolve("go") as Promise<"go" | "cancel">,
  closed: 0,
}));
vi.mock("@/wallet/ask", () => ({
  ask: (p: { title: string; action?: string; href?: string }) => {
    asked.prompts.push(p);
    return { answer: asked.answer, close: () => void (asked.closed += 1) };
  },
}));

import { guardHot, guardWalletConnect, guardXBull, HOT_CLOSED_MS, WalletCancelled, WC_PROMPT_MS } from "@/wallet/guards";

const never = <T>() => new Promise<T>(() => {});
const store = new Map<string, string>();
let open: ReturnType<typeof vi.fn>;
let frame: object | null;

beforeEach(() => {
  asked.prompts = [];
  asked.answer = Promise.resolve("go");
  asked.closed = 0;
  store.clear();
  frame = null;
  open = vi.fn(() => ({ closed: false }));
  vi.stubGlobal("window", { open });
  vi.stubGlobal("document", { querySelector: () => frame });
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("xBull's own window", () => {
  /** As xbull-wallet-connect: opens in the same tick, and gives up only once its window says closed. */
  const xbull = () => {
    const sign = async () => {
      const target = window.open("https://wallet.xbull.app/connect") as Window | null;
      if (!target) return never<{ signedMessage: string }>();
      if (target.closed) throw { code: -1, message: "no elements in sequence" };
      return { signedMessage: "SIG" };
    };
    const wallet = { getAddress: async () => ({ address: "G" }), signMessage: sign, signTransaction: sign };
    guardXBull(wallet as never);
    return wallet;
  };

  it("does not ask when the browser opens it", async () => {
    expect(await xbull().signMessage()).toEqual({ signedMessage: "SIG" });
    expect(asked.prompts).toEqual([]);
    expect(window.open).toBe(open);
  });

  it("asks for a tap when the browser blocked it, and signs after the tap", async () => {
    open.mockReturnValueOnce(null);
    expect(await xbull().signMessage()).toEqual({ signedMessage: "SIG" });
    expect(asked.prompts).toHaveLength(1);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("says that pop-ups are blocked when the tap does not open it either", async () => {
    open.mockReturnValue(null);
    await expect(xbull().signTransaction()).rejects.toThrow(/blocked the xBull window/);
  });

  it("is a cancellation when the visitor cancels the question or closes the window", async () => {
    open.mockReturnValueOnce(null);
    asked.answer = Promise.resolve("cancel");
    await expect(xbull().signMessage()).rejects.toBeInstanceOf(WalletCancelled);
    open.mockReturnValueOnce({ closed: false });
    const wallet = { getAddress: async () => { throw { code: -1, message: "no elements in sequence" }; }, signMessage: vi.fn(), signTransaction: vi.fn() };
    guardXBull(wallet as never);
    await expect(wallet.getAddress()).rejects.toBeInstanceOf(WalletCancelled);
  });
});

describe("HOT's widget", () => {
  const hot = (answer: Promise<unknown>) => {
    const wallet = { signMessage: () => answer, signTransaction: () => answer, signAuthEntry: () => answer };
    guardHot(wallet as never);
    return wallet;
  };

  it("closed without an answer ends the wait as a cancellation", async () => {
    frame = {};
    const refused = expect(hot(never()).signMessage()).rejects.toBeInstanceOf(WalletCancelled);
    await vi.advanceTimersByTimeAsync(60_000);
    frame = null;
    await vi.advanceTimersByTimeAsync(HOT_CLOSED_MS + 1500);
    await refused;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits as long as the widget is open, and takes an answer that comes just after it closed", async () => {
    frame = {};
    let sign!: (v: unknown) => void;
    const signed = hot(new Promise((r) => (sign = r))).signTransaction();
    await vi.advanceTimersByTimeAsync(300_000);
    frame = null;
    await vi.advanceTimersByTimeAsync(4000);
    sign({ signedTxXdr: "X" });
    expect(await signed).toEqual({ signedTxXdr: "X" });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a signature over WalletConnect on a phone", () => {
  const wc = (answer: Promise<unknown>, picked = "varial://wc?uri=wc%3A1", wrapper = false) => {
    const wallet = {
      getAddress: async () => {
        window.open(picked, "_self");
        return { address: "G" };
      },
      isPlatformWrapper: async () => wrapper,
      signMessage: () => answer,
      signTransaction: () => answer,
      signAuthEntry: () => answer,
    };
    guardWalletConnect(wallet as never);
    return wallet;
  };

  it("offers a way back into the app that was picked, until the answer comes", async () => {
    let sign!: (v: unknown) => void;
    asked.answer = never();
    const m = wc(new Promise((r) => (sign = r)));
    await m.getAddress();
    expect(open).toHaveBeenCalledWith("varial://wc?uri=wc%3A1", "_self");
    expect(window.open).toBe(open);
    const signed = m.signMessage();
    await vi.advanceTimersByTimeAsync(WC_PROMPT_MS + 1);
    expect(asked.prompts).toEqual([expect.objectContaining({ href: "varial://" })]);
    sign({ signedMessage: "SIG" });
    expect(await signed).toEqual({ signedMessage: "SIG" });
    expect(asked.closed).toBe(1);
  });

  it("does not ask when the answer is quick, or inside the wallet's own browser", async () => {
    expect(await wc(Promise.resolve("A")).signMessage()).toBe("A");
    const m = wc(never(), undefined, true);
    void m.signMessage();
    await vi.advanceTimersByTimeAsync(WC_PROMPT_MS * 5);
    expect(asked.prompts).toEqual([]);
  });

  it("can be cancelled", async () => {
    asked.answer = Promise.resolve("cancel");
    const refused = expect(wc(never()).signTransaction()).rejects.toBeInstanceOf(WalletCancelled);
    await vi.advanceTimersByTimeAsync(WC_PROMPT_MS + 1);
    await refused;
  });

  it("links to no app when none was opened from this phone, or to a script", async () => {
    asked.answer = never();
    for (const picked of ["https://example.com/", "javascript://wc?uri=1"]) {
      asked.prompts = [];
      const m = wc(never(), picked);
      await m.getAddress();
      void m.signMessage();
      await vi.advanceTimersByTimeAsync(WC_PROMPT_MS + 1);
      expect(asked.prompts).toHaveLength(1);
      expect(asked.prompts[0]!.href).toBeUndefined();
    }
  });
});
