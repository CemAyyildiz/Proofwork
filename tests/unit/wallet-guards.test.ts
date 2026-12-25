import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => ({
  prompts: [] as { title: string; text: string; action?: string; href?: string }[],
  /** What the visitor taps; a promise that never resolves = nothing yet. */
  answer: Promise.resolve("go") as Promise<"go" | "cancel">,
  closed: 0,
}));
vi.mock("@/wallet/ask", () => ({
  ask: (p: { title: string; text: string; action?: string; href?: string }) => {
    asked.prompts.push(p);
    return { answer: asked.answer, close: () => void (asked.closed += 1) };
  },
}));

import { describeRelease, releaseSelected } from "@/components/release-flow";
import { isSignatureRejection, walletErrorMessage } from "@/wallet/errors";
import { guardHana, guardHot, guardLobstr, guardWalletConnect, guardWindow, guardXBull, HOT_CLOSED_MS, WalletCancelled, WC_PROMPT_MS, WINDOW_WAIT_MS } from "@/wallet/guards";

/** The one transaction in these tests that is a sign-in. */
const note = (xdr: unknown) => (xdr === "SIGN-IN" ? "It only signs you in." : null);
const answering = (answer: Promise<unknown>): ((unsignedXdr: string) => Promise<unknown>) => () => answer;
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

