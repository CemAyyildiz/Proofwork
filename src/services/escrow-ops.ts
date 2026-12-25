import "server-only";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { withAdvisoryLock } from "@/db/advisory-lock";
import { db, type Db } from "@/db/client";
import { campaigns, escrowOps, type Campaign, type EscrowOp } from "@/db/schema";
import { stepSent } from "@/domain/campaign-status";
import type { CampaignRoles, EscrowPort, EscrowState, Submitted } from "@/escrow/port";
import type { SignatureGap } from "@/escrow/signatures";
import { AppError, isAppError, isUniqueViolation } from "@/lib/errors";
import { idempotencyKey, newId } from "@/lib/ids";
import { log } from "@/lib/logger";
import { isExpired, txHashOf, txMaxTime, txNumber } from "@/lib/tx";

/**
 * Wallet-signed escrow operations follow one protocol (AD-9):
 *
 *   prepare  → escrow_op(intent) + unsigned XDR, hash recorded
 *   sign     → in the user's wallet, client side
 *   submit   → hash of signed XDR must equal the prepared hash,
 *              escrow_op(submitted → confirmed | failed) with tx hash
 *
 * The chain, not the send-transaction response, decides the outcome, in two
 * questions with two sources. Horizon says whether the op's own transaction
 * landed (`txSucceeded`); the op's `verify` closure reads the escrow and says
 * whether its effect is there. Only a transaction that is over is called
 * failed: it was refused, or it failed in its ledger. One the escrow does not
 * show yet, one no ledger holds so far, and one nobody could be asked about
 * stay `submitted` with an `error`, and the caller gets `OpUnresolved`. An op
 * is asked about after submit, after a submit error, and when an open, stale or
 * failed row is prepared again. The idempotency key makes a retried prepare
 * reuse the same row, and a confirmed row can never be submitted twice.
 *
 * `onConfirmed` is the caller's domain write for a confirmed op (payout
 * released, campaign funded, ...). It runs after a submit confirms and also
 * when prepare meets an op that is already confirmed, so a reconciled op never
 * leaves campaign or payout state behind the chain. It must be idempotent.
 */
export type OpKind = EscrowOp["kind"];

/**
 * Reads the escrow; true when the op's effect is on it. `landed`: the network
 * has reported the op's own transaction, so what is seen is that transaction's
 * doing; without it the effect may be another's. `op` is the row as it was
 * before this check, with what prepare recorded in its payload.
 */
export type Verify = (res: Submitted, op: EscrowOp, landed: boolean) => Promise<boolean>;

/** Why a step was answered with a conflict, for the page that asked (`details.reason`). */
export type StepConflict =
  /** Its transaction is on chain and recorded: nothing is left to sign. */
  | "confirmed"
  /** Another request is sending it. */
  | "in-progress"
  /** It was sent and is not known to be done: the next press looks it up first. */
  | "unresolved"
  /** Stellar refused it: it lacks a signature its account asks for. */
  | "signature"
  /** It was not taken, or failed in its ledger: it is over, and the next press builds a new one. */
  | "refused";

/** `known`: the step's transaction and milestone, for a page that shows them (a release found on chain is one more payout made). */
export const stepConflict = (reason: StepConflict, message: string, known: { txHash?: string | null; milestoneIndex?: number | null } = {}) =>
  new AppError("CONFLICT", message, { reason, ...known });

/**
 * Runs the checks that come before an op's transaction is sent. What stops the
 * op here says so (`details.sent`), so that the page does not warn that it may
 * be on chain. For an op that is past `intent` nothing is claimed: another
 * request may have sent it.
 */
export async function beforeSending<T>(op: Pick<EscrowOp, "status">, check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (e) {
    throw op.status === "intent" && isAppError(e) ? new AppError(e.code, e.message, { ...e.details, sent: false }, { cause: e }) : e;
  }
}

/** A step as the page names it: closing a campaign disputes its close milestone, approving takes three transactions. */
const STEP: Record<OpKind, string> = {
  deploy: "deploy",
  fund: "fund",
  append_milestones: "approve",
  mark_delivered: "approve",
  approve: "approve",
  release: "release",
  dispute: "close",
  resolve: "resolve",
  withdraw_remaining: "return",
};

/** What the second of two presses of one step reads. */
const CHANGED = "another press or tab changed this step meanwhile. Reload the page and press again";
const BUSY = "another press is still working on this approval. Wait a minute, then reload the page and press again";
const sending = (kind: OpKind) => stepConflict("in-progress", `${STEP[kind]} is being submitted; wait for confirmation`);

/**
 * The op's transaction went out and its outcome is not settled: it landed but
 * the escrow does not show its effect yet, no ledger Stellar shows holds it so
 * far, nobody could say whether it landed, or a verifier cannot pin down what
 * it did (a deploy whose contract id is unknown). The row is left `submitted`:
 * neither confirmed from a guess nor failed and built into a second
 * transaction. The next prepare asks again.
 */
export class OpUnresolved extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("CONFLICT", message, { ...details, reason: "unresolved" satisfies StepConflict });
    this.name = "OpUnresolved";
  }
}

/** Domain write for a confirmed op; idempotent (only moves rows not yet in the target state). */
export type OnConfirmed = (op: EscrowOp) => Promise<void>;

/** A `submitted` row older than this is treated as abandoned and reconciled from chain state. */
export const STALE_SUBMITTED_MS = 120_000;

/** The close of each of these campaigns, from the moment it is prepared: one row, whatever became of it. */
const closeOps = async (campaignIds: readonly string[], conn: Db): Promise<EscrowOp[]> =>
  campaignIds.length === 0 ? [] : conn.select().from(escrowOps).where(and(inArray(escrowOps.campaignId, [...new Set(campaignIds)]), eq(escrowOps.kind, "dispute")));

