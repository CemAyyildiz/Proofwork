import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buttons, screen, tap, textOf } from "./drive";
import { emptyPage } from "./fake-wallets";

/**
 * Varial and LOBSTR ask for a signature in a window of their own, and their
 * libraries wait for its answer without end. Every connect button of the page,
 * and of the pages reached by a link from it, joins the sign-in under way. When
 * that window is lost behind the browser, there has to be a way out of it that
 * is not a reload.
 */
const wallet = vi.hoisted(() => ({ lists: 0, asked: 0 }));
/** The Cancel of every question the wallet layer put on the page. */
const cancels = vi.hoisted(() => [] as Array<() => void>);

vi.mock("@/wallet/ask", () => ({
  ask: () => {
    const answer = new Promise<"cancel">((resolve) => void cancels.push(() => resolve("cancel")));
    return { answer, close: () => undefined };
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }), usePathname: () => "/c/launch" }));
vi.mock("next/link", () => ({ default: (p: { children?: unknown }) => p.children ?? null }));

/** Varial as its library is: the address comes at once, the signature never. */
vi.mock("@creit.tech/stellar-wallets-kit/modules/varial", () => ({
  VARIAL_ID: "varial",
  VarialModule: class {
    productId = "varial";
    productName = "Varial";
    isAvailable = async () => true;
    getAddress = async () => ({ address: WALLET });
    signTransaction = () => new Promise(() => undefined);
    signMessage = () => (wallet.asked++, new Promise(() => undefined));
    signAuthEntry = () => new Promise(() => undefined);
  },
}));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", async () => ({ xBullModule: (await import("./fake-wallets")).SilentWallet }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hana", async () => ({ HanaModule: (await import("./fake-wallets")).SilentWallet }));
vi.mock("@creit.tech/stellar-wallets-kit/state", () => ({ selectedModuleId: { value: "varial" }, wcSessionPaths: { value: [] }, allowedWallets: { value: [] } }));
vi.mock("@creit.tech/stellar-wallets-kit/sdk", () => {
  let varial: { signMessage: (...a: unknown[]) => Promise<unknown> } | undefined;
  return {
    StellarWalletsKit: {
      init: ({ modules }: { modules: (typeof varial)[] }) => void (varial = modules[0]),
      authModal: async () => (wallet.lists++, { address: WALLET }),
      selectedModule: { productId: "varial" },
      signMessage: (...a: unknown[]) => varial!.signMessage(...a),
    },
  };
});

const WALLET = "GDXGQ7VJ2Y6XJ3KZ5L4M8N2P7R9S3T6U1W4X8Y2Z5A7B9C3D6EQR4F2A";
/** A newly loaded page: nothing is under way in it. */
async function page() {
  vi.resetModules();
  const { WalletButton } = await import("@/components/wallet-button");
  return (inlineError: boolean) => {
    const drawn = screen(() => createElement(WalletButton, { pubkey: null, inlineError }), { effects: true });
    drawn();
    return drawn;
  };
}

beforeEach(() => {
  Object.assign(wallet, { lists: 0, asked: 0 });
  cancels.length = 0;
  vi.stubGlobal("window", { location: { origin: "https://proofwork.test", pathname: "/c/launch", search: "", hash: "" } });
  vi.stubGlobal("document", emptyPage);
  vi.stubGlobal("fetch", async () => Response.json({ nonce: "n", message: "m", transaction: "t" }));
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a signature window that was lost, a minute later", () => {
  it.each([
    ["the page's own connect button", true],
    ["the header of the next page", false],
  ])("lets the visitor choose a wallet again with %s, without a reload", async (_what, inPage) => {
    const connect = await page();
    const header = connect(false);
    const other = inPage ? connect(true) : null;
    tap(header(), "Connect wallet");
    await vi.waitFor(() => expect(wallet).toEqual({ lists: 1, asked: 1 }));
    await vi.advanceTimersByTimeAsync(60_000);
    // A question with a Cancel beside the wait is a way out as good as a second press.
    cancels.at(-1)?.();
    await vi.advanceTimersByTimeAsync(10);

    const button = other ?? connect(false);
    expect(buttons(button())).toEqual(["Connect wallet"]);
    tap(button(), "Connect wallet");
    await vi.advanceTimersByTimeAsync(10_000);
    expect({ lists: wallet.lists, says: textOf(button()) }).toMatchObject({ lists: 2 });
  });
});
