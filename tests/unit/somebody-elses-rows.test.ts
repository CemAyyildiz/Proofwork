import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import * as schema from "@/db/schema";
import type { EscrowPort } from "@/escrow/port";
import { idempotencyKey } from "@/lib/ids";
import { makeTestDb } from "./db";

vi.mock("server-only", () => ({}));

/**
 * A wallet reads and changes its own rows. Most tests store one wallet and one
 * campaign, and there a query that lost its `where` still answers the same.
 * Here three people each have a world of their own: campaigns, posts,
 * decisions, payouts, roles, a profile. What the one in the middle reads must
 * be the same with and without the other two, and what she does must leave
 * every row of the others as it was.
 */
beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
});

const access = await import("@/services/access");
const auth = await import("@/services/auth");
const campaign = await import("@/services/campaign");
const { decisionPage } = await import("@/services/decision-page");
const ops = await import("@/services/escrow-ops");
const { loadCampaignEvidence } = await import("@/services/evidence");
const { metricsOverview } = await import("@/services/metrics");
const moderation = await import("@/services/moderation");
const mine = await import("@/services/my-submissions");
const { approveKeyParts, deliverKeyParts } = await import("@/services/op-keys");
const { ownData } = await import("@/services/own-data");
const payout = await import("@/services/payout");
const { applyPostAnswer } = await import("@/services/post-check");
const profile = await import("@/services/profile");
const directory = await import("@/services/public-directory");
const review = await import("@/services/review");
const sealed = await import("@/services/sealed-review");
const submission = await import("@/services/submission");
const { lapsedSealedSubmissions } = await import("@/services/submission-counts");
const xAccount = await import("@/services/x-account");
const { xConnected } = await import("@/services/x-connected");
const { FakeDecisionLedger } = await import("@/ledger/decision-ledger");