/** What a contributor reads whose post or re-review comes while a close is in flight. */
export const CLOSING = "the funder is closing this campaign. If it is still open in a few minutes, try again";

/**
 * Whether a close (dispute op) is on its way. Its confirm rejects every pending
 * or appealed submission, so intake and appeals stop while one is. One that was
 * only prepared stops blocking after STALE_SUBMITTED_MS. One that was sent has
 * most likely landed, whether or not its request could still say so, and blocks
 * until somebody has looked it up (`stepSent`); after that as long as it can
 * still land.
 */
export async function closeInFlight(campaignId: string, conn: Db = db): Promise<boolean> {
  return (await closesInFlight([campaignId], conn)).has(campaignId);
}

/** Those of the campaigns whose close is on its way (`closeInFlight`). */
export async function closesInFlight(campaignIds: readonly string[], conn: Db = db): Promise<Set<string>> {
  const freshSince = Date.now() - STALE_SUBMITTED_MS;
  const onItsWay = (op: EscrowOp) => stepSent(op) || opMayLand(op) || (op.status === "intent" && op.updatedAt.getTime() > freshSince);
  return new Set((await closeOps(campaignIds, conn)).filter(onItsWay).map((op) => op.campaignId));
}

/** Refuses what a close on its way would lock into a closed escrow: a new prize, or the budget of a campaign that was never funded. */
export async function assertNotClosing(campaignId: string, conn: Db): Promise<void> {
  if (!(await closeInFlight(campaignId, conn))) return;
  throw AppError.conflict("campaign is closing: a close was prepared or sent for it. Press Close to finish it, or try again in a few minutes if you did not sign it");
}

/** A close is visible once the close milestone (index 0) reads back as disputed, or as resolved after that. */
export function showsClose({ milestones }: Pick<EscrowState, "milestones">): boolean {
  const close = milestones[0];
  return close?.disputed === true || close?.resolved === true;
}

/**
 * Whether the close the escrow shows is the app's own, with nothing recorded
 * of it yet: its reply was lost, or a wallet sent by itself what it was given.
 * Horizon names it; while one of its transactions can still turn up there, the
 * escrow's word is enough. `shown` reads the escrow. It and `escrow` are asked
 * only when a close was ever prepared here.
 */
export async function ownCloseShown(campaignId: string, shown: () => Promise<boolean>, escrow: () => EscrowPort, conn: Db): Promise<boolean> {
  const rows = await closeOps([campaignId], conn);
  if (rows.length === 0 || !(await shown())) return false;
  for (const op of rows) if (opMayLand(op, true) || (await landedHash(op, escrow())) !== null) return true;
  return false;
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
  /**
   * `contractId` (deploy) and `amount` (return) are kept in the payload, so the effect can be verified after a lost reply.
   * A build that meets this step's own effect on the escrow calls `unlessOurs` before it says whose that is: it throws
   * while a transaction of this step can still turn up in Horizon, because then it is taken for the one that did it.
   */
  build: (unlessOurs: () => void) => Promise<{ unsignedXdr: string; milestoneIndex?: number; contractId?: string; amount?: string }>;
  verify: Verify;
  onConfirmed: OnConfirmed;
}

/** While an effect is waited for, a read that fails counts as "not visible yet"; it never confirms an op. */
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
 * Before a rebuild or a re-run a question without an answer must not count as
 * "no": the op may have landed. Refuse with a retryable conflict and leave the
 * row as it is.
 */
async function strictly<T>(ask: () => Promise<T>, ctx: { opId: string; kind: OpKind }): Promise<T> {
  try {
    return await ask();
  } catch (e) {
    if (e instanceof OpUnresolved) throw e;
    log.warn("chain not readable before a retry", { ...ctx, err: e instanceof Error ? e.message : String(e) });
    throw AppError.conflict("could not read chain state; retry");
  }
}

/**
 * True for the provider's own answer that the transaction was not taken, as
 * opposed to a reply that never came: the 4xx of a request it refused, or a
 * status FAILED (`submit` gives it a `reason`).
 */
function refusedOutright(e: unknown): boolean {
  if (!isAppError(e)) return false;
  const status = e.details?.["status"];
  return e.details?.["reason"] !== undefined || (typeof status === "number" && status >= 400 && status < 500 && status !== 408);
}

type Outcome =
  /** Landed, and the escrow shows its effect. */
  | "done"
  /** Landed, but the escrow does not show it yet. */
  | "unseen"
  /** Not on chain, and it will not get there: it was refused, or it failed in its ledger. */
  | "absent"
  /** Not refused, and in no ledger so far: until its envelope expires it can still get into one. */
  | "waiting"
  /** Nobody could say whether it landed. */
  | "unknown";

/**
 * What became of the transaction `txHash` after it was sent. `failure` is what
 * the send threw, if it did. Horizon is waited for, except after an outright
 * refusal, where one look is enough and its silence changes nothing.
 */
async function outcomeOf(escrow: EscrowPort, txHash: string, failure: unknown, effect: () => Promise<boolean>, ctx: { opId: string; kind: OpKind }): Promise<Outcome> {
  const refused = refusedOutright(failure);
  let landed: boolean;
  try {
    landed = await escrow.txSucceeded(txHash, { once: refused });
  } catch (e) {
    log.warn("could not ask whether a transaction landed", { ...ctx, txHash, err: e instanceof Error ? e.message : String(e) });
    return refused ? "absent" : "unknown";
  }
  if (landed) return (await escrow.waitUntil(effect)) ? "done" : "unseen";
  return refused || (await escrow.txFailed(txHash).catch(() => false)) ? "absent" : "waiting";
}

