import { describe, expect, it } from "vitest";
import { goLiveRefusal } from "@/domain/go-live";
import { equalSplit, MAX_PRIZES, prizeSum } from "@/domain/prizes";
import {
  campaignStage,
  closeBlockers,
  countSubmissions,
  escrowFacts,
  isReadyToPay,
  leftOver,
  NO_ESCROW_FACTS,
  NO_SUBMISSIONS,
  nextStep,
  nothingLeft,
  placesFree,
  type CountRow,
  type StageFields,
  type SubmissionCounts,
  winnerWindow,
  withUnrecorded,
} from "@/domain/campaign-status";

const NOW = new Date("2026-10-14T12:00:00Z");
const FUTURE = new Date("2026-10-20T12:00:00Z");
const PAST = new Date("2026-10-05T20:59:00Z");
const TX = "a".repeat(64);

type Fields = StageFields & Parameters<typeof nextStep>[1];
const base: Fields = { escrowContractId: null, fundedAt: null, closedAt: null, remainderTxHash: null, deadlineAt: FUTURE, budget: "100.0000000", rewardAmount: "10.0000000", prizes: null, founderSealedReview: false, disputeResolverPubkey: "G_RESOLVER" };
const deployed: Fields = { ...base, escrowContractId: "C1" };
const funded: Fields = { ...base, escrowContractId: "C1", fundedAt: PAST };
const ended: Fields = { ...funded, deadlineAt: PAST };

const counts = (over: Partial<SubmissionCounts> = {}): SubmissionCounts => ({ ...NO_SUBMISSIONS, ...over });