describe("a wallet's own window that gives no answer", () => {
  const lost = { title: "Waiting for Varial", text: "Varial asks for your approval in a window of its own. It may be behind this one. Approve it there, or cancel here and try again." };
  const varial = (answer: Promise<unknown>) => {
    const wallet = { productName: "Varial", signMessage: () => answer, signTransaction: () => answer, signAuthEntry: () => answer };
    guardWindow(wallet as never);
    return wallet;
  };

  it("is spoken of only after a while, and no more once the answer comes", async () => {
    let sign!: (v: unknown) => void;
    asked.answer = never();
    const signed = varial(new Promise((r) => (sign = r))).signMessage();
    await vi.advanceTimersByTimeAsync(WINDOW_WAIT_MS - 1);
    expect(asked.prompts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(asked.prompts).toEqual([lost]);
    sign({ signedMessage: "SIG" });
    expect(await signed).toEqual({ signedMessage: "SIG" });
    expect(asked.closed).toBe(1);
  });

  it("can be given up, whatever was to be signed", async () => {
    asked.answer = Promise.resolve("cancel");
    for (const method of ["signMessage", "signTransaction", "signAuthEntry"] as const) {
      const refused = expect(varial(never())[method]()).rejects.toBeInstanceOf(WalletCancelled);
      await vi.advanceTimersByTimeAsync(WINDOW_WAIT_MS);
      await refused;
    }
  });

  it("leaves nothing behind when the wallet answers in time", async () => {
    expect(await varial(Promise.resolve("X")).signTransaction()).toBe("X");
    expect(vi.getTimerCount()).toBe(0);
    expect(asked.prompts).toEqual([]);
  });

  it("is not a second question while xBull's asks for a tap", async () => {
    asked.answer = never();
    open.mockReturnValue(null);
    const sign = async () => {
      const target = window.open("https://wallet.xbull.app/connect") as Window | null;
      if (target?.closed) throw { code: -1, message: "no elements in sequence" };
      return never<unknown>();
    };
    const wallet = { productName: "xBull", getAddress: sign, signMessage: sign, signTransaction: sign, signAuthEntry: sign };
    guardWindow(wallet as never);
    guardXBull(wallet as never);
    void wallet.signMessage();
    await vi.advanceTimersByTimeAsync(3 * WINDOW_WAIT_MS);
    expect(asked.prompts.map((p) => p.title)).toEqual(["Continue in xBull"]);
  });
});

describe("HOT's widget", () => {
  const hot = (answer: Promise<unknown>) => {
    const wallet = { getAddress: async () => ({ address: "G" }), signMessage: () => answer, signTransaction: () => answer, signAuthEntry: () => answer };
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

describe("a request HOT did not fulfil", () => {
  /** As @hot-wallet/sdk throws it: an Error with an empty message and the wallet's answer beside it. */
  class RequestFailed extends Error {
    override name = "RequestFailed";
    constructor(readonly payload: unknown) {
      super();
    }
  }
  const failing = async (e: unknown, method: "getAddress" | "signTransaction" = "signTransaction") => {
    const no = async () => {
      throw e;
    };
    const wallet = { getAddress: no, signMessage: no, signTransaction: no, signAuthEntry: no };
    guardHot(wallet as never);
    return wallet[method]().catch((x: unknown) => x);
  };

  it("carries HOT's words, so a refusal reads as one", async () => {
    for (const payload of ["User rejected the request", { message: "User rejected the request" }]) {
      const e = await failing(new RequestFailed(payload));
      expect(walletErrorMessage(e)).toBe("User rejected the request");
      expect(isSignatureRejection(e)).toBe(true);
    }
    expect(walletErrorMessage(await failing("widget is offline"))).toBe("widget is offline");
  });

  it("is said even when HOT gives no reason, on a release and on connecting", async () => {
    for (const payload of [undefined, null, {}, ""]) {
      const e = await failing(new RequestFailed(payload));
      expect(walletErrorMessage(e)).toBe("HOT Wallet did not sign. Try again.");
      expect(isSignatureRejection(e)).toBe(false);
    }
    expect(walletErrorMessage(await failing(new RequestFailed(null), "getAddress"))).toBe("HOT Wallet did not connect. Try again.");
    const run = await releaseSelected({
      submissionIds: ["s1"],
      prepare: async () => ({ opId: "op", unsignedXdr: "X" }),
      sign: async () => {
        throw await failing(new RequestFailed(null));
      },
      submit: vi.fn(),
    });
    expect(describeRelease(run, 1).detail).toBe("Release stopped: HOT Wallet did not sign. Try again. Nothing was sent.");
  });
});

describe("a signature over WalletConnect", () => {
  const wc = (answer: Promise<unknown>, picked = "varial://wc?uri=wc%3A1", wrapper = false, phone = true) => {
    const wallet = {
      getAddress: async () => {
        window.open(picked, "_self");
        return { address: "G" };
      },
      isPlatformWrapper: async () => wrapper,
      signMessage: () => answer,
      signTransaction: answering(answer),
      signAuthEntry: () => answer,
    };
    guardWalletConnect(wallet as never, { phone, note });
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
    const refused = expect(wc(never()).signTransaction("TX")).rejects.toBeInstanceOf(WalletCancelled);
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

  it("at a computer says to pick up the phone, links to no app there, and can be cancelled", async () => {
    asked.answer = never();
    const m = wc(never(), "varial://wc?uri=wc%3A1", false, false);
    await m.getAddress();
    void m.signTransaction("TX");
    await vi.advanceTimersByTimeAsync(WC_PROMPT_MS + 1);
    expect(asked.prompts).toEqual([{ title: "Approve in your wallet", text: "Open your wallet app on your phone and approve the request there." }]);

    asked.answer = Promise.resolve("cancel");
    const refused = expect(m.signTransaction("TX")).rejects.toBeInstanceOf(WalletCancelled);
    await vi.advanceTimersByTimeAsync(WC_PROMPT_MS + 1);
    await refused;
  });

  it("says what a sign-in transaction is, and only that one", async () => {
    asked.answer = never();
    for (const phone of [true, false]) {
      asked.prompts = [];
      const m = wc(never(), undefined, false, phone);
      void m.signTransaction("SIGN-IN");
      await vi.advanceTimersByTimeAsync(WC_PROMPT_MS + 1);
      expect(asked.prompts[0]!.text).toMatch(/ It only signs you in\.$/);
      void m.signTransaction("RELEASE");
      await vi.advanceTimersByTimeAsync(WC_PROMPT_MS + 1);
      expect(asked.prompts[1]!.text).not.toMatch(/signs you in/);
    }
  });
});

describe("Hana, which signs in with a transaction", () => {
  const hana = (answer: Promise<unknown>) => {
    const wallet = { productName: "Hana Wallet", signTransaction: answering(answer) };
    guardHana(wallet as never, note);
    return wallet;
  };

  it("is explained beside the wallet's own window until the answer comes", async () => {
    let sign!: (v: unknown) => void;
    asked.answer = never();
    const signed = hana(new Promise((r) => (sign = r))).signTransaction("SIGN-IN");
    expect(asked.prompts).toEqual([{ title: "Approve in Hana Wallet", text: "It only signs you in." }]);
    sign({ signedTxXdr: "X" });
    expect(await signed).toEqual({ signedTxXdr: "X" });
    expect(asked.closed).toBe(1);
  });

  it("can be cancelled, and leaves every other transaction to the wallet's window", async () => {
    asked.answer = Promise.resolve("cancel");
    await expect(hana(never()).signTransaction("SIGN-IN")).rejects.toBeInstanceOf(WalletCancelled);
    asked.prompts = [];
    expect(await hana(Promise.resolve("A")).signTransaction("RELEASE")).toBe("A");
    expect(asked.prompts).toEqual([]);
  });

  it("says where to look when that window gives no answer to another transaction", async () => {
    asked.answer = Promise.resolve("cancel");
    const refused = expect(hana(never()).signTransaction("RELEASE")).rejects.toBeInstanceOf(WalletCancelled);
    await vi.advanceTimersByTimeAsync(WINDOW_WAIT_MS - 1);
    expect(asked.prompts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await refused;
    expect(asked.prompts.map((p) => p.title)).toEqual(["Waiting for Hana Wallet"]);
  });
});

describe("LOBSTR's extension in a second tab", () => {
  /** As @lobstrco/signer-extension-api: a key per tab, written when the address is asked for. */
  const lobstr = (account: string, refusal = "The connection key is missing") => {
    let key = "";
    const asked = vi.fn(async () => {
      key = "K";
      return { address: account };
    });
    const sign: (payload: string, opts: { address: string }) => Promise<string> = async (payload) => {
      if (!key) throw { code: -1, message: refusal };
      return `signed ${payload}`;
    };
    const wallet = { getAddress: asked, signTransaction: sign, signMessage: sign };
    guardLobstr(wallet as never);
    return { wallet, asked };
  };

  it("connects this tab again and signs", async () => {
    for (const refusal of ["The connection key is missing", "Reconnect the wallet to continue"]) {
      const { wallet, asked } = lobstr("G_A", refusal);
      expect(await wallet.signTransaction("TX", { address: "G_A" })).toBe("signed TX");
      expect(await wallet.signMessage("M", { address: "G_A" })).toBe("signed M");
      expect(asked).toHaveBeenCalledTimes(1);
    }
  });

  it("does not sign with another account, and says which one is needed", async () => {
    const { wallet } = lobstr("G_B");
    await expect(wallet.signTransaction("TX", { address: "G_A" })).rejects.toThrow(/LOBSTR is on another account/);
  });

  it("passes every other failure on, without asking twice", async () => {
    const { wallet, asked } = lobstr("G_A", "User declined");
    await expect(wallet.signTransaction("TX", { address: "G_A" })).rejects.toMatchObject({ message: "User declined" });
    expect(asked).not.toHaveBeenCalled();
  });
});