const OPEN_STEP = {
  unseen: (step: string) => `the ${step} transaction landed on Stellar, but the escrow does not show it yet. Reload the page in a minute and press again to record it; it is not sent twice`,
  unknown: (step: string) => `the ${step} transaction was sent, but Stellar could not be asked whether it landed. Reload the page in a minute and press again; it is looked up first and not sent twice`,
  waiting: (step: string) => `the ${step} transaction was sent, but Stellar does not show it yet. Reload the page in a minute and press again; it is looked up first and not sent twice`,
  /** Found by the look-up of `settleLostSteps`, which leaves the record to the press. */
  unrecorded: (step: string) => `the ${step} transaction landed on Stellar and is not recorded yet. Press again to record it; it is not sent twice`,
  /** The escrow has the effect while Horizon holds no transaction of this step. */
  unnamed: (step: string) => `the escrow already shows this ${step}, but Stellar's records do not show its transaction yet. Reload the page in a minute and press again to record it; it is not sent twice`,
};

/** What an open step says, on its row and to whoever asked for it. */
function openStep(kind: OpKind, txHash: string, outcome: keyof typeof OPEN_STEP): OpUnresolved {
  return new OpUnresolved(OPEN_STEP[outcome](STEP[kind]), { txHash });
}

/** The note of a step that was sent and never got into a ledger. */
const NEVER_LANDED = "this transaction did not get onto Stellar, and it no longer can. Press again to build a new one";

/** One transaction prepared for an op, as its payload keeps it. */
interface Attempt {
  unsignedHash: string;
  /** The envelope's maxTime in unix seconds, null without one. Absent on rows written before it was kept. */
  maxTime?: number | null;
  /** The envelope's sequence number. Absent on rows written before it was kept. */
  sequence?: string;
  milestoneIndex?: number | null;
  contractId?: string;
  amount?: string;
  /** Only given to the wallet, never sent from here. Some wallets send what they sign. */
  handed?: true;
}

/**
 * The op's current attempt, with the ones before it that may still land: sent
 * from here, or only given to the wallet. A send that failed can land later,
 * up to its maxTime. The network takes at most one of them (they carry the
 * same sequence number), so a newer one is then refused and the one that
 * landed has to be found here.
 */
type OpPayload = Partial<Attempt> & { earlier?: Attempt[]; /** Set by `settleLostSteps`. */ lookedUp?: true };

const payloadOf = (op: EscrowOp) => op.payload as OpPayload;

/** The job has asked what became of this op's transactions (`settleLostSteps`). One it left unsent did nothing, and never will. */
export const lookedUp = (op: EscrowOp): boolean => payloadOf(op).lookedUp === true;

/** Every transaction made for the op that is still on record, the current one first. One never sent from here is among them: a wallet may have sent what it signed by itself. */
function attemptsOf(op: EscrowOp): Attempt[] {
  const { earlier = [], ...current } = payloadOf(op);
  const { unsignedHash } = current;
  return [...(unsignedHash ? [{ ...current, unsignedHash, ...(op.status === "intent" ? { handed: true as const } : {}) }] : []), ...earlier];
}

const opByKey = async (key: string, conn: Db): Promise<EscrowOp | undefined> => (await conn.select().from(escrowOps).where(eq(escrowOps.idempotencyKey, key)).limit(1))[0];

/** A transaction this long past its maxTime is in no later ledger and Horizon has shown every ledger that could hold it. */
const LANDING_MARGIN_S = 60;
/** For an op recorded without its maxTime: far longer than any envelope of the provider's lives. */
const UNRECORDED_LIFETIME_S = 3600;

function mayLand(a: Partial<Attempt>, sentAt: Date, nowMs = Date.now()): boolean {
  if (a.maxTime === null) return true;
  return (a.maxTime ?? sentAt.getTime() / 1000 + UNRECORDED_LIFETIME_S) + LANDING_MARGIN_S > nowMs / 1000;
}

/**
 * True when a transaction sent for this op is on chain or can still get there.
 * With `handedOut` also one that was only given to the wallet: some wallets
 * send what they sign.
 */
export function opMayLand(op: EscrowOp, handedOut = false, nowMs = Date.now()): boolean {
  if (op.status === "confirmed") return true;
  const { earlier = [], ...current } = payloadOf(op);
  return ((handedOut || op.status !== "intent") && mayLand(current, op.updatedAt, nowMs)) || earlier.some((a) => (handedOut || !a.handed) && mayLand(a, op.updatedAt, nowMs));
}

/**
 * True when any transaction of this op went to the network, the current one or
 * one before it. Its effect may be on chain with nothing recorded, and only
 * another prepare finds that out.
 */
export function opWasSent(op: EscrowOp): boolean {
  return op.status !== "intent" || (payloadOf(op).earlier ?? []).some((a) => !a.handed);
}

/** What a page shows of a step that is on chain: its transaction, and the milestone it was for. */
function stepOf(op: EscrowOp): { txHash: string | null; milestoneIndex: number | null } {
  return { txHash: op.txHash || null, milestoneIndex: payloadOf(op).milestoneIndex ?? null };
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
  if (!row) throw AppError.conflict(CHANGED);
  return row;
}

/** Write why a submitted row that still carries `hash` failed or stays open; a row reused meanwhile is left alone. */
async function markEnded(conn: Db, op: EscrowOp, hash: string, status: "failed" | "submitted", message: string): Promise<void> {
  const moved = await conn
    .update(escrowOps)
    .set({ status, error: message.slice(0, 1000) })
    .where(and(stillPrepared(op.id, hash), eq(escrowOps.status, "submitted")))
    .returning({ id: escrowOps.id });
  if (moved.length !== 1) log.warn("escrow op changed before its outcome could be written", { opId: op.id, kind: op.kind, status });
}

/**
 * Confirms the op under the first of its transactions Horizon holds as landed,
 * and does its domain write. Null when none of them landed; while the escrow
 * does not show the one that did, the op stays open.
 */