const HOST = "proofwork.test";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const keypairOf = (name: string) => Keypair.fromRawEd25519Seed(createHash("sha256").update(name).digest());
const keyOf = (name: string) => keypairOf(name).publicKey();
const OPERATOR = { pubkey: keyOf("the operator") };
/** The one wallet that signs releases of sealed campaigns. */
const FOUNDER = { adminPubkey: keyOf("the founder") };
const NOW = new Date("2026-12-24T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
/** A transaction or sign-in request with this end can still arrive. */
const SOON = new Date(Date.now() + 600_000);

type Name = "ann" | "bea" | "cem";
interface Kept {
  /** An account and a draft only: whatever else a read shows then comes from somebody else. */
  bare?: boolean;
  blocked?: boolean;
  /** Has a post that failed and can still get its re-review. */
  retry?: boolean;
  /** Runs the platform and reviews every campaign. */
  staff?: boolean;
}

/** Everything one person can have, in campaigns nobody else has a part in. `day` tells the three apart in time. */
async function settle(conn: Db, who: Name, day: number, { bare = false, blocked = false, retry = true, staff = false }: Kept = {}): Promise<void> {
  const me = keyOf(who);
  const [host, writer, second, judge, resolver] = ["host", "writer", "second", "judge", "resolver"].map((r) => keyOf(`${who}'s ${r}`)) as [string, string, string, string, string];
  const at = (days: number) => daysAgo(days * 3 + day);
  const contract = (of: string) => `C_${who}_${of}`;
  let added = 0;

  await conn.insert(schema.accounts).values({
    pubkey: me,
    firstSeenAt: at(15),
    lastSeenAt: at(1),
    ...(blocked ? { blockedAt: at(1), blockedReason: `Something ${who} did.`, blockedBy: OPERATOR.pubkey } : {}),
  });
  const add = (id: string, funderPubkey: string, more: Partial<typeof schema.campaigns.$inferInsert> = {}) =>
    conn.insert(schema.campaigns).values({
      id: `cmp_${who}_${id}`,
      slug: `${id}-of-${who}`,
      title: `The ${id} of ${who}`,
      brief: `What ${who} asks for.`,
      rewardAmount: "30",
      prizes: ["30", "20"],
      budget: String(50 + day),
      deadlineAt: at(4),
      // Lists are sorted by it, so no two are the same.
      createdAt: new Date(at(12).getTime() + 60_000 * added++),
      funderPubkey,
      disputeResolverPubkey: resolver,
      ...more,
    });
  const running = (of: string) => ({ escrowContractId: contract(of), fundedAt: at(11) });
  await add("draft", me);
  if (bare) return;

  const post = async (id: string, of: string, contributorPubkey: string, status: (typeof schema.submissionStatus.enumValues)[number], xUserId: string, more: Partial<typeof schema.submissions.$inferInsert> = {}) => {
    const postId = `2000${BigInt(`0x${hash(`${who} ${id}`).slice(0, 12)}`)}`;
    await conn.insert(schema.submissions).values({
      id: `sub_${who}_${id}`,
      shortId: `S-${who}-${id}`,
      campaignId: `cmp_${who}_${of}`,
      contributorPubkey,
      workUrl: `https://x.com/${who}/status/${postId}`,
      postId,
      status,
      submittedAt: at(7),
      xUserId,
      fundingSource: keyOf(`who created ${who}'s wallets`),
      ...more,
    });
  };
  const decide = async (id: string, of: string, reviewerPubkey: string, outcome: "PASS" | "FAIL", appealOf: string | null = null) => {
    await conn.insert(schema.decisions).values({
      id: `dec_${who}_${id}`,
      submissionId: `sub_${who}_${of}`,
      reviewerPubkey,
      outcome,
      reasonCode: outcome === "PASS" ? "R00_PASS" : "R06_SPAM",
      signals: { not_spam: outcome === "PASS" },
      note: `Why, says ${who}.`,
      appealOf,
      canonicalJson: `{"by":"${who}"}`,
      decisionHash: hash(`${who} ${id}`),
      ledgerKey: `pw:${who}:${id}`,
      txHash: hash(`decision ${who} ${id}`),
      decidedAt: at(appealOf ? 5 : 6),
    });
    await conn.insert(schema.reviewTimes).values({ decisionId: `dec_${who}_${id}`, secondsTotal: 60 + day, secondsPerSignal: { not_spam: day }, sharedFundingCount: day });
  };
  const pay = (id: string, amount: string, place: number) =>
    conn.insert(schema.payouts).values({
      id: `pay_${who}_${id}`, submissionId: `sub_${who}_${id}`, amount, place, milestoneIndex: place, status: "released", releaseTxHash: hash(`release ${who} ${id}`), releasedAt: at(3), createdAt: at(4),
    });
  const step = (of: string, kind: (typeof schema.escrowOpKind.enumValues)[number], status: "submitted" | "confirmed", payload: Record<string, unknown> = {}, key = `${who} ${of} ${kind}`) =>
    conn.insert(schema.escrowOps).values({
      id: `op_${who}_${of}_${kind}`,
      campaignId: `cmp_${who}_${of}`,
      kind,
      idempotencyKey: key,
      payload: { contractId: contract(of), maxTime: Math.floor(SOON.getTime() / 1000), ...payload },
      status,
      txHash: hash(`${kind} ${who} ${of}`),
      at: at(10),
      updatedAt: at(9),
    });

  await conn.insert(schema.profiles).values({ pubkey: me, displayName: `${who} the maker`, bio: `Makes what ${who} makes.`, telegram: `${who}_tg`, country: ["TR", "DE", "FR"][day] ?? null, city: `Town of ${who}`, promptedAt: at(14), updatedAt: at(13) });
  await conn.insert(schema.xAccounts).values({ pubkey: me, xUserId: `90${day}`, connectedAt: at(10) });
  await conn.insert(schema.xAccountLinks).values([
    { id: `xal_${who}_0`, pubkey: me, xUserId: `90${day}`, linkedAt: at(14), unlinkedAt: at(13) },
    { id: `xal_${who}_1`, pubkey: me, xUserId: `80${day}`, linkedAt: at(12), unlinkedAt: at(11) },
    { id: `xal_${who}_2`, pubkey: me, xUserId: `90${day}`, linkedAt: at(10) },
    { id: `xal_${who}_3`, pubkey: writer, xUserId: `70${day}`, linkedAt: at(12), unlinkedAt: at(11) },
    { id: `xal_${who}_4`, pubkey: second, xUserId: `70${day}`, linkedAt: at(10) },
  ]);
  await conn.insert(schema.sessionRevocations).values({ pubkey: me, revokedBefore: at(9) });
  await conn.insert(schema.authNonces).values([
    { nonce: `${who}-in-another-tab`, pubkey: me, expiresAt: SOON },
    { nonce: `${who}-used`, pubkey: me, expiresAt: SOON, usedAt: at(1) },
  ]);
  await conn.insert(schema.funderRequests).values([
    { id: `frq_${who}_1`, pubkey: me, team: `First team of ${who}`, note: "One.", status: "rejected", createdAt: at(14), decidedAt: at(13), decidedBy: OPERATOR.pubkey },
    { id: `frq_${who}_2`, pubkey: me, team: `Team ${who}`, note: "Two.", status: "approved", createdAt: at(12), decidedAt: at(11), decidedBy: OPERATOR.pubkey },
    { id: `frq_${who}_3`, pubkey: writer, team: `Writers of ${who}`, note: "Three.", status: "pending", createdAt: at(12) },
  ]);
  await conn.insert(schema.accessLog).values([
    { id: `acl_${who}_1`, pubkey: me, role: "funder", action: "grant", via: "admin", actorPubkey: OPERATOR.pubkey, requestId: `frq_${who}_2`, at: at(11) },
    { id: `acl_${who}_2`, pubkey: me, role: "reviewer", action: "grant", via: "script", at: at(10) },
  ]);

  // What she funds.
  await add("own", me, running("own"));
  await add("hidden", me, { ...running("hidden"), closedAt: at(1), unlistedAt: at(1) });
  await add("sending", me);
  await add("empty", me, { escrowContractId: contract("empty") });
  await add("closing", me, running("closing"));
  await add("sealed", me, { ...running("sealed"), founderSealedReview: true, releaseSignerPubkey: FOUNDER.adminPubkey });
  // What others around her fund: she posts in one, settles the other.
  await add("hosted", host, { ...running("hosted"), closedAt: at(2), remainderTxHash: hash(`rest ${who}`) });
  await add("settled", host, { ...running("settled"), closedAt: at(2), disputeResolverPubkey: me });
  await conn.insert(schema.roleGrants).values([
    { pubkey: me, role: "funder", grantedAt: at(11) },
    { pubkey: me, role: "reviewer", campaignId: `cmp_${who}_settled`, grantedAt: at(10) },
    ...(staff ? [{ pubkey: me, role: "ops" as const, grantedAt: at(10) }, { pubkey: me, role: "reviewer" as const, grantedAt: at(10) }] : []),
  ]);

  await post("won", "own", writer, "paid", `70${day}`, { postRemovedAt: at(1) });
  await decide("won", "won", judge, "PASS");
  await pay("won", "30", 1);
  await post("lost", "own", second, "rejected", `71${day}`);
  await decide("lost", "lost", judge, "FAIL");
  await decide("lost-again", "lost", judge, "FAIL", `dec_${who}_lost`);
  await post("again", "closing", writer, "appealed", `72${day}`);
  await decide("again", "again", judge, "FAIL");
  await conn.insert(schema.decisionIntents).values({
    submissionId: `sub_${who}_again`, reviewerPubkey: judge, canonicalJson: "{}", createdAt: at(1), txHash: hash(`intent ${who}`),
    input: { note: "On its way.", appealOf: `dec_${who}_again`, secondsTotal: 1, secondsPerSignal: {}, sharedFundingCount: null },
  });
  await post("mine", "hosted", me, "paid", `90${day}`);
  await decide("mine", "mine", judge, "PASS");
  await pay("mine", "20", 2);
  await post("rival", "hosted", second, "rejected", `76${day}`, { submittedAt: at(6) });
  await decide("rival", "rival", judge, "FAIL");
  await post("judged", "settled", writer, "decided", `73${day}`);
  await decide("judged", "judged", me, "PASS");
  await post("sealed", "sealed", writer, "decided", `74${day}`);
  await decide("sealed", "sealed", FOUNDER.adminPubkey, "PASS");
  await post("unsealed", "sealed", second, "pending", `75${day}`);
  await conn.insert(schema.sealedReviews).values({
    id: `sr_${who}`, submissionId: `sub_${who}_sealed`, campaignId: `cmp_${who}_sealed`, status: "finalized", itemRef: hash(`item ${who}`), schemaRef: hash("schema"), contractId: "C_SUB_ROSA", roundId: String(day + 1),
    revealRound: 100 + day, commitDeadline: at(6), revealDeadline: at(5), auditorPubkey: hash(`auditor ${who}`), operatorPubkey: me, receiptVerified: true, finalDecisionId: `dec_${who}_sealed`, createdBy: me, createdAt: at(7), updatedAt: at(5),
  });
  await conn.insert(schema.sealedReviewAssignments).values(
    [me, FOUNDER.adminPubkey].map((reviewerPubkey, i) => ({ id: `sra_${who}_${i}`, sealedReviewId: `sr_${who}`, reviewerPubkey, commitment: hash(`seal ${who} ${i}`), revealedReview: { by: who }, committedAt: at(6), revealedAt: at(5) })),
  );
  if (retry) {
    await add("retry", host, running("retry"));
    await post("retry", "retry", me, "rejected", `90${day}`);
    await decide("retry", "retry", judge, "FAIL");
  }

  await step("own", "deploy", "confirmed");
  await step("own", "mark_delivered", "confirmed", {}, idempotencyKey(deliverKeyParts(`cmp_${who}_own`, `sub_${who}_won`)));
  await step("own", "approve", "confirmed", {}, idempotencyKey(approveKeyParts(`cmp_${who}_own`, `sub_${who}_won`)));
  await step("own", "release", "confirmed", { milestoneIndex: 1 });
  await step("sending", "deploy", "submitted");
  await step("sending", "fund", "submitted");
  await step("closing", "dispute", "submitted");
  await step("hosted", "resolve", "confirmed", { elsewhere: String(day + 1) });
  await step("hosted", "dispute", "confirmed", { held: String(day + 2) });
}

const nothingOpen = async () => undefined;
let close: () => Promise<void> = nothingOpen;
const leave = async () => {
  const end = close;
  close = nothingOpen;
  await end();
};
afterEach(leave);

/** Bea, and with `crowd` the two whose rows lie before and after hers, in the tables and in time. */
async function town(crowd: boolean, bea: Kept = {}): Promise<Db> {
  await leave();
  const { db: conn, close: end } = await makeTestDb();
  close = end;
  await conn.insert(schema.roleGrants).values({ pubkey: OPERATOR.pubkey, role: "ops", grantedAt: daysAgo(90) });
  if (crowd) await settle(conn, "ann", 2, { blocked: true, staff: true });
  await settle(conn, "bea", 1, bea);
  if (crowd) await settle(conn, "cem", 0, { staff: true });
  return conn;
}

const BEA = { pubkey: keyOf("bea") };
const WITHOUT_ROLES = { pubkey: BEA.pubkey, roles: new Set<"funder">() };

/** What the app reads for one wallet, or about one of its campaigns, posts or decisions. */
const READS: Record<string, (conn: Db) => Promise<unknown>> = {
  "her campaigns": (conn) => campaign.listCampaignsForFunder(BEA.pubkey, conn),
  "their figures": (conn) => campaign.submissionCountsFor(["own", "closing", "sealed", "hosted"].map((c) => `cmp_bea_${c}`), conn),
  "what counts against her limits": (conn) => campaign.funderUsage(BEA.pubkey, conn),
  "what those limits say": async (conn) => (await campaign.limitRefusal(BEA.pubkey, { id: null, budget: "10" }, { maxOpenCampaigns: 2, maxOpenBudget: "60" }, conn))?.message,
  "what they say of one of her campaigns": async (conn) => (await campaign.limitRefusal(BEA.pubkey, { id: "cmp_bea_own", budget: "10" }, { maxOpenCampaigns: 2, maxOpenBudget: "60" }, conn))?.message,
  "a campaign by its name": (conn) => campaign.getCampaignBySlug("own-of-bea", conn),
  "a campaign by its id": (conn) => campaign.getCampaignById("cmp_bea_own", conn),
  "a campaign by its escrow": (conn) => payout.campaignForEscrow("C_bea_own", conn).catch((e: Error) => e.message),
  "whether a deploy was sent": (conn) => campaign.deploySubmitted("cmp_bea_sending", conn),
  "whether a draft's deploy was sent": (conn) => campaign.deploySubmitted("cmp_bea_draft", conn),
  "whether a fund was sent": (conn) => campaign.fundSubmitted("cmp_bea_sending", conn),
  "whether a draft's fund was sent": (conn) => campaign.fundSubmitted("cmp_bea_draft", conn),
  "whether a fund may still land": (conn) => campaign.fundMayLand("cmp_bea_sending", conn),
  "whether a draft's fund may still land": (conn) => campaign.fundMayLand("cmp_bea_draft", conn),
  "whether a campaign is being closed": (conn) => ops.closeInFlight("cmp_bea_closing", conn),
  "whether another one is being closed": (conn) => ops.closeInFlight("cmp_bea_own", conn),
  "a campaign's escrow steps": (conn) => ops.listOps("cmp_bea_own", conn),
  "the posts on her board": (conn) => payout.submissionsForFunder("cmp_bea_own", conn),
  "a campaign's record": (conn) => loadCampaignEvidence(conn, "own-of-bea").catch((e: Error) => e.message),
  "the sealed posts nobody can review any more": (conn) => lapsedSealedSubmissions(["cmp_bea_sealed"], conn),
  "her request for access": (conn) => access.latestFunderRequest(BEA.pubkey, conn),
  "where that request stands": (conn) => access.funderAccessState(BEA.pubkey, conn),
  "the campaigns she may open without the role": async (conn) => (await access.openableCampaigns(await conn.select().from(schema.campaigns), WITHOUT_ROLES, conn)).map((c) => c.id).sort(),
  "Campaigns in her menu": (conn) => access.campaignsNav(WITHOUT_ROLES, conn),
  "Admin in her menu": (conn) => access.adminNav(WITHOUT_ROLES, conn),
  "the remainders she returns": (conn) => access.awaitingReturn(BEA, conn),
  "whether she runs the platform": (conn) => access.requireOps(BEA.pubkey, conn).then(() => true, () => false),
  "whether she is asked for a profile": (conn) => auth.needsProfile(BEA.pubkey, conn),
  "her roles": async (conn) => [...(await auth.rolesFor(BEA.pubkey, null, conn))].sort(),
  "her roles in a campaign": async (conn) => [...(await auth.rolesFor(BEA.pubkey, "cmp_bea_settled", conn))].sort(),
  "whether she reviews anywhere": (conn) => auth.holdsRoleAnywhere(BEA.pubkey, "reviewer", conn),
  "whether she is an operator anywhere": (conn) => auth.holdsRoleAnywhere(BEA.pubkey, "ops", conn),
  "whether a sign-in from before she signed out has ended": (conn) => auth.isRevoked(BEA.pubkey, daysAgo(9 * 3 + 1.5), conn),
  "whether a sign-in from after it has ended": (conn) => auth.isRevoked(BEA.pubkey, daysAgo(9 * 3 + 0.5), conn),
  "whether she is blocked": (conn) => moderation.blockState(BEA.pubkey, conn),
  "who of her and her people is blocked": (conn) => moderation.blockedAmong([BEA.pubkey, keyOf("bea's writer")], conn),
  "her posts": (conn) => mine.mySubmissions(BEA.pubkey, conn, NOW.getTime()),
  "the places given in her campaigns": (conn) => mine.placesGiven(["cmp_bea_own", "cmp_bea_hosted"], conn),
  "the file with her data": (conn) => ownData(BEA, "testnet", conn, NOW),
  "her profile": (conn) => profile.getOwnProfile(BEA.pubkey, conn),
  "her page's header": (conn) => profile.profileHeader(BEA.pubkey, conn),
  "her page": (conn) => profile.profileView(BEA.pubkey, conn),
  "her page as others see it": (conn) => profile.publicProfile(BEA.pubkey, conn),
  "what she was paid": (conn) => directory.contributorPayouts(BEA.pubkey, 50, conn),
  "a campaign's facts": (conn) => directory.campaignFacts("cmp_bea_own", conn),
  "the facts of one with settled disputes": (conn) => directory.campaignFacts("cmp_bea_hosted", conn),
  "a campaign's payouts": (conn) => directory.campaignPayouts("cmp_bea_own", conn),
  "her X account": (conn) => xAccount.xAccountFor(BEA.pubkey, conn),
  "how many other wallets an X account had": async (conn) => xAccount.otherWalletsOfX((await conn.select().from(schema.submissions)).filter((s) => s.id.startsWith("sub_bea_")), conn),
  "why she cannot enter her own campaign": (conn) => submission.entryBar("cmp_bea_own", BEA.pubkey, conn),
  "why she cannot enter another": (conn) => submission.entryBar("cmp_bea_retry", BEA.pubkey, conn),
  "a campaign's page": (conn) => submission.publicCampaign("own-of-bea", conn),
  "a campaign's payouts, counted": (conn) => submission.payoutCount("cmp_bea_own", conn),
  "her post in a campaign": (conn) => submission.mySubmission("cmp_bea_hosted", BEA.pubkey, conn),
  "a campaign's review log": (conn) => review.reviewLog("cmp_bea_own", BEA, conn).catch((e: Error) => e.message),
  "the review logs she may read": (conn) => review.reviewLogCampaigns(BEA, conn),
  "a decision": (conn) => review.getDecision("dec_bea_won", conn),
  "a decision's page": (conn) => decisionPage("dec_bea_lost", conn),
  "her sealed review": (conn) => sealed.sealedReviewView("sr_bea", BEA, conn, FOUNDER).catch((e: Error) => e.message),
  "her sealed reviews": (conn) => sealed.sealedReviewList(BEA, conn, FOUNDER),
  "the posts she can have reviewed sealed": (conn) => sealed.sealedReviewCandidates(BEA, conn, FOUNDER),
  // Lists that hold everybody: what they say about her.
  "her campaigns in the directory": async (conn) => (await directory.publicDirectory(conn, NOW)).filter((c) => c.slug.endsWith("-of-bea")),
  "her campaigns in the operator's list": async (conn) => (await access.campaignsOverview(OPERATOR, conn, NOW)).filter((r) => r.campaign.slug.endsWith("-of-bea")),
  "her campaigns in the metrics": async (conn) => (await metricsOverview(OPERATOR, conn, NOW)).campaigns.filter((c) => c.slug.endsWith("-of-bea")),
  "her line among the funders": async (conn) => (await access.accessOverview(OPERATOR, conn)).funders.filter((f) => f.pubkey === BEA.pubkey),
  "her writer's request in the operator's list": async (conn) => (await access.accessOverview(OPERATOR, conn)).pending.filter((r) => r.id.startsWith("frq_bea_")),
  "her line among the X accounts": async (conn) => (await xConnected(OPERATOR, conn)).rows.filter((r) => r.pubkey === BEA.pubkey),
  "her campaign's post in the review queue": async (conn) => (await review.reviewQueue(OPERATOR, conn, new Set(), NOW)).filter((i) => i.submissionId.startsWith("sub_bea_")),
};

/** One after the other: the test database has one connection. */
async function read(conn: Db): Promise<Record<string, unknown>> {
  const said: Record<string, unknown> = {};
  for (const [name, ask] of Object.entries(READS)) said[name] = await ask(conn);
  return said;
}

describe("what a wallet reads", () => {
  it.each<[string, Kept]>([
    ["with rows of its own in every table", {}],
    ["with next to nothing of its own", { bare: true }],
  ])("%s, is the same whoever else is there", async (_, bea) => {
    const alone = await read(await town(false, bea));
    const inTown = await read(await town(true, bea));
    expect(inTown).toEqual(alone);
  });

  it("depends on its rows, each read of it", async () => {
    // A read that says the same with and without rows would pass the comparison above for nothing.
    const plain = (v: unknown) => JSON.stringify(v, (_, x: unknown) => (x instanceof Map || x instanceof Set ? [...x] : x));
    const full = await read(await town(false));
    const bare = await read(await town(false, { bare: true }));
    expect(Object.keys(READS).filter((name) => plain(full[name]) === plain(bare[name]))).toEqual([
      // The answer is no in both, and yes for one of the others.
      "whether a draft's deploy was sent",
      "whether a draft's fund was sent",
      "whether a draft's fund may still land",
      "whether another one is being closed",
      "whether she runs the platform",
      "whether she is an operator anywhere",
      "whether a sign-in from after it has ended",
      "whether she is blocked",
      "who of her and her people is blocked",
      "why she cannot enter another",
    ]);
  });

  it("is compared with rows of others in every table", async () => {
    const { others } = await rows(await town(true));
    expect(TABLES.map((t) => getTableName(t)).filter((t) => !others.some((r) => r.startsWith(`${t} `)))).toEqual([]);
  });
});

const TABLES = Object.values(schema).filter((t): t is typeof t & PgTable => is(t, PgTable)) as PgTable[];
const HERS = [BEA.pubkey, "_bea_", ...["host", "writer", "second", "judge", "resolver"].map((r) => keyOf(`bea's ${r}`))];

/** Every stored row as text, those of Bea's world apart from all others. */
async function rows(conn: Db): Promise<{ hers: string[]; others: string[] }> {
  const all: string[] = [];
  for (const t of TABLES) for (const r of await conn.select().from(t)) all.push(`${getTableName(t)} ${JSON.stringify(r)}`);
  all.sort();
  // A review time names its decision only.
  const decisions = (await conn.select().from(schema.decisions)).filter((d) => d.submissionId.startsWith("sub_bea_"));
  const marks = [...HERS, ...decisions.map((d) => d.id)];
  const isHers = (row: string) => marks.some((mark) => row.includes(mark));
  return { hers: all.filter(isHers), others: all.filter((r) => !isHers(r)) };
}

/** Rows without the long values that were nowhere before: a new id, hash or time is another one in every run. */
const lasting = (after: string[], before: { hers: string[]; others: string[] }): string[] => {
  const known = [...before.hers, ...before.others].join("\n");
  return after.map((row) => row.replace(/:"((?:[^"\\]|\\.){13,})"/g, (all, value: string) => (known.includes(value) ? all : ':"new"'))).sort();
};