describe("campaignStage", () => {
  it("walks draft → awaiting funding → open", () => {
    expect(campaignStage(base, counts(), NOW)).toBe("draft");
    expect(campaignStage({ ...base, escrowContractId: "C1" }, counts(), NOW)).toBe("awaiting_funding");
    expect(campaignStage(funded, counts({ inReview: 3 }), NOW)).toBe("open");
  });

  it("is reviewing and paying after the deadline while anything waits on review, approval or release, never open", () => {
    expect(campaignStage(ended, counts({ inReview: 1 }), NOW)).toBe("reviewing_and_paying");
    expect(campaignStage(ended, counts({ readyToPay: 1 }), NOW)).toBe("reviewing_and_paying");
    expect(campaignStage(ended, counts({ awaitingSignature: 2 }), NOW)).toBe("reviewing_and_paying");
  });

  it("is ready to close after the deadline with nothing pending, and exactly at the deadline", () => {
    expect(campaignStage(ended, counts({ total: 3, paid: 2, rejected: 1 }), NOW)).toBe("ready_to_close");
    expect(campaignStage({ ...funded, deadlineAt: NOW }, counts(), NOW)).toBe("ready_to_close");
  });

  it("is closed awaiting return until the remainder tx is recorded, then settled", () => {
    const closed = { ...ended, closedAt: NOW };
    expect(campaignStage(closed, counts(), NOW)).toBe("closed_awaiting_return");
    expect(campaignStage({ ...closed, remainderTxHash: TX }, counts(), NOW)).toBe("settled");
  });

  it("is settled when closed with the whole budget paid out: nothing is left to return", () => {
    const closed = { ...ended, closedAt: NOW, budget: "10.5000000" };
    expect(campaignStage(closed, counts({ paid: 2, total: 2, paidAmount: "10.5" }), NOW)).toBe("settled");
    expect(nextStep("settled", closed, counts(), NOW)).toEqual({ kind: "done", owner: null });
    // Paid in full but still open is not settled: settlement starts at close.
    expect(campaignStage({ ...ended, budget: "10.5" }, counts({ paid: 2, total: 2, paidAmount: "10.5" }), NOW)).toBe("ready_to_close");
  });

  it("counts less than one cent left as nothing left: three equal prizes out of 100 settle the campaign at close", () => {
    const closed = { ...ended, closedAt: NOW, budget: "100" };
    const split = prizeSum(equalSplit("100", 3));
    expect(split).toBe("99.9999999");
    const paidUp = counts({ paid: 3, total: 3, paidAmount: split });
    expect(campaignStage(closed, paidUp, NOW)).toBe("settled");
    expect(nextStep("settled", closed, paidUp, NOW)).toEqual({ kind: "done", owner: null });
    // From one cent up there is a remainder, and it is returned.
    expect(nothingLeft(closed, counts({ paidAmount: "99.9900001" }))).toBe(true);
    expect(nothingLeft(closed, counts({ paidAmount: "99.99" }))).toBe(false);
    expect(campaignStage(closed, counts({ paid: 3, total: 3, paidAmount: "99.99" }), NOW)).toBe("closed_awaiting_return");
    // A tiny budget nobody was paid from is not used up.
    expect(nothingLeft({ ...closed, budget: "0.005" }, counts())).toBe(false);
  });

  it("is abandoned when closed without ever being funded", () => {
    expect(campaignStage({ ...base, escrowContractId: "C1", closedAt: NOW }, counts(), NOW)).toBe("abandoned");
  });

  it("waits for the return of what a never funded escrow held, once it was closed on chain for it", () => {
    const closed = { ...base, escrowContractId: "C1", closedAt: NOW };
    const with_ = (over: Partial<SubmissionCounts["escrow"]>) => counts({ escrow: { ...NO_ESCROW_FACTS, closedOnChain: true, ...over } });
    expect(campaignStage(closed, with_({ held: "20" }), NOW)).toBe("closed_awaiting_return");
    // Not read at the close: it was closed on chain because it held money.
    expect(campaignStage(closed, with_({}), NOW)).toBe("closed_awaiting_return");
    expect(campaignStage(closed, with_({ held: "0.0099999" }), NOW)).toBe("abandoned");
    expect(campaignStage({ ...closed, remainderTxHash: TX }, with_({ held: "20" }), NOW)).toBe("settled");
  });

  it("goes by what the escrow held at the close, when that is known", () => {
    const closed = { ...ended, closedAt: NOW, budget: "100" };
    const at = (held: string | null, paidAmount: string, elsewhere = "0") => counts({ paidAmount, escrow: { ...NO_ESCROW_FACTS, closedOnChain: true, held, elsewhere } });
    // Somebody sent the escrow money of their own: the budget is used up and something is left all the same.
    expect(campaignStage(closed, at("1", "100"), NOW)).toBe("closed_awaiting_return");
    expect(campaignStage(closed, at("0", "100"), NOW)).toBe("settled");
    // A settled dispute sent part of the budget to somebody else.
    expect(campaignStage(closed, at("0", "60", "40"), NOW)).toBe("settled");
    expect(campaignStage(closed, at(null, "60", "40"), NOW)).toBe("settled");
    expect(campaignStage(closed, at("30", "60", "10"), NOW)).toBe("closed_awaiting_return");
    // Empty, and the records do not say where the money went: a transaction made outside still has to be recorded.
    expect(campaignStage(closed, at("0", "60"), NOW)).toBe("closed_awaiting_return");
  });

  it("keeps a draft or unfunded campaign past its deadline in its own stage", () => {
    expect(campaignStage({ ...base, deadlineAt: PAST }, counts(), NOW)).toBe("draft");
    expect(campaignStage({ ...base, escrowContractId: "C1", deadlineAt: PAST }, counts(), NOW)).toBe("awaiting_funding");
  });

  it("never shows a stage the chain-confirmed columns do not support: no funded_at, no open or later", () => {
    // Counts and the deadline alone never move a campaign past funding.
    for (const c of [counts({ paid: 2, total: 2 }), counts({ inReview: 1 }), counts()]) {
      expect(campaignStage({ ...base, escrowContractId: "C1", deadlineAt: PAST }, c, NOW)).toBe("awaiting_funding");
    }
    // A closed campaign without a remainder tx is never settled.
    expect(campaignStage({ ...ended, closedAt: NOW }, counts({ paid: 1, total: 1 }), NOW)).toBe("closed_awaiting_return");
  });
});

const row = (status: CountRow["status"], payoutStatus: CountRow["payoutStatus"] = null, payoutAmount: string | null = payoutStatus ? "5" : null): CountRow => ({
  status,
  payoutStatus,
  payoutAmount,
});