async function recordLanded(conn: Db, escrow: EscrowPort, op: EscrowOp, args: Pick<PrepareArgs, "verify" | "onConfirmed">): Promise<EscrowOp | null> {
  const ctx = { opId: op.id, kind: op.kind };
  const hash = preparedHash(op);
  if (!hash) return null;
  for (const a of attemptsOf(op)) {
    if (!(await strictly(() => escrow.txSucceeded(a.unsignedHash, { once: true }), ctx))) continue;
    const asSent = { ...op, payload: { ...a } };
    if (!(await strictly(() => args.verify({ txHash: a.unsignedHash }, asSent, true), ctx))) throw openStep(op.kind, a.unsignedHash, "unseen");
    const row = await markConfirmed(conn, op, hash, ["intent", "submitted", "failed"], undefined, a.unsignedHash === hash ? undefined : a);
    log.info("escrow op reconciled from chain", { ...ctx, txHash: a.unsignedHash });
    await args.onConfirmed(row);
    return row;
  }
  return null;
}

/**
 * For an effect the escrow shows and the records do not: finds the app's own
 * transaction behind it and records the step, as another press of its button
 * would. False when no transaction prepared here did it. While one of them can
 * still turn up in Horizon it is taken for the one that did, and waits.
 */
export async function recordOwnStep(args: Pick<PrepareArgs, "keyParts" | "verify" | "onConfirmed">, escrow: EscrowPort, conn: Db): Promise<boolean> {
  const op = await opByKey(idempotencyKey(args.keyParts), conn);
  if (!op) return false;
  if (op.status === "confirmed") {
    await args.onConfirmed(op);
    return true;
  }
  if (beingSent(op)) throw sending(op.kind);
  if (await recordLanded(conn, escrow, op, args)) return true;
  const open = attemptsOf(op).find((a) => mayLand(a, op.updatedAt));
  if (open) throw openStep(op.kind, open.unsignedHash, "unnamed");
  return false;
}

/** The refusal for a step that is on chain and on record: nothing is left to sign. */
const alreadyConfirmed = (op: EscrowOp) => stepConflict("confirmed", `${STEP[op.kind]} already confirmed (tx ${op.txHash ?? "?"})`, stepOf(op));

/**
 * An open, stale or `failed` row may still have landed on chain, and so may
 * any attempt sent before it. Horizon is asked about each of their hashes: one
 * that landed confirms the op under its own hash, and the caller gets a
 * conflict instead of a second tx; while the escrow does not show it, the op
 * stays open. Horizon can be up to a minute behind the escrow, so an effect
 * that is there while one of the attempts can still turn up is taken for
 * theirs, and waits: as somebody else's it would be recorded for good without
 * its transaction, or answered with what to do about foreign money. Otherwise
 * the row is `failed` once none of them can land any more; until then it stays
 * open, whatever becomes of this prepare. Returns the attempts that can still
 * land.
 */
async function reconcile(conn: Db, escrow: EscrowPort, op: EscrowOp, args: PrepareArgs): Promise<Attempt[]> {
  const ctx = { opId: op.id, kind: op.kind };
  const sent = attemptsOf(op);
  // Taken before the chain is read: what could no longer land then is settled by that read.
  const open = sent.filter((a) => mayLand(a, op.updatedAt));
  const row = await recordLanded(conn, escrow, op, args);
  if (row) throw alreadyConfirmed(row);
  for (const a of sent) {
    // A deploy whose contract nobody knows shows nothing: only its transaction can tell.
    if (!mayLand(a, op.updatedAt) || (op.kind === "deploy" && !a.contractId)) continue;
    if (await safeVerify(() => args.verify({ txHash: a.unsignedHash }, { ...op, payload: { ...a } }, false), ctx)) throw openStep(op.kind, a.unsignedHash, "unnamed");
  }
  if (op.status === "submitted") {
    const over = open.length === 0;
    const moved = await conn
      .update(escrowOps)
      .set(over ? { status: "failed", error: NEVER_LANDED } : { error: OPEN_STEP.waiting(STEP[op.kind]), updatedAt: op.updatedAt })
      .where(and(eq(escrowOps.id, op.id), eq(escrowOps.status, "submitted")))
      .returning({ id: escrowOps.id });
    if (moved.length !== 1) throw AppError.conflict(CHANGED);
    if (over) log.warn("stale escrow op marked failed", ctx);
  }
  return open;
}

/**
 * The hash of a transaction made for this op that is on chain, the current
 * one or an earlier one, or null when none is. One that was only prepared is
 * asked about too. Throws a retryable conflict when nobody could say.
 */
export async function landedHash(op: EscrowOp, escrow: EscrowPort): Promise<string | null> {
  for (const { unsignedHash } of attemptsOf(op)) {
    if (await strictly(() => escrow.txSucceeded(unsignedHash, { once: true }), { opId: op.id, kind: op.kind })) return unsignedHash;
  }
  return null;
}

/** The steps whose outcome says on every page what a campaign waits for, and whether it takes posts. */
const LOOKED_UP: OpKind[] = ["deploy", "fund", "dispute"];
/** How long none of a step's transactions can land any more before it is looked up. Only once is asked, so Horizon's servers get the time to catch up. */
const LOOK_UP_AFTER_MS = 10 * 60_000;
/** No look-up starts later than this after the run began: one takes up to 10 s per transaction, and the route has 60 s. */
const LOOK_UP_BUDGET_MS = 30_000;

/**
 * Looks up, once, what became of each deploy, fund and close that nobody came
 * back to. One that did land, though its answer was lost or the wallet sent it
 * by itself, is marked as sent: every page then asks the funder for the press
 * that records it, and a campaign that is closed on its escrow takes no more
 * posts. One that was sent and did not land is over, and no longer keeps posts
 * out. Nothing is written to the campaign: that is the press's part, under the
 * rules of the step. A new prepare starts afresh. `began` is when the run began.
 */
