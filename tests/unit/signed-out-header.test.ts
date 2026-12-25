import { createElement, type ComponentProps, type ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicCampaign } from "@/services/submission";
import { buttons, screen, tap, textOf } from "./drive";
import { emptyPage } from "./fake-wallets";

/**
 * The header and the page below it must agree on whether somebody is signed
 * in. Next keeps the header when a menu link is followed, and an open page
 * outlives the 24 hours a sign-in lasts, so the header learns it from what
 * happens on the page (src/lib/signed-out.ts).
 */
const world = vi.hoisted(() => ({ refreshed: 0 }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => void world.refreshed++ }), usePathname: () => "/campaigns" }));
vi.mock("next/link", () => ({ default: (p: { children?: unknown }) => p.children ?? null }));
vi.mock("@creit.tech/stellar-wallets-kit/sdk", () => ({
  StellarWalletsKit: {
    init: () => undefined,
    authModal: async () => ({ address: WALLET }),
    selectedModule: { productId: "varial" },
    signMessage: async () => ({ signedMessage: "c2ln" }),
    signTransaction: async () => ({ signedTxXdr: "signed" }),
  },
}));
vi.mock("@creit.tech/stellar-wallets-kit/state", () => ({ selectedModuleId: { value: "varial" }, wcSessionPaths: { value: [] }, allowedWallets: { value: [] } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/varial", async () => ({ VARIAL_ID: "varial", VarialModule: (await import("./fake-wallets")).SilentWallet }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", async () => ({ xBullModule: (await import("./fake-wallets")).SilentWallet }));
vi.mock("@sub-rosa/sdk", () => ({}));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hana", async () => ({ HanaModule: (await import("./fake-wallets")).SilentWallet }));

const WALLET = "GDXGQ7VJ2Y6XJ3KZ5L4M8N2P7R9S3T6U1W4X8Y2Z5A7B9C3D6EQR4F2A";
const { WalletButton } = await import("@/components/wallet-button");
const { SignedOut } = await import("@/components/signed-out");
const { SubmissionPanel } = await import("@/components/site/submission-panel");
const { EscrowActions } = await import("@/components/escrow-actions");
const { ClosePanel } = await import("@/components/workspace/close-panel");
const { RemainderReturn } = await import("@/components/workspace/remainder-return");
const { DataSection } = await import("@/components/settings-panels");
const { SealedReviewCreate } = await import("@/components/sealed-review-create");
const { SealedReviewWorkspace } = await import("@/components/sealed-review-workspace");
const { sendJson } = await import("@/lib/send-json");
const { signedOut } = await import("@/lib/signed-out");
const { StellarWalletsKit } = await import("@creit.tech/stellar-wallets-kit/sdk");

const header = (options?: Parameters<typeof screen>[1], pubkey: string | null = WALLET) => {
  const top = screen(() => createElement(WalletButton, { pubkey }), { effects: true, ...options });
  top();
  return top;
};
const refuse = (status: number, message: string) => vi.stubGlobal("fetch", async () => Response.json({ error: "E", message }, { status }));
const over = async () => {
  refuse(401, "Your sign-in has ended. Connect your wallet again.");
  await expect(sendJson("/api/profile", {})).rejects.toThrow("Your sign-in has ended.");
};

beforeEach(() => {
  world.refreshed = 0;
  signedOut.set(false);
  vi.stubGlobal("window", { location: { origin: "https://proofwork.test", pathname: "/campaigns", search: "", hash: "" } });
  vi.stubGlobal("document", emptyPage);
});

describe("a page that comes back for a visitor who is not signed in, under the header of before", () => {
  const c: PublicCampaign = {
    id: "cmp_1", slug: "launch", title: "Launch week", brief: "A brief.", rewardAmount: "50", prizes: null, budget: "500",
    deadlineAt: new Date(Date.now() + 86_400_000), escrowContractId: null, open: true, funded: true, listed: true, closedAt: null, remainderTxHash: null,
  };

  it.each([
    ["a workspace page", () => createElement(SignedOut), "Connect your Stellar wallet to continue."],
    ["a campaign", () => createElement(SubmissionPanel, { c, stage: "open", signedIn: false, pubkey: null, mine: null, xConnected: false, xAvailable: true, xNote: null }), "Connect a Stellar wallet"],
  ])("%s: the header offers to connect as well", (_what, content, says) => {
    const top = header();
    expect(buttons(top())).toEqual([`Wallet ${WALLET}`]);
    const body = screen(content, { effects: true });
    expect(textOf(body())).toContain(says);
    expect(buttons(top())).toEqual(["Connect wallet"]);
  });
});

/** The panel of a campaign that is not deployed yet, as the server draws it for the wallet. */
const deployPanel = () => screen(() => createElement(EscrowActions, { campaignId: "cmp_1", funderPubkey: WALLET, stage: "draft" }), { effects: true });

describe("a tab first opened without a sign-in, once its visitor has signed in in another tab", () => {
  it("shows the wallet in the next header drawn for it", () => {
    header({}, null);
    expect(buttons(header()())).toEqual([`Wallet ${WALLET}`]);
  });

  it.each([
    ["a header drawn for the wallet", WALLET],
    ["the header of the first page, which a menu link keeps", null],
  ])("asks for the page again after a step that went through, under %s", async (_what, pubkey) => {
    header({}, null);
    if (pubkey) header();
    vi.stubGlobal("fetch", async () => Response.json({ opId: "op_1", unsignedXdr: "xdr" }));
    tap(deployPanel()(), "1 · Deploy escrow");
    await vi.waitFor(() => expect(world.refreshed).toBe(1));
  });

  it.each([
    ["a header drawn for the wallet", WALLET],
    ["the header of the first page, which a menu link keeps", null],
  ])("asks for the page again after a refusal that is news to it, under %s", async (_what, pubkey) => {
    header({}, null);
    if (pubkey) header();
    refuse(409, "escrow already deployed");
    const panel = deployPanel();
    tap(panel(), "1 · Deploy escrow");
    await vi.waitFor(() => expect(textOf(panel())).toContain("Deploy not prepared: escrow already deployed."));
    expect(world.refreshed).toBe(1);
  });
});

describe("a sign-in that ends under the open page", () => {
  it("turns the header's wallet into Connect wallet, and signing in turns it back", async () => {
    const top = header();
    await over();
    expect(buttons(top())).toEqual(["Connect wallet"]);

    vi.stubGlobal("fetch", async (path: string) => Response.json(path === "/api/auth/challenge" ? { nonce: "n", message: "m", transaction: "t" } : { pubkey: WALLET, roles: [], needsProfile: false }));
    tap(top(), "Connect wallet");
    await vi.waitFor(() => expect(world.refreshed).toBe(1));
    expect(buttons(top())).toEqual([`Wallet ${WALLET}`]);
  });

  it("made again in another tab, it is back in the header with the first thing the server does for this one", async () => {
    const top = header();
    await over();
    vi.stubGlobal("fetch", async () => Response.json({ ok: true }));
    await sendJson("/api/profile", {});
    expect(buttons(top())).toEqual([`Wallet ${WALLET}`]);
  });

  it("is not taken for a new one when connecting again was only begun", async () => {
    const top = header();
    await over();
    vi.stubGlobal("fetch", async () => Response.json({ nonce: "n", message: "m", transaction: "t" }));
    vi.spyOn(StellarWalletsKit, "signMessage").mockRejectedValueOnce({ code: -4, message: "User declined access" });
    tap(top(), "Connect wallet");
    await vi.waitFor(() => expect(textOf(top())).toContain("Signature cancelled in your wallet."));
    expect(buttons(top())).toContain("Connect wallet");
  });

  it("while the page is refreshed for the wallet that has just signed in, the header does not say Disconnecting", async () => {
    // The refreshed page is still on its way.
    const top = header({ refreshing: true });
    await over();
    vi.stubGlobal("fetch", async (path: string) => Response.json(path === "/api/auth/challenge" ? { nonce: "n", message: "m", transaction: "t" } : { pubkey: WALLET, roles: [], needsProfile: false }));
    tap(top(), "Connect wallet");
    expect(textOf(top())).toBe("Waiting for wallet…");
    await vi.waitFor(() => expect(world.refreshed).toBe(1));
    await vi.waitFor(() => expect(textOf(top())).toBe("Signing in…"));
  });

  it("while it disconnects, it says so to the end, and never that it waits for the wallet", async () => {
    const top = header({ refreshing: true });
    let answer: (res: Response) => void = () => undefined;
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (answer = resolve)));
    tap(top(), `Wallet ${WALLET}`);
    tap(top(), "Disconnect");
    expect(textOf(top())).toBe("Disconnecting…");
    answer(Response.json({ ok: true, everywhere: true }));
    await vi.waitFor(() => expect(world.refreshed).toBe(1));
    expect(textOf(top())).toBe("Disconnecting…");
  });
});

