import "server-only";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { withAdvisoryLock } from "@/db/advisory-lock";
import { db, type Db } from "@/db/client";
import { campaigns, escrowOps, type Campaign, type EscrowOp } from "@/db/schema";
import type { CampaignRoles, EscrowPort, Submitted } from "@/escrow/port";
import { AppError, isAppError, isUniqueViolation } from "@/lib/errors";
import { idempotencyKey, newId } from "@/lib/ids";
import { log } from "@/lib/logger";
import { isExpired, txHashOf, txMaxTime } from "@/lib/tx";

/**
 * Wallet-signed escrow operations follow one protocol (AD-9):
 *
 *   prepare  → escrow_op(intent) + unsigned XDR, hash recorded
 *   sign     → in the user's wallet, client side
 *   submit   → hash of signed XDR must equal the prepared hash,
 *              escrow_op(submitted → confirmed | failed) with tx hash
 *
 * Chain state, not the send-transaction response, decides the outcome: each
 * op carries a `verify` closure that reads the escrow and reports whether the
 * op's effect is visible. It runs after submit, after a submit error, and
 * when a stale `submitted` or a `failed` row is prepared again. The
 * idempotency key makes a retried prepare reuse the same row, and a
 * confirmed row can never be submitted twice.
 *
 * `onConfirmed` is the caller's domain write for a confirmed op (payout
 * released, campaign funded, ...). It runs after a submit confirms and also
 * when prepare meets an op that is already confirmed, so a reconciled op never
 * leaves campaign or payout state behind the chain. It must be idempotent.
 */
export type OpKind = EscrowOp["kind"];

/**
 * Reads chain state; true when the op's own transaction landed and its effect
 * is visible on the escrow. `op` is the row as it was before this check, with
 * what prepare recorded in its payload.
 */
export type Verify = (res: Submitted, op: EscrowOp) => Promise<boolean>;

/**
 * Thrown by a verifier when the op's transaction landed but what it did
 * cannot be pinned down (a deploy whose contract id is unknown). The row is
 * left as it is: neither confirmed from a guess nor failed and rebuilt into a
 * second transaction. The operator resolves it.
 */
export class OpUnresolved extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("CONFLICT", message, details);
    this.name = "OpUnresolved";
  }
}

/** Domain write for a confirmed op; idempotent (only moves rows not yet in the target state). */
export type OnConfirmed = (op: EscrowOp) => Promise<void>;

/** A `submitted` row older than this is treated as abandoned and reconciled from chain state. */
export const STALE_SUBMITTED_MS = 120_000;

/**
 * A close (dispute op) that is confirmed, intent/submitted and touched within
 * STALE_SUBMITTED_MS, or sent and still able to land whatever its send
 * answered. Its confirm rejects every pending or appealed submission, so intake
 * and appeals stop while it holds; an abandoned one stops blocking once stale
 * and expired.
 */
export async function closeInFlight(campaignId: string, conn: Db = db): Promise<boolean> {
  const freshSince = Date.now() - STALE_SUBMITTED_MS;
  const rows = await conn
    .select()
    .from(escrowOps)
    .where(and(eq(escrowOps.campaignId, campaignId), eq(escrowOps.kind, "dispute")));
  return rows.some((op) => opMayLand(op) || (op.status !== "failed" && op.updatedAt.getTime() > freshSince));
}

export interface PreparedOp {
  opId: string;
  kind: OpKind;
  unsignedXdr: string;
  milestoneIndex: number | null;
}

interface PrepareArgs {
  campaignId: string;
  kind: OpKind;
  /** parts that make this op unique, e.g. ["release", campaignId, milestoneIndex] */
  keyParts: Array<string | number>;
  /** `contractId` (deploy) is kept in the payload so a lost reply can still be verified. */
  build: () => Promise<{ unsignedXdr: string; milestoneIndex?: number; contractId?: string }>;
  verify: Verify;
  onConfirmed: OnConfirmed;
}

