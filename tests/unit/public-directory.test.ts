import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, escrowOps, funderRequests, payouts, profiles, submissions, xAccounts } from "@/db/schema";
import { stageOf } from "@/components/contributor-state";
import { campaignFacts, campaignPayouts, latestDecisionEvidence, latestDecisionId, publicDirectory, publicTotals, recentPayouts } from "@/services/public-directory";
import { idempotencyKey } from "@/lib/ids";
import { approveKeyParts, deliverKeyParts } from "@/services/op-keys";
import { asOwner, makeTestDb } from "./db";

vi.mock("server-only", () => ({}));

const DAY = 86_400_000;
const FUNDER = "G_FUNDER_A";
const OTHER_FUNDER = "G_FUNDER_B";
const HASH = "a".repeat(64);

let conn: Db;
let close: () => Promise<void>;

async function addCampaign(id: string, funderPubkey: string, over: Partial<typeof campaigns.$inferInsert> = {}): Promise<void> {
  await conn.insert(campaigns).values({
    id,
    slug: `slug-${id}`,
    title: `Campaign ${id}`,
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: new Date(Date.now() + DAY),
    fundedAt: new Date(Date.now() - DAY),
    funderPubkey,
    disputeResolverPubkey: "G_DR",
    ...over,
  });
}

let n = 0;
async function addSubmission(campaignId: string, status: typeof submissions.$inferInsert.status = "pending"): Promise<string> {
  n += 1;
  const id = `sub_${n}`;
  await conn.insert(submissions).values({ id, shortId: `s${n}`, campaignId, contributorPubkey: `G_C${n}`, workUrl: `https://x.com/u/status/${n}`, status });
  return id;
}

async function addRequest(id: string, pubkey: string, team: string, status: "pending" | "approved" | "rejected", decidedDaysAgo: number | null): Promise<void> {
  await conn.insert(funderRequests).values({
    id,
    pubkey,
    team,
    note: "note",
    status,
    decidedAt: decidedDaysAgo === null ? null : new Date(Date.now() - decidedDaysAgo * DAY),
    decidedBy: decidedDaysAgo === null ? null : "G_OPS",
  });
}

/** Another transaction hash: each decision and each release is its own transaction, and the database holds one row per hash. */
const H = (n: number) => n.toString(16).padStart(64, "0");

async function addDecision(id: string, submissionId: string, txHash: string | null, outcome: "PASS" | "FAIL" = "PASS"): Promise<void> {
  await conn.insert(decisions).values({
    id,
    submissionId,
    reviewerPubkey: "G_REV",
    outcome,
    reasonCode: outcome === "PASS" ? "R00_PASS" : "R06_SPAM",
    signals: {},
    note: "n",
    canonicalJson: "{}",
    decisionHash: id,
    ledgerKey: `pw:${id}`,
    txHash,
  });
}

async function addPayout(id: string, submissionId: string, status: typeof payouts.$inferInsert.status, releaseTxHash: string | null, amount = "5"): Promise<void> {
  await conn.insert(payouts).values({ id, submissionId, amount, status, releaseTxHash, releasedAt: status === "released" ? new Date() : null });
}

beforeEach(async () => {
  n = 0;
  ({ db: conn, close } = await makeTestDb());
});

afterEach(async () => {
  await close();
});

describe("team names on the public pages", () => {
  it("come only from approved requests, and the newest approval wins", async () => {
    await addCampaign("c_a", FUNDER);
    await addCampaign("c_b", OTHER_FUNDER);
    await addRequest("r_old", FUNDER, "Old Team", "approved", 5);
    await addRequest("r_new", FUNDER, "New Team", "approved", 1);
    await addRequest("r_rejected", FUNDER, "Rejected Team", "rejected", 0);
    await addRequest("r_pending", FUNDER, "Pending Team", "pending", null);
    await addRequest("r_other_rejected", OTHER_FUNDER, "Never Approved", "rejected", 1);

    const teams = new Map((await publicDirectory(conn)).map((r) => [r.id, r.team]));
    expect(teams.get("c_a")).toBe("New Team");
    expect(teams.get("c_b")).toBeNull();
    expect((await campaignFacts("c_a", conn)).team).toBe("New Team");
    expect((await campaignFacts("c_b", conn)).team).toBeNull();
  });

  it("lists funded campaigns only, with their submission and paid counts", async () => {
    await addCampaign("c_a", FUNDER);
    await addCampaign("c_draft", FUNDER, { fundedAt: null });
    const s1 = await addSubmission("c_a", "paid");
    await addSubmission("c_a");
    await addPayout("p1", s1, "released", HASH);
    expect((await publicDirectory(conn)).map((r) => [r.id, r.submissions, r.paid])).toEqual([["c_a", 2, 1]]);
  });
});

