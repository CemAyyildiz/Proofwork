import { Keypair } from "@stellar/stellar-sdk";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, payouts, roleGrants, submissions, xAccountLinks, type Campaign } from "@/db/schema";
import { makeTestDb } from "./db";
import { horizonAccount, horizonAccountsOnly } from "./funder-wallet";

/** The pages a funding team reads, rendered from a real database. */

const h = vi.hoisted(() => ({ db: undefined as unknown, user: null as { pubkey: string; roles: Set<string> } | null, sealed: false }));
vi.mock("@/config/env", async (original) => ({ ...(await original<typeof import("@/config/env")>()), sealedDualReviewEnabled: () => h.sealed }));
vi.mock("@/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
// No chain here: the live balance is another test's.
vi.mock("@/services/escrow-balance", () => ({ closeShown: async () => false, ledgerBalance: async () => "0", within: async (p: Promise<unknown>) => p }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: CampaignsPage } = await import("@/app/(workspace)/campaigns/page");
const { default: AdminPage } = await import("@/app/(workspace)/admin/page");
const { default: NewCampaignPage } = await import("@/app/(workspace)/campaigns/new/page");
const { default: SealedPage } = await import("@/app/(workspace)/review/sealed/page");
const { default: SealedRoundPage } = await import("@/app/(workspace)/review/sealed/[id]/page");

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const OPS = Keypair.random().publicKey();
const PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };

let conn: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  // Throwaway seeds: the env schema needs three distinct valid ones.
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  ({ db: conn, close } = await makeTestDb());
  h.db = conn;
  h.user = null;
  h.sealed = false;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await close();
});

const as = (pubkey: string, ...roles: string[]) => {
  h.user = { pubkey, roles: new Set(roles) };
};
const said = (el: ReactElement) => renderToStaticMarkup(el);
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const blockOf = (pubkey: string, blockedReason: string) => conn.insert(accounts).values({ pubkey, blockedAt: ago(1), blockedReason, blockedBy: OPS });
const campaignPage = async (slug: string) => said((await CampaignPage({ params: Promise.resolve({ slug }) })) as ReactElement);

const seed = (over: Partial<Campaign> = {}) =>
  conn.insert(campaigns).values({
    id: "cmp_1", slug: "contest", title: "A contest", brief: "Write about our wallet and link to it.", rewardAmount: "33.3333333", prizes: ["33.3333333", "33.3333333", "33.3333333"], budget: "100",
    createdAt: ago(20), fundedAt: ago(19), deadlineAt: ago(3), escrowContractId: "CA_ESCROW", funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER, ...over,
  });
