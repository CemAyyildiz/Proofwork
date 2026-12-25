import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { horizonTxLanded } from "@/escrow/horizon";
import { txHashOf } from "@/lib/tx";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { confirmRemainderReturn, prepareRemainderReturn } from "@/services/remainder-op";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * Horizon 15 to 60 seconds behind the network. Waited for, it cannot say
 * whether a step landed; asked once, it says "not landed". The next press
 * finds the step's effect on the escrow and no transaction for it, and must
 * not take the app's own transaction for somebody else's.
 */
const FUNDER = "G_FUNDER";
const RESOLVER = "G_DR";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const funder = { pubkey: FUNDER };
const resolver = { pubkey: RESOLVER };
const CAMPAIGN = "cmp_w";
const live: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });
const HORIZON = "https://horizon.test";
const SOMEBODY_ELSE = /did not record|outside Proofwork|no remainder is recorded/;

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;
/** How far behind the network Horizon is. */
let behindMs = 0;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  behindMs = 0;
  // The app's own Horizon reader, on a Horizon that shows each ledger `behindMs` after it closed. A request takes 1.5 s.
  const landedAt = new Map<string, number>();
  const send = escrow.submit.bind(escrow);
  vi.spyOn(escrow, "submit").mockImplementation(async (xdr) => {
    const res = await send(xdr);
    landedAt.set(res.txHash, Date.now());
    return res;
  });
  const horizon = horizonTxLanded(HORIZON, {
    retryMs: 0,
    fetchImpl: (async (url: string) => {
      vi.setSystemTime(Date.now() + 1_500);
      const newest = Date.now() - behindMs;
      const path = String(url).slice(HORIZON.length);
      if (path === "/") return Response.json({ history_latest_ledger_closed_at: new Date(newest).toISOString() });
      const at = landedAt.get(path.slice("/transactions/".length));
      return at !== undefined && at <= newest ? Response.json({ successful: true }) : new Response("", { status: 404 });
    }) as typeof fetch,
  });
  vi.spyOn(escrow, "txSucceeded").mockImplementation(horizon);

  await conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "contest-1",
    title: "Contest",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "60",
    prizes: ["60", "40"],
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: FUNDER,
    disputeResolverPubkey: RESOLVER,
  });
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await close();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const signed = (op: { opId: string; unsignedXdr: string }) => ({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr });
/** The step is on the escrow, and what did it is not known yet. */
const NOT_NAMED = { details: { reason: "unresolved" }, message: expect.stringMatching(/^the escrow already shows this \w+, but Stellar's records do not show its transaction yet\. .*press again/) };
const askFund = () => prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
const askRelease = async () => (await prepareReleaseOp(CAMPAIGN, ["sub_1"], funder, escrow, conn))[0]!;
const askClose = () => prepareClose(CAMPAIGN, funder, escrow, conn);
const askReturn = () => prepareRemainderReturn(CAMPAIGN, resolver, escrow, conn);

async function untilApproved(): Promise<void> {
  await confirmFund(signed(await askFund()), actor, escrow, LIMITS, conn);
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: CAMPAIGN, contributorPubkey: "G_C1", workUrl: "https://x.com/a/status/1", status: "decided" });
  await conn.insert(decisions).values({ id: "dec_1", submissionId: "sub_1", reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: "pw:s1" });
  await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
  await approveWinners(CAMPAIGN, [{ submissionId: "sub_1", place: 1 }], funder, escrow, conn, live);
}
async function untilReleased(): Promise<void> {
  await untilApproved();
  await confirmReleaseOp(signed(await askRelease()), funder, escrow, conn);
}
async function untilClosed(): Promise<void> {
  await untilReleased();
  await confirmClose(signed(await askClose()), funder, escrow, conn);
}

/** The step goes out and lands while Horizon is 40 s behind; the page says to press again, and the answer to that press comes back. */
async function pressedAgain(ask: () => Promise<{ opId: string; unsignedXdr: string }>, confirm: (op: { opId: string; unsignedXdr: string }) => Promise<unknown>): Promise<{ hash: string; said: string }> {
  const op = await ask();
  behindMs = 40_000;
  await expect(confirm(op)).rejects.toMatchObject({ details: { reason: "unresolved" }, message: expect.stringMatching(/could not be asked whether it landed.*press again/) });
  later(5_000);
  const said = await ask().then(() => "", (e: Error) => e.message);
  // Two minutes on Horizon is level again and the button is pressed once more.
  later(120_000);
  behindMs = 0;
  await ask().catch(() => undefined);
  return { hash: txHashOf(op.unsignedXdr), said };
}