const blockFunder = (pubkey: string) => conn.insert(accounts).values({ pubkey, blockedAt: new Date(), blockedReason: "phishing brief", blockedBy: "G_OPS" });

describe("a campaign whose funder is blocked", () => {
  it("is listed as not taking posts, after the open ones, and never as unfunded", async () => {
    await addCampaign("c_ok", OTHER_FUNDER, { createdAt: new Date(Date.now() - DAY) });
    await addCampaign("c_stopped", FUNDER);
    expect((await publicDirectory(conn)).map((r) => [r.id, r.open])).toEqual([["c_stopped", true], ["c_ok", true]]);
    await blockFunder(FUNDER);
    const rows = await publicDirectory(conn);
    expect(rows.map((r) => [r.id, r.open])).toEqual([["c_ok", true], ["c_stopped", false]]);
    expect(rows.map((r) => stageOf(r))).toEqual(["open", "paused"]);
  });
});

describe("campaignFacts", () => {
  it("counts the posts that passed on chain and the prizes given, and names the funder's wallet", async () => {
    await addCampaign("c_a", FUNDER, { prizes: ["5", "5", "5"], deadlineAt: new Date(Date.now() - DAY) });
    const paid = await addSubmission("c_a", "paid");
    const given = await addSubmission("c_a", "decided");
    const passed = await addSubmission("c_a", "decided");
    const unrecorded = await addSubmission("c_a", "decided");
    const failed = await addSubmission("c_a", "rejected");
    await addSubmission("c_a");
    await addDecision("d1", paid, H(1));
    await addDecision("d2", given, H(2));
    await addDecision("d3", passed, H(3));
    await addDecision("d4", unrecorded, null);
    await addDecision("d5", failed, H(5), "FAIL");
    await addPayout("p1", paid, "released", H(11));
    await addPayout("p2", given, "approved", null);
    expect(await campaignFacts("c_a", conn)).toEqual({ team: null, funder: FUNDER, funderPage: false, funderBlocked: false, closing: false, sealed: false, submissions: 6, inReview: 1, toPick: 0, passed: 3, given: 2, paid: 1, lost: 0, paidAmount: "5", elsewhere: "0", left: "95", fundSent: false, barred: false });
  });

  it("counts the passes the funder can still pick, on hold ones too, and none that nobody can", async () => {
    await addCampaign("c_a", FUNDER, { prizes: ["5", "5", "5"], deadlineAt: new Date(Date.now() - DAY) });
    const given = await addSubmission("c_a", "decided");
    await addPayout("p1", given, "approved", null);
    await addSubmission("c_a", "decided");
    await addSubmission("c_a", "decided");
    const inReview = await addSubmission("c_a");
    expect(await campaignFacts("c_a", conn)).toMatchObject({ inReview: 1, toPick: 0 });
    await conn.update(submissions).set({ status: "rejected" }).where(eq(submissions.id, inReview));
    expect(await campaignFacts("c_a", conn)).toMatchObject({ inReview: 0, toPick: 2 });
    await blockFunder(FUNDER);
    expect(await campaignFacts("c_a", conn)).toMatchObject({ funderBlocked: true, toPick: 2 });
  });

  it("says whether the funder has a public page, which a block takes away", async () => {
    await addCampaign("c_a", FUNDER);
    await conn.insert(profiles).values({ pubkey: FUNDER, displayName: "Team A" });
    expect(await campaignFacts("c_a", conn)).toMatchObject({ funderPage: true, funderBlocked: false });
    await blockFunder(FUNDER);
    expect(await campaignFacts("c_a", conn)).toMatchObject({ funderPage: false, funderBlocked: true });
  });
});

