import { Keypair } from "@stellar/stellar-sdk";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { approvable } from "@/components/workspace/winner-picks";
import { boardRows } from "@/components/workspace/board-rows";
import { freeSlots } from "@/components/workspace/kit";
import type { Db } from "@/db/client";
import { campaigns, roleGrants, submissions } from "@/db/schema";
import { campaignStage, closeBlockers, leftOver, nextStep } from "@/domain/campaign-status";
import { fromStroops, toStroops } from "@/escrow/amount";
import { FakeEscrow } from "@/escrow/fake";
import { FakeDecisionLedger } from "@/ledger/decision-ledger";
import { AppError } from "@/lib/errors";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { blockedAmong, blockState, blockWallet, unblockWallet } from "@/services/moderation";
import { approveForPayout, approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp, submissionsForFunder } from "@/services/payout";
import { sweepPosts } from "@/services/post-check";
import { recordOutside } from "@/services/remainder";
import { confirmRemainderReturn, prepareRemainderReturn } from "@/services/remainder-op";
import { decide, decideSchema, requestAppeal, reviewQueue } from "@/services/review";
import { countSubmissionsByCampaign } from "@/services/submission-counts";
import { createSubmission, type PostAuthorReader } from "@/services/submission";
import type { PostAuthor } from "@/x/port";
import { chance } from "./chance";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

vi.mock("server-only", () => ({}));

/**
 * Random lives of a campaign on a network that works: posts come in, are
 * judged, appealed, hidden and deleted on X, wallets are blocked and unblocked,
 * approvals stop half way, winners dispute, wallets lose their USDC line. The
 * step the pages name has to be one the server takes, and once nothing
 * happens any more, following that step alone ends the campaign.
 */
const ALL_PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const SPAM = { ...ALL_PASS, not_spam: false, content_original: false, follows_brief: false };
const HOUR = 3_600_000;

let conn: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db: conn, close } = await makeTestDb());
});
afterAll(() => close());
afterEach(() => vi.useRealTimers());

const key = () => Keypair.random().publicKey();

