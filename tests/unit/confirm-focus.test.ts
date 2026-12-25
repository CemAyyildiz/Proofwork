import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EscrowActions } from "@/components/escrow-actions";
import { RowConfirm } from "@/components/row-confirm";
import { DataSection } from "@/components/settings-panels";
import { ClosePanel } from "@/components/workspace/close-panel";
import { RemainderReturn } from "@/components/workspace/remainder-return";
import { WalletButton } from "@/components/wallet-button";
import { XAccountSection } from "@/components/x-account-section";
import { signedOut } from "@/lib/signed-out";
import { button, elements, mount, press, words } from "./drive";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
const wallet = vi.hoisted(() => ({ login: async (): Promise<{ needsProfile: boolean }> => ({ needsProfile: false }), Cancelled: class extends Error {} }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "signed", logout: async () => undefined, login: () => wallet.login(), WalletCancelled: wallet.Cancelled }));

/**
 * Pressing the first button of a step that asks once more takes that button
 * away. The browser then drops the focus to the page: a keyboard starts at the
 * top again, and a screen reader says nothing about the question. The safe
 * answer has to take the focus, and the first button gets it back on a cancel.
 */

let page: { tree: unknown; active: unknown; focused: string[] };
beforeEach(() => {
  page = { tree: null, active: null, focused: [] };
  const body = { tagName: "BODY" };
  page.active = body;
  vi.stubGlobal("document", {
    body,
    get activeElement() {
      return page.active;
    },
    getElementById: (id: string) => {
      const found = elements(page.tree).find((p) => p["id"] === id);
      return found ? { disabled: found["disabled"] === true || found["busy"] === true, focus: () => page.focused.push(words(found["children"])) } : null;
    },
  });
  const prepared = { opId: "op_1", unsignedXdr: "xdr", amount: "50", funder: "G_FUNDER" };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(prepared), { status: 200 })));
});
afterEach(() => vi.unstubAllGlobals());

/** Draws a component into `page`, so that an effect finds the elements of the draw it follows. */
function open<P>(Component: (props: P) => unknown, props: P) {
  const wrapped = (p: P) => (page.tree = Component(p));
  return mount(wrapped, props, { effects: true });
}

const PANELS: Array<[string, { first: string; safe: string; go: string }, () => ReturnType<typeof open>]> = [
  ["closing a campaign", { first: "Close campaign", safe: "Keep it open", go: "Sign and close" }, () => open(ClosePanel, { campaignId: "c", funderPubkey: "G", blockers: [], unpaid: null, ended: true })],
  ["abandoning a campaign", { first: "Abandon this campaign instead", safe: "Keep it", go: "Abandon campaign" }, () => open(EscrowActions, { campaignId: "c", funderPubkey: "G", stage: "deployed" as const, canAbandon: true })],
  ["returning a remainder", { first: "Return remainder", safe: "Cancel", go: "Sign and return" }, () => open(RemainderReturn, { campaignId: "c", resolver: "G" })],
  ["a row of the operator's lists", { first: "Revoke", safe: "Cancel", go: "Confirm revoke" }, () => open(RowConfirm, { label: "Revoke", busyLabel: "Revoking…", disabled: false, busy: false, onConfirm: async () => true })],
  ["erasing a profile", { first: "Erase profile", safe: "Keep them", go: "Erase profile fields" }, () => open(DataSection, { erased: false })],
  ["disconnecting X", { first: "Disconnect", safe: "Keep it", go: "Disconnect X" }, () => open(XAccountSection, { wallet: "G", connectedSince: "1 Dec", available: true, notice: null })],
];

describe("a step that asks once more", () => {
  it.each(PANELS)("%s: the safe answer takes the focus, and a cancel gives it back", async (_, { first, safe, go }, start) => {
    const draw = start();
    draw();
    expect(page.focused).toEqual([]);
    press(draw(), first);
    await vi.waitFor(() => expect(button(draw(), go)).toBeDefined());
    // The button that had the focus is gone.
    expect(button(draw(), first)).toBeUndefined();
    expect(page.focused).toEqual([safe]);
    press(draw(), safe);
    draw();
    expect(page.focused).toEqual([safe, first]);
  });

  it.each([
    ["closing a campaign", "This cannot be undone."],
    ["abandoning a campaign", "Nothing is in this escrow"],
    ["returning a remainder", "The whole escrow balance"],
  ])("%s: a screen reader hears what is asked together with the safe answer", async (name, words_) => {
    const [, { first, safe, go }, start] = PANELS.find((p) => p[0] === name)!;
    const draw = start();
    press(draw(), first);
    await vi.waitFor(() => expect(button(draw(), go)).toBeDefined());
    const tree = draw();
    const described = button(tree, safe)!["aria-describedby"];
    expect(described).toBeDefined();
    expect(words(elements(tree).find((p) => p["id"] === described)?.["children"])).toContain(words_);
  });

  it("connecting a wallet: the button has the focus again after a cancel, and the wallet's own button after the sign-in", async () => {
    vi.stubGlobal("window", { location: { pathname: "/explore", search: "", hash: "" } });
    Object.assign(document, { addEventListener: () => undefined, removeEventListener: () => undefined });
    const draw = open(WalletButton, { pubkey: null as string | null });
    wallet.login = async () => {
      throw new wallet.Cancelled();
    };
    press(draw(), "Connect wallet");
    // Off while the list is open: a focus asked for now would be lost.
    draw();
    expect(page.focused).toEqual([]);
    await vi.waitFor(() => (draw(), expect(page.focused).toEqual(["Connect wallet"])));

    wallet.login = async () => {
      // As the real one does at its end (src/wallet/kit.ts).
      signedOut.set(false);
      return { needsProfile: false };
    };
    press(draw(), "Connect wallet");
    // The refreshed page brings the wallet's button; the old one is not focused in between.
    await vi.waitFor(() => expect(button(draw(), "Connect wallet")!["busy"]).toBe(false));
    expect(page.focused).toEqual(["Connect wallet"]);
    draw({ pubkey: "GDXGQ7VJ2Y6XJ3KZ5L4M8N2P7R9S3T6U1W4X8Y2Z5A7B9C3D6EQR4F2A" });
    expect(page.focused).toEqual(["Connect wallet", "GDXG…4F2A"]);
  });

  it("leaves the focus where it is when somebody went on while the escrow was being read", async () => {
    const draw = open(RemainderReturn, { campaignId: "c", resolver: "G" });
    press(draw(), "Return remainder");
    page.active = { tagName: "A" };
    await vi.waitFor(() => expect(button(draw(), "Sign and return")).toBeDefined());
    expect(page.focused).toEqual([]);
    // Nor does it jump there later.
    page.active = document.body;
    draw();
    expect(page.focused).toEqual([]);
  });
});