describe("publicTotals", () => {
  it("counts only decisions with a tx hash and only released payouts", async () => {
    await addCampaign("c_a", FUNDER);
    await addCampaign("c_draft", FUNDER, { fundedAt: null });
    const s1 = await addSubmission("c_a", "paid");
    const s2 = await addSubmission("c_a", "decided");
    const s3 = await addSubmission("c_a", "decided");
    await addDecision("d1", s1, HASH);
    await addDecision("d2", s2, null);
    await addDecision("d3", s3, H(3));
    await addPayout("p1", s1, "released", HASH, "7.5");
    await addPayout("p2", s2, "approved", null, "100");
    await addPayout("p3", s3, "failed", null, "100");

    expect(await publicTotals(conn)).toEqual({ paidAmount: "7.5000000", payouts: 1, decisions: 2, campaigns: 1, registered: 0, xVerified: 0, paidContributors: 1, ownCampaigns: null });
  });

  it("counts accounts, X links and paid contributors, and no wallet address leaves", async () => {
    expect(await publicTotals(conn)).toMatchObject({ registered: 0, xVerified: 0, paidContributors: 0 });
    const at = new Date();
    await conn.insert(accounts).values(["G_A1", "G_A2", "G_A3"].map((pubkey) => ({ pubkey, firstSeenAt: at, lastSeenAt: at })));
    await conn.insert(xAccounts).values([{ pubkey: "G_A1", xUserId: "1" }, { pubkey: "G_A2", xUserId: "2" }]);
    await addCampaign("c_a", FUNDER);
    await addCampaign("c_b", FUNDER);
    await addCampaign("c_test", FUNDER, { unlistedAt: at });
    // One contributor paid twice, once per campaign: counted once.
    await conn.insert(submissions).values([
      { id: "s_a", shortId: "sa", campaignId: "c_a", contributorPubkey: "G_PAID", workUrl: "https://x.com/u/status/101", status: "paid" },
      { id: "s_b", shortId: "sb", campaignId: "c_b", contributorPubkey: "G_PAID", workUrl: "https://x.com/u/status/102", status: "paid" },
      { id: "s_test", shortId: "st", campaignId: "c_test", contributorPubkey: "G_TEST_ONLY", workUrl: "https://x.com/u/status/103", status: "paid" },
      { id: "s_nohash", shortId: "sn", campaignId: "c_a", contributorPubkey: "G_NO_HASH", workUrl: "https://x.com/u/status/104", status: "paid" },
      { id: "s_approved", shortId: "sp", campaignId: "c_a", contributorPubkey: "G_APPROVED", workUrl: "https://x.com/u/status/105", status: "decided" },
    ]);
    await addPayout("p_a", "s_a", "released", HASH);
    await addPayout("p_b", "s_b", "released", H(2));
    await addPayout("p_test", "s_test", "released", H(3));
    await addPayout("p_nohash", "s_nohash", "released", null);
    await addPayout("p_approved", "s_approved", "approved", null);

    const totals = await publicTotals(conn);
    expect(totals).toMatchObject({ registered: 3, xVerified: 2, paidContributors: 1 });
    expect(JSON.stringify(totals)).not.toMatch(/G_/);
  });
});

describe("campaigns Proofwork funded itself", () => {
  it("are counted apart from those of other teams, unlisted and unfunded ones left out", async () => {
    await addCampaign("c_own", FUNDER);
    await addCampaign("c_team", OTHER_FUNDER);
    await addCampaign("c_draft", FUNDER, { fundedAt: null });
    await addCampaign("c_test", FUNDER, { unlistedAt: new Date() });
    expect(await publicTotals(conn, [FUNDER])).toMatchObject({ campaigns: 2, ownCampaigns: 1 });
  });

  it("leave nothing for other teams when every campaign is Proofwork's", async () => {
    await addCampaign("c_1", FUNDER);
    await addCampaign("c_2", FUNDER);
    const t = await publicTotals(conn, [FUNDER]);
    expect(t.campaigns - (t.ownCampaigns ?? 0)).toBe(0);
  });

  it("are not counted at all where no wallet of ours is listed: no guess", async () => {
    await addCampaign("c_1", FUNDER);
    expect((await publicTotals(conn, [])).ownCampaigns).toBeNull();
  });
});