describe("countSubmissions", () => {
  it("counts every bucket and sums paid money", () => {
    const c = countSubmissions([
      row("pending"),
      row("appealed"),
      row("rejected"),
      row("decided"),
      row("decided", "milestone_added"),
      row("decided", "delivered"),
      row("decided", "approved"),
      row("paid", "released", "5"),
      row("paid", "released", "2.5"),
    ]);
    expect(c).toEqual({ total: 9, inReview: 2, rejected: 1, readyToPay: 3, unfinished: 2, awaitingSignature: 1, payable: 4, unpaid: 0, lost: 0, unrecorded: 0, paid: 2, unreviewed: 0, blocked: 0, paidAmount: "7.5", paused: false, escrow: NO_ESCROW_FACTS });
  });

  it("counts a payout settled on the escrow without paying the contributor as unpaid for good, open or closed", () => {
    for (const closed of [false, true]) {
      expect(countSubmissions([row("decided", "failed", "5")], null, closed)).toMatchObject({ unpaid: 1, lost: 1, readyToPay: 0, unfinished: 0, payable: 0, paid: 0, paidAmount: "0" });
    }
    // Its place stays taken: the milestone that held it is gone from the pool.
    expect(countSubmissions([row("decided", "failed", "50"), row("decided")], { places: 1, picking: true })).toMatchObject({ unpaid: 2, lost: 1, readyToPay: 0 });
  });

  it("has nothing ready to pay once the campaign is closed: a pass left over was not paid", () => {
    // The approve route refuses a closed campaign.
    const c = countSubmissions([row("decided"), row("decided", "failed"), row("paid", "released", "5"), row("rejected")], null, true);
    expect(c).toMatchObject({ total: 4, readyToPay: 0, payable: 0, unpaid: 2, paid: 1, rejected: 1 });
    const winners = countSubmissions([row("decided"), row("decided"), row("paid", "released", "50")], { places: 3, picking: true }, true);
    expect(winners).toMatchObject({ readyToPay: 0, payable: 0, unpaid: 2, paid: 1 });
  });

  it("asks nothing of the funder for a payout that is still open in the records of a closed campaign: the close was taken because it is over on the escrow", () => {
    const rows = [row("decided", "delivered"), row("decided", "approved"), row("paid", "released", "5")];
    const over = { unrecorded: 2, readyToPay: 0, unfinished: 0, awaitingSignature: 0, payable: 0, unpaid: 0, paid: 1 };
    expect(countSubmissions(rows, null, true)).toMatchObject(over);
    // The same once its close was sent, which nobody recorded yet.
    expect(countSubmissions(rows, null, false, { escrow: { ...NO_ESCROW_FACTS, sent: "close" } })).toMatchObject(over);
    expect(countSubmissions(rows)).toMatchObject({ unrecorded: 0, readyToPay: 1, unfinished: 1, awaitingSignature: 1, payable: 2 });
  });

  it("asks nothing of the funder for the payouts of an open campaign that the escrow shows as over, and leaves the others", () => {
    const window = { places: 5, picking: true };
    const rows = [row("decided", "delivered"), row("decided", "milestone_added"), row("decided", "approved"), row("decided", "approved"), row("decided")];
    const recorded = countSubmissions(rows, window);
    const seen = withUnrecorded(recorded, ["delivered", "approved"], "40");
    expect(seen).toEqual({ ...recorded, unrecorded: 2, readyToPay: 2, unfinished: 1, awaitingSignature: 1, payable: 3, escrow: { ...NO_ESCROW_FACTS, held: "40" } });
    // What it holds is what is left: the records do not know what those payouts took out.
    expect([leftOver(ended, recorded), leftOver(ended, seen)]).toEqual(["100", "40"]);
    // Their places stay taken, and nothing of them holds the close up.
    expect(placesFree(["1", "1", "1", "1", "1"], seen)).toBe(1);
    const held = { payoutLockUntil: null, deadlineAt: PAST, prizes: ["1", "1", "1", "1", "1"] };
    expect(closeBlockers("reviewing_and_paying", held, withUnrecorded(countSubmissions([row("decided", "approved")], window), ["approved"], "99"), NOW)).toEqual([]);
  });

  it("counts a pass as not paid once a close was sent, recorded or not: the server approves nothing after it", () => {
    const escrow = { ...NO_ESCROW_FACTS, sent: "close" as const };
    expect(countSubmissions([row("decided"), row("paid", "released", "5")], null, false, { escrow })).toMatchObject({ readyToPay: 0, payable: 0, unpaid: 1, paid: 1 });
    expect(countSubmissions([row("decided")], { places: 3, picking: true }, false, { escrow })).toMatchObject({ readyToPay: 0, payable: 0, unpaid: 1, lost: 0 });
  });

  it("is all zero for no submissions", () => {
    expect(countSubmissions([])).toEqual(NO_SUBMISSIONS);
    expect(NO_SUBMISSIONS).toMatchObject({ total: 0, inReview: 0, readyToPay: 0, paid: 0, paidAmount: "0" });
  });
});

