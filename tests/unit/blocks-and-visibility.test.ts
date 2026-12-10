import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, escrowOps, payouts, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { confirmDeploy, confirmFund, createCampaign, createCampaignSchema, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveForPayout, approveWinners, confirmClose, prepareClose } from "@/services/payout";
import { confirmRemainderReturn, prepareRemainderReturn } from "@/services/remainder-op";
import type { PostAuthorReader } from "@/services/submission";
import { FakeX } from "@/x/fake";
import { SubmissionsBoard, type BoardRow } from "@/components/workspace/submissions-board";
import { NO_SUBMISSIONS } from "@/domain/campaign-status";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * Story 4 of the production hardening: a blocked wallet takes no money-path
 * action (campaign create, deploy, fund, payout approval, remainder return),
 * a blocked contributor's new pick is refused, and a post whose author is
 * protected or suspended cannot be approved while that lasts.
 */

const CAMPAIGN = "cmp_1";
const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const funder = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const BLOCKED = { code: "FORBIDDEN", message: "this wallet is blocked", details: { reason: "blocked" } };

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));

/** X finds every post: only the tests about a hidden post use `x`. */
const livePost: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  await conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "camp-1",
    title: "Campaign",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "10",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: FUNDER,
    disputeResolverPubkey: RESOLVER,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

const block = (pubkey: string) =>
  conn
    .insert(accounts)
    .values({ pubkey, blockedAt: new Date(), blockedReason: "spam ring", blockedBy: "G_OPS" })
    .onConflictDoUpdate({ target: accounts.pubkey, set: { blockedAt: new Date(), blockedReason: "spam ring", blockedBy: "G_OPS" } });
const unblock = (pubkey: string) => conn.update(accounts).set({ blockedAt: null, blockedReason: null, blockedBy: null }).where(eq(accounts.pubkey, pubkey));
const campaign = async () => (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0];

async function deployed(): Promise<string> {
  const d = await prepareDeploy(CAMPAIGN, funder, escrow, openGate(), conn);
  return (await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, funder, escrow, LIMITS, conn)).contractId;
}

async function funded(): Promise<string> {
  const contractId = await deployed();
  const f = await prepareFund(CAMPAIGN, funder, escrow, openGate().account, conn);
  await confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, funder, escrow, conn);
  return contractId;
}

/** A rubric-passed submission `sN` from `contributor`. */
async function pass(n: number, contributor = Keypair.random().publicKey()): Promise<string> {
  const id = `sub_${n}`;
  await conn
    .insert(submissions)
    .values({ id, shortId: `s${n}`, campaignId: CAMPAIGN, contributorPubkey: contributor, workUrl: `https://x.com/a/status/${n}`, postId: `${n}`, status: "decided" });
  await conn.insert(decisions).values({
    id: `dec_${n}`,
    submissionId: id,
    reviewerPubkey: "G_REV",
    outcome: "PASS",
    reasonCode: "R00_PASS",
    signals: {},
    note: "",
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: `pw:s${n}`,
  });
  return id;
}

describe("a blocked funder", () => {
  it("cannot create a campaign", async () => {
    await block(FUNDER);
    const input = createCampaignSchema.parse({
      title: "Another",
      brief: "A brief long enough to pass validation.",
      prizes: ["10"],
      budget: "10",
      deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
      disputeResolverPubkey: RESOLVER,
    });
    await expect(createCampaign(input, funder, LIMITS, conn)).rejects.toMatchObject(BLOCKED);
    expect(await conn.select().from(campaigns)).toHaveLength(1);
  });

  it("cannot prepare a deploy: nothing built, no op written", async () => {
    await block(FUNDER);
    const build = vi.spyOn(escrow, "buildDeploy");
    await expect(prepareDeploy(CAMPAIGN, funder, escrow, openGate(), conn)).rejects.toMatchObject(BLOCKED);
    expect(build).not.toHaveBeenCalled();
    expect(await conn.select().from(escrowOps)).toEqual([]);
  });

  it("cannot confirm a deploy prepared before the block: nothing is sent", async () => {
    const d = await prepareDeploy(CAMPAIGN, funder, escrow, openGate(), conn);
    await block(FUNDER);
    const submit = vi.spyOn(escrow, "submit");
    await expect(confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, funder, escrow, LIMITS, conn)).rejects.toMatchObject(BLOCKED);
    expect(submit).not.toHaveBeenCalled();
    expect((await campaign())?.escrowContractId).toBeNull();
    await unblock(FUNDER);
    await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, funder, escrow, LIMITS, conn);
    expect((await campaign())?.escrowContractId).not.toBeNull();
  });

  it("cannot prepare a fund", async () => {
    await deployed();
    await block(FUNDER);
    const build = vi.spyOn(escrow, "buildFund");
    await expect(prepareFund(CAMPAIGN, funder, escrow, openGate().account, conn)).rejects.toMatchObject(BLOCKED);
    expect(build).not.toHaveBeenCalled();
    expect((await conn.select().from(escrowOps)).filter((o) => o.kind === "fund")).toEqual([]);
  });

  it("cannot approve payouts: nothing appended, no payout row", async () => {
    await funded();
    const id = await pass(1);
    await block(FUNDER);
    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(approveForPayout(CAMPAIGN, [id], { pubkey: FUNDER }, escrow, conn, livePost)).rejects.toMatchObject(BLOCKED);
    expect(append).not.toHaveBeenCalled();
    expect(await conn.select().from(payouts)).toEqual([]);
  });
});