describe("an unlisted campaign", () => {
  it("leaves the directory, the payouts, the totals and the latest decision, and nothing else", async () => {
    await addCampaign("c_live", FUNDER);
    await addCampaign("c_test", FUNDER, { unlistedAt: new Date() });
    const live = await addSubmission("c_live", "paid");
    const test = await addSubmission("c_test", "paid");
    await addDecision("d_live", live, HASH);
    await addDecision("d_test", test, H(2));
    await addPayout("p_live", live, "released", HASH, "10");
    await addPayout("p_test", test, "released", H(2), "0.6");
    await asOwner(conn, async () => void (await conn.update(decisions).set({ decidedAt: new Date(1_000) }).where(eq(decisions.id, "d_live"))));
    await asOwner(conn, async () => void (await conn.update(decisions).set({ decidedAt: new Date(2_000) }).where(eq(decisions.id, "d_test"))));

    expect((await publicDirectory(conn)).map((r) => r.id)).toEqual(["c_live"]);
    expect((await recentPayouts(10, conn)).map((p) => p.campaignSlug)).toEqual(["slug-c_live"]);
    expect(await publicTotals(conn)).toEqual({ paidAmount: "10.0000000", payouts: 1, decisions: 1, campaigns: 1, registered: 0, xVerified: 0, paidContributors: 1, ownCampaigns: null });
    expect(await latestDecisionId(conn)).toBe("d_live");
  });
});

describe("latestDecisionId", () => {
  it("is null before any decision is on chain, then the newest one with a tx hash", async () => {
    expect(await latestDecisionId(conn)).toBeNull();
    await addCampaign("c_a", FUNDER);
    const s1 = await addSubmission("c_a", "decided");
    const s2 = await addSubmission("c_a", "decided");
    const s3 = await addSubmission("c_a", "decided");
    await addDecision("d_old", s1, HASH);
    await addDecision("d_new", s2, H(2));
    await addDecision("d_unsent", s3, null);
    const at = (id: string, ms: number) => asOwner(conn, async () => void (await conn.update(decisions).set({ decidedAt: new Date(ms) }).where(eq(decisions.id, id))));
    await at("d_old", 1_000);
    await at("d_new", 2_000);
    await at("d_unsent", 3_000);
    expect(await latestDecisionId(conn)).toBe("d_new");
  });
});

describe("latestDecisionEvidence", () => {
  it("is null before any decision is on chain", async () => {
    expect(await latestDecisionEvidence(conn)).toBeNull();
    await addCampaign("c_a", FUNDER);
    await addDecision("d_unsent", await addSubmission("c_a", "decided"), null);
    expect(await latestDecisionEvidence(conn)).toBeNull();
  });

  it("returns the newest on-chain record with the decided submission's own transactions, newest first", async () => {
    await addCampaign("c_a", FUNDER);
    const s1 = await addSubmission("c_a", "paid");
    const s2 = await addSubmission("c_a", "paid");
    await addDecision("d_a", s1, "d".repeat(64));
    await addDecision("d_other", s2, "e".repeat(64));
    await asOwner(conn, async () => void (await conn.update(decisions).set({ canonicalJson: '{"v":1}', decidedAt: new Date(1_000) }).where(eq(decisions.id, "d_a"))));
    await asOwner(conn, async () => void (await conn.update(decisions).set({ decidedAt: new Date(500) }).where(eq(decisions.id, "d_other"))));
    const op = (id: string, key: string, kind: typeof escrowOps.$inferInsert.kind, status: typeof escrowOps.$inferInsert.status, txHash: string | null, ms: number) =>
      conn.insert(escrowOps).values({ id, campaignId: "c_a", kind, idempotencyKey: key, payload: {}, status, txHash, updatedAt: new Date(ms) });
    const deliver = idempotencyKey(deliverKeyParts("c_a", s1));
    const approve = idempotencyKey(approveKeyParts("c_a", s1));
    await op("o_deliver", deliver, "mark_delivered", "confirmed", "1".repeat(64), 2_000);
    await op("o_approve", approve, "approve", "confirmed", "2".repeat(64), 3_000);
    // Campaign-wide, another submission's, or not confirmed: left out.
    await op("o_deploy", "k_deploy", "deploy", "confirmed", "9".repeat(64), 100);
    await op("o_other", idempotencyKey(approveKeyParts("c_a", s2)), "approve", "confirmed", "8".repeat(64), 5_000);
    await op("o_failed", idempotencyKey(["deliver", "c_a", s2]), "mark_delivered", "failed", "7".repeat(64), 6_000);
    await conn.insert(payouts).values({ id: "p1", submissionId: s1, amount: "5", status: "released", releaseTxHash: "3".repeat(64), releasedAt: new Date(4_000) });

    const ev = await latestDecisionEvidence(conn);
    expect(ev).toEqual({
      id: "d_a",
      canonicalJson: '{"v":1}',
      decisionHash: "d_a",
      txHash: "d".repeat(64),
      txs: [
        { label: "Release", hash: "3".repeat(64) },
        { label: "Approve", hash: "2".repeat(64) },
        { label: "Mark delivered", hash: "1".repeat(64) },
        { label: "Decision pw:d_a", hash: "d".repeat(64) },
      ],
    });
  });

  it.each(["failed", "submitted"] as const)("leaves out a step of the submission itself that is only %s", async (status) => {
    await addCampaign("c_a", FUNDER);
    const s = await addSubmission("c_a", "decided");
    await addDecision("d_a", s, "d".repeat(64));
    const op = (id: string, kind: "mark_delivered" | "approve", key: string, state: "confirmed" | "failed" | "submitted", txHash: string) =>
      conn.insert(escrowOps).values({ id, campaignId: "c_a", kind, idempotencyKey: key, payload: {}, status: state, txHash });
    await op("o_deliver", "mark_delivered", idempotencyKey(deliverKeyParts("c_a", s)), "confirmed", "1".repeat(64));
    await op("o_approve", "approve", idempotencyKey(approveKeyParts("c_a", s)), status, "2".repeat(64));
    expect((await latestDecisionEvidence(conn))?.txs.map((t) => t.label).sort()).toEqual(["Decision pw:d_a", "Mark delivered"]);
  });

  it("picks the same decision every time when two share a time", async () => {
    await addCampaign("c_a", FUNDER);
    await addDecision("d_1", await addSubmission("c_a", "decided"), "a".repeat(64));
    await addDecision("d_2", await addSubmission("c_a", "decided"), "b".repeat(64));
    await asOwner(conn, async () => void (await conn.update(decisions).set({ decidedAt: new Date(1_000) })));
    expect((await latestDecisionEvidence(conn))?.id).toBe("d_2");
  });

  it("leaves out decisions of unlisted campaigns", async () => {
    await addCampaign("c_hidden", FUNDER, { unlistedAt: new Date() });
    await addDecision("d_hidden", await addSubmission("c_hidden", "decided"), HASH);
    expect(await latestDecisionEvidence(conn)).toBeNull();
  });
});

