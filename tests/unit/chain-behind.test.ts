import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { AppError } from "@/lib/errors";
import { txHashOf } from "@/lib/tx";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { prepareOp, submitOp } from "@/services/escrow-ops";
import { approveForPayout, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { confirmRemainderReturn, prepareRemainderReturn } from "@/services/remainder-op";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * The escrow is read from a pool of RPC nodes, and one of them can be some
 * ledgers behind or stand still. Such a read says nothing about a transaction
 * Horizon has already reported: a step that landed is waited for, then left
 * open, and never called failed or built a second time.
 */

const FUNDER = "G_FUNDER";
const RESOLVER = "G_DR";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const funder = { pubkey: FUNDER };
const CAMPAIGN = "cmp_1";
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
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: CAMPAIGN, contributorPubkey: "G_C1", workUrl: "https://x.com/a/status/1", status: "decided" });
  await conn.insert(decisions).values({
    id: "dec_1",
    submissionId: "sub_1",
    reviewerPubkey: "G_REV",
    outcome: "PASS",
    reasonCode: "R00_PASS",
    signals: {},
    note: "",
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: "pw:s1",
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await close();
});

const campaign = async () => (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0]!;
const opsOf = (kind: "deploy" | "fund" | "release" | "dispute" | "append_milestones" | "approve" | "mark_delivered") =>
  conn.select().from(escrowOps).where(eq(escrowOps.kind, kind));
const signed = (op: { opId: string; unsignedXdr: string }) => ({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr });

const deploy = async () => (await confirmDeploy(signed(await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn)), actor, escrow, LIMITS, conn)).contractId;
const askFund = () => prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
const fund = async () => confirmFund(signed(await askFund()), actor, escrow, LIMITS, conn);
const approve = () => approveForPayout(CAMPAIGN, ["sub_1"], funder, escrow, conn, livePost);
const askRelease = async () => (await prepareReleaseOp(CAMPAIGN, ["sub_1"], funder, escrow, conn))[0]!;
const release = async () => confirmReleaseOp(signed(await askRelease()), funder, escrow, conn);
const askClose = () => prepareClose(CAMPAIGN, funder, escrow, conn);

/** What a step answers while it is open: sent, and not known to be done. */
const OPEN = { code: "CONFLICT", details: { reason: "unresolved" } };

describe("a node some ledgers behind", () => {
  it("no step of a campaign's life is called failed for it", async () => {
    // Every change to the escrow shows up only at the fourth read after it.
    escrow.lag = 3;
    await deploy();
    await fund();
    expect((await campaign()).fundedAt).toBeInstanceOf(Date);
    expect(await approve()).toMatchObject({ appended: 1, remaining: [] });
    await release();
    expect((await conn.select().from(payouts))[0]).toMatchObject({ status: "released" });
    await confirmClose(signed(await askClose()), funder, escrow, conn);
    const back = await prepareRemainderReturn(CAMPAIGN, { pubkey: RESOLVER }, escrow, conn);
    expect(back.amount).toBe("90");
    const { txHash } = await confirmRemainderReturn(signed(back), { pubkey: RESOLVER }, escrow, conn);
    expect((await campaign()).remainderTxHash).toBe(txHash);
    expect((await conn.select().from(escrowOps)).map((o) => o.status)).toEqual(Array.from({ length: 8 }, () => "confirmed"));
  });
});

describe("a node that stands still", () => {
  it("a fund that landed stays open, a second press builds nothing, and it is recorded once the node is back", async () => {
    const contractId = await deploy();
    const f = await askFund();
    escrow.lag = Infinity;
    await expect(confirmFund(signed(f), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ ...OPEN, message: expect.stringMatching(/landed on Stellar.*does not show it yet/) });
    expect((await opsOf("fund"))[0]).toMatchObject({ status: "submitted", error: expect.stringMatching(/does not show it yet/) });
    expect((await campaign()).fundedAt).toBeNull();

    // At once, not two minutes later: the open step is asked about again and nothing new is handed out.
    const build = vi.spyOn(escrow, "buildFund");
    await expect(askFund()).rejects.toMatchObject(OPEN);
    expect(build).not.toHaveBeenCalled();
    expect((await escrow.getEscrow(contractId)).balance).toBe("100");

    escrow.catchUp();
    await expect(askFund()).rejects.toMatchObject({ code: "CONFLICT", message: `fund already confirmed (tx ${txHashOf(f.unsignedXdr)})`, details: { reason: "confirmed" } });
    expect((await campaign()).fundedAt).toBeInstanceOf(Date);
    expect((await opsOf("fund"))[0]).toMatchObject({ status: "confirmed", txHash: txHashOf(f.unsignedXdr), error: null });
  });

  it("an approval that landed is not called failed, and the next press goes on without a second milestone", async () => {
    const contractId = await deploy();
    await fund();
    escrow.lag = Infinity;
    await expect(approve()).rejects.toMatchObject(OPEN);
    expect((await opsOf("append_milestones"))[0]).toMatchObject({ status: "submitted", error: expect.stringMatching(/does not show it yet/) });
    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(approve()).rejects.toMatchObject(OPEN);
    expect(append).not.toHaveBeenCalled();

    escrow.catchUp();
    await approve();
    expect(append).not.toHaveBeenCalled();
    expect((await escrow.getEscrow(contractId)).milestones.map((m) => m.approved)).toEqual([false, true]);
    expect((await conn.select().from(payouts))[0]).toMatchObject({ status: "approved", milestoneIndex: 1 });
  });

  it("a release that landed stays open; when the node is back the payout is recorded as paid", async () => {
    await deploy();
    await fund();
    await approve();
    const r = await askRelease();
    escrow.lag = Infinity;
    await expect(confirmReleaseOp(signed(r), funder, escrow, conn)).rejects.toMatchObject(OPEN);
    expect((await conn.select().from(payouts))[0]).toMatchObject({ status: "approved" });
    escrow.catchUp();
    await expect(askRelease()).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await conn.select().from(payouts))[0]).toMatchObject({ status: "released", releaseTxHash: txHashOf(r.unsignedXdr) });
  });
});