describe("what is left of a campaign's money", () => {
  const op = (kind: "dispute" | "resolve", payload: Record<string, unknown>, status: "confirmed" | "failed" = "confirmed") => ({ kind, status, payload });

  it("reads from the confirmed close and settlements what the escrow held and what went to somebody else", () => {
    const closed = { ...ended, closedAt: NOW };
    expect(escrowFacts([], closed)).toEqual(NO_ESCROW_FACTS);
    expect(escrowFacts([op("dispute", { milestoneIndex: 0, held: "12.5" }), op("resolve", { milestoneIndex: 2, elsewhere: "10" }), op("resolve", { milestoneIndex: 3, elsewhere: "0.5" }), op("resolve", { milestoneIndex: 4 })], closed)).toEqual({
      ...NO_ESCROW_FACTS,
      elsewhere: "10.5",
      closedOnChain: true,
      held: "12.5",
    });
    // One that is not confirmed is none; an old close says nothing of the balance.
    expect(escrowFacts([op("dispute", { held: "5" }, "failed"), op("resolve", { elsewhere: "5" }, "failed")], closed)).toEqual(NO_ESCROW_FACTS);
    expect(escrowFacts([op("dispute", {})], closed)).toEqual({ ...NO_ESCROW_FACTS, closedOnChain: true });
  });

  it("is the budget less what was paid and what a settlement sent elsewhere, until the close says what the escrow held", () => {
    const m = (over: Partial<SubmissionCounts["escrow"]>, paidAmount = "30") => counts({ paidAmount, escrow: { ...NO_ESCROW_FACTS, ...over } });
    expect(leftOver(ended, m({}))).toBe("70");
    expect(leftOver(ended, m({ elsewhere: "20" }))).toBe("50");
    expect(leftOver(ended, m({ elsewhere: "20", closedOnChain: true, held: "51" }))).toBe("51");
    // Never below zero, and an escrow that was never funded has nothing of the budget.
    expect(leftOver(ended, m({ elsewhere: "90" }))).toBe("0");
    expect(leftOver({ ...ended, fundedAt: null }, m({}, "0"))).toBe("0");
  });
});

describe("a deploy, fund or close that was sent and is not recorded", () => {
  type Op = Parameters<typeof escrowFacts>[0][number];
  const op = (kind: Op["kind"], status: Op["status"]): Op => ({ kind, status, payload: {} });
  const sent = (c: Fields, ...ops: Op[]) => escrowFacts(ops, c).sent;

  it("is the one the campaign still waits for: a deploy without an escrow, a fund without a budget in it", () => {
    expect(sent(base, op("deploy", "submitted"))).toBe("deploy");
    expect(sent(deployed, op("deploy", "confirmed"), op("fund", "submitted"))).toBe("fund");
    // On Stellar, and the campaign's own row was not written after it: the same press writes it.
    expect(sent(deployed, op("deploy", "confirmed"), op("fund", "confirmed"))).toBe("fund");
    for (const status of ["intent", "failed"] as const) expect(sent(deployed, op("deploy", "confirmed"), op("fund", status))).toBeNull();
    expect(sent(deployed, op("deploy", "confirmed"))).toBeNull();
    expect(sent(funded, op("deploy", "confirmed"), op("fund", "confirmed"))).toBeNull();
    expect(sent({ ...deployed, closedAt: NOW }, op("fund", "submitted"))).toBeNull();
  });

  it("is a close that went out while the campaign is open here, funded or not, and none that was only prepared or failed", () => {
    for (const c of [deployed, funded, ended]) {
      for (const status of ["submitted", "confirmed"] as const) {
        expect(sent(c, op("deploy", "confirmed"), op("fund", "confirmed"), op("dispute", status))).toBe("close");
        // The rows come in no order.
        expect(sent(c, op("dispute", status), op("fund", "confirmed"), op("deploy", "confirmed"))).toBe("close");
      }
    }
    for (const status of ["intent", "failed"] as const) expect(sent(funded, op("dispute", status))).toBeNull();
    for (const status of ["submitted", "confirmed"] as const) {
      expect(sent({ ...ended, closedAt: NOW }, op("dispute", status))).toBeNull();
      // Neither a settled prize nor a return is the close.
      for (const kind of ["resolve", "withdraw_remaining"] as const) expect(sent(ended, op(kind, status))).toBeNull();
    }
  });

  it("waits on the funder, whose press looks it up, whatever the deadline or a block says", () => {
    const step = (c: Fields, kind: "deploy" | "fund", over: Partial<SubmissionCounts> = {}) => {
      const n = counts({ ...over, escrow: { ...NO_ESCROW_FACTS, sent: kind } });
      return nextStep(campaignStage(c, n, NOW), c, n, NOW);
    };
    for (const over of [{}, { paused: true }]) {
      for (const deadlineAt of [FUTURE, PAST]) {
        expect(step({ ...base, deadlineAt }, "deploy", over)).toEqual({ kind: "deploy", owner: "funder", sent: true });
        expect(step({ ...deployed, deadlineAt }, "fund", over)).toEqual({ kind: "fund", owner: "funder", sent: true });
      }
    }
  });
});