const signIn = async (conn: Db) => {
  const { nonce, message } = await auth.issueChallenge(BEA.pubkey, HOST, conn);
  const signature = keypairOf("bea").sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest()).toString("base64");
  await auth.consumeChallenge({ pubkey: BEA.pubkey, nonce, signature }, HOST, conn);
  await auth.recordSignIn(BEA.pubkey, conn);
};
const JUDGE = { pubkey: keyOf("bea's writer") };
const YES = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const EMPTY_ESCROW = { readOnChain: async () => ({ balance: "0" }) } as unknown as EscrowPort;
const postOf = async (conn: Db, id: string) => (await conn.select().from(schema.submissions)).find((s) => s.id === id) as typeof schema.submissions.$inferSelect;

/** What is done, to which kind of Bea. A text an act returns is compared too. */
const ACTS: Array<[what: string, bea: Kept, act: (conn: Db) => Promise<unknown>]> = [
  ["it signs in", {}, signIn],
  ["it signs out everywhere", {}, (conn) => auth.revokeSessions(BEA.pubkey, conn)],
  ["it saves its profile", {}, (conn) => profile.saveProfile({ displayName: "New name", bio: "New words." }, BEA, conn)],
  ["it puts the profile off", { bare: true }, (conn) => profile.dismissPrompt(BEA, conn)],
  ["it erases its profile", {}, (conn) => profile.eraseProfile(BEA, conn)],
  ["it connects X", { bare: true }, (conn) => xAccount.bindXAccount(BEA.pubkey, "777", conn)],
  ["it disconnects X", { retry: false }, (conn) => xAccount.unbindXAccount(BEA, conn)],
  ["it asks for funder access", { bare: true }, (conn) => access.requestFunderAccess({ team: "Team new", note: "Please." }, BEA, conn)],
  ["it asks for a re-review", {}, (conn) => review.requestAppeal("sub_bea_retry", BEA, conn)],
  ["it gives up a campaign without money", {}, (conn) => campaign.abandonCampaign("cmp_bea_empty", BEA, EMPTY_ESCROW, conn)],
  ["the operator approves its request", { bare: true }, async (conn) => {
    const { id } = await access.requestFunderAccess({ team: "Team new", note: "Please." }, BEA, conn);
    await access.decideRequest({ requestId: id, decision: "approve" }, OPERATOR, conn);
  }],
  ["the operator takes its funder role", {}, (conn) => access.revokeFunder(BEA.pubkey, OPERATOR, conn)],
  ["the operator makes it a reviewer", {}, (conn) => access.grantReviewer(BEA.pubkey, OPERATOR, conn)],
  ["the script takes its role in one campaign", {}, (conn) => access.changeRole({ pubkey: BEA.pubkey, role: "reviewer", action: "revoke", campaignId: "cmp_bea_settled" }, { via: "script" }, conn)],
  ["the operator blocks it", {}, (conn) => moderation.blockWallet({ pubkey: BEA.pubkey, reason: "Farming." }, OPERATOR, conn)],
  ["the operator lifts its block", { blocked: true }, (conn) => moderation.unblockWallet(BEA, OPERATOR, conn)],
  ["its post is reviewed again", {}, async (conn) => {
    await review.requestAppeal("sub_bea_retry", BEA, conn);
    await conn.insert(schema.roleGrants).values({ ...JUDGE, role: "reviewer" });
    const answers = review.decideSchema.parse({ submissionId: "sub_bea_retry", signals: YES, reasonCode: "R00_PASS", note: "Better now.", secondsTotal: 40 });
    // A pass can be paid, so X is asked about the post first.
    let asked = 0;
    await review.decide(answers, JUDGE, new FakeDecisionLedger(), conn, {}, async () => {
      asked += 1;
      return { found: true, authorId: "901", latestId: null };
    });
    return `X was asked ${asked} times`;
  }],
  ["its post is gone from X", {}, async (conn) => applyPostAnswer(await postOf(conn, "sub_bea_mine"), { found: false, hidden: false }, conn, NOW)],
];

describe("what is done by a wallet, or to it", () => {
  it.each(ACTS)("%s: nobody else's rows change, and hers as if she were alone", async (_, bea, act) => {
    const did = async (crowd: boolean) => {
      const conn = await town(crowd, bea);
      const before = await rows(conn);
      const said = await act(conn);
      const after = await rows(conn);
      expect(after.others).toEqual(before.others);
      expect(after.hers).not.toEqual(before.hers);
      return { said: typeof said === "string" ? said : null, hers: lasting(after.hers, before) };
    };
    const alone = await did(false);
    expect(await did(true)).toEqual(alone);
  });
});