async function submit(n: number, status: "pending" | "decided" | "paid" | "rejected", signals: Record<string, boolean> = PASS) {
  const id = `sub_${n}`;
  await conn.insert(submissions).values({ id, shortId: `post${n}`, campaignId: "cmp_1", contributorPubkey: Keypair.random().publicKey(), workUrl: `https://x.com/a/status/166424037437944627${n}`, postId: `166424037437944627${n}`, status });
  if (status === "pending" || status === "rejected") return;
  await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: id, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals, note: "Fine.", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:${n}` });
}
const release = (n: number) =>
  conn.insert(payouts).values({ id: `pay_${n}`, submissionId: `sub_${n}`, place: n, milestoneIndex: n, amount: "33.3333333", status: "released", releaseTxHash: String(n).repeat(64), releasedAt: ago(1) });

describe("the campaign page", () => {
  it("while a post is in review after the deadline, waits on the reviewer and offers the funder no review it may not make", async () => {
    await seed();
    await submit(1, "decided", { ...PASS, follows_brief: false });
    await submit(2, "pending");
    as(FUNDER, "funder", "reviewer");
    const html = await campaignPage("contest");
    const page = text(html);
    expect(page).toContain("Review 1");
    expect(page).toContain("Waits on Reviewer");
    expect(page).not.toContain("Pick winners");
    expect(html).not.toContain('href="/review"');
    // What the funder needs before a place: the score, the No, and that the post is from 2023.
    expect(page).toContain("PASS 5/6");
    expect(page).toContain("Answered No: Follows the brief");
    expect(page).toContain("Older post · 1 Jun 2023");
  });

  it("while a post of a founder-sealed campaign is in review, waits on its funder and leads to the sealed reviews", async () => {
    h.sealed = true;
    await seed({ founderSealedReview: true, releaseSignerPubkey: Keypair.random().publicKey() });
    await submit(1, "pending");
    as(FUNDER, "funder");
    const html = await campaignPage("contest");
    const strip = html.slice(html.indexOf('aria-label="Next step"')).split("</section>")[0] ?? "";
    expect(text(strip)).toContain("Review 1");
    expect(text(strip)).toContain("Waits on Funder (you)");
    expect(strip).toContain('href="/review/sealed"');
    expect(text(html)).not.toMatch(/\breviewer\b/i);
  });

  it("asks for the winners once the last review is done", async () => {
    await seed();
    await submit(1, "decided");
    as(FUNDER, "funder");
    const page = text(await campaignPage("contest"));
    expect(page).toContain("Pick winners");
    expect(page).toContain("Waits on Funder (you)");
    // The deadline is over: the link is no longer one to share.
    expect(page).toContain("The page takes no new posts since the deadline");
  });

  it("before a close, says how many failed posts can still ask for their re-review, and that closing ends it", async () => {
    await seed();
    const fail = (n: number, over: Partial<typeof decisions.$inferInsert> = {}) =>
      conn.insert(decisions).values({ id: `dec_${n}`, submissionId: `sub_${n}`, reviewerPubkey: "G_REV", outcome: "FAIL", reasonCode: "R03_TASK", signals: { ...PASS, task_done: false }, note: "No link.", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:${n}`, decidedAt: ago(1), ...over });
    for (const n of [1, 2, 3, 4]) await submit(n, "rejected");
    await fail(1);
    await fail(2, { decidedAt: new Date(Date.now() - 2 * 3_600_000 - 1_000) });
    // The re-review of the third is used, and the fourth's post is gone.
    await fail(3, { decidedAt: ago(2) });
    await fail(3, { id: "dec_3a", appealOf: "dec_3", ledgerKey: "pw:3:a1" });
    await fail(4);
    await conn.update(submissions).set({ postRemovedAt: ago(1) }).where(eq(submissions.id, "sub_4"));
    as(FUNDER, "funder");
    const said = "2 contributors whose post failed can still ask for their one re-review; the last of them was decided 2h ago. Closing ends that.";
    expect(text(await campaignPage("contest"))).toContain(said);

    await conn.update(submissions).set({ status: "appealed" }).where(eq(submissions.id, "sub_2"));
    expect(text(await campaignPage("contest"))).toContain("1 contributor whose post failed can still ask for the one re-review; it was decided 1d ago. Closing ends that.");
    // A founder-sealed decision is final.
    await conn.update(campaigns).set({ founderSealedReview: true });
    expect(text(await campaignPage("contest"))).not.toContain("re-review");
  });

  it("is settled, with nothing to return, once three equal prizes out of 100 USDC are paid and it is closed", async () => {
    await seed({ closedAt: ago(1) });
    for (const n of [1, 2, 3]) {
      await submit(n, "paid");
      await release(n);
    }
    as(FUNDER, "funder");
    const page = text(await campaignPage("contest"));
    expect(page).toContain("Settled.");
    expect(page).toContain("Nothing left to return");
    expect(page).not.toContain("Awaiting the resolver");
    expect(page).not.toContain("Remainder returned");
  });
});

describe("a draft that does not fit under the funder's limits (2 open campaigns, 100 USDC)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [["10", "10"], "50", "This wallet already runs 2 of the 2 open campaigns it may have at once, so this one would be one too many. Close one campaign first, or abandon one that was never funded; Deploy stays off until this one fits."],
    [["10", "10", "10"], "50", "This wallet runs 3 open campaigns, more than the 2 it may have at once. Close 2 campaigns first, or abandon those that were never funded; Deploy stays off until this one fits."],
    [["80"], "50", "Open campaigns already hold 80 USDC of this wallet's 100 USDC open budget, which leaves 20 USDC: not enough for this campaign's 50 USDC. Close campaigns with a budget of at least 30 USDC first, or abandon those that were never funded; Deploy stays off until this one fits."],
    [["130"], "50", "Open campaigns already hold 130 USDC, over this wallet's 100 USDC open budget. Close campaigns with a budget of at least 80 USDC first, or abandon those that were never funded; Deploy stays off until this one fits."],
    [[], "150", "This campaign's 150 USDC is more than this wallet's whole 100 USDC open budget, so it can't fit even with every other campaign closed."],
  ])("with %j open, one of %s USDC reads what has to close first", async (open, budget, sentence) => {
    vi.stubGlobal("fetch", horizonAccountsOnly(() => ({ status: 200, body: horizonAccount("1000.0000000") })));
    await seed({ budget, prizes: [budget], rewardAmount: budget, fundedAt: null, escrowContractId: null, deadlineAt: ago(-7) });
    for (const [i, held] of open.entries()) await seed({ id: `cmp_o${i}`, slug: `open-${i}`, budget: held, escrowContractId: `CA_${i}`, deadlineAt: ago(-7) });
    as(FUNDER, "funder");
    expect(text(await campaignPage("contest"))).toContain(sentence);
  });
});