describe("a block", () => {
  const pass = row("decided");
  const window = { places: 2, picking: true };

  it("keeps a contributor's pass from every count that asks the funder for something, and leaves a payout already started alone", () => {
    const barred: CountRow = { ...pass, blocked: true };
    expect(countSubmissions([barred, pass], window)).toMatchObject({ readyToPay: 1, payable: 1, blocked: 1, unpaid: 0 });
    expect(countSubmissions([barred, pass])).toMatchObject({ readyToPay: 1, payable: 1, blocked: 1 });
    expect(countSubmissions([{ ...row("decided", "delivered"), blocked: true }, { ...row("decided", "approved"), blocked: true }], window)).toMatchObject({ readyToPay: 1, unfinished: 1, awaitingSignature: 1, blocked: 0 });
    // Nothing to do but close, and after the close or once every place is given it is a pass like the others.
    expect(campaignStage(ended, countSubmissions([barred], window), NOW)).toBe("ready_to_close");
    expect(countSubmissions([barred], window, true)).toMatchObject({ blocked: 0, unpaid: 1 });
    expect(countSubmissions([barred, row("paid", "released"), row("paid", "released")], window)).toMatchObject({ blocked: 0, unpaid: 1 });
  });

  it("of the funder's own wallet stops everything new: no prize, no start, no call for posts", () => {
    const paused = (rows: CountRow[]) => countSubmissions(rows, window, false, { paused: true });
    const step = (c: Fields, n: SubmissionCounts) => nextStep(campaignStage(c, n, NOW), c, n, NOW);
    expect(paused([pass, pass])).toMatchObject({ readyToPay: 0, payable: 0, blocked: 2, paused: true });
    expect(step(ended, paused([pass]))).toEqual({ kind: "close", owner: "funder" });
    for (const c of [base, { ...base, escrowContractId: "C1" }, funded]) expect(step(c, paused([]))).toEqual({ kind: "paused", owner: null });
    // What was already given is still finished and released, and a post sent in is still reviewed.
    expect(step(ended, paused([row("decided", "approved"), pass]))).toEqual({ kind: "release", count: 1, owner: "funder" });
    expect(step(ended, paused([row("decided", "delivered")]))).toMatchObject({ kind: "approve", finish: true });
    expect(step(funded, paused([row("pending")]))).toEqual({ kind: "review", count: 1, owner: "reviewer", noPrize: true });
  });
});

describe("isReadyToPay", () => {
  it("is only a passed submission whose payout has not reached approval", () => {
    expect(isReadyToPay({ status: "decided", payoutStatus: null })).toBe(true);
    expect(isReadyToPay({ status: "decided", payoutStatus: "delivered" })).toBe(true);
    expect(isReadyToPay({ status: "decided", payoutStatus: "failed" })).toBe(false);
    expect(isReadyToPay({ status: "decided", payoutStatus: "approved" })).toBe(false);
    expect(isReadyToPay({ status: "paid", payoutStatus: "released" })).toBe(false);
    expect(isReadyToPay({ status: "rejected", payoutStatus: null })).toBe(false);
    expect(isReadyToPay({ status: "pending", payoutStatus: null })).toBe(false);
  });
});