async function walk(seed: number): Promise<void> {
  const rnd = chance(seed);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const anyOf = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
  const notes: string[] = [];
  const note = (s: string) => notes.push(`${new Date(Date.now()).toISOString().slice(5, 16)} ${s}`);
  const problems: string[] = [];
  const must = (ok: boolean, what: string) => {
    if (!ok && !problems.includes(what)) problems.push(what);
  };

  const escrow = new FakeEscrow();
  (escrow as unknown as { counter: number }).counter = seed * 1000;
  const ledger = new FakeDecisionLedger();
  const [FUNDER, RESOLVER, OPS, R1, R2] = [key(), key(), key(), key(), key()];
  const crowd = [1, 2, 3, 4, 5].map((i) => ({ pubkey: key(), x: `${seed}00${i}` }));
  const id = `cmp_${seed}`;
  const places = 1 + Math.floor(rnd() * 3);
  const winners = rnd() < 0.7;
  const prizes = winners ? ["5", "3", "2"].slice(0, places) : null;
  const budget = winners ? fromStroops(prizes!.reduce((n, p) => n + toStroops(p), 0n)) : String(5 * places);
  const deadline = new Date(Date.now() + 60 * HOUR);
  await conn.insert(campaigns).values({ id, slug: `steps-${seed}`, title: "Steps", brief: "A brief long enough to pass validation.", rewardAmount: "5", prizes, budget, deadlineAt: deadline, funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER });
  await conn.insert(roleGrants).values([R1, R2].map((pubkey) => ({ pubkey, role: "reviewer" as const, campaignId: id })));
  await conn.insert(roleGrants).values({ pubkey: OPS, role: "ops" });
  const funder = { pubkey: FUNDER };
  const actor = { pubkey: FUNDER, platformAdmin: key(), platformOps: key() };
  const deploy = await prepareDeploy(id, actor, escrow, openGate(), conn);
  await confirmDeploy({ campaignId: id, opId: deploy.opId, signedXdr: deploy.unsignedXdr }, actor, escrow, LIMITS, conn);
  const fund = await prepareFund(id, actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: id, opId: fund.opId, signedXdr: fund.unsignedXdr }, actor, escrow, LIMITS, conn);

  // An approval takes three transactions of the platform; now and then one of them is refused, and it stops half way.
  let rough = true;
  const orRefused = <A extends unknown[], T>(send: (...a: A) => Promise<T>) => async (...a: A): Promise<T> => {
    if (rough && rnd() < 0.2) throw new AppError("ESCROW", "the network refused the transaction", { path: "/helper/send-transaction", status: 400 });
    return send(...a);
  };
  escrow.appendMilestones = orRefused(escrow.appendMilestones.bind(escrow));
  escrow.markDelivered = orRefused(escrow.markDelivered.bind(escrow));
  escrow.approveMilestones = orRefused(escrow.approveMilestones.bind(escrow));

  const gone = new Set<string>();
  const hidden = new Set<string>();
  const authors = new Map<string, string>();
  const answer = (postId: string): PostAuthor =>
    gone.has(postId) ? { found: false, hidden: false } : hidden.has(postId) ? { found: false, hidden: true } : { found: true, authorId: authors.get(postId)!, latestId: null };
  const postAuthor: PostAuthorReader = async (postId) => answer(postId);
  let posts = 0;

  const row = async () => (await conn.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
  /** What the funder's page shows. */
  const page = async () => {
    const c = await row();
    const now = new Date();
    const counts = (await countSubmissionsByCampaign([id], conn, now)).get(id)!;
    const stage = campaignStage(c, counts, now);
    const subs = await submissionsForFunder(id, conn);
    const rows = boardRows(subs, {
      createdAt: c.createdAt,
      now,
      shared: new Map(),
      xWallets: new Map(),
      blocked: await blockedAmong(subs.map((r) => r.submission.contributorPubkey), conn),
      funderBlocked: (await blockState(FUNDER, conn)) !== null,
      lapsed: new Set(),
      // The operator records every settlement at once here.
      over: () => c.closedAt !== null,
    });
    return { c, counts, stage, rows, step: nextStep(stage, c, counts, now), blockers: closeBlockers(stage, c, counts, now) };
  };

  /** What the page and the server say about the same moment. */
  const audit = async () => {
    const { c, step, rows, blockers, counts } = await page();
    if (step.kind === "release") must(rows.filter((r) => r.payoutStatus === "approved").length === step.count, "the step says release and the board has none to release");
    if (step.kind === "approve") must(rows.some(approvable), "the step says approve and the board has nothing to approve");
    if (step.kind === "review") {
      const waiting = (await Promise.all([R1, R2].map((pubkey) => reviewQueue({ pubkey }, conn, new Set())))).flat();
      must(waiting.some((q) => q.campaign.id === id), "the step says review and no reviewer sees a post");
    }
    if (step.kind === "close") must(blockers.length === 0, `the step says close and it is blocked by ${blockers.map((b) => b.kind).join(", ")}`);
    if (blockers.length > 0) {
      const refused = await prepareClose(id, funder, escrow, conn).then(
        () => false,
        () => true,
      );
      must(refused, `the page blocks the close (${blockers.map((b) => b.kind).join(", ")}) and the server prepares it`);
    }
    must(counts.awaitingSignature + counts.unfinished + counts.paid + counts.lost + counts.unrecorded === rows.filter((r) => r.payoutStatus !== null).length, "the counts lose a payout");
    const held = escrow.escrows.get(c.escrowContractId!)!.balance;
    if (!c.remainderTxHash) must(toStroops(leftOver(c, counts)) === toStroops(held), `the page says ${leftOver(c, counts)} is left, and the escrow holds ${held}`);
  };

  /** Posts an approval was refused for, by name: the funder leaves them out from then on. */
  const leftOut = new Set<string>();
  const attempt = async (what: string, run: () => Promise<unknown>): Promise<Error | null> => {
    try {
      await run();
      note(`${what}: done`);
      return null;
    } catch (e) {
      note(`${what}: ${(e as Error).message.split("\n")[0]}`);
      return e as Error;
    }
  };

  const press = {
    submit: () => {
      const who = anyOf(crowd);
      const postId = `19${String(seed).padStart(7, "0")}${String((posts += 1)).padStart(9, "0")}`;
      authors.set(postId, who.x);
      return attempt(`${crowd.indexOf(who) + 1} submits`, () =>
        createSubmission({ campaignSlug: `steps-${seed}`, workUrl: `https://x.com/u/status/${postId}` }, { pubkey: who.pubkey }, conn, async () => true, async () => null, postAuthor, async () => ({ xUserId: who.x, handle: "u" }) as never),
      );
    },
    review: async (all = false) => {
      const reviewer = anyOf([R1, R2]);
      const queue = (await reviewQueue({ pubkey: reviewer }, conn, new Set())).filter((q) => q.campaign.id === id);
      let last: Error | null = null;
      for (const q of all ? queue : queue.slice(0, 1)) {
        const ok = rnd() < 0.7;
        last = await attempt(`${q.shortId} is judged ${ok ? "PASS" : "FAIL"}`, () =>
          decide(decideSchema.parse({ submissionId: q.submissionId, signals: ok ? ALL_PASS : SPAM, reasonCode: ok ? "R00_PASS" : "R06_SPAM", note: "as seen", secondsTotal: 9 }), { pubkey: reviewer }, ledger, conn, {}, postAuthor),
        );
        // A post that cannot pass now is judged as the reviewer sees it.
        if (last && all) last = await attempt(`${q.shortId} is judged FAIL`, () => decide(decideSchema.parse({ submissionId: q.submissionId, signals: SPAM, reasonCode: "R06_SPAM", note: "as seen", secondsTotal: 9 }), { pubkey: reviewer }, ledger, conn, {}, postAuthor));
      }
      return last;
    },
    appeal: async () => {
      const list = await conn.select().from(submissions).where(and(eq(submissions.campaignId, id), eq(submissions.status, "rejected")));
      if (list.length === 0) return null;
      const s = anyOf(list);
      return attempt(`${s.shortId} asks for a re-review`, () => requestAppeal(s.id, { pubkey: s.contributorPubkey }, conn));
    },
    /** As the board does it: the rows it offers, no more than there are places or slots. */
    approve: async (some = false) => {
      const { c, rows } = await page();
      const can = rows.filter((r) => approvable(r) && (r.payoutStatus !== null || !leftOut.has(r.shortId)));
      const started = can.filter((r) => r.payoutStatus !== null);
      const fresh = can.filter((r) => r.payoutStatus === null);
      const pick = (list: typeof fresh, n: number) => list.slice(0, some ? Math.floor(rnd() * (n + 1)) : n);
      if (c.prizes) {
        const taken = new Set(rows.flatMap((r) => r.place ?? []));
        const free = c.prizes.map((_, i) => i + 1).filter((p) => !taken.has(p));
        const list = [...started.map((r) => ({ submissionId: r.submissionId, place: r.place! })), ...pick(fresh, free.length).map((r, i) => ({ submissionId: r.submissionId, place: free[i]! }))];
        if (list.length === 0) return null;
        return attempt(`approve ${list.map((w) => `${rows.find((r) => r.submissionId === w.submissionId)!.shortId}#${w.place}`).join(" ")}`, () => approveWinners(id, list, funder, escrow, conn, postAuthor));
      }
      const list = [...started, ...pick(fresh, freeSlots(rows, { budget: c.budget, reward: c.rewardAmount }))];
      if (list.length === 0) return null;
      return attempt(`approve ${list.map((r) => r.shortId).join(" ")}`, () => approveForPayout(id, list.map((r) => r.submissionId), funder, escrow, conn, postAuthor));
    },
    release: async () => {
      const ids = (await page()).rows.filter((r) => r.payoutStatus === "approved").map((r) => r.submissionId);
      if (ids.length === 0) return null;
      return attempt(`release ${ids.length}`, async () => {
        for (const op of await prepareReleaseOp(id, ids, funder, escrow, conn)) await confirmReleaseOp({ campaignId: id, opId: op.opId, signedXdr: op.unsignedXdr }, funder, escrow, conn);
      });
    },
    close: () =>
      attempt("close", async () => {
        const op = await prepareClose(id, funder, escrow, conn);
        await confirmClose({ campaignId: id, opId: op.opId, signedXdr: op.unsignedXdr }, funder, escrow, conn);
      }),
    giveBack: () =>
      attempt("return", async () => {
        const op = await prepareRemainderReturn(id, { pubkey: RESOLVER }, escrow, conn);
        await confirmRemainderReturn({ campaignId: id, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: RESOLVER }, escrow, conn);
      }),
    sweep: () => attempt("sweep", () => sweepPosts(async (ids) => new Map(ids.map((p) => [p, answer(p)])), conn, new Date())),
    onX: async () => {
      const own = [...authors.keys()].filter((p) => !gone.has(p));
      if (own.length === 0) return null;
      const p = anyOf(own);
      if (rnd() < 0.6) gone.add(p);
      else if (hidden.has(p)) hidden.delete(p);
      else hidden.add(p);
      note(`post ${p.slice(-2)} is ${gone.has(p) ? "deleted" : hidden.has(p) ? "hidden" : "shown again"} on X`);
      return null;
    },
    block: async () => {
      const paused = (await blockState(FUNDER, conn)) !== null;
      const who = rnd() < (paused ? 0.6 : 0.12) ? FUNDER : anyOf(crowd).pubkey;
      const name = who === FUNDER ? "the funder" : String(crowd.findIndex((c) => c.pubkey === who) + 1);
      if (await blockState(who, conn)) return attempt(`${name} is unblocked`, () => unblockWallet({ pubkey: who }, { pubkey: OPS }, conn));
      return attempt(`${name} is blocked`, () => blockWallet({ pubkey: who, reason: "spam ring" }, { pubkey: OPS }, conn));
    },
    dispute: async () => {
      const e = escrow.escrows.get((await row()).escrowContractId!)!;
      const open = e.milestones.slice(1).filter((m) => !m.released && !m.resolved && !m.disputed);
      if (open.length === 0) return null;
      const m = anyOf(open);
      return attempt(`${m.description.split(" ")[0]} is disputed by its winner`, async () => escrow.submit((await escrow.buildDispute(e.contractId, m.receiver, [m.index]))[0]!.unsignedXdr));
    },
    operator: async () => {
      const e = escrow.escrows.get((await row()).escrowContractId!)!;
      const m = e.milestones.slice(1).find((x) => x.disputed);
      if (!m) return null;
      const to = anyOf([m.receiver, FUNDER]);
      return attempt(`the operator settles ${m.description.split(" ")[0]} for ${to === FUNDER ? "the funder" : "the winner"}`, async () => {
        const { txHash } = await escrow.submit((await escrow.buildResolve(e.contractId, RESOLVER, m.index, [{ address: to, amount: m.amount }])).unsignedXdr);
        await recordOutside({ contractId: e.contractId, txHash, say: () => undefined }, escrow, conn);
      });
    },
    line: async () => {
      const who = anyOf(crowd);
      if (escrow.cannotReceive.has(who.pubkey)) escrow.cannotReceive.delete(who.pubkey);
      else escrow.cannotReceive.add(who.pubkey);
      note(`${crowd.indexOf(who) + 1} ${escrow.cannotReceive.has(who.pubkey) ? "drops" : "opens"} its USDC line`);
      return null;
    },
  };

  const weights: Array<[number, () => Promise<unknown>]> = [
    [5, press.submit],
    [5, () => press.review()],
    [2, press.appeal],
    [3, () => press.approve(true)],
    [2, press.release],
    [2, press.onX],
    [3, press.sweep],
    [2, press.block],
    [0.7, press.dispute],
    [1, press.operator],
    [0.7, press.line],
    [0.3, async () => ((await page()).blockers.length === 0 ? press.close() : null)],
  ];
  const total = weights.reduce((n, [w]) => n + w, 0);
  for (let i = 0; i < 34 && problems.length === 0; i++) {
    let r = rnd() * total;
    const go = weights.find(([w]) => (r -= w) < 0)?.[1] ?? press.sweep;
    await go();
    await audit();
    pass(rnd() * 5 * HOUR);
  }

  // Nothing happens to it any more: the operator lifts no block, every line is open again.
  note("--- from here on everybody follows the page");
  rough = false;
  escrow.cannotReceive.clear();
  if (Date.now() < deadline.getTime()) vi.setSystemTime(deadline.getTime() + HOUR);
  let last: Error | null = null;
  let ended = false;
  for (let i = 0; i < 40 && problems.length === 0; i++) {
    const { step, stage, blockers, c } = await page();
    note(`${stage}: ${step.kind}${"owner" in step && step.owner ? ` (${step.owner})` : ""}`);
    if (step.kind === "done") {
      ended = true;
      break;
    }
    if (step.kind === "release") last = await press.release();
    else if (step.kind === "approve") {
      const before = notes.length;
      last = await press.approve();
      if (last) for (const q of await submissionsForFunder(id, conn)) if (last.message.startsWith(`${q.submission.shortId}: `)) leftOut.add(q.submission.shortId);
      // Nobody left it can give anything to: the page then says so, and Close is what remains.
      if (!last && notes.length === before) last = await press.close();
    }
    else if (step.kind === "review") last = await press.review(true);
    else if (step.kind === "close") last = await press.close();
    else if (step.kind === "remainder") last = await press.giveBack();
    else if (blockers.length === 0 && c.fundedAt) last = await press.close();
    else last = new Error(`${step.kind}, and nobody can do anything`);
    if (last && /dispute/.test(last.message)) await press.operator();
    // The panel under Close names it, and the post is in the reviewers' queue.
    if (last && /still in review/.test(last.message)) await press.review(true);
    await audit();
    pass(15 * 60_000);
  }
  must(ended, `never comes to an end; last answer: ${last?.message ?? "ok"}`);
  const text = `seed ${seed} ${winners ? `winners ${prizes!.join("+")}` : `per post, budget ${budget}`}\n${notes.join("\n")}`;
  if (problems.length > 0) throw new Error(`${problems.join(" | ")}\n${text}`);
}

const FROM = Number(process.env["WALK_FROM"] ?? 1);
const SEEDS = Number(process.env["WALK_SEEDS"] ?? 40);

it("whatever a campaign goes through, the step its page names is one the server takes, and following it ends the campaign", async () => {
  const broken: string[] = [];
  for (let seed = FROM; seed < FROM + SEEDS && broken.length < 3; seed++) await walk(seed).catch((e: Error) => broken.push(e.message));
  expect(broken).toEqual([]);
}, 600_000);
