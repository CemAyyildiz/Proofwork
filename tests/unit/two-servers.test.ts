import { Keypair } from "@stellar/stellar-sdk";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { campaigns, decisions, escrowOps, payouts, roleGrants, submissions, xAccounts } from "@/db/schema";
import { SIGNALS } from "@/domain/rubric";
import { openGate } from "./funder-wallet";
import { moment, twoServers, type Server, type Servers } from "./servers";

/**
 * The same thing done in two tabs at once, each answered by a server of its
 * own. Every case is played many times with the two a few milliseconds apart,
 * and the rows and the escrow must agree afterwards whoever was first.
 *
 * Needs a real Postgres, so it runs in CI and where `RACE_DATABASE_URL` names
 * one whose user may create databases:
 *   RACE_DATABASE_URL=postgres://postgres@localhost:5432/postgres pnpm test two-servers
 */
const POSTGRES = process.env["RACE_DATABASE_URL"] ?? "";
const ROUNDS = 120;
/** So many rounds at a time; the servers' pools are shared by them, as by the requests of a busy minute. */
const LANES = 4;
const DAY = 86_400_000;
const live = async () => ({ found: true as const, authorId: "x", latestId: null });

describe.skipIf(POSTGRES === "")("two servers on one Postgres", { timeout: 60_000 }, () => {
  let w: Servers;
  beforeAll(async () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const [k, v] of Object.entries({ STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43), APP_HOSTS: "https://proofwork.test" })) vi.stubEnv(k, v);
    for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("no network here"))));
    w = await twoServers(POSTGRES);
  }, 60_000);
  afterAll(async () => {
    await w.leave();
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** Both at once, up to `apart` milliseconds from each other, each on one of the servers. What each was told, or `done`. */
  async function atOnce(one: (s: Server) => Promise<unknown>, other: (s: Server) => Promise<unknown>, apart = 12): Promise<[string, string]> {
    const [first, second] = Math.random() < 0.5 ? [w.a, w.b] : [w.b, w.a];
    const said = (go: (s: Server) => Promise<unknown>, s: Server) => moment(apart).then(() => go(s)).then(() => "done", (e: Error) => e.message);
    return Promise.all([said(one, first), said(other, second)]);
  }
  async function played(round: (n: number) => Promise<void>): Promise<void> {
    let next = 0;
    await Promise.all(Array.from({ length: LANES }, async () => {
      while (next < ROUNDS) await round((next += 1));
    }));
  }

  let made = 0;
  /** A contest of 100 USDC with prizes of 60 and 40, and the escrow it has by then. */
  async function contest(stage: "draft" | "deployed" | "funded", over: Partial<typeof campaigns.$inferInsert> = {}) {
    const n = (made += 1);
    const c = { id: `cmp_${n}`, slug: `contest-${n}`, funder: over.funderPubkey ?? `G_F${n}`, contractId: `CR_${n}` };
    const drafted = stage === "draft";
    if (!drafted) {
      const close = { index: 0, description: "campaign close", amount: "0.0000001", receiver: c.funder, status: "pending", evidence: "", approved: false, released: false, disputed: false, resolved: false };
      const roles = { funder: c.funder, releaseSigner: c.funder, approver: "G_OPS", platformAdmin: "G_ADMIN", platformOps: "G_OPS", disputeResolver: "G_DR" };
      w.a.net.escrows.set(c.contractId, { contractId: c.contractId, engagementId: c.slug, balance: stage === "funded" ? "100" : "0", milestones: [close], roles });
    }
    await w.own.insert(campaigns).values({
      id: c.id, slug: c.slug, title: "Contest", brief: "A brief long enough to pass validation.", rewardAmount: "60", prizes: ["60", "40"], budget: "100",
      deadlineAt: new Date(Date.now() + 30 * DAY), funderPubkey: c.funder, disputeResolverPubkey: "G_DR",
      escrowContractId: drafted ? null : c.contractId, fundedAt: stage === "funded" ? new Date() : null, ...over,
    });
    return c;
  }
  type Contest = Awaited<ReturnType<typeof contest>>;
  /** Post `i` of the campaign: it has passed, or waits for its review. */
  async function post(c: Contest, i: number, status: "decided" | "pending" = "decided") {
    const id = `${c.id}_${i}`;
    const postId = id.replace(/\D/g, "");
    await w.own.insert(submissions).values({ id, shortId: `s${id}`, campaignId: c.id, contributorPubkey: `G_${id}`, workUrl: `https://x.com/i/status/${postId}`, postId, status });
    if (status === "decided") await w.own.insert(decisions).values({ id: `dec_${id}`, submissionId: id, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:${id}` });
    return id;
  }
  const over = (c: Contest) => w.own.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, c.id));
  const row = async (c: Contest) => (await w.own.select().from(campaigns).where(eq(campaigns.id, c.id)))[0]!;
  const escrow = (c: Contest) => w.a.net.escrows.get(c.contractId)!;
  const by = (c: Contest) => ({ pubkey: c.funder, platformAdmin: "G_ADMIN", platformOps: "G_OPS" });
  const approve = (s: Server, c: Contest, submissionId: string, place: number) => s.payout.approveWinners(c.id, [{ submissionId, place }], by(c), s.escrow, s.db, live);

  type Step = "deploy" | "fund" | "release" | "close";
  type Handed = { opId: string; unsignedXdr: string } | undefined;
  /** A press of the button. */
  async function prepare({ campaign, payout, escrow: net }: Server, step: Step, c: Contest, limits = openGate().limits): Promise<Handed> {
    const gate = { ...openGate(), limits };
    if (step === "deploy") return campaign.prepareDeploy(c.id, by(c), net, gate);
    if (step === "fund") return campaign.prepareFund(c.id, by(c), net, gate);
    if (step === "close") return payout.prepareClose(c.id, by(c), net);
    return (await payout.prepareReleaseOp(c.id, [`${c.id}_1`], by(c), net))[0];
  }
  /** What the wallet signed comes back. */
  async function confirm(s: Server, step: Step, c: Contest, op: Handed, limits = openGate().limits): Promise<unknown> {
    if (!op) return undefined;
    const { campaign, payout } = s;
    const signed = { campaignId: c.id, opId: op.opId, signedXdr: op.unsignedXdr };
    const sent = {
      deploy: () => campaign.confirmDeploy(signed, by(c), s.escrow, limits),
      fund: () => campaign.confirmFund(signed, by(c), s.escrow, limits),
      release: () => payout.confirmReleaseOp(signed, by(c), s.escrow),
      close: () => payout.confirmClose(signed, by(c), s.escrow),
    };
    return sent[step]();
  }
  async function press(s: Server, step: Step, c: Contest, limits = openGate().limits): Promise<unknown> {
    const op = await prepare(s, step, c, limits);
    await moment(10);
    return confirm(s, step, c, op, limits);
  }

  it.each<[Step, "draft" | "deployed" | "funded"]>([
    ["deploy", "draft"],
    ["fund", "deployed"],
    ["release", "funded"],
    ["close", "funded"],
  ])("%s, pressed in two tabs, happens once and is on record", async (step, stage) => {
    await played(async () => {
      const c = await contest(stage);
      if (step === "release") {
        await over(c);
        await approve(w.a, c, await post(c, 1), 1);
      }
      const told = await atOnce((s) => press(s, step, c), (s) => press(s, step, c));
      // Whoever was told to press again does so.
      for (let again = 0; again < 3; again++) await press(w.a, step, c).catch(() => undefined);

      const kind = step === "close" ? "dispute" : step;
      const ops = (await w.own.select().from(escrowOps).where(eq(escrowOps.campaignId, c.id))).filter((op) => op.kind === kind);
      expect(ops, told.join(" | ")).toHaveLength(1);
      expect(ops[0]).toMatchObject({ status: "confirmed", txHash: expect.any(String) });
      expect(w.a.net.landed.has(ops[0]!.txHash!)).toBe(true);
      const { escrowContractId, fundedAt, closedAt } = await row(c);
      if (step === "deploy") {
        const own = [...w.a.net.escrows.values()].filter((e) => e.engagementId === c.slug);
        expect(own.map((e) => e.contractId)).toEqual([escrowContractId]);
      }
      if (step === "fund") expect([fundedAt !== null, escrow(c).balance]).toEqual([true, "100"]);
      if (step === "release") expect([(await w.own.select().from(payouts).where(eq(payouts.submissionId, `${c.id}_1`)))[0]?.status, escrow(c).balance]).toEqual(["released", "40"]);
      if (step === "close") expect(closedAt).not.toBeNull();
    });
  });

  it("a campaign is not given up while its fund transaction is handed to the wallet", async () => {
    await played(async () => {
      const c = await contest("deployed");
      const told = await atOnce((s) => s.campaign.abandonCampaign(c.id, by(c), s.escrow), (s) => s.campaign.prepareFund(c.id, by(c), s.escrow, openGate()));
      expect(told.filter((t) => t === "done"), told.join(" | ")).toHaveLength(1);
    });
  });

  it("a post is not left in review in a campaign whose close is recorded in that moment", async () => {
    await played(async (n) => {
      const c = await contest("funded");
      const pubkey = Keypair.random().publicKey();
      await w.own.insert(xAccounts).values({ pubkey, xUserId: `x${n}` });
      // The wallet sends the close by itself, minutes after it was handed one: nothing in the records is on its way by then.
      const op = await w.a.payout.prepareClose(c.id, by(c), w.a.escrow);
      const then = Date.now() - 8 * 60_000;
      await w.own.update(escrowOps).set({ payload: sql`${escrowOps.payload} || ${JSON.stringify({ maxTime: Math.floor(then / 1000) + 120 })}::jsonb`, updatedAt: new Date(then) }).where(eq(escrowOps.id, op.opId));

      const enter = (s: Server) =>
        s.submission.createSubmission({ campaignSlug: c.slug, workUrl: `https://x.com/a/status/${7_000_000 + n}` }, { pubkey }, s.db, async () => true, async () => null, async () => ({ found: true, authorId: `x${n}`, latestId: null }), async (...asked) => {
          const account = await s.account.xAccountFor(...asked);
          // Asked again right before the post is stored, once the campaign was seen open.
          await moment(30);
          return account;
        });
      const told = await atOnce(async (s) => {
        await s.escrow.submit(op.unsignedXdr);
        await s.payout.prepareClose(c.id, by(c), s.escrow);
      }, enter);
      expect((await row(c)).closedAt, told.join(" | ")).not.toBeNull();
      expect((await w.own.select().from(submissions).where(eq(submissions.campaignId, c.id))).map((s) => s.status), told.join(" | ")).not.toContain("pending");
    });
  });

  it.each([
    ["one place never goes to two posts", [1, 2], [1, 1]],
    ["one post never gets two places", [1, 1], [1, 2]],
  ])("%s", async (_, posts, places) => {
    await played(async () => {
      const c = await contest("funded");
      await over(c);
      const ids = [await post(c, 1), await post(c, 2)];
      const pick = (i: number) => async (s: Server) => approve(s, c, ids[posts[i]! - 1]!, places[i]!);
      const told = await atOnce(pick(0), pick(1));
      // One of them is told that the other is under way; pressed again, it is refused or it finishes the same pick.
      for (const i of [0, 1]) await pick(i)(w.a).catch(() => undefined);

      const given = await w.own.select({ submissionId: payouts.submissionId, place: payouts.place }).from(payouts).innerJoin(submissions, eq(submissions.id, payouts.submissionId)).where(eq(submissions.campaignId, c.id));
      expect(given, told.join(" | ")).toHaveLength(1);
      expect(escrow(c).milestones, told.join(" | ")).toHaveLength(2);
    });
  });

  it("a post is decided once, whoever else decides it in that moment", async () => {
    await w.own.insert(roleGrants).values(["G_ONE", "G_TWO"].map((pubkey) => ({ pubkey, role: "reviewer" as const })));
    const signals = Object.fromEntries(SIGNALS.map((s) => [s.id, true]));
    await played(async () => {
      const c = await contest("funded");
      const submissionId = await post(c, 1, "pending");
      const decide = (pubkey: string) => (s: Server) =>
        s.review.decide(s.review.decideSchema.parse({ submissionId, signals, reasonCode: "R00_PASS", note: "as seen", secondsTotal: 9 }), { pubkey }, s.ledger, s.db, {}, live);
      const told = await atOnce(decide("G_ONE"), decide("G_TWO"));
      expect(told.filter((t) => t === "done"), told.join(" | ")).toHaveLength(1);
      const kept = await w.own.select().from(decisions).where(eq(decisions.submissionId, submissionId));
      expect(w.a.ledger.commits.filter((x) => x.record.submission === `s${submissionId}`).map((x) => x.txHash)).toEqual(kept.map((d) => d.txHash));
      expect(kept).toHaveLength(1);
    });
  });

  it("the caps hold when two drafts are deployed at once with room for one", async () => {
    await played(async () => {
      const first = await contest("draft");
      const second = await contest("draft", { funderPubkey: first.funder });
      const limits = { maxOpenCampaigns: 1, maxOpenBudget: "1000" };
      const [one, other] = [await prepare(w.a, "deploy", first, limits), await prepare(w.b, "deploy", second, limits)];
      const told = await atOnce((s) => confirm(s, "deploy", first, one, limits), (s) => confirm(s, "deploy", second, other, limits), 2);
      // Stellar would refuse the second as well, by the wallet's sequence number. It is not even sent.
      expect(told.filter((t) => t !== "done")).toEqual([expect.stringMatching(/^open-campaign limit reached/)]);
      for (const c of [first, second]) await press(w.a, "deploy", c, limits).catch(() => undefined);
      expect([await row(first), await row(second)].filter((c) => c.escrowContractId !== null), told.join(" | ")).toHaveLength(1);
    });
  });
});