describe("nextStep", () => {
  const step = (c: Fields, n: SubmissionCounts) => nextStep(campaignStage(c, n, NOW), c, n, NOW);

  it("asks the funder to deploy, then fund", () => {
    expect(step(base, counts())).toEqual({ kind: "deploy", owner: "funder" });
    expect(step({ ...base, escrowContractId: "C1" }, counts())).toEqual({ kind: "fund", owner: "funder" });
  });

  it("does not nudge a draft or unfunded campaign past its deadline to deploy or fund", () => {
    expect(step({ ...base, deadlineAt: PAST }, counts())).toEqual({ kind: "expired", owner: null });
    expect(step({ ...base, escrowContractId: "C1", deadlineAt: PAST }, counts())).toEqual({ kind: "expired", owner: null });
  });

  it.each<[string, Partial<Fields>]>([
    ["a founder-sealed campaign", { founderSealedReview: true }],
    ["a campaign with more prizes than one escrow can pay", { prizes: Array<string>(MAX_PRIZES + 1).fill("5") }],
    ["a campaign that pays more posts than one escrow can", { rewardAmount: "9.0909090" }],
    ["a campaign whose budget can arrive too short for its last prize", { budget: "0.4100000", prizes: ["0.21", "0.2"] }],
    ["a campaign that names a resolver key the site no longer uses", { disputeResolverPubkey: "G_OLD" }],
  ])("has none for %s that is not funded: the server deploys and funds it no more", (_, over) => {
    const site = { resolver: "G_RESOLVER" };
    for (const c of [base, deployed]) {
      const old = { ...c, ...over };
      const barred = { kind: "barred", owner: null, why: goLiveRefusal(old, "G_RESOLVER") };
      expect(barred.why).toMatch(/can no longer be deployed or funded/);
      expect(step(old, counts(site))).toEqual(barred);
      expect(step(old, counts({ ...site, paused: true }))).toEqual(barred);
      expect(step({ ...old, deadlineAt: PAST }, counts(site))).toEqual({ kind: "expired", owner: null });
      // One that was sent before can still have landed.
      const sent = c.escrowContractId ? "fund" : "deploy";
      expect(step(old, counts({ ...site, escrow: { ...NO_ESCROW_FACTS, sent } }))).toEqual({ kind: sent, owner: "funder", sent: true });
      expect(step(c, counts(site))).toEqual({ kind: sent, owner: "funder" });
    }
    // Once it is funded, the rules for a new one say nothing any more.
    expect(step({ ...ended, ...over }, counts(site))).toEqual({ kind: "close", owner: "funder" });
  });

  it("has none for a funder who lost the funder role before the campaign was funded: a new deploy or fund needs it", () => {
    for (const c of [base, deployed]) {
      expect(step(c, counts({ revoked: true }))).toEqual({ kind: "revoked", owner: null });
      expect(step(c, counts({ revoked: true, paused: true }))).toEqual({ kind: "paused", owner: null });
      expect(step({ ...c, deadlineAt: ended.deadlineAt }, counts({ revoked: true }))).toEqual({ kind: "expired", owner: null });
      const sent = c.escrowContractId ? "fund" : "deploy";
      expect(step(c, counts({ revoked: true, escrow: { ...NO_ESCROW_FACTS, sent } }))).toEqual({ kind: sent, owner: "funder", sent: true });
    }
    // What it funded it still runs to the end.
    expect(step(ended, counts({ revoked: true, total: 1, awaitingSignature: 1 }))).toMatchObject({ kind: "release", owner: "funder" });
    expect(step(ended, counts({ revoked: true }))).toEqual({ kind: "close", owner: "funder" });
  });

  it("leaves the posts of a founder-sealed campaign to its funder: no reviewer's queue has them", () => {
    expect(step({ ...ended, founderSealedReview: true }, counts({ inReview: 2 }))).toEqual({ kind: "review", count: 2, owner: "funder" });
  });

  it("open with nothing pending: share the link, the contributors' move", () => {
    expect(step(funded, counts())).toEqual({ kind: "share", owner: "contributors" });
    expect(step(funded, counts({ total: 2, paid: 2 }))).toEqual({ kind: "collect", owner: "contributors" });
  });

  it("puts release before approve before review, with whose step it is", () => {
    expect(step(funded, counts({ awaitingSignature: 2, readyToPay: 1, inReview: 4 }))).toEqual({ kind: "release", count: 2, owner: "funder" });
    expect(step(funded, counts({ readyToPay: 1, inReview: 4 }))).toEqual({ kind: "approve", count: 1, owner: "funder" });
    expect(step(ended, counts({ inReview: 1 }))).toEqual({ kind: "review", count: 1, owner: "reviewer" });
    expect(step(ended, counts({ awaitingSignature: 2 }))).toEqual({ kind: "release", count: 2, owner: "funder" });
  });

  it("knows a review after which no place is left to give: each one is held by a prize paid, approved, started or lost", () => {
    const contest: Fields = { ...ended, prizes: ["40", "30", "20", "10"] };
    const held = { inReview: 1, paid: 1, lost: 1, awaitingSignature: 0, unfinished: 0 };
    expect(step(contest, counts({ ...held, paid: 3 }))).toEqual({ kind: "review", count: 1, owner: "reviewer", noPrize: true });
    expect(step(contest, counts({ ...held, paid: 2 }))).toEqual({ kind: "review", count: 1, owner: "reviewer" });
    // A per-post campaign has no places to run out of.
    expect(step(ended, counts({ ...held, paid: 40 }))).toEqual({ kind: "review", count: 1, owner: "reviewer" });
  });

  it("asks the funder to close an ended campaign with nothing pending", () => {
    expect(step(ended, counts({ total: 5, paid: 3, rejected: 2 }))).toEqual({ kind: "close", owner: "funder" });
    expect(step(ended, counts())).toEqual({ kind: "close", owner: "funder" });
  });

  it("puts a close that was sent and is not recorded before every other step, funded or not", () => {
    const sent = counts({ inReview: 1, readyToPay: 2, awaitingSignature: 1, escrow: { ...NO_ESCROW_FACTS, sent: "close" } });
    for (const c of [funded, ended, { ...base, escrowContractId: "C1" }, { ...base, escrowContractId: "C1", deadlineAt: PAST }]) {
      expect(step(c, sent)).toEqual({ kind: "close", owner: "funder", sent: true });
      expect(step(c, { ...sent, paused: true })).toEqual({ kind: "close", owner: "funder", sent: true });
    }
    // Recorded, it is the resolver's turn.
    expect(step({ ...ended, closedAt: NOW }, { ...sent, escrow: NO_ESCROW_FACTS })).toEqual({ kind: "remainder", owner: "resolver" });
  });

  it("waits on the resolver after close and is done once settled or abandoned", () => {
    expect(step({ ...ended, closedAt: NOW }, counts())).toEqual({ kind: "remainder", owner: "resolver" });
    expect(step({ ...ended, closedAt: NOW, remainderTxHash: TX }, counts())).toEqual({ kind: "done", owner: null });
    expect(step({ ...base, escrowContractId: "C1", closedAt: NOW }, counts())).toEqual({ kind: "done", owner: null });
  });
});