export async function settleLostSteps(escrow: EscrowPort, conn: Db = db, began = Date.now()): Promise<{ landed: number; over: number }> {
  const rows = await conn
    .select({ op: escrowOps })
    .from(escrowOps)
    .innerJoin(campaigns, eq(campaigns.id, escrowOps.campaignId))
    .where(and(isNull(campaigns.closedAt), inArray(escrowOps.kind, LOOKED_UP), ne(escrowOps.status, "confirmed"), sql`${escrowOps.payload}->'lookedUp' is null`))
    .orderBy(asc(escrowOps.updatedAt));
  const lost = rows.flatMap(({ op }) => {
    const hash = preparedHash(op);
    return hash && !opMayLand(op, true, Date.now() - LOOK_UP_AFTER_MS) ? [{ op, hash }] : [];
  });
  const found = { landed: 0, over: 0 };
  for (const { op, hash } of lost) {
    if (Date.now() - began >= LOOK_UP_BUDGET_MS) break;
    try {
      const landed = (await landedHash(op, escrow)) !== null;
      const known = landed
        ? { status: "submitted" as const, error: OPEN_STEP.unrecorded(STEP[op.kind]) }
        : op.status === "submitted"
          ? { status: "failed" as const, error: NEVER_LANDED }
          : {};
      const settled = await conn
        .update(escrowOps)
        // The time stays: a step only signed would read as just prepared, and keep posts out again.
        .set({ ...known, updatedAt: op.updatedAt, payload: sql`${escrowOps.payload} || '{"lookedUp":true}'::jsonb` })
        .where(and(stillPrepared(op.id, hash), eq(escrowOps.status, op.status)))
        .returning({ id: escrowOps.id });
      if (settled.length !== 1) continue;
      found[landed ? "landed" : "over"] += 1;
      if (landed) log.warn("escrow step landed and is not recorded; it waits for the next press", { opId: op.id, kind: op.kind, campaignId: op.campaignId });
    } catch (e) {
      log.warn("escrow step not looked up", { opId: op.id, kind: op.kind, err: e instanceof Error ? e.message : String(e) });
    }
  }
  return found;
}

/** True while another request may be sending this op: a fresh `submitted` row, but for one whose request wrote why it stays open. */
function beingSent(op: EscrowOp): boolean {
  return op.status === "submitted" && op.error === null && Date.now() - op.updatedAt.getTime() < STALE_SUBMITTED_MS;
}

/**
 * Whether an earlier attempt is over, now that an envelope of its account with
 * another sequence number, `next`, was built for its step. It is once Horizon
 * names the transaction that used its number: another one, or itself when it
 * failed in its ledger.
 *
 * While Horizon names none, one that was sent may be it, and a second one
 * could do the step twice: that waits. One that was only given to the wallet
 * is as a rule simply overtaken by another payment of that account, so there
 * it is enough that a Horizon level with this moment does not hold it as
 * landed. A new number below its own comes from a node that is behind, and
 * says nothing about it.
 */
async function usedUp(
  { unsignedHash, sequence, handed }: Attempt & { sequence: string },
  next: { source: string; sequence: string },
  escrow: EscrowPort,
  ctx: { opId: string; kind: OpKind },
): Promise<boolean> {
  const used = await strictly(() => escrow.usedNumber(next.source, sequence), ctx);
  if (used && !(used.successful && used.hashes.includes(unsignedHash))) return true;
  if (!used && !handed) throw mayStillLand();
  if (!used && BigInt(next.sequence) < BigInt(sequence)) return false;
  if (used || (await strictly(() => escrow.txSucceeded(unsignedHash), ctx))) throw openStep(ctx.kind, unsignedHash, "unseen");
  return true;
}

const mayStillLand = () => new OpUnresolved("an earlier transaction of this step may still land on Stellar. Try again in a few minutes; nothing new is signed until then");

