import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, escrowOps, payouts, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { AppError } from "@/lib/errors";
import { idempotencyKey } from "@/lib/ids";
import { log } from "@/lib/logger";
import { txHashOf } from "@/lib/tx";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { prepareOp, recordServerOp, STALE_SUBMITTED_MS, submitOp, type RecordSend } from "@/services/escrow-ops";
import { confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

const FUNDER = "G_FUNDER";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const CAMPAIGN = "cmp_1";
/** What a step answers whose transaction is over without a change: the page says so and does not warn that it may be on chain. */
const REFUSED = { code: "CONFLICT", message: "Stellar did not take the transaction; nothing was changed. Press again to build a new one", details: { reason: "refused" } };
/** Two presses of one step at a time: what the second one reads. */
const CHANGED = "another press or tab changed this step meanwhile. Reload the page and press again";
const BUSY = "another press is still working on this approval. Wait a minute, then reload the page and press again";
/** What a step answers that was sent and that Stellar does not show: it can still land, so nobody calls it failed. */
const STILL_OPEN = { code: "CONFLICT", message: expect.stringMatching(/transaction was sent, but Stellar does not show it yet/), details: { reason: "unresolved" } };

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
    disputeResolverPubkey: "G_DR",
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

async function opRow(id: string) {
  const row = (await conn.select().from(escrowOps).where(eq(escrowOps.id, id)))[0];
  if (!row) throw new Error("op row missing");
  return row;
}

/** Deploy and fund through the services, as the funder's wallet would. */
async function funded(): Promise<string> {
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  const { contractId } = await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  return contractId;
}

/** A funded campaign with milestone 1 approved on chain and an approved payout row. */
async function releasable(): Promise<{ contractId: string; payoutId: string }> {
  const contractId = await funded();
  await escrow.appendMilestones(contractId, [{ description: "s1 https://x.com/a/status/1", amount: "10", receiver: "G_C1" }], escrow.rolesOf(contractId));
  await escrow.approveMilestones(contractId, [1]);
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: CAMPAIGN, contributorPubkey: "G_C1", workUrl: "https://x.com/a/status/1", status: "decided" });
  await conn.insert(payouts).values({ id: "pay_1", submissionId: "sub_1", milestoneIndex: 1, amount: "10", status: "approved" });
  return { contractId, payoutId: "pay_1" };
}

/** Every submission these tests stage; the release prepare builds only for selected ones. */
const SELECTED = ["sub_1", "sub_2"];

async function prepareRelease() {
  const [op] = await prepareReleaseOp(CAMPAIGN, SELECTED, { pubkey: FUNDER }, escrow, conn);
  if (!op) throw new Error("no release prepared");
  return op;
}

async function campaign() {
  const c = (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0];
  if (!c) throw new Error("campaign missing");
  return c;
}

/** Stage a row as `status` with `updated_at` pushed `ms` into the past. */
async function age(opId: string, status: "submitted" | "failed", ms: number) {
  await conn.update(escrowOps).set({ status, updatedAt: new Date(Date.now() - ms) }).where(eq(escrowOps.id, opId));
}

async function payout(id: string) {
  const row = (await conn.select().from(payouts).where(eq(payouts.id, id)))[0];
  if (!row) throw new Error("payout missing");
  return row;
}