describe("closeBlockers", () => {
  const free = { payoutLockUntil: null };

  it("lists the lease, review, unfinished and unreleased payouts, typed", () => {
    const held = { payoutLockUntil: new Date(NOW.getTime() + 60_000) };
    expect(closeBlockers("reviewing_and_paying", held, counts({ inReview: 1, unfinished: 2, awaitingSignature: 3 }), NOW)).toEqual([
      { kind: "lease" },
      { kind: "review", count: 1 },
      { kind: "unfinished", count: 2 },
      { kind: "release", count: 3 },
    ]);
  });

  it("blocks on a live lease alone, and not on one that has lapsed", () => {
    expect(closeBlockers("ready_to_close", { payoutLockUntil: new Date(NOW.getTime() + 1) }, counts(), NOW)).toEqual([{ kind: "lease" }]);
    expect(closeBlockers("ready_to_close", { payoutLockUntil: NOW }, counts(), NOW)).toEqual([]);
  });

  it("does not block on passes the funder chose not to pay", () => {
    expect(closeBlockers("reviewing_and_paying", free, counts({ readyToPay: 4 }), NOW)).toEqual([]);
  });

  it("does not keep the funder from a close that was sent: pressing Close only looks it up", () => {
    const sent = counts({ total: 2, inReview: 1, unfinished: 1, awaitingSignature: 1, escrow: { ...NO_ESCROW_FACTS, sent: "close" } });
    const contest = { payoutLockUntil: new Date(NOW.getTime() + 60_000), prizes: ["50"], deadlineAt: FUTURE };
    expect(closeBlockers("open", contest, sent, NOW)).toEqual([]);
    expect(closeBlockers("open", contest, { ...sent, escrow: NO_ESCROW_FACTS }, NOW)).toHaveLength(5);
  });

  it("is empty for a stage that cannot be closed", () => {
    for (const s of ["draft", "awaiting_funding", "closed_awaiting_return", "settled", "abandoned"] as const) {
      expect(closeBlockers(s, free, counts({ inReview: 1 }), NOW)).toEqual([]);
    }
  });
});