/** A verifier error never confirms an op: a flaky read counts as "not visible". */
async function safeVerify(verify: () => Promise<boolean>, ctx: { opId: string; kind: OpKind }): Promise<boolean> {
  try {
    return await verify();
  } catch (e) {
    if (e instanceof OpUnresolved) throw e;
    log.warn("escrow op verify failed", { ...ctx, err: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

/**
 * Before a rebuild or a re-run a verifier error must not count as "not
 * visible": the op may have landed. Refuse with a retryable conflict and
 * leave the row as it is.
 */
async function strictVerify(verify: () => Promise<boolean>, ctx: { opId: string; kind: OpKind }): Promise<boolean> {
  try {
    return await verify();
  } catch (e) {
    if (e instanceof OpUnresolved) throw e;
    log.warn("escrow op verify failed before retry", { ...ctx, err: e instanceof Error ? e.message : String(e) });
    throw AppError.conflict("could not read chain state; retry");
  }
}

/** One transaction prepared for an op, as its payload keeps it. */
interface Attempt {
  unsignedHash: string;
  /** The envelope's maxTime in unix seconds, null without one. Absent on rows written before it was kept. */
  maxTime?: number | null;
  milestoneIndex?: number | null;
  contractId?: string;
}

/**
 * The op's current attempt, with the ones sent before it that may still land.
 * A send that failed can land later, up to its maxTime. The network takes at
 * most one of them (they carry the same sequence number), so a newer one is
 * then refused and the one that landed has to be found here.
 */
type OpPayload = Partial<Attempt> & { earlier?: Attempt[] };

const payloadOf = (op: EscrowOp) => op.payload as OpPayload;

/** A transaction this long past its maxTime is in no later ledger and Horizon has shown every ledger that could hold it. */
const LANDING_MARGIN_S = 60;
/** For an op recorded without its maxTime: far longer than any envelope of the provider's lives. */
const UNRECORDED_LIFETIME_S = 3600;

function mayLand(a: Partial<Attempt>, sentAt: Date, nowMs = Date.now()): boolean {
  if (a.maxTime === null) return true;
  return (a.maxTime ?? sentAt.getTime() / 1000 + UNRECORDED_LIFETIME_S) + LANDING_MARGIN_S > nowMs / 1000;
}

/** True when a transaction sent for this op is on chain or can still get there. */
export function opMayLand(op: EscrowOp): boolean {
  if (op.status === "confirmed") return true;
  const { earlier = [], ...current } = payloadOf(op);
  return (op.status !== "intent" && mayLand(current, op.updatedAt)) || earlier.some((a) => mayLand(a, op.updatedAt));
}

/**
 * True when any transaction of this op went to the network, the current one or
 * one before it. Its effect may be on chain with nothing recorded, and only
 * another prepare finds that out.
 */
export function opWasSent(op: EscrowOp): boolean {
  return op.status !== "intent" || (payloadOf(op).earlier ?? []).length > 0;
}

function preparedHash(op: EscrowOp): string | undefined {
  return payloadOf(op).unsignedHash;
}

/** Matches the row only while it still carries this prepared hash, i.e. no prepare has reused it since. */
function stillPrepared(id: string, hash: string) {
  return and(eq(escrowOps.id, id), sql`${escrowOps.payload}->>'unsignedHash' = ${hash}`);
}

/**
 * Confirm a row that is `from` one of the given statuses and still carries
 * `hash`. A late writer whose row was reconciled and reused meanwhile updates
 * nothing and gets a conflict instead of overwriting the new intent.
 * `contractId` (deploy) is kept in the payload so `onConfirmed` can replay it.
 * `landed` is the attempt that is on chain, when it is not the current one.
 */
async function markConfirmed(
  conn: Db,
  op: EscrowOp,
  hash: string,
  from: Array<EscrowOp["status"]>,
  contractId?: string,
  landed?: Attempt,
): Promise<EscrowOp> {
  const known = { ...landed, ...(contractId ? { contractId } : {}) };
  const payload = Object.keys(known).length > 0 ? sql`${escrowOps.payload} || ${JSON.stringify(known)}::jsonb` : undefined;
  const [row] = await conn
    .update(escrowOps)
    .set({ status: "confirmed", txHash: landed?.unsignedHash ?? hash, error: null, ...(payload ? { payload } : {}) })
    .where(and(stillPrepared(op.id, hash), inArray(escrowOps.status, from)))
    .returning();
  if (!row) throw AppError.conflict(`${op.kind} changed concurrently; retry`);
  return row;
}

/** Fail a submitted row that still carries `hash`; a row reused meanwhile is left alone. */
async function markFailed(conn: Db, op: EscrowOp, hash: string, message: string): Promise<void> {
  const moved = await conn
    .update(escrowOps)
    .set({ status: "failed", error: message.slice(0, 1000) })
    .where(and(stillPrepared(op.id, hash), eq(escrowOps.status, "submitted")))
    .returning({ id: escrowOps.id });
  if (moved.length !== 1) log.warn("escrow op changed before it could be marked failed", { opId: op.id, kind: op.kind });
}

/**
 * A stale `submitted` or a `failed` row may still have landed on chain, and so
 * may any attempt sent before it. Ask the chain first: if the effect is there
 * under one of their hashes the op is confirmed with that hash, and the caller
 * gets a conflict instead of a second tx. Otherwise the row is left `failed`
 * for a fresh prepare. Returns the attempts that can still land.
 */
async function reconcile(conn: Db, op: EscrowOp, args: PrepareArgs): Promise<Attempt[]> {
  const { earlier = [], ...current } = payloadOf(op);
  const hash = current.unsignedHash;
  const sent = [...(hash && op.status !== "intent" ? [{ ...current, unsignedHash: hash }] : []), ...earlier];
  // Taken before the chain is read: what could no longer land then is settled by that read.
  const open = sent.filter((a) => mayLand(a, op.updatedAt));
  for (const a of sent) {
    const asSent = { ...op, payload: { ...a } };
    if (!hash || !(await strictVerify(() => args.verify({ txHash: a.unsignedHash }, asSent), { opId: op.id, kind: op.kind }))) continue;
    const row = await markConfirmed(conn, op, hash, ["intent", "submitted", "failed"], undefined, a.unsignedHash === hash ? undefined : a);
    log.info("escrow op reconciled from chain", { opId: op.id, kind: op.kind, txHash: a.unsignedHash });
    await args.onConfirmed(row);
    throw AppError.conflict(`${op.kind} already confirmed (tx ${a.unsignedHash})`);
  }
  if (op.status === "submitted") {
    const moved = await conn
      .update(escrowOps)
      .set({ status: "failed", error: "abandoned in submitted; effect not visible on chain" })
      .where(and(eq(escrowOps.id, op.id), eq(escrowOps.status, "submitted")))
      .returning({ id: escrowOps.id });
    if (moved.length !== 1) throw AppError.conflict(`${op.kind} changed concurrently; retry`);
    log.warn("stale escrow op marked failed", { opId: op.id, kind: op.kind });
  }
  return open;
}

export async function prepareOp(args: PrepareArgs, conn: Db = db): Promise<PreparedOp> {
  const key = idempotencyKey(args.keyParts);
  const existing = (await conn.select().from(escrowOps).where(eq(escrowOps.idempotencyKey, key)).limit(1))[0];
  if (existing?.status === "confirmed") {
    // The domain write may have been lost (crash after confirm); replay it before refusing.
    await args.onConfirmed(existing);
    throw AppError.conflict(`${args.kind} already confirmed (tx ${existing.txHash ?? "?"})`);
  }
  if (existing?.status === "submitted" && Date.now() - existing.updatedAt.getTime() < STALE_SUBMITTED_MS) {
    throw AppError.conflict(`${args.kind} is being submitted; wait for confirmation`);
  }
  const earlier = existing ? await reconcile(conn, existing, args) : [];

  const built = await args.build();
  const unsignedHash = txHashOf(built.unsignedXdr);
  const payload = {
    unsignedHash,
    maxTime: txMaxTime(built.unsignedXdr),
    milestoneIndex: built.milestoneIndex ?? null,
    ...(built.contractId ? { contractId: built.contractId } : {}),
    ...(earlier.length > 0 ? { earlier } : {}),
  };

  if (existing) {
    // Only the row that was read (`reconcile` leaves a stale `submitted` one `failed`): an attempt sent
    // while this one was being built is not in `earlier` and must not be written over.
    const read = preparedHash(existing);
    const reused = await conn
      .update(escrowOps)
      .set({ status: "intent", payload, error: null })
      .where(and(read ? stillPrepared(existing.id, read) : eq(escrowOps.id, existing.id), eq(escrowOps.status, existing.status === "intent" ? "intent" : "failed")))
      .returning({ id: escrowOps.id });
    if (reused.length !== 1) throw AppError.conflict(`${args.kind} changed concurrently; retry`);
    return { opId: existing.id, kind: args.kind, unsignedXdr: built.unsignedXdr, milestoneIndex: payload.milestoneIndex };
  }
  const id = newId("op");
  try {
    await conn.insert(escrowOps).values({ id, campaignId: args.campaignId, kind: args.kind, idempotencyKey: key, payload, status: "intent" });
  } catch (e) {
    if (isUniqueViolation(e)) throw AppError.conflict(`${args.kind} is already being prepared; retry`);
    throw e;
  }
  return { opId: id, kind: args.kind, unsignedXdr: built.unsignedXdr, milestoneIndex: payload.milestoneIndex };
}

export interface SubmitResult extends Submitted {
  op: EscrowOp;
}

/** The op row for this campaign, or NOT_FOUND. */
export async function findOp(opId: string, campaignId: string, conn: Db = db): Promise<EscrowOp> {
  const op = (
    await conn
      .select()
      .from(escrowOps)
      .where(and(eq(escrowOps.id, opId), eq(escrowOps.campaignId, campaignId)))
      .limit(1)
  )[0];
  if (!op) throw AppError.notFound("escrow operation");
  return op;
}

/** The Trustless Work status and (already truncated) body a failed request carries in its details; never headers. */
function twFailure(e: unknown): { status?: unknown; body?: string } {
  if (!isAppError(e) || !e.details) return {};
  const { status, body } = e.details;
  return {
    ...(status !== undefined ? { status } : {}),
    ...(typeof body === "string" ? { body: body.slice(0, 500) } : {}),
  };
}

/**
 * A check that must hold when the op is claimed for sending, run with the
 * claim under the advisory lock `lock`: no other claim under that lock can
 * pass its check between this one's check and its claim.
 */
export interface ClaimGuard {
  lock: string;
  check: (tx: Db) => Promise<void>;
}

export async function submitOp(
  input: { opId: string; campaignId: string; signedXdr: string; expectedKind: OpKind; verify: Verify; claimGuard?: ClaimGuard },
  escrow: EscrowPort,
  conn: Db = db,
): Promise<SubmitResult> {
  const op = await findOp(input.opId, input.campaignId, conn);
  if (op.kind !== input.expectedKind) {
    throw AppError.validation(`operation is a ${op.kind}, not a ${input.expectedKind}`);
  }
  if (op.status === "confirmed") throw AppError.conflict("operation already confirmed");
  if (op.status === "submitted") throw AppError.conflict("operation already submitted");

  const expected = preparedHash(op);
  const actual = txHashOf(input.signedXdr);
  if (!expected || expected !== actual) {
    throw AppError.validation("signed transaction does not match the prepared operation");
  }
  // Past its own maxTime the network refuses it: never send it, the row stays `intent` for a fresh prepare.
  if (isExpired(input.signedXdr)) throw AppError.expired();

  // Claim the row first so two concurrent submits cannot both reach the network. Only while it still
  // carries this hash: a prepare since the check above would leave what is sent here recorded nowhere.
  const claim = (c: Db) =>
    c
      .update(escrowOps)
      .set({ status: "submitted" })
      .where(and(stillPrepared(op.id, expected), eq(escrowOps.status, "intent")))
      .returning({ id: escrowOps.id });
  const guard = input.claimGuard;
  const claimed = guard
    ? await withAdvisoryLock(conn, guard.lock, async (tx) => {
        await guard.check(tx);
        return claim(tx);
      })
    : await claim(conn);
  if (claimed.length !== 1) throw AppError.conflict("operation already in progress");

  const ctx = { opId: op.id, kind: op.kind };
  let res: Submitted;
  try {
    res = await escrow.submit(input.signedXdr);
  } catch (e) {
    // A timeout can hide a tx that landed; only the chain can tell.
    if (!(await safeVerify(() => input.verify({ txHash: actual }, op), ctx))) {
      const message = e instanceof Error ? e.message : String(e);
      const tw = twFailure(e);
      if (isExpired(input.signedXdr)) {
        await markFailed(conn, op, actual, "expired");
        log.error("escrow op failed: transaction expired", { ...ctx, err: message, ...tw });
        throw AppError.expired();
      }
      await markFailed(conn, op, actual, message);
      log.error("escrow op failed", { ...ctx, err: message, ...tw });
      throw e;
    }
    log.warn("escrow submit errored but effect is on chain", { ...ctx, txHash: actual });
    res = { txHash: actual };
  }

  const submitted = res;
  if (!(await safeVerify(() => input.verify(submitted, op), ctx))) {
    await markFailed(conn, op, actual, "effect not visible on chain");
    log.error("escrow op not visible on chain", { ...ctx, txHash: actual });
    throw new AppError("ESCROW", "effect not visible on chain", { txHash: actual });
  }
  const updated = await markConfirmed(conn, op, actual, ["submitted"], res.contractId);
  log.info("escrow op confirmed", { ...ctx, txHash: actual });
  return { ...res, txHash: actual, op: updated };
}

/**
 * Server-signed ops run at most once per idempotency key: the row is claimed
 * (inserted, or moved from intent/failed/stale submitted) as `submitted`
 * before `run`, so a concurrent or repeated call gets a conflict instead of a
 * second tx. Like wallet ops, `verify` reads chain state and decides the
 * outcome after `run`, after `run` throws, and before a failed or stale row is
 * run again. A reconciled op whose tx hash was never recorded keeps `""`.
 */
export async function recordServerOp(
  input: {
    campaignId: string;
    kind: OpKind;
    keyParts: Array<string | number>;
    run: () => Promise<Submitted>;
    verify: () => Promise<boolean>;
  },
  conn: Db = db,
): Promise<Submitted> {
  const key = idempotencyKey(input.keyParts);
  const existing = (await conn.select().from(escrowOps).where(eq(escrowOps.idempotencyKey, key)).limit(1))[0];
  if (existing?.status === "confirmed") return { txHash: existing.txHash ?? "" };
  if (existing?.status === "submitted" && Date.now() - existing.updatedAt.getTime() < STALE_SUBMITTED_MS) {
    throw AppError.conflict(`${input.kind} in progress`);
  }

  let id: string;
  // Claim token: the updated_at this caller writes. A later stale takeover changes it.
  const claimedAt = new Date();
  if (!existing) {
    id = newId("op");
    try {
      await conn
        .insert(escrowOps)
        .values({ id, campaignId: input.campaignId, kind: input.kind, idempotencyKey: key, payload: {}, status: "submitted", updatedAt: claimedAt });
    } catch (e) {
      if (isUniqueViolation(e)) throw AppError.conflict(`${input.kind} in progress`);
      throw e;
    }
  } else {
    id = existing.id;
    const ctx = { opId: id, kind: existing.kind };
    // A failed or abandoned op may have landed after all: never run it twice.
    if (await strictVerify(input.verify, ctx)) {
      const txHash = existing.txHash ?? "";
      const done = await conn
        .update(escrowOps)
        .set({ status: "confirmed", txHash, error: null })
        .where(and(eq(escrowOps.id, id), eq(escrowOps.status, existing.status)))
        .returning({ id: escrowOps.id });
      if (done.length !== 1) throw AppError.conflict(`${input.kind} in progress`);
      log.info("server escrow op reconciled from chain", ctx);
      return { txHash };
    }
    const claimable =
      existing.status === "submitted"
        ? and(eq(escrowOps.status, "submitted"), lt(escrowOps.updatedAt, new Date(Date.now() - STALE_SUBMITTED_MS)))
        : inArray(escrowOps.status, ["intent", "failed"]);
    const claimed = await conn
      .update(escrowOps)
      .set({ status: "submitted", error: null, updatedAt: claimedAt })
      .where(and(eq(escrowOps.id, id), claimable))
      .returning({ id: escrowOps.id });
    if (claimed.length !== 1) throw AppError.conflict(`${input.kind} in progress`);
  }

  const ctx = { opId: id, kind: input.kind };
  const record = async (set: { status: "confirmed" | "failed"; txHash?: string; error: string | null }) => {
    const done = await conn
      .update(escrowOps)
      .set(set)
      .where(and(eq(escrowOps.id, id), eq(escrowOps.status, "submitted"), eq(escrowOps.updatedAt, claimedAt)))
      .returning({ id: escrowOps.id });
    if (done.length !== 1) {
      log.warn("server escrow op was taken over before its result was recorded", { ...ctx, status: set.status });
      throw AppError.conflict(`${input.kind} changed concurrently; retry`);
    }
  };
  let res: Submitted;
  try {
    res = await input.run();
  } catch (e) {
    if (await safeVerify(input.verify, ctx)) {
      log.warn("server escrow op errored but effect is on chain", ctx);
      await record({ status: "confirmed", txHash: "", error: null });
      return { txHash: "" };
    }
    const message = e instanceof Error ? e.message : String(e);
    await record({ status: "failed", error: message.slice(0, 1000) });
    throw e;
  }
  if (!(await safeVerify(input.verify, ctx))) {
    await record({ status: "failed", txHash: res.txHash, error: "effect not visible on chain" });
    log.error("server escrow op not visible on chain", { ...ctx, txHash: res.txHash });
    throw new AppError("ESCROW", "effect not visible on chain", { txHash: res.txHash });
  }
  await record({ status: "confirmed", txHash: res.txHash, error: null });
  return res;
}

export async function listOps(campaignId: string, conn: Db = db): Promise<EscrowOp[]> {
  return conn.select().from(escrowOps).where(eq(escrowOps.campaignId, campaignId)).orderBy(escrowOps.at);
}

export async function campaignOwnedBy(campaignId: string, funderPubkey: string, conn: Db = db) {
  const c = (await conn.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1))[0];
  if (!c) throw AppError.notFound("campaign");
  if (c.funderPubkey !== funderPubkey) throw AppError.forbidden("not the funder of this campaign");
  return c;
}

/** The roles this campaign's escrow was deployed with, by its row (`prepareDeploy`). */
export function campaignRoles(c: Pick<Campaign, "funderPubkey" | "releaseSignerPubkey" | "disputeResolverPubkey">): CampaignRoles {
  return { funder: c.funderPubkey, releaseSigner: c.releaseSignerPubkey ?? c.funderPubkey, disputeResolver: c.disputeResolverPubkey };
}