const opOf = async (kind: "fund" | "release" | "dispute" | "withdraw_remaining") => (await conn.select().from(escrowOps).where(eq(escrowOps.kind, kind)))[0];

describe("the app's own transaction, on the escrow already, while Horizon is 40 seconds behind", () => {
  it("a fund is not called somebody else's money, to be got back by closing the campaign", async () => {
    const { hash, said } = await pressedAgain(askFund, (op) => confirmFund(signed(op), actor, escrow, LIMITS, conn));
    expect(said).not.toMatch(SOMEBODY_ELSE);
    expect(await opOf("fund")).toMatchObject({ status: "confirmed", txHash: hash });
  });

  it("a release is not called one made outside Proofwork", async () => {
    await untilApproved();
    const { hash, said } = await pressedAgain(askRelease, (op) => confirmReleaseOp(signed(op), funder, escrow, conn));
    expect(said).not.toMatch(SOMEBODY_ELSE);
    expect((await conn.select().from(payouts))[0]).toMatchObject({ status: "released", releaseTxHash: hash });
  });

  it("a close is recorded with its own transaction, not as one made outside Proofwork", async () => {
    await untilReleased();
    const { hash, said } = await pressedAgain(askClose, (op) => confirmClose(signed(op), funder, escrow, conn));
    expect.soft(said).not.toMatch(SOMEBODY_ELSE);
    expect(await opOf("dispute")).toMatchObject({ status: "confirmed", txHash: hash });
  });

  it("a return is not left to the operator to record by hand", async () => {
    await untilClosed();
    const { hash, said } = await pressedAgain(askReturn, (op) => confirmRemainderReturn(signed(op), resolver, escrow, conn));
    expect(said).not.toMatch(SOMEBODY_ELSE);
    expect((await conn.select().from(campaigns))[0]?.remainderTxHash).toBe(hash);
  });
});

describe("a step the wallet sent by itself, while Horizon is 40 seconds behind", () => {
  it("a close is recorded with its own transaction once Horizon shows it, not as one made outside Proofwork", async () => {
    await untilReleased();
    const op = await askClose();
    behindMs = 40_000;
    const { txHash } = await escrow.submit(op.unsignedXdr);
    later(5_000);
    await expect(askClose()).rejects.toMatchObject(NOT_NAMED);
    expect((await conn.select().from(campaigns))[0]?.closedAt).toBeNull();
    later(60_000);
    await expect(askClose()).rejects.toMatchObject({ details: { reason: "confirmed", txHash } });
    expect(await opOf("dispute")).toMatchObject({ status: "confirmed", txHash });
  });

  it("a deploy is not built a second time", async () => {
    await conn.insert(campaigns).values({
      id: "cmp_2", slug: "contest-2", title: "Second", brief: "A brief long enough to pass validation.", rewardAmount: "10", prizes: ["10"], budget: "10",
      deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER,
    });
    const gate = { ...openGate(), limits: { ...LIMITS, maxOpenBudget: "1000" } };
    const ask = () => prepareDeploy("cmp_2", actor, escrow, gate, conn);
    const op = await ask();
    behindMs = 40_000;
    const { txHash } = await escrow.submit(op.unsignedXdr);
    later(5_000);
    const build = vi.spyOn(escrow, "buildDeploy");
    await expect(ask()).rejects.toMatchObject(NOT_NAMED);
    later(60_000);
    await expect(ask()).rejects.toMatchObject({ details: { reason: "confirmed", txHash } });
    expect(build).not.toHaveBeenCalled();
  });
});

it("a close made with another client, minutes after one prepared here, is recorded as such once that one can no longer land", async () => {
  await untilReleased();
  await askClose();
  const contractId = (await conn.select().from(campaigns))[0]!.escrowContractId!;
  await escrow.submit((await escrow.buildDispute(contractId, FUNDER, [0]))[0]!.unsignedXdr);
  later(5_000);
  await expect(askClose()).rejects.toMatchObject(NOT_NAMED);
  later(10 * 60_000);
  await expect(askClose()).rejects.toMatchObject({ details: { reason: "confirmed" }, message: expect.stringMatching(/outside Proofwork; it is recorded here now/) });
  expect(await opOf("dispute")).toMatchObject({ status: "confirmed", txHash: null });
});