describe("what a contributor's block and X account mean for the funder", () => {
  const contributor = async (n: number) => (await conn.select({ pubkey: submissions.contributorPubkey }).from(submissions).where(eq(submissions.id, `sub_${n}`)))[0]!.pubkey;

  it("the board marks a blocked wallet and an X account that other wallets had connected", async () => {
    await seed();
    await submit(1, "decided");
    await submit(2, "decided");
    await conn.update(submissions).set({ xUserId: "111" }).where(eq(submissions.id, "sub_1"));
    const other = Keypair.random().publicKey();
    await conn.insert(xAccountLinks).values([
      { id: "xl_1", pubkey: await contributor(1), xUserId: "111", linkedAt: ago(5) },
      { id: "xl_2", pubkey: other, xUserId: "111", linkedAt: ago(9), unlinkedAt: ago(8) },
    ]);
    await blockOf(await contributor(2), "Farmed three campaigns.");
    as(FUNDER, "funder");
    const page = text(await campaignPage("contest"));
    expect(page).toContain("Shared X account · 1");
    expect(page).toContain("Wallet blocked");
    // A count only, never the other wallet or the operator's reason.
    expect(page).not.toContain(other);
    expect(page).not.toContain("Farmed three campaigns.");
  });

  it("a blocked contributor is not counted among those who can still ask for a re-review", async () => {
    await seed();
    for (const n of [1, 2]) {
      await submit(n, "rejected");
      await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: `sub_${n}`, reviewerPubkey: "G_REV", outcome: "FAIL", reasonCode: "R03_TASK", signals: { ...PASS, task_done: false }, note: "No link.", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:${n}`, decidedAt: ago(1) });
    }
    await blockOf(await contributor(2), "Farmed three campaigns.");
    as(FUNDER, "funder");
    expect(text(await campaignPage("contest"))).toContain("1 contributor whose post failed can still ask for the one re-review");
  });
});

describe("a funder whose own wallet is blocked", () => {
  // The close moves no money: the rest comes back only when the dispute resolver returns it.
  const MEANS =
    "While this lasts, its campaigns take no new posts, it can give no new prizes and it cannot start a campaign. It can still release the prizes it already approved and close a campaign. The dispute resolver then returns the rest of the budget to it.";

  it("reads the reason and what the block means on its campaign and on its list, and is offered no new campaign", async () => {
    await seed();
    await blockOf(FUNDER, "Two campaigns closed without a prize.");
    as(FUNDER, "funder");
    for (const page of [await campaignPage("contest"), said((await CampaignsPage()) as ReactElement)]) {
      expect(text(page)).toContain("Proofwork blocked this wallet.");
      expect(text(page)).toContain(MEANS);
      expect(text(page)).toContain("Reason: Two campaigns closed without a prize.");
      expect(page).not.toContain('href="/campaigns/new"');
    }
    await expect(NewCampaignPage()).rejects.toThrow("NEXT_REDIRECT /campaigns");
  });

  it("without the funder role, reads that instead of a request form the server would refuse", async () => {
    await blockOf(FUNDER, "Two campaigns closed without a prize.");
    as(FUNDER);
    const page = said((await CampaignsPage()) as ReactElement);
    expect(text(page)).toContain("Proofwork blocked this wallet.");
    expect(page).not.toContain("<form");
  });

  it("goes away when the block is lifted", async () => {
    await seed();
    await blockOf(FUNDER, "Two campaigns closed without a prize.");
    as(FUNDER, "funder");
    expect(text(await campaignPage("contest"))).toContain("Proofwork blocked this wallet.");
    await conn.update(accounts).set({ blockedAt: null, blockedReason: null, blockedBy: null }).where(eq(accounts.pubkey, FUNDER));
    expect(text(await campaignPage("contest"))).not.toContain("Proofwork blocked this wallet.");
  });
});

describe("the campaign list for a team that has no access yet", () => {
  it("signed out, says how a team starts: the approval, the limits and what it signs", async () => {
    const html = said((await CampaignsPage()) as ReactElement);
    expect(html).toContain("Connect your Stellar wallet");
    expect(text(html)).toContain("Proofwork approves each team by hand");
    expect(text(html)).toContain("up to 2 campaigns open at a time, with 100 USDC of budget between them");
    expect(text(html)).toContain("Your wallet signs the escrow, the budget, each prize and the close.");
  });

  it("names the limits beside the request form, before a budget is asked for", async () => {
    as(Keypair.random().publicKey());
    const page = text(said((await CampaignsPage()) as ReactElement));
    expect(page).toContain("Request funder access");
    expect(page).toContain("100 USDC of budget between them");
  });
});

describe("the sealed review pages", () => {
  const pages = [
    ["the list", () => SealedPage()],
    ["a round", () => SealedRoundPage({ params: Promise.resolve({ id: "sdr_1" }) })],
  ] as const;

  it.each(pages)("%s: signed out, asks for the wallet and names no round", async (_, page) => {
    h.sealed = true;
    const html = said((await page()) as ReactElement);
    expect(html).toContain("Connect your Stellar wallet");
    expect(html).not.toContain("sdr_1");
  });

  it.each(pages)("%s: is not there where sealed reviews are switched off", async (_, page) => {
    await expect(page()).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

describe("the operator's figures", () => {
  it("counts every closed campaign that still awaits its return, whoever its resolver is", async () => {
    await seed({ closedAt: ago(1) });
    await conn.insert(roleGrants).values({ pubkey: OPS, role: "ops" });
    as(OPS, "ops");
    const page = text(said((await AdminPage({ searchParams: Promise.resolve({}) })) as ReactElement));
    expect(page).toContain("Closed, awaiting return");
    expect(page).toMatch(/1 remainders? to return|remainders? to return 1/);
  });
});