describe("wallet-signed ops: prepare → submit", () => {
  it("deploy and fund confirm from chain state and write campaign status", async () => {
    const contractId = await funded();
    const c = (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0];
    expect(c?.escrowContractId).toBe(contractId);
    expect(c?.fundedAt).toBeInstanceOf(Date);
    expect((await escrow.getEscrow(contractId)).balance).toBe("100");
  });

  it("happy submit: op confirmed with the local tx hash, payout released", async () => {
    const { payoutId } = await releasable();
    const op = await prepareRelease();
    const res = await confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    const hash = txHashOf(op.unsignedXdr);
    expect(res).toEqual({ txHash: hash, milestoneIndex: 1 });
    expect(await opRow(op.opId)).toMatchObject({ status: "confirmed", txHash: hash, error: null });
    expect(await payout(payoutId)).toMatchObject({ status: "released", releaseTxHash: hash });
  });

  it.each([
    ["accepted by the provider", "accept-without-effect"],
    ["the reply lost", "throw"],
  ] as const)("%s and not on chain yet: the step stays open, no payout is written, and the next press looks it up and builds again", async (_name, mode) => {
    const { payoutId } = await releasable();
    const op = await prepareRelease();
    escrow.failNextSubmit(mode);
    await expect(
      confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn),
    ).rejects.toMatchObject({ ...STILL_OPEN, details: { reason: "unresolved", txHash: txHashOf(op.unsignedXdr) } });
    expect(await opRow(op.opId)).toMatchObject({ status: "submitted", error: STILL_OPEN.message });
    expect((await payout(payoutId)).status).toBe("approved");

    const asked = vi.spyOn(escrow, "txSucceeded");
    const again = await prepareRelease();
    expect(asked).toHaveBeenCalledWith(txHashOf(op.unsignedXdr), { once: true });
    expect(await opRow(again.opId)).toMatchObject({ status: "intent", error: null, payload: { earlier: [{ unsignedHash: txHashOf(op.unsignedXdr) }] } });
  });

  it("a transaction that failed in its ledger is over: op failed, nothing was changed", async () => {
    const { payoutId } = await releasable();
    const op = await prepareRelease();
    escrow.failNextSubmit("accept-without-effect");
    vi.spyOn(escrow, "txFailed").mockResolvedValue(true);
    await expect(
      confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn),
    ).rejects.toMatchObject(REFUSED);
    expect(await opRow(op.opId)).toMatchObject({ status: "failed", error: "failed in its ledger" });
    expect((await payout(payoutId)).status).toBe("approved");
  });

  it("nobody can say whether it failed: the step stays open", async () => {
    await releasable();
    const op = await prepareRelease();
    escrow.failNextSubmit("accept-without-effect");
    vi.spyOn(escrow, "txFailed").mockRejectedValue(new Error("503"));
    await expect(confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject(STILL_OPEN);
    expect((await opRow(op.opId)).status).toBe("submitted");
  });

  it("submit throws but tx landed: confirmed with the prepared hash, no second release built", async () => {
    const { payoutId } = await releasable();
    const op = await prepareRelease();
    escrow.failNextSubmit("landed-then-throw");
    const res = await confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    const hash = txHashOf(op.unsignedXdr);
    expect(res.txHash).toBe(hash);
    expect(await opRow(op.opId)).toMatchObject({ status: "confirmed", txHash: hash });
    expect(await payout(payoutId)).toMatchObject({ status: "released", releaseTxHash: hash });
    expect(await prepareReleaseOp(CAMPAIGN, SELECTED, { pubkey: FUNDER }, escrow, conn)).toEqual([]);
  });

  it("a verifier that keeps throwing never confirms, and never fails a transaction that landed", async () => {
    await releasable();
    const op = await prepareRelease();
    await expect(
      submitOp(
        { campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr, expectedKind: "release", verify: () => Promise.reject(new Error("read failed")) },
        escrow,
        conn,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "unresolved" } });
    expect(await opRow(op.opId)).toMatchObject({ status: "submitted", error: expect.stringMatching(/does not show it yet/) });
  });

  it("kind mismatch: a release XDR submitted as close is rejected before any network call", async () => {
    await releasable();
    const op = await prepareRelease();
    const before = escrow.submits;
    await expect(
      confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn),
    ).rejects.toMatchObject({ code: "VALIDATION", message: "operation is a release, not a dispute" });
    expect(escrow.submits).toBe(before);
    expect((await opRow(op.opId)).status).toBe("intent");
  });
});

describe("Trustless Work sign window", () => {
  const SOURCE = Keypair.random().publicKey();
  const nowSec = () => Math.floor(Date.now() / 1000);
  const TW_400 = () =>
    new AppError("ESCROW", "trustless work 400 on /helper/send-transaction", { path: "/helper/send-transaction", status: 400, body: "tx_too_late" });

  /** An envelope bounded like Trustless Work builds them, expiring at `maxTime` (unix seconds). */
  function bounded(maxTime: number): string {
    return new TransactionBuilder(new Account(SOURCE, "0"), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime } })
      .addOperation(Operation.manageData({ name: "tw", value: String(maxTime) }))
      .build()
      .toXDR();
  }

  /** A prepared release op whose XDR expires at `maxTime`; `land` puts it on chain with its effect. */
  async function preparedBounded(maxTime: number) {
    const xdr = bounded(maxTime);
    const verify = async () => escrow.landed.has(txHashOf(xdr));
    const op = await prepareOp(
      { campaignId: CAMPAIGN, kind: "release", keyParts: ["release", CAMPAIGN, 9], build: async () => ({ unsignedXdr: xdr }), verify, onConfirmed: async () => {} },
      escrow,
      conn,
    );
    const submit = () => submitOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: xdr, expectedKind: "release", verify }, escrow, conn);
    return { op, xdr, submit, land: () => void escrow.landed.add(txHashOf(xdr)) };
  }

  /** The next escrow submit moves the clock past `maxTime`, then runs `then`. */
  function expireDuringSubmit(maxTime: number, then: () => Promise<{ txHash: string }>) {
    const realNow = Date.now.bind(Date);
    vi.spyOn(escrow, "submit").mockImplementationOnce(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Math.max(realNow(), (maxTime + 1) * 1000));
      return then();
    });
  }

  it("signed late: no network call, op stays intent, EXPIRED with the sign-window message", async () => {
    const t = await preparedBounded(nowSec() - 1);
    const before = escrow.submits;
    await expect(t.submit()).rejects.toMatchObject({ code: "EXPIRED", message: expect.stringMatching(/about 2 minutes to sign/) });
    expect(escrow.submits).toBe(before);
    expect((await opRow(t.op.opId)).status).toBe("intent");
  });

  it("an expired op is prepared again with a fresh XDR on the same row", async () => {
    const t = await preparedBounded(nowSec() - 1);
    await expect(t.submit()).rejects.toMatchObject({ code: "EXPIRED" });
    const fresh = bounded(nowSec() + 120);
    const again = await prepareOp(
      { campaignId: CAMPAIGN, kind: "release", keyParts: ["release", CAMPAIGN, 9], build: async () => ({ unsignedXdr: fresh }), verify: async () => false, onConfirmed: async () => {} },
      escrow,
      conn,
    );
    expect(again.opId).toBe(t.op.opId);
    expect(again.unsignedXdr).toBe(fresh);
  });

  it("expired in flight: send fails, effect not on chain, op failed as expired, EXPIRED thrown, TW body logged", async () => {
    const max = nowSec() + 60;
    const t = await preparedBounded(max);
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    expireDuringSubmit(max, () => Promise.reject(TW_400()));
    await expect(t.submit()).rejects.toMatchObject({ code: "EXPIRED" });
    expect(await opRow(t.op.opId)).toMatchObject({ status: "failed", error: "expired" });
    expect(errors).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ status: 400, body: "tx_too_late" }));
  });

  it("landed beats expired: a failed send whose transaction is on chain confirms", async () => {
    const max = nowSec() + 60;
    const t = await preparedBounded(max);
    expireDuringSubmit(max, () => {
      t.land();
      return Promise.reject(TW_400());
    });
    await expect(t.submit()).resolves.toMatchObject({ txHash: txHashOf(t.xdr) });
    expect(await opRow(t.op.opId)).toMatchObject({ status: "confirmed", txHash: txHashOf(t.xdr) });
  });

  it("refused by the provider: the page reads that nothing was changed, the row and the log keep the provider's error", async () => {
    const t = await preparedBounded(nowSec() + 120);
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    vi.spyOn(escrow, "submit").mockRejectedValueOnce(TW_400());
    await expect(t.submit()).rejects.toMatchObject(REFUSED);
    expect(await opRow(t.op.opId)).toMatchObject({ status: "failed", error: "trustless work 400 on /helper/send-transaction" });
    expect(errors).toHaveBeenCalledWith("escrow op failed", expect.objectContaining({ err: "trustless work 400 on /helper/send-transaction", path: "/helper/send-transaction", status: 400, body: "tx_too_late" }));
  });

  it("an answer that says nothing about the transaction, and Stellar does not show it: left open, and the log keeps what the provider answered", async () => {
    const t = await preparedBounded(nowSec() + 120);
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    vi.spyOn(escrow, "submit").mockRejectedValueOnce(new AppError("ESCROW", "Trustless Work is not working", { path: "/helper/send-transaction", status: 503, body: "upstream" }));
    await expect(t.submit()).rejects.toMatchObject(STILL_OPEN);
    expect(await opRow(t.op.opId)).toMatchObject({ status: "submitted", error: STILL_OPEN.message });
    expect(errors.mock.calls).toEqual([
      ["escrow op left open", { opId: t.op.opId, kind: "release", txHash: txHashOf(t.xdr), err: STILL_OPEN.message, answer: "Trustless Work is not working", path: "/helper/send-transaction", status: 503, body: "upstream" }],
    ]);
  });

  it("no time bound is never treated as expired", async () => {
    const t = await preparedBounded(0);
    vi.spyOn(escrow, "submit").mockImplementationOnce(async () => (t.land(), { txHash: txHashOf(t.xdr) }));
    await expect(t.submit()).resolves.toMatchObject({ txHash: txHashOf(t.xdr) });
  });
});