describe("a blocked contributor's pick", () => {
  it("refuses the approval naming the submission, before any chain write; the others go through once it is left out", async () => {
    const contractId = await funded();
    const ok = await pass(1);
    const BAD = Keypair.random().publicKey();
    const bad = await pass(2, BAD);
    await block(BAD);
    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(approveForPayout(CAMPAIGN, [ok, bad], { pubkey: FUNDER }, escrow, conn, livePost)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "s2: this contributor's wallet is blocked",
    });
    expect(append).not.toHaveBeenCalled();
    expect(await conn.select().from(payouts)).toEqual([]);

    await approveForPayout(CAMPAIGN, [ok], { pubkey: FUNDER }, escrow, conn, livePost);
    expect((await escrow.getEscrow(contractId)).milestones).toHaveLength(2);
  });

  it("is refused among winners too", async () => {
    await funded();
    await conn.update(campaigns).set({ prizes: ["10", "5"], deadlineAt: new Date(Date.now() - 1000) }).where(eq(campaigns.id, CAMPAIGN));
    const BAD = Keypair.random().publicKey();
    const bad = await pass(1, BAD);
    await block(BAD);
    await expect(approveWinners(CAMPAIGN, [{ submissionId: bad, place: 1 }], { pubkey: FUNDER }, escrow, conn, livePost)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "s1: this contributor's wallet is blocked",
    });
    expect(await conn.select().from(payouts)).toEqual([]);
  });

  it("already approved before the block: a resumed approval leaves its milestone and payout as they are", async () => {
    const contractId = await funded();
    const C = Keypair.random().publicKey();
    const id = await pass(1, C);
    await approveForPayout(CAMPAIGN, [id], { pubkey: FUNDER }, escrow, conn, livePost);
    const before = (await conn.select().from(payouts))[0];
    await block(C);
    const res = await approveForPayout(CAMPAIGN, [id], { pubkey: FUNDER }, escrow, conn, livePost);
    expect(res.appended).toBe(0);
    expect((await conn.select().from(payouts))[0]).toEqual(before);
    expect((await escrow.getEscrow(contractId)).milestones).toHaveLength(2);
  });
});

describe("a blocked dispute resolver", () => {
  it("cannot prepare or confirm a remainder return", async () => {
    await funded();
    const c = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    await confirmClose({ campaignId: CAMPAIGN, opId: c.opId, signedXdr: c.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    const landed = async (txHash: string) => escrow.landed.has(txHash);
    const op = await prepareRemainderReturn(CAMPAIGN, { pubkey: RESOLVER }, escrow, conn, landed);
    await block(RESOLVER);
    const withdraw = vi.spyOn(escrow, "buildWithdrawRemaining");
    await expect(prepareRemainderReturn(CAMPAIGN, { pubkey: RESOLVER }, escrow, conn, landed)).rejects.toMatchObject(BLOCKED);
    await expect(confirmRemainderReturn({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: RESOLVER }, escrow, conn, landed)).rejects.toMatchObject(BLOCKED);
    expect(withdraw).not.toHaveBeenCalled();
    expect((await campaign())?.remainderTxHash).toBeNull();
  });
});

describe("approving a post whose author is protected or suspended", () => {
  it("is refused with the not-visible message before any chain write, the post is never removed, and it goes through once visible", async () => {
    await funded();
    const id = await pass(1);
    const x = new FakeX();
    x.addPost("1", "111");
    x.hidePost("1");
    const reader: PostAuthorReader = (postId) => x.postAuthor(postId);
    const append = vi.spyOn(escrow, "appendMilestones");
    for (let i = 0; i < 2; i++) {
      await expect(approveForPayout(CAMPAIGN, [id], { pubkey: FUNDER }, escrow, conn, reader)).rejects.toMatchObject({
        code: "CONFLICT",
        message: "s1: Post not visible on X (protected or suspended account)",
      });
    }
    expect(append).not.toHaveBeenCalled();
    const s = (await conn.select().from(submissions).where(eq(submissions.id, id)))[0];
    expect(s?.postHiddenAt).toBeInstanceOf(Date);
    expect(s).toMatchObject({ status: "decided", postRemovedAt: null, withdrawnAt: null });

    x.showPost("1");
    expect((await approveForPayout(CAMPAIGN, [id], { pubkey: FUNDER }, escrow, conn, reader)).appended).toBe(1);
    expect((await conn.select().from(submissions).where(eq(submissions.id, id)))[0]?.postHiddenAt).toBeNull();
  });
});

describe("the funder board", () => {
  const row = (over: Partial<BoardRow>): BoardRow => ({
    submissionId: "sub_1",
    shortId: "s1",
    workUrl: "https://x.com/a/status/1",
    contributor: FUNDER,
    submitted: "10 Dec",
    status: "decided",
    outcome: "PASS",
    reasonCode: "R00_PASS",
    note: null,
    decisionId: "dec_1",
    payoutStatus: null,
    releaseTxHash: null,
    milestoneIndex: null,
    place: null,
    postRemoved: false,
    postMissing: false,
    postHidden: false,
    postLatestId: null,
    ...over,
  });
  const board = (r: BoardRow) =>
    renderToStaticMarkup(
      createElement(SubmissionsBoard, { campaignId: CAMPAIGN, funderPubkey: FUNDER, rows: [r], counts: NO_SUBMISSIONS, closed: false, escrow: { budget: "100", reward: "10" } }),
    );

  it("names a hidden post as not visible, keeps its link, and says nothing of a deletion", () => {
    const html = board(row({ postHidden: true }));
    expect(html).toContain("Post not visible on X (protected or suspended account)");
    expect(html).toContain('href="https://x.com/a/status/1"');
    expect(html).not.toContain("Post removed from X");
    expect(html).not.toContain("Post not found on X");
  });

  it("shows no such pill for a visible post", () => {
    expect(board(row({}))).not.toContain("Post not visible on X");
  });
});