describe("a Horizon that cannot say", () => {
  const down = () => vi.spyOn(escrow, "txSucceeded").mockRejectedValue(new AppError("ESCROW", "Horizon is behind the network"));

  it("after a lost reply the step stays open; it is settled once Horizon answers", async () => {
    await deploy();
    const f = await askFund();
    const horizon = down();
    escrow.failNextSubmit("landed-then-throw");
    await expect(confirmFund(signed(f), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ ...OPEN, message: expect.stringMatching(/could not be asked/) });
    expect((await opsOf("fund"))[0]).toMatchObject({ status: "submitted" });
    // Still no answer: refused, the row untouched, nothing built.
    const build = vi.spyOn(escrow, "buildFund");
    await expect(askFund()).rejects.toMatchObject({ code: "CONFLICT", message: "could not read chain state; retry" });
    expect(build).not.toHaveBeenCalled();
    horizon.mockRestore();
    await expect(askFund()).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await campaign()).fundedAt).toBeInstanceOf(Date);
  });

  it("after the provider's own refusal the step failed: nothing went out", async () => {
    await deploy();
    const f = await askFund();
    down();
    escrow.failNextSubmit("refused");
    await expect(confirmFund(signed(f), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^Stellar did not take the transaction; nothing was changed/), details: { reason: "refused" } });
    expect((await opsOf("fund"))[0]).toMatchObject({ status: "failed", error: "the network refused the transaction" });
  });

  it("a refusal is looked up once, a lost reply is waited for", async () => {
    await deploy();
    const asked = vi.spyOn(escrow, "txSucceeded");
    for (const [mode, once] of [["refused", true], ["throw", false], ["accept-without-effect", false]] as const) {
      const f = await askFund();
      asked.mockClear();
      escrow.failNextSubmit(mode);
      await expect(confirmFund(signed(f), actor, escrow, LIMITS, conn)).rejects.toThrow();
      expect(asked.mock.calls).toEqual([[txHashOf(f.unsignedXdr), { once }]]);
    }
  });
});

describe("a transaction of an earlier try that can still land", () => {
  it("the next envelope carries its number, so only one of the two is taken", async () => {
    const contractId = await deploy();
    const first = await askFund();
    escrow.failNextSubmit("lands-late");
    await expect(confirmFund(signed(first), actor, escrow, LIMITS, conn)).rejects.toMatchObject(OPEN);
    const second = await askFund();
    expect(escrow.landLate()).toBe(1);
    await expect(confirmFund(signed(second), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/already holds .* so this fund was not sent again.*press Fund budget to record it/) });
    await expect(askFund()).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await escrow.getEscrow(contractId)).balance).toBe("100");
    expect((await opsOf("fund"))[0]).toMatchObject({ status: "confirmed", txHash: txHashOf(first.unsignedXdr) });
  });

  /** An envelope of `source` with the number after `used`, living two minutes. */
  const envelope = (source: string, used: number) =>
    new TransactionBuilder(new Account(source, String(used)), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.manageData({ name: "n", value: String(used) }))
      .setTimeout(120)
      .build()
      .toXDR();

  it("an envelope with another number is not handed out while the earlier one may land: its number was used, perhaps by itself", async () => {
    const source = Keypair.random().publicKey();
    let used = 41;
    const verify = async () => false;
    const prepare = () =>
      prepareOp({ campaignId: CAMPAIGN, kind: "fund", keyParts: ["fund", "x"], build: async () => ({ unsignedXdr: envelope(source, used) }), verify, onConfirmed: async () => {} }, escrow, conn);
    const first = await prepare();
    vi.spyOn(escrow, "submit").mockRejectedValueOnce(new Error("send-transaction timed out"));
    await expect(submitOp({ campaignId: CAMPAIGN, opId: first.opId, signedXdr: first.unsignedXdr, expectedKind: "fund", verify }, escrow, conn)).rejects.toMatchObject(OPEN);

    // Horizon does not know it, but the wallet's next number is past it.
    used = 42;
    await expect(prepare()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/earlier transaction .* in a few minutes/), details: { reason: "unresolved" } });
    expect((await opsOf("fund"))[0]).toMatchObject({ status: "submitted", error: expect.stringMatching(/was sent, but Stellar does not show it yet/), payload: { unsignedHash: txHashOf(first.unsignedXdr) } });

    // Same number: at most one of the two can land. Past its life: Horizon's no is final.
    used = 41;
    await expect(prepare()).resolves.toMatchObject({ opId: first.opId });
    used = 42;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
    await expect(prepare()).resolves.toMatchObject({ opId: first.opId });
  });
});