describe("what a step said while the sign-in was over", () => {
  const campaign = { campaignId: "cmp_1", funderPubkey: WALLET };
  const DAY = "2026-12-20T10:00:00.000Z";
  const sealed = {
    round: { id: "sdr_1", status: "finalized", contractId: null, roundId: null, revealRound: 1, commitDeadline: DAY, revealDeadline: DAY, receiptVerified: false },
    campaign: { id: "cmp_1", title: "Launch week", brief: "A brief." },
    submission: { id: "sub_1", shortId: "s1", workUrl: "https://x.com/a/status/1" },
    assignments: [], revealed: [], finalDecision: { id: "dec_1", outcome: "PASS" }, payout: null, admin: true,
  } as unknown as ComponentProps<typeof SealedReviewWorkspace>["view"];

  it.each<[string, () => ReactElement, string[]]>([
    ["deploying the escrow", () => createElement(EscrowActions, { ...campaign, stage: "draft" }), ["1 · Deploy escrow"]],
    ["funding it", () => createElement(EscrowActions, { ...campaign, stage: "deployed" }), ["2 · Fund budget"]],
    ["closing the campaign", () => createElement(ClosePanel, { ...campaign, blockers: [], unpaid: null, ended: true }), ["Close campaign", "Sign and close"]],
    ["returning the rest", () => createElement(RemainderReturn, { campaignId: "cmp_1", resolver: WALLET }), ["Return remainder"]],
    ["downloading the data", () => createElement(DataSection, { erased: false }), ["Download your data"]],
    ["preparing a sealed review", () => createElement(SealedReviewCreate, { candidates: [{ submissionId: "sub_1", shortId: "s1", campaignId: "cmp_1", campaignTitle: "Launch week" }] }), ["Prepare ReceiptOnly round"]],
    ["approving a sealed reward", () => createElement(SealedReviewWorkspace, { view: sealed, address: WALLET }), ["Approve reward"]],
  ])("%s: the page no longer asks for the wallet once it is connected again", async (_what, step, presses) => {
    refuse(401, "Your sign-in has ended. Connect your wallet again.");
    const draw = screen(step, { effects: true });
    for (const name of presses) tap(draw(), name);
    await vi.waitFor(() => expect(textOf(draw())).toContain("Connect your wallet again."));
    // What a finished sign-in does (src/wallet/kit.ts, `login`). The page that is refreshed then keeps the step as it is.
    signedOut.set(false);
    expect(textOf(draw())).not.toContain("Connect your wallet again.");
  });

  it("is all that goes: what it said before the sign-in ended stays", async () => {
    refuse(409, "escrow already deployed");
    const panel = deployPanel();
    tap(panel(), "1 · Deploy escrow");
    await vi.waitFor(() => expect(textOf(panel())).toContain("escrow already deployed"));
    await over();
    signedOut.set(false);
    expect(textOf(panel())).toContain("escrow already deployed");
  });
});