export async function prepareOp(args: PrepareArgs, escrow: EscrowPort, conn: Db = db): Promise<PreparedOp> {
  const key = idempotencyKey(args.keyParts);
  const existing = await opByKey(key, conn);
  if (existing?.status === "confirmed") {
    // The domain write may have been lost (crash after confirm); replay it before refusing.
    await args.onConfirmed(existing);
    throw alreadyConfirmed(existing);
  }
  if (existing && beingSent(existing)) throw sending(args.kind);
  const open = existing ? await reconcile(conn, escrow, existing, args) : [];

  const built = await args.build(() => {
    const [mine] = open;
    if (mine) throw openStep(args.kind, mine.unsignedHash, "unnamed");
  });
  const unsignedHash = txHashOf(built.unsignedXdr);
  const number = txNumber(built.unsignedXdr);
  // Two envelopes with one number cannot both land, so those stay on record beside the new one.
  const earlier: Attempt[] = [];
  for (const a of open) {
    const { sequence } = a;
    // Made by a version of the app that kept no number, so nobody can say whether it was used.
    if (sequence === undefined) throw mayStillLand();
    if (sequence === number.sequence || !(await usedUp({ ...a, sequence }, number, escrow, { opId: existing?.id ?? "", kind: args.kind }))) earlier.push(a);
  }
  const payload = {
    unsignedHash,
    maxTime: txMaxTime(built.unsignedXdr),
    sequence: number.sequence,
    milestoneIndex: built.milestoneIndex ?? null,
    ...(built.contractId ? { contractId: built.contractId } : {}),
    ...(built.amount ? { amount: built.amount } : {}),
    ...(earlier.length > 0 ? { earlier } : {}),
  };

  if (existing) {
    // Only the row that was read, in the status `reconcile` left it in: an attempt sent while this
    // one was being built is not in `earlier` and must not be written over.
    const read = preparedHash(existing);
    const status = existing.status === "submitted" && open.length === 0 ? "failed" : existing.status;
    const reused = await conn
      .update(escrowOps)
      .set({ status: "intent", payload, error: null })
      .where(and(read ? stillPrepared(existing.id, read) : eq(escrowOps.id, existing.id), eq(escrowOps.status, status)))
      .returning({ id: escrowOps.id });
    if (reused.length !== 1) throw AppError.conflict(CHANGED);
    return { opId: existing.id, kind: args.kind, unsignedXdr: built.unsignedXdr, milestoneIndex: payload.milestoneIndex };
  }
  const id = newId("op");
  try {
    await conn.insert(escrowOps).values({ id, campaignId: args.campaignId, kind: args.kind, idempotencyKey: key, payload, status: "intent" });
  } catch (e) {
    if (isUniqueViolation(e)) throw AppError.conflict(CHANGED);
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

/** The path, status and (already truncated) body a failed request to Trustless Work carries in its details; never headers. */
function twFailure(e: unknown): { path?: unknown; status?: unknown; body?: string } {
  if (!isAppError(e) || !e.details) return {};
  const { path, status, body } = e.details;
  return {
    ...(path !== undefined ? { path } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(typeof body === "string" ? { body: body.slice(0, 500) } : {}),
  };
}

/** What the log keeps of the send behind a step that stays open: the row and the page say only that it is open. */
const sendFailure = (failure: unknown) => (failure === undefined ? {} : { answer: failure instanceof Error ? failure.message : String(failure), ...twFailure(failure) });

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
  if (op.status === "confirmed") throw alreadyConfirmed(op);
  if (op.status === "submitted") throw sending(op.kind);

  const expected = preparedHash(op);
  const actual = txHashOf(input.signedXdr);
  if (!expected || expected !== actual) {
    throw AppError.validation(
      (payloadOf(op).earlier ?? []).some((a) => a.unsignedHash === actual)
        ? "a newer transaction of this step was prepared while you signed this one, in another tab or by a second press. Reload the page and press the button again"
        : "signed transaction does not match the prepared operation",
    );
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
    ? await beforeSending(op, () =>
        withAdvisoryLock(conn, guard.lock, async (tx) => {
          await guard.check(tx);
          return claim(tx);
        }),
      )
    : await claim(conn);
  if (claimed.length !== 1) throw sending(op.kind);

  const ctx = { opId: op.id, kind: op.kind };
  let res: Submitted = { txHash: actual };
  let failure: unknown;
  try {
    res = { ...(await escrow.submit(input.signedXdr)), txHash: actual };
  } catch (e) {
    // A timeout can hide a tx that landed; only the chain can tell.
    failure = e;
  }

  try {
    const outcome = await outcomeOf(escrow, actual, failure, () => safeVerify(() => input.verify(res, op, true), ctx), ctx);
    if (outcome === "unseen" || outcome === "unknown") throw openStep(op.kind, actual, outcome);
    if (outcome !== "done") {
      const { e, note } = await refusalOf(escrow, input.signedXdr, failure, outcome, ctx);
      if (!(e instanceof OpUnresolved)) {
        await markEnded(conn, op, actual, "failed", note);
        log.error("escrow op failed", { ...ctx, txHash: actual, err: failure instanceof Error ? failure.message : note, ...twFailure(failure) });
      }
      throw e;
    }
  } catch (e) {
    if (e instanceof OpUnresolved) {
      await markEnded(conn, op, actual, "submitted", e.message);
      log.error("escrow op left open", { ...ctx, txHash: actual, err: e.message, ...sendFailure(failure) });
    }
    throw e;
  }
  if (failure !== undefined) log.warn("escrow submit errored but the transaction landed", { ...ctx, txHash: actual });
  const updated = await markConfirmed(conn, op, actual, ["submitted"], res.contractId);
  log.info("escrow op confirmed", { ...ctx, txHash: actual });
  return { ...res, op: updated };
}

/** For a transaction that is over: refused before it got into a ledger, or failed in one. */
const NOT_LANDED = "Stellar did not take the transaction; nothing was changed";

const NOT_SIGNED: Record<SignatureGap, string> = {
  "another-account": "the wallet signed with another account, not the one you are signed in with. Stellar refused it and nothing was changed. Switch the account in your wallet and press again",
  "too-few":
    "this account needs more than one signature and Proofwork takes one per transaction. Stellar refused it and nothing was changed. Change the account's signing weights so that its own key is enough, then press again",
};

/**
 * Why a transaction that was sent is not on chain: what to answer, and the
 * note its row keeps. Only a refusal ends the op. One that can still land
 * (`waiting`) stays open and is looked up at the next press. A refusal over
 * the signatures comes back from the provider as a bare error, so its cause is
 * read from the account: a wallet can sign with another account than the page
 * asked for, and the app cannot see that before the network does.
 */
async function refusalOf(
  escrow: EscrowPort,
  signedXdr: string,
  failure: unknown,
  outcome: "absent" | "waiting",
  ctx: { opId: string; kind: OpKind },
): Promise<{ e: unknown; note: string }> {
  const refused = refusedOutright(failure);
  if (refused && isExpired(signedXdr)) return { e: AppError.expired(), note: "expired" };
  const gap = await escrow.signatureGap(signedXdr).catch((e: unknown) => {
    log.warn("could not check the signatures of a refused transaction", { ...ctx, err: e instanceof Error ? e.message : String(e) });
    return null;
  });
  if (gap) return { e: stepConflict("signature", NOT_SIGNED[gap]), note: NOT_SIGNED[gap] };
  if (outcome === "waiting") {
    const e = openStep(ctx.kind, txHashOf(signedXdr), "waiting");
    return { e, note: e.message };
  }
  return { e: stepConflict("refused", `${NOT_LANDED}. Press again to build a new one`), note: refused && failure instanceof Error ? failure.message : "failed in its ledger" };
}

/** `BeforeSend`; an append also says how many milestones the escrow has once it landed (`assertAppendsSettled`). */
export type RecordSend = (txHash: string, maxTime: number | null, milestones?: number) => Promise<void>;

/** What a platform step keeps of what it sent, written before each send so that a lost reply can be looked up. */
type SentPayload = {
  /** Every hash, newest last. */
  sent?: string[];
  /** The last moment one of them can land, as an envelope's maxTime. */
  until?: number | null;
  milestones?: number;
};

const sentOf = (op: Pick<EscrowOp, "payload">) => op.payload as SentPayload;

/**
 * Refuses while an append may still change the escrow, or while the read it
 * is judged by, with `onChain` milestones, does not show one that landed. For
 * a close: it would end the campaign over a prize nobody can release then.
 */
export async function assertAppendsSettled(campaignId: string, onChain: number, escrow: EscrowPort, conn: Db): Promise<void> {
  const askedAt = Date.now();
  const rows = await conn.select().from(escrowOps).where(and(eq(escrowOps.campaignId, campaignId), eq(escrowOps.kind, "append_milestones")));
  for (const op of rows) {
    const { sent = [], until, milestones = 0 } = sentOf(op);
    const landed = op.status === "confirmed" || (await landedOf(escrow, sent, { opId: op.id, kind: op.kind }, false)) !== null;
    if (landed && onChain < milestones) {
      throw new OpUnresolved("an approval landed on Stellar, but the escrow does not show its prizes yet. Reload the page in a minute and press again");
    }
    if (!landed && sent.length > 0 && mayLand(until === undefined ? {} : { maxTime: until }, op.updatedAt, askedAt)) {
      throw new OpUnresolved("an approval sent a moment ago may still land on Stellar, and closing first would leave its prize open in the escrow. Try again in a few minutes; nothing is signed until then");
    }
  }
}

/**
 * Server-signed ops run at most once per idempotency key: the row is claimed
 * (inserted, or moved from intent/failed/open/stale submitted) as `submitted`
 * before `run`, so a concurrent or repeated call gets a conflict instead of a
 * second tx. `run` hands `beforeSend` on to the escrow, which keeps the hash on
 * the row before anything goes out.
 *
 * `verify` reads the escrow. Only the platform's own keys can cause the effect
 * of such an op, so seeing it is enough; when it is not seen, Horizon says
 * whether the transaction landed, and one that did is waited for and then left
 * open like a wallet op, never run again. A reconciled op none of whose hashes
 * is known to have landed keeps `""`.
 */
export async function recordServerOp(
  input: {
    campaignId: string;
    kind: OpKind;
    keyParts: Array<string | number>;
    run: (beforeSend: RecordSend) => Promise<Submitted>;
    verify: () => Promise<boolean>;
  },
  escrow: EscrowPort,
  conn: Db = db,
): Promise<Submitted> {
  const key = idempotencyKey(input.keyParts);
  const existing = await opByKey(key, conn);
  if (existing?.status === "confirmed") return { txHash: existing.txHash ?? "" };
  if (existing && beingSent(existing)) throw AppError.conflict(BUSY);

  let id: string;
  let sent: string[] = [];
  let until: number | null = 0;
  // Claim token: the updated_at this caller writes. A later stale takeover changes it.
  const claimedAt = new Date();
  if (!existing) {
    id = newId("op");
    try {
      await conn
        .insert(escrowOps)
        .values({ id, campaignId: input.campaignId, kind: input.kind, idempotencyKey: key, payload: {}, status: "submitted", updatedAt: claimedAt });
    } catch (e) {
      if (isUniqueViolation(e)) throw AppError.conflict(BUSY);
      throw e;
    }
  } else {
    id = existing.id;
    ({ sent = [], until = 0 } = sentOf(existing));
    const ctx = { opId: id, kind: existing.kind };
    // A failed, open or abandoned op may have landed after all: never run it twice.
    const seen = await strictly(input.verify, ctx);
    const landed = await landedOf(escrow, sent, ctx, seen);
    if (!seen && landed && !(await escrow.waitUntil(() => safeVerify(input.verify, ctx)))) throw openStep(input.kind, landed, "unseen");
    if (seen || landed) {
      // A failed try's hash is on its row, but that one did not do it. A row from before hashes were kept has only that one.
      const txHash = landed ?? (sent.length > 0 ? "" : (existing.txHash ?? ""));
      const done = await conn
        .update(escrowOps)
        .set({ status: "confirmed", txHash, error: null })
        .where(and(eq(escrowOps.id, id), eq(escrowOps.status, existing.status)))
        .returning({ id: escrowOps.id });
      if (done.length !== 1) throw AppError.conflict(BUSY);
      log.info("server escrow op reconciled from chain", { ...ctx, txHash });
      return { txHash };
    }
    // Exactly the row that was read: of two callers only one takes it.
    const claimed = await conn
      .update(escrowOps)
      .set({ status: "submitted", error: null, updatedAt: claimedAt })
      .where(and(eq(escrowOps.id, id), eq(escrowOps.status, existing.status), eq(escrowOps.updatedAt, existing.updatedAt)))
      .returning({ id: escrowOps.id });
    if (claimed.length !== 1) throw AppError.conflict(BUSY);
  }

  const ctx = { opId: id, kind: input.kind };
  const record = async (set: { status?: "confirmed" | "failed"; txHash?: string; error?: string | null; payload?: SentPayload }) => {
    const done = await conn
      .update(escrowOps)
      .set({ ...set, updatedAt: claimedAt })
      .where(and(eq(escrowOps.id, id), eq(escrowOps.status, "submitted"), eq(escrowOps.updatedAt, claimedAt)))
      .returning({ id: escrowOps.id });
    if (done.length !== 1) {
      log.warn("server escrow op was taken over before its result was recorded", { ...ctx, status: set.status });
      throw AppError.conflict(CHANGED);
    }
  };
  const before = sent.length;
  let failure: unknown;
  let res: Submitted | null = null;
  try {
    res = await input.run(async (txHash, maxTime, milestones) => {
      sent = [...sent, txHash];
      until = until === null || maxTime === null ? null : Math.max(until, maxTime);
      await record({ payload: { sent, until, ...(milestones === undefined ? {} : { milestones }) } });
    });
  } catch (e) {
    failure = e;
  }
  // Nothing of this run went out when it named no hash.
  const mine = res?.txHash ?? (sent.length > before ? sent[sent.length - 1] : undefined);
  const effect = () => safeVerify(input.verify, ctx);
  let outcome: Outcome;
  if (await effect()) outcome = "done";
  else outcome = mine === undefined ? "absent" : await outcomeOf(escrow, mine, failure, effect, ctx);

  if (outcome === "unseen" || outcome === "unknown" || outcome === "waiting") {
    const open = openStep(input.kind, mine ?? "", outcome);
    await record({ error: open.message });
    log.error("server escrow op left open", { ...ctx, txHash: mine, err: open.message, ...sendFailure(failure) });
    throw open;
  }
  if (outcome === "absent") {
    const e = mine === undefined || refusedOutright(failure) ? failure : new AppError("ESCROW", NOT_LANDED, { txHash: mine });
    await record({ status: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 1000), ...(mine ? { txHash: mine } : {}) });
    log.error("server escrow op failed", { ...ctx, txHash: mine, err: e instanceof Error ? e.message : String(e), ...twFailure(e) });
    throw e;
  }
  // Without a reply it may be this run's transaction or an earlier one's that landed late.
  const txHash = failure === undefined && mine ? mine : ((await landedOf(escrow, sent, ctx, true)) ?? "");
  if (failure !== undefined) log.warn("server escrow op errored but its effect is on chain", { ...ctx, txHash });
  await record({ status: "confirmed", txHash, error: null });
  return { ...res, txHash };
}

/**
 * The hash among `sent` that Horizon reports as landed, or null. When the
 * effect is already on the escrow (`seen`) the answer only names the
 * transaction, so a Horizon that cannot say is no reason to stop.
 */
async function landedOf(escrow: EscrowPort, sent: readonly string[], ctx: { opId: string; kind: OpKind }, seen: boolean): Promise<string | null> {
  for (const txHash of sent) {
    const ask = () => escrow.txSucceeded(txHash, { once: true });
    if (await (seen ? ask().catch(() => false) : strictly(ask, ctx))) return txHash;
  }
  return null;
}

/**
 * Keep an escrow transaction the app did not send, once the caller has read
 * it on the network and written what it did. The op the app prepared it for
 * is confirmed when there is one (a wallet that sends by itself); otherwise
 * the transaction gets a row of its own, marked `outside`. `payload` is what
 * the row keeps of it either way. The same hash again changes nothing.
 */
export async function recordOutsideOp(input: { campaignId: string; kind: OpKind; txHash: string; payload: Record<string, unknown> }, conn: Db): Promise<void> {
  const { campaignId, kind, txHash, payload } = input;
  const own = await conn
    .update(escrowOps)
    .set({ status: "confirmed", txHash, error: null, payload: sql`${escrowOps.payload} || ${JSON.stringify(payload)}::jsonb` })
    .where(and(eq(escrowOps.campaignId, campaignId), eq(escrowOps.kind, kind), sql`${escrowOps.payload}->>'unsignedHash' = ${txHash}`))
    .returning({ id: escrowOps.id });
  if (own.length > 0) return;
  await conn
    .insert(escrowOps)
    .values({ id: newId("op"), campaignId, kind, idempotencyKey: idempotencyKey(["outside", txHash]), payload: { ...payload, outside: true }, status: "confirmed", txHash })
    .onConflictDoNothing();
}

/**
 * Mark a step of the app as done by a transaction the app did not send and
 * cannot name: the caller has read its effect on the escrow. Written under the
 * step's own key, so it is never built again. Another press may have prepared,
 * sent or recorded the step since the caller looked: then the effect is that
 * one's, and what it wrote stays.
 */
export async function recordOutsideStep(
  input: { campaignId: string; kind: OpKind; keyParts: Array<string | number>; payload: { milestoneIndex: number } & Record<string, unknown> },
  conn: Db,
): Promise<void> {
  const { campaignId, kind } = input;
  const key = idempotencyKey(input.keyParts);
  const done = { status: "confirmed" as const, payload: { ...input.payload, outside: true }, txHash: null, error: null };
  const row = await opByKey(key, conn);
  if (row?.status === "confirmed") throw alreadyConfirmed(row);
  const open = row && attemptsOf(row).find((a) => mayLand(a, row.updatedAt));
  if (open) throw openStep(kind, open.unsignedHash, "unnamed");
  const read = row && preparedHash(row);
  const id = { id: escrowOps.id };
  const written = row
    ? await conn
        .update(escrowOps)
        .set(done)
        .where(and(read ? stillPrepared(row.id, read) : eq(escrowOps.id, row.id), eq(escrowOps.status, row.status)))
        .returning(id)
    : await conn.insert(escrowOps).values({ id: newId("op"), campaignId, kind, idempotencyKey: key, ...done }).onConflictDoNothing().returning(id);
  if (written.length !== 1) throw AppError.conflict(CHANGED);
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