describe("prepare reconciles stale and failed rows from chain state", () => {
  it("fresh submitted row: conflict, wait", async () => {
    await releasable();
    const op = await prepareRelease();
    await age(op.opId, "submitted", 1_000);
    await expect(prepareRelease()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/being submitted/) });
  });

  it("stale submitted row whose tx landed: marked confirmed, conflict", async () => {
    await releasable();
    const op = await prepareRelease();
    await escrow.submit(op.unsignedXdr); // landed; the app died before recording it
    await age(op.opId, "submitted", STALE_SUBMITTED_MS + 1_000);
    await expect(prepareRelease()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/already confirmed/) });
    expect(await opRow(op.opId)).toMatchObject({ status: "confirmed", txHash: txHashOf(op.unsignedXdr) });
  });

  it("stale submitted row whose tx never landed: fresh op on the same row", async () => {
    await releasable();
    const op = await prepareRelease();
    await age(op.opId, "submitted", STALE_SUBMITTED_MS + 1_000);
    const again = await prepareRelease();
    expect(again.opId).toBe(op.opId);
    expect(again.unsignedXdr).not.toBe(op.unsignedXdr);
    const row = await opRow(op.opId);
    expect(row.status).toBe("intent");
    expect((row.payload as { unsignedHash: string }).unsignedHash).toBe(txHashOf(again.unsignedXdr));
  });

  it("giving a stale row up leaves every other step on its way alone", async () => {
    await releasable();
    const op = await prepareRelease();
    await age(op.opId, "submitted", STALE_SUBMITTED_MS + 1_000);
    await conn.insert(escrowOps).values({ id: "op_else", campaignId: CAMPAIGN, kind: "release", idempotencyKey: "another", payload: {}, status: "submitted" });
    const before = await opRow("op_else");
    await prepareRelease();
    expect(await opRow("op_else")).toEqual(before);
  });

  it("a stale row somebody else confirms while the chain is asked keeps that, and no second transaction is built", async () => {
    await releasable();
    const op = await prepareRelease();
    await age(op.opId, "submitted", STALE_SUBMITTED_MS + 1_000);
    vi.spyOn(escrow, "txSucceeded").mockImplementationOnce(async () => {
      await conn.update(escrowOps).set({ status: "confirmed", txHash: "f".repeat(64) }).where(eq(escrowOps.id, op.opId));
      return false;
    });
    await expect(prepareRelease()).rejects.toMatchObject({ code: "CONFLICT", message: CHANGED });
    expect(await opRow(op.opId)).toMatchObject({ status: "confirmed", txHash: "f".repeat(64) });
  });

  it("failed row whose tx later shows on chain: confirmed, conflict", async () => {
    await releasable();
    const op = await prepareRelease();
    escrow.failNextSubmit("throw");
    await expect(
      confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn),
    ).rejects.toThrow();
    await escrow.submit(op.unsignedXdr); // indexer caught up / tx landed late
    await expect(prepareRelease()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await opRow(op.opId)).toMatchObject({ status: "confirmed", txHash: txHashOf(op.unsignedXdr) });
  });

  it("failed row not on chain: reused as intent with a new hash", async () => {
    await releasable();
    const op = await prepareRelease();
    await age(op.opId, "failed", 0);
    const again = await prepareRelease();
    expect(again.opId).toBe(op.opId);
    expect(txHashOf(again.unsignedXdr)).not.toBe(txHashOf(op.unsignedXdr));
    expect((await opRow(op.opId)).status).toBe("intent");
  });

  async function openSubmissions() {
    await conn.insert(submissions).values([
      { id: "sub_p", shortId: "sp", campaignId: CAMPAIGN, contributorPubkey: "G_P", workUrl: "https://x.com/a/status/10", status: "pending" },
      { id: "sub_a", shortId: "sa", campaignId: CAMPAIGN, contributorPubkey: "G_A", workUrl: "https://x.com/a/status/11", status: "appealed" },
    ]);
  }

  async function expectClosed() {
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
    const subs = await conn.select().from(submissions);
    expect(subs.map((x) => x.status)).toEqual(["rejected", "rejected"]);
  }

  it("close confirms from the disputed close milestone and closes the campaign", async () => {
    await funded();
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    const res = await confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    expect(res.txHash).toBe(txHashOf(op.unsignedXdr));
    expect((await opRow(op.opId)).kind).toBe("dispute");
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
  });

  it("a close that lands after its answer: confirmed at the next press despite late submissions, conflict", async () => {
    await funded();
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    escrow.failNextSubmit("throw");
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).rejects.toThrow();
    expect((await opRow(op.opId)).status).toBe("submitted");
    await escrow.submit(op.unsignedXdr); // tx landed late
    await openSubmissions();
    await expect(prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/already confirmed/) });
    expect(await opRow(op.opId)).toMatchObject({ status: "confirmed", txHash: txHashOf(op.unsignedXdr) });
    await expectClosed();
  });

  it("reconciled close sets closedAt", async () => {
    await funded();
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    // Submitted while the funder signs: the confirmed close still rejects them.
    await openSubmissions();
    await escrow.submit(op.unsignedXdr);
    await age(op.opId, "submitted", STALE_SUBMITTED_MS + 1_000);
    await expect(prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/already confirmed/) });
    await expectClosed();
    await expect(prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({ message: "campaign already closed" });
  });

  it.each([
    ["Horizon does not answer", async () => void vi.spyOn(escrow, "txSucceeded").mockRejectedValue(new Error("503"))],
    ["the escrow cannot be read", async (xdr: string) => void (await escrow.submit(xdr))],
  ] as const)("%s before a rebuild: retryable conflict, row untouched, nothing built", async (_name, stage) => {
    await releasable();
    const op = await prepareRelease();
    await stage(op.unsignedXdr);
    await age(op.opId, "submitted", STALE_SUBMITTED_MS + 1_000);
    const before = await opRow(op.opId);
    let built = 0;
    await expect(
      prepareOp(
        {
          campaignId: CAMPAIGN,
          kind: "release",
          keyParts: ["release", CAMPAIGN, 1],
          build: async () => {
            built += 1;
            return { unsignedXdr: op.unsignedXdr };
          },
          verify: () => Promise.reject(new Error("read failed")),
          onConfirmed: async () => {},
        },
        escrow,
        conn,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT", message: "could not read chain state; retry" });
    expect(built).toBe(0);
    expect(await opRow(op.opId)).toEqual(before);
  });

  it("generic prepareOp: confirmed row is never rebuilt", async () => {
    await releasable();
    const op = await prepareRelease();
    await conn.update(escrowOps).set({ status: "confirmed", txHash: "abc" }).where(eq(escrowOps.id, op.opId));
    let built = 0;
    await expect(
      prepareOp(
        {
          campaignId: CAMPAIGN,
          kind: "release",
          keyParts: ["release", CAMPAIGN, 1],
          build: async () => {
            built += 1;
            return { unsignedXdr: op.unsignedXdr };
          },
          verify: async () => false,
          onConfirmed: async () => {},
        },
        escrow,
        conn,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(built).toBe(0);
  });

  it("reconciled release marks the payout released with the prepared hash, and the next prepare moves on", async () => {
    const { contractId, payoutId } = await releasable();
    await escrow.appendMilestones(contractId, [{ description: "s2 https://x.com/a/status/2", amount: "10", receiver: "G_C2" }], escrow.rolesOf(contractId));
    await escrow.approveMilestones(contractId, [2]);
    await conn.insert(submissions).values({ id: "sub_2", shortId: "s2", campaignId: CAMPAIGN, contributorPubkey: "G_C2", workUrl: "https://x.com/a/status/2", status: "decided" });
    await conn.insert(payouts).values({ id: "pay_2", submissionId: "sub_2", milestoneIndex: 2, amount: "10", status: "approved" });

    const op = await prepareRelease();
    expect(op.milestoneIndex).toBe(1);
    await escrow.submit(op.unsignedXdr); // landed; the app died before recording it
    await age(op.opId, "submitted", STALE_SUBMITTED_MS + 1_000);
    await expect(prepareRelease()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/already confirmed/) });
    expect(await payout(payoutId)).toMatchObject({ status: "released", releaseTxHash: txHashOf(op.unsignedXdr) });
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0]?.status).toBe("paid");

    const next = await prepareRelease();
    expect(next.milestoneIndex).toBe(2);
    expect(next.opId).not.toBe(op.opId);
  });

  it("confirmed op whose payout write was lost: prepare replays the write, then conflicts", async () => {
    const { payoutId } = await releasable();
    const op = await prepareRelease();
    await escrow.submit(op.unsignedXdr);
    const hash = txHashOf(op.unsignedXdr);
    await conn.update(escrowOps).set({ status: "confirmed", txHash: hash }).where(eq(escrowOps.id, op.opId));
    await expect(prepareRelease()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await payout(payoutId)).toMatchObject({ status: "released", releaseTxHash: hash });
    expect(await prepareReleaseOp(CAMPAIGN, SELECTED, { pubkey: FUNDER }, escrow, conn)).toEqual([]);
  });

  it("reconciled fund sets fundedAt", async () => {
    const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
    await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
    const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
    await escrow.submit(f.unsignedXdr);
    await age(f.opId, "submitted", STALE_SUBMITTED_MS + 1_000);
    await expect(prepareFund(CAMPAIGN, actor, escrow, openGate(), conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/already confirmed/) });
    expect((await campaign()).fundedAt).toBeInstanceOf(Date);
    await expect(prepareFund(CAMPAIGN, actor, escrow, openGate(), conn)).rejects.toMatchObject({ message: "campaign already funded" });
  });

  it("confirmed deploy whose contract id write was lost: prepare replays it from the op", async () => {
    const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
    const { contractId } = await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
    expect((await opRow(d.opId)).payload).toMatchObject({ contractId });
    await conn.update(campaigns).set({ escrowContractId: null }).where(eq(campaigns.id, CAMPAIGN));
    await expect(prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await campaign()).escrowContractId).toBe(contractId);
  });
});