describe("winner campaign counts", () => {
  const pass: CountRow = { status: "decided", payoutStatus: null, payoutAmount: null };
  const started: CountRow = { status: "decided", payoutStatus: "delivered", payoutAmount: "50" };
  const released: CountRow = { status: "paid", payoutStatus: "released", payoutAmount: "50" };

  it("a per-post campaign has no window", () => {
    expect(winnerWindow({ prizes: null, deadlineAt: FUTURE }, NOW)).toBeNull();
    expect(winnerWindow({ prizes: ["50", "30"], deadlineAt: FUTURE }, NOW)).toEqual({ places: 2, picking: false });
    expect(winnerWindow({ prizes: ["50", "30"], deadlineAt: PAST }, NOW)).toEqual({ places: 2, picking: true });
  });

  it("before the deadline no pass is ready to pay, so the funder is not asked to approve", () => {
    const c = countSubmissions([pass, pass], { places: 3, picking: false });
    expect(c.readyToPay).toBe(0);
    expect(nextStep(campaignStage(funded, c, NOW), funded, c, NOW)).toMatchObject({ kind: "collect" });
  });

  it("after the deadline passes are ready while a place is free; once every place is given the rest are not selected", () => {
    expect(countSubmissions([pass, pass, pass], { places: 2, picking: true }).readyToPay).toBe(3);
    const full = countSubmissions([released, started, pass, pass], { places: 2, picking: true });
    expect(full).toMatchObject({ readyToPay: 1, unfinished: 1, paid: 1 });
    const done = countSubmissions([released, released, pass], { places: 2, picking: true });
    expect(done.readyToPay).toBe(0);
    expect(campaignStage(ended, done, NOW)).toBe("ready_to_close");
  });

  it("counts as payable no more passes than there are places to give", () => {
    // Twenty eligible posts for three places: three can be paid, not twenty.
    const many = countSubmissions(Array.from({ length: 20 }, () => pass), { places: 3, picking: true });
    expect(many).toMatchObject({ readyToPay: 20, payable: 3, unpaid: 0 });
    const some = countSubmissions([released, started, pass, pass, pass], { places: 3, picking: true });
    expect(some).toMatchObject({ readyToPay: 4, payable: 2 });
    expect(countSubmissions([pass], { places: 3, picking: true }).payable).toBe(1);
  });

  it("calls the passes left over unpaid once every place is given, not before", () => {
    expect(countSubmissions([released, released, pass], { places: 2, picking: true })).toMatchObject({ unpaid: 1, payable: 0 });
    expect(countSubmissions([pass, pass], { places: 2, picking: false })).toMatchObject({ unpaid: 0, payable: 0 });
  });

  it("asks the reviewer first while a post is undecided after the deadline: no place can be given before", () => {
    const pending = row("pending");
    const c = countSubmissions([pass, pending], { places: 2, picking: true });
    expect(c).toMatchObject({ inReview: 1, readyToPay: 0, payable: 0 });
    // Waiting for a place is not the same as having lost it.
    expect(c.unpaid).toBe(0);
    expect(nextStep(campaignStage(ended, c, NOW), ended, c, NOW)).toEqual({ kind: "review", count: 1, owner: "reviewer" });
    // The row order does not matter.
    expect(countSubmissions([pending, pass], { places: 2, picking: true })).toEqual(c);
    // A payout already started on chain is the funder's to finish, review or not.
    const mixed = countSubmissions([started, pass, pending], { places: 3, picking: true });
    expect(mixed).toMatchObject({ readyToPay: 1, unfinished: 1, payable: 1, unpaid: 0 });
    expect(nextStep(campaignStage(ended, mixed, NOW), ended, mixed, NOW)).toEqual({ kind: "approve", count: 1, owner: "funder", finish: true });
    // Every place given: the pass left over did lose it, even while a post is in review.
    expect(countSubmissions([released, pass, pending], { places: 1, picking: true })).toMatchObject({ unpaid: 1 });
  });

  it("stops waiting for a sealed review that can no longer happen, and never calls the post passed or rejected", () => {
    const lapsed: CountRow = { ...row("pending"), reviewLapsed: true };
    const c = countSubmissions([pass, lapsed], { places: 2, picking: true });
    expect(c).toMatchObject({ total: 2, inReview: 0, unreviewed: 1, readyToPay: 1, rejected: 0 });
    expect(nextStep(campaignStage(ended, c, NOW), ended, c, NOW)).toMatchObject({ kind: "approve", owner: "funder" });
    expect(closeBlockers("ready_to_close", { payoutLockUntil: null, deadlineAt: PAST, prizes: ["5"] }, countSubmissions([lapsed], { places: 1, picking: true }), NOW)).toEqual([]);
  });

  it("a per-post campaign counts as before", () => {
    expect(countSubmissions([pass, pass, released]).readyToPay).toBe(2);
    expect(countSubmissions([pass, pass, released], null)).toEqual(countSubmissions([pass, pass, released]));
  });
});

describe("closeBlockers on a winner campaign", () => {
  const open = { payoutLockUntil: null, deadlineAt: FUTURE };
  it("blocks Close before the deadline, not after, and never for a per-post campaign", () => {
    expect(closeBlockers("open", { ...open, prizes: ["50", "30"] }, counts({ total: 1, rejected: 1 }), NOW)).toEqual([{ kind: "deadline" }]);
    expect(closeBlockers("ready_to_close", { ...open, deadlineAt: PAST, prizes: ["50", "30"] }, counts(), NOW)).toEqual([]);
    expect(closeBlockers("open", { ...open, prizes: null }, counts(), NOW)).toEqual([]);
  });

  it("does not block Close before the deadline while nobody has submitted", () => {
    expect(closeBlockers("open", { ...open, prizes: ["50", "30"] }, counts(), NOW)).toEqual([]);
  });
});