describe("recentPayouts", () => {
  it("lists every contributor's released payouts that carry a hash, newest first, up to the limit", async () => {
    await addCampaign("c_a", FUNDER);
    const older = await addSubmission("c_a", "paid");
    const newer = await addSubmission("c_a", "paid");
    const noHash = await addSubmission("c_a", "paid");
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    await conn.insert(payouts).values([
      { id: "p_older", submissionId: older, amount: "5", status: "released", releaseTxHash: "b".repeat(64), releasedAt: at(30) },
      { id: "p_newer", submissionId: newer, amount: "7", status: "released", releaseTxHash: "c".repeat(64), releasedAt: at(10) },
      { id: "p_nohash", submissionId: noHash, amount: "9", status: "released", releaseTxHash: null, releasedAt: at(1) },
    ]);

    const rows = await recentPayouts(6, conn);
    expect(rows.map((r) => r.releaseTxHash)).toEqual(["c".repeat(64), "b".repeat(64)]);
    expect(rows[0]).toMatchObject({ amount: "7.0000000", campaignSlug: "slug-c_a", campaignTitle: "Campaign c_a" });
    expect((await recentPayouts(1, conn)).map((r) => r.releaseTxHash)).toEqual(["c".repeat(64)]);
  });
});

describe("campaignPayouts", () => {
  it("lists only released payouts that carry a release hash, each with its passing decision", async () => {
    await addCampaign("c_a", FUNDER);
    await addCampaign("c_b", OTHER_FUNDER);
    const paid = await addSubmission("c_a", "paid");
    const noHash = await addSubmission("c_a", "paid");
    const approved = await addSubmission("c_a", "decided");
    const elsewhere = await addSubmission("c_b", "paid");
    await addDecision("d_paid", paid, HASH);
    await addPayout("p_paid", paid, "released", HASH);
    await addPayout("p_nohash", noHash, "released", null);
    await addPayout("p_approved", approved, "approved", null);
    await addPayout("p_elsewhere", elsewhere, "released", H(2));

    const rows = await campaignPayouts("c_a", conn);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ shortId: "s1", releaseTxHash: HASH, decisionId: "d_paid", postRemovedAt: null });

    const removed = new Date();
    await conn.update(submissions).set({ postRemovedAt: removed }).where(eq(submissions.id, paid));
    expect((await campaignPayouts("c_a", conn))[0]?.postRemovedAt).toEqual(removed);
  });
});