describe("a transaction the provider took and Stellar does not show writes nothing on the campaign", () => {
  it("deploy: left open, escrowContractId stays null", async () => {
    const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
    escrow.failNextSubmit("accept-without-effect");
    await expect(confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toMatchObject(STILL_OPEN);
    expect((await opRow(d.opId)).status).toBe("submitted");
    expect((await campaign()).escrowContractId).toBeNull();
  });

  it("fund: left open, fundedAt stays null", async () => {
    const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
    await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
    const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
    escrow.failNextSubmit("accept-without-effect");
    await expect(confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toMatchObject(STILL_OPEN);
    expect((await opRow(f.opId)).status).toBe("submitted");
    expect((await campaign()).fundedAt).toBeNull();
  });
});

/** What a page needs to tell the funder about a step that stopped, beside the sentence itself. */
describe("what a refused step tells the page", () => {
  const signed = (op: { opId: string; unsignedXdr: string }) => ({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr });
  const release = (op: { opId: string; unsignedXdr: string }) => confirmReleaseOp(signed(op), { pubkey: FUNDER }, escrow, conn);

  it("a release found on chain is named with its transaction and milestone", async () => {
    await releasable();
    const op = await prepareRelease();
    escrow.lag = Infinity;
    await expect(release(op)).rejects.toMatchObject({ details: { reason: "unresolved" } });
    escrow.catchUp();
    const landed = { reason: "confirmed", txHash: txHashOf(op.unsignedXdr), milestoneIndex: 1 };
    await expect(prepareRelease()).rejects.toMatchObject({ code: "CONFLICT", details: landed });
    // The same answer for a second press of an old page.
    await conn.update(payouts).set({ status: "approved" });
    await expect(prepareRelease()).rejects.toMatchObject({ code: "CONFLICT", details: landed });
    await expect(release(op)).rejects.toMatchObject({ code: "CONFLICT", details: landed });
  });

  it("a step another request is sending is in progress, for a submit as for a prepare", async () => {
    await releasable();
    const op = await prepareRelease();
    await age(op.opId, "submitted", 0);
    await expect(prepareRelease()).rejects.toMatchObject({ details: { reason: "in-progress" } });
    await expect(release(op)).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "in-progress" } });
  });

  it("a check that stops a step before it is sent says that nothing was sent", async () => {
    await funded();
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    const before = escrow.submits;
    // A post arrives while the wallet is open.
    await conn.insert(submissions).values({ id: "sub_9", shortId: "s9", campaignId: CAMPAIGN, contributorPubkey: "G_C9", workUrl: "https://x.com/a/status/9" });
    await expect(confirmClose(signed(op), { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", details: { sent: false } });
    expect(escrow.submits).toBe(before);
  });

  it("a check made with the claim says so too, and so does a chain that cannot be read", async () => {
    await funded();
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    const before = escrow.submits;
    const claimGuard = { lock: "l", check: () => Promise.reject(AppError.conflict("too late")) };
    await expect(submitOp({ ...signed(op), expectedKind: "dispute", verify: async () => true, claimGuard }, escrow, conn)).rejects.toMatchObject({ message: "too late", details: { sent: false } });

    vi.spyOn(escrow, "readOnChain").mockRejectedValue(new AppError("ESCROW", "no escrow read"));
    await expect(confirmClose(signed(op), { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({ code: "ESCROW", details: { sent: false } });
    expect(escrow.submits).toBe(before);
    expect((await opRow(op.opId)).status).toBe("intent");
  });

  it("what fails after the send never says that nothing was sent", async () => {
    await releasable();
    const op = await prepareRelease();
    escrow.failNextSubmit("throw");
    const failed = await release(op).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as AppError).details?.["sent"]).toBeUndefined();
  });
});

describe("a transaction Stellar refused over its signature", () => {
  const release = (op: { opId: string; unsignedXdr: string }) =>
    confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);

  it.each([
    ["another-account", /^the wallet signed with another account/],
    ["too-few", /^this account needs more than one signature/],
  ] as const)("%s: the funder reads the cause, not the provider's error", async (gap, said) => {
    await releasable();
    const op = await prepareRelease();
    escrow.signatures = gap;
    escrow.failNextSubmit("refused");
    await expect(release(op)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(said), details: { reason: "signature" } });
    const row = await opRow(op.opId);
    expect(row).toMatchObject({ status: "failed", error: expect.stringMatching(said) });
    expect(row.error).toContain("Stellar refused it and nothing was changed");
    // The next press builds a fresh one.
    escrow.signatures = null;
    await release(await prepareRelease());
    expect((await payout("pay_1")).status).toBe("released");
  });

  it("a copy with the missing signature that lands from elsewhere is still found by the next press", async () => {
    await releasable();
    const op = await prepareRelease();
    escrow.signatures = "too-few";
    escrow.failNextSubmit("lands-late");
    await expect(release(op)).rejects.toMatchObject({ details: { reason: "signature" } });
    escrow.landLate();
    await expect(prepareRelease()).rejects.toMatchObject({ details: { reason: "confirmed", txHash: txHashOf(op.unsignedXdr) } });
    expect((await payout("pay_1")).status).toBe("released");
  });

  it("enough signatures, or an account nobody could read: the refusal stays what it was", async () => {
    await releasable();
    const op = await prepareRelease();
    escrow.failNextSubmit("refused");
    await expect(release(op)).rejects.toMatchObject(REFUSED);

    const again = await prepareRelease();
    vi.spyOn(escrow, "signatureGap").mockRejectedValue(new Error("Horizon answered 503"));
    escrow.failNextSubmit("refused");
    await expect(release(again)).rejects.toMatchObject(REFUSED);
    expect(await opRow(again.opId)).toMatchObject({ status: "failed", error: "the network refused the transaction" });
  });

  it("the account is not read for a step that went through", async () => {
    await releasable();
    const asked = vi.spyOn(escrow, "signatureGap");
    await release(await prepareRelease());
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("concurrency", () => {
  it("concurrent prepareRelease: one fulfilled, one conflict", async () => {
    await releasable();
    const results = await Promise.allSettled([prepareRelease(), prepareRelease()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : undefined).toMatchObject({ code: "CONFLICT" });
    expect(await conn.select().from(escrowOps).where(eq(escrowOps.kind, "release"))).toHaveLength(1);
  });

  it("concurrent confirms of one release: one sends it, the other is told it is in progress", async () => {
    await releasable();
    const op = await prepareRelease();
    const before = escrow.submits;
    const confirm = () => confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    const results = await Promise.allSettled([confirm(), confirm()]);
    expect(escrow.submits - before).toBe(1);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT", details: { reason: "in-progress" } } });
  });

  /** Holds the next submit until `release()` is called; `entered` resolves once the row is claimed. */
  function holdSubmit() {
    const original = escrow.submit.bind(escrow);
    let release = () => {};
    let entered = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (entered = r));
    vi.spyOn(escrow, "submit").mockImplementationOnce(async (xdr: string) => {
      entered();
      await gate;
      return original(xdr);
    });
    return { release, reached };
  }

  async function reusedWhileSubmitting() {
    const { payoutId } = await releasable();
    const op = await prepareRelease();
    const hold = holdSubmit();
    const late = confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    await hold.reached;
    await age(op.opId, "submitted", STALE_SUBMITTED_MS + 1_000);
    const again = await prepareRelease();
    expect(again.opId).toBe(op.opId);
    // The funder's new signature claims the reused row before the late result arrives.
    await conn.update(escrowOps).set({ status: "submitted" }).where(eq(escrowOps.id, op.opId));
    return { op, again, late, hold, payoutId };
  }

  it("a late failing submit does not overwrite the reused op", async () => {
    const { again, late, hold, op } = await reusedWhileSubmitting();
    escrow.failNextSubmit("throw");
    hold.release();
    await expect(late).rejects.toMatchObject(STILL_OPEN);
    const row = await opRow(op.opId);
    expect(row.status).toBe("submitted");
    expect((row.payload as { unsignedHash: string }).unsignedHash).toBe(txHashOf(again.unsignedXdr));
  });

  it("a late landing submit does not overwrite the reused op", async () => {
    const { again, late, hold, op, payoutId } = await reusedWhileSubmitting();
    hold.release();
    await expect(late).rejects.toMatchObject({ code: "CONFLICT", message: CHANGED });
    const row = await opRow(op.opId);
    expect(row.status).toBe("submitted");
    expect((row.payload as { unsignedHash: string }).unsignedHash).toBe(txHashOf(again.unsignedXdr));
    expect((await payout(payoutId)).status).toBe("approved");
  });
});

describe("server-signed ops run at most once", () => {
  const keyParts = ["append", CAMPAIGN, "sub_1"];
  const kind = "append_milestones" as const;

  type Mode =
    /** Nothing is sent: the provider refused to build it. */
    | "not-sent"
    /** Sent and landed. */
    | "ok"
    /** Sent and landed, the reply lost. */
    | "reply-lost"
    /** Sent, the reply lost, never landed. */
    | "never-landed"
    /** Sent and accepted, never landed. */
    | "accepted-only";

  /** A server op: `modes` says how each run goes, `ok` past the list. Its effect shows once a run landed and `visible` holds. */
  function serverOp(modes: Mode[] = [], opts: { delayMs?: number } = {}) {
    const state = { runs: 0, landed: false, visible: true };
    const hash = (n: number) => String(n).repeat(64);
    const run = async (beforeSend: RecordSend) => {
      const mode = modes[state.runs] ?? "ok";
      state.runs += 1;
      const txHash = hash(state.runs);
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (mode === "not-sent") throw new Error("boom");
      await beforeSend(txHash, null);
      if (mode === "ok" || mode === "reply-lost") {
        escrow.landed.add(txHash);
        state.landed = true;
      }
      if (mode === "reply-lost" || mode === "never-landed") throw new Error("timed out");
      return { txHash };
    };
    const call = () => recordServerOp({ campaignId: CAMPAIGN, kind, keyParts, run, verify: async () => state.landed && state.visible }, escrow, conn);
    return { state, call, hash };
  }

  const only = async () => (await conn.select().from(escrowOps))[0];

  async function stageSubmitted(ms: number, sent?: string[]) {
    await conn.insert(escrowOps).values({ id: "op_x", campaignId: CAMPAIGN, kind, idempotencyKey: idempotencyKey(keyParts), payload: sent ? { sent } : {}, status: "submitted" });
    await age("op_x", "submitted", ms);
  }

  it("returns the recorded hash on retry without running again", async () => {
    const op = serverOp();
    await op.call();
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(1) });
    expect(op.state.runs).toBe(1);
  });

  it("in flight: conflict, run not called", async () => {
    await stageSubmitted(1_000);
    const op = serverOp();
    await expect(op.call()).rejects.toMatchObject({ code: "CONFLICT", message: BUSY });
    expect(op.state.runs).toBe(0);
  });

  it("concurrent first calls: run executes once, the loser gets 409", async () => {
    const op = serverOp([], { delayMs: 20 });
    const results = await Promise.allSettled([op.call(), op.call()]);
    expect(op.state.runs).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : undefined).toMatchObject({ code: "CONFLICT" });
  });

  it("the hash is on the row before the transaction is sent", async () => {
    let atSend: unknown;
    await recordServerOp(
      {
        campaignId: CAMPAIGN,
        kind,
        keyParts,
        run: async (beforeSend) => {
          await beforeSend("a".repeat(64), 1_900_000_000);
          atSend = await only();
          escrow.landed.add("a".repeat(64));
          return { txHash: "a".repeat(64) };
        },
        verify: async () => escrow.landed.has("a".repeat(64)),
      },
      escrow,
      conn,
    );
    expect(atSend).toMatchObject({ status: "submitted", payload: { sent: ["a".repeat(64)], until: 1_900_000_000 } });
  });

  it("a run that sent nothing failed: Horizon is not asked, and the next call runs it", async () => {
    const op = serverOp(["not-sent"]);
    const horizon = vi.spyOn(escrow, "txSucceeded");
    await expect(op.call()).rejects.toThrow("boom");
    expect(await only()).toMatchObject({ status: "failed", error: "boom", txHash: null });
    expect(horizon).not.toHaveBeenCalled();
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(2) });
    expect(op.state.runs).toBe(2);
  });

  it("a run whose reply was lost after landing: confirmed under its own hash, never run again", async () => {
    const op = serverOp(["reply-lost"]);
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(1) });
    expect(await only()).toMatchObject({ status: "confirmed", txHash: op.hash(1) });
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(1) });
    expect(op.state.runs).toBe(1);
  });

  it("a run Stellar does not show is left open, and the next call looks it up and runs it", async () => {
    const op = serverOp(["never-landed", "accepted-only"]);
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    await expect(op.call()).rejects.toMatchObject({ ...STILL_OPEN, details: { reason: "unresolved", txHash: op.hash(1) } });
    expect(errors.mock.calls).toEqual([["server escrow op left open", expect.objectContaining({ txHash: op.hash(1), err: STILL_OPEN.message, answer: "timed out" })]]);
    expect(await only()).toMatchObject({ status: "submitted", error: STILL_OPEN.message, payload: { sent: [op.hash(1)] } });
    await expect(op.call()).rejects.toMatchObject(STILL_OPEN);
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(3) });
    expect((await only())?.payload).toEqual({ sent: [op.hash(1), op.hash(2), op.hash(3)], until: null });
  });

  it("landed but not visible: left open and not run again, then confirmed under the hash that landed", async () => {
    const op = serverOp();
    op.state.visible = false;
    await expect(op.call()).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "unresolved" } });
    expect(await only()).toMatchObject({ status: "submitted", error: expect.stringMatching(/approve transaction landed .* does not show it yet/) });
    // Asked again at once: the row says it is open, not that somebody else is sending.
    await expect(op.call()).rejects.toMatchObject({ details: { reason: "unresolved" } });
    op.state.visible = true;
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(1) });
    expect(op.state.runs).toBe(1);
    expect(await only()).toMatchObject({ status: "confirmed", error: null });
  });

  it("nobody can say whether it landed: left open; the next call asks first and runs only once told no", async () => {
    const op = serverOp(["never-landed"]);
    const horizon = vi.spyOn(escrow, "txSucceeded").mockRejectedValue(new Error("503"));
    await expect(op.call()).rejects.toMatchObject({ details: { reason: "unresolved" }, message: expect.stringMatching(/could not be asked/) });
    await expect(op.call()).rejects.toMatchObject({ code: "CONFLICT", message: "could not read chain state; retry" });
    expect(op.state.runs).toBe(1);
    horizon.mockRestore();
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(2) });
  });

  it("an effect that is there needs no word from Horizon", async () => {
    vi.spyOn(escrow, "txSucceeded").mockRejectedValue(new Error("503"));
    const op = serverOp(["ok"]);
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(1) });
  });

  it("chain not readable before a re-run: retryable conflict, run not called, row untouched", async () => {
    await stageSubmitted(STALE_SUBMITTED_MS + 1_000);
    const before = await opRow("op_x");
    let runs = 0;
    const call = recordServerOp(
      {
        campaignId: CAMPAIGN,
        kind,
        keyParts,
        run: async () => {
          runs += 1;
          return { txHash: "t" };
        },
        verify: () => Promise.reject(new Error("read failed")),
      },
      escrow,
      conn,
    );
    await expect(call).rejects.toMatchObject({ code: "CONFLICT", message: "could not read chain state; retry" });
    expect(runs).toBe(0);
    expect(await opRow("op_x")).toEqual(before);
  });

  it("taken over before it sent: nothing goes out, nothing is recorded, conflict", async () => {
    const sent = vi.fn();
    const call = recordServerOp(
      {
        campaignId: CAMPAIGN,
        kind,
        keyParts,
        run: async (beforeSend) => {
          // A second caller's stale takeover re-claims the row mid-run.
          await conn.update(escrowOps).set({ updatedAt: new Date(Date.now() + 5_000) }).where(eq(escrowOps.idempotencyKey, idempotencyKey(keyParts)));
          await beforeSend("a".repeat(64), null);
          sent();
          return { txHash: "a".repeat(64) };
        },
        verify: async () => false,
      },
      escrow,
      conn,
    );
    await expect(call).rejects.toMatchObject({ code: "CONFLICT", message: CHANGED });
    expect(sent).not.toHaveBeenCalled();
    expect(await only()).toMatchObject({ status: "submitted", txHash: null, payload: {} });
  });

  it("stale submitted row that landed: reconciled as confirmed under the hash kept before the send, no re-run", async () => {
    const op = serverOp();
    await stageSubmitted(STALE_SUBMITTED_MS + 1_000, [op.hash(8), op.hash(9)]);
    escrow.landed.add(op.hash(9));
    op.state.landed = true;
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(9) });
    expect(op.state.runs).toBe(0);
    expect(await opRow("op_x")).toMatchObject({ status: "confirmed", txHash: op.hash(9) });
  });

  it("that confirms this row alone, and not over what somebody else wrote meanwhile", async () => {
    const op = serverOp();
    await stageSubmitted(STALE_SUBMITTED_MS + 1_000, [op.hash(9)]);
    escrow.landed.add(op.hash(9));
    op.state.landed = true;
    await conn.insert(escrowOps).values({ id: "op_else", campaignId: CAMPAIGN, kind, idempotencyKey: "another", payload: {}, status: "submitted" });
    const before = await opRow("op_else");
    const asked = vi.spyOn(escrow, "txSucceeded").mockImplementationOnce(async () => {
      await conn.update(escrowOps).set({ status: "failed", error: "written meanwhile" }).where(eq(escrowOps.id, "op_x"));
      return true;
    });
    await expect(op.call()).rejects.toMatchObject({ code: "CONFLICT", message: BUSY });
    expect(await opRow("op_x")).toMatchObject({ status: "failed", error: "written meanwhile" });
    asked.mockRestore();
    await expect(op.call()).resolves.toEqual({ txHash: op.hash(9) });
    expect(op.state.runs).toBe(0);
    expect(await opRow("op_else")).toEqual(before);
  });

  it("a row from before hashes were kept, its effect on chain: confirmed without one", async () => {
    await stageSubmitted(STALE_SUBMITTED_MS + 1_000);
    const op = serverOp();
    op.state.landed = true;
    await expect(op.call()).resolves.toEqual({ txHash: "" });
    expect(op.state.runs).toBe(0);
  });

  it("stale submitted row that never landed: claimed and run once", async () => {
    await stageSubmitted(STALE_SUBMITTED_MS + 1_000);
    const op = serverOp([], { delayMs: 20 });
    const results = await Promise.allSettled([op.call(), op.call()]);
    expect(op.state.runs).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await opRow("op_x")).toMatchObject({ status: "confirmed", txHash: op.hash(1) });
  });
});
