import "server-only";
import { TransactionBuilder, type Keypair } from "@stellar/stellar-sdk";
import { publicEnv } from "@/config/public-env";
import type { Db } from "@/db/client";
import type { Campaign } from "@/db/schema";
import { addAmounts, ESCROW_DUST_STROOPS, toStroops } from "@/escrow/amount";
import type { EscrowPort, EscrowState } from "@/escrow/port";
import { returnBlocker } from "@/escrow/settled";
import { isAppError } from "@/lib/errors";
import { operatorCommand } from "@/lib/operator-command";
import { txHashOf } from "@/lib/tx";
import { recordOutsideOp } from "./escrow-ops";
import { campaignForEscrow, recordRemainder, recordSettled, TX_HASH } from "./payout";

/**
 * Returning a campaign escrow's remainder to its funder (AD-4), as
 * `pnpm escrow:close` runs it. The sweep is signed outside the app with the
 * dispute resolver key and cannot be repeated, so everything that can refuse
 * does so before a signature, and the chain decides what is recorded. The
 * in-app return (`remainder-op.ts`) makes the same checks through
 * `checkRemainder`.
 *
 * `conn` is the app's database, or null to sweep without recording.
 */

/**
 * `refused`: nothing was signed, or what was sent had no effect.
 * `empty_unrecorded`: the remainder left the escrow and the campaign has no hash of its return.
 * `swept_unrecorded`: the sweep `txHash` went out and is not on the campaign row.
 */
export type RemainderFailure = "refused" | "empty_unrecorded" | "swept_unrecorded";

export class RemainderError extends Error {
  constructor(
    readonly kind: RemainderFailure,
    message: string,
    readonly txHash?: string,
  ) {
    super(message);
    this.name = "RemainderError";
  }
}

const refuse = (message: string) => new RemainderError("refused", message);

export interface RemainderSigners {
  /** Signs the sweep; must be the escrow's dispute resolver. */
  resolver: Keypair;
  /** Only for an escrow this same key funded, outside the app: disputes the close milestone first. */
  ownFunder?: Keypair | null;
}

export type RemainderResult =
  /** `recorded` is false only when there is no database to record in. */
  | { outcome: "swept"; txHash: string; recorded: boolean }
  /** The escrow was already empty. `recordedTxHash` is the hash on the campaign, null without a database. */
  | { outcome: "nothing"; recordedTxHash: string | null };

type Say = (line: string) => void;

function sign(kp: Keypair, unsignedXdr: string): string {
  const tx = TransactionBuilder.fromXDR(unsignedXdr, publicEnv.networkPassphrase);
  tx.sign(kp);
  return tx.toXDR();
}

/** Nothing at all is left: before a return, a remainder under a cent is still the funder's. */
const empty = (balance: string) => toStroops(balance) === 0n;
/** Nothing worth a signature: what a return leaves when somebody sends the escrow a fraction of a cent. */
const isDust = (balance: string) => toStroops(balance) < ESCROW_DUST_STROOPS;
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The campaign of an escrow: known to this database and funded by the escrow's funder. */
async function campaignOnRecord(contractId: string, funder: string, conn: Db): Promise<Campaign> {
  let c: Campaign;
  try {
    c = await campaignForEscrow(contractId, conn);
  } catch (e) {
    if (!isAppError(e) || e.code !== "NOT_FOUND") throw e;
    throw refuse("no campaign with this escrow in the database; nothing was signed");
  }
  if (c.funderPubkey !== funder) throw refuse(`campaign ${c.slug} has another funder in the database than the escrow has on chain; nothing was signed`);
  return c;
}

/**
 * True when a cent or more of the funded budget should still be in the escrow
 * and is not: a return made elsewhere took it. A budget paid out to the last
 * fraction leaves less than a cent by itself, and that is still a remainder.
 */
function leftElsewhere(state: EscrowState, campaign: Campaign): boolean {
  if (!isDust(state.balance)) return false;
  const paid = state.milestones.slice(1).reduce((sum, m) => (m.released || m.resolved ? sum + toStroops(m.amount) : sum), 0n);
  return toStroops(campaign.budget) - paid >= ESCROW_DUST_STROOPS;
}

/** The campaign a sweep belongs to, closed in the app. */
async function campaignOfSweep(contractId: string, funder: string, conn: Db): Promise<Campaign> {
  const c = await campaignOnRecord(contractId, funder, conn);
  if (!c.closedAt) throw refuse(`campaign ${c.slug} is not closed in the app: its funder closes it there first; nothing was signed`);
  return c;
}

/** Records a return that no op of the app made, with what it took out of the escrow (`escrowFacts`). */
async function recordReturn(campaignId: string, txHash: string, amount: string, conn: Db): Promise<Campaign> {
  return conn.transaction(async (tx) => {
    const row = await recordRemainder(campaignId, txHash, tx);
    await recordOutsideOp({ campaignId, kind: "withdraw_remaining", txHash, payload: { amount } }, tx);
    return row;
  });
}

export type RemainderCheck =
  /** Money to return. `disputeFirst`: the close milestone is still open and the funder key at hand disputes it before the sweep. */
  | { outcome: "sweep"; state: EscrowState; funder: string; campaign: Campaign | null; disputeFirst: boolean }
  /** The escrow is already empty. `recordedTxHash` is the hash on the campaign, null without a database. */
  | { outcome: "nothing"; recordedTxHash: string | null };

/**
 * Every check a remainder return makes before anything is signed, for
 * `pnpm escrow:close` and for the resolver's wallet in the app alike: the
 * resolver is the escrow's dispute resolver, no reward milestone is still
 * open or in dispute, the campaign is known, has the escrow's funder and is
 * closed in the app, the escrow holds its remainder or the return is already
 * recorded, no other return is recorded while it holds money, and the close
 * milestone is disputed (or `ownFunder`, the escrow's own funder key outside
 * the app, disputes it first). Throws RemainderError, never signs or sends.
 */
export async function checkRemainder(
  input: { contractId: string; resolver: string; ownFunder?: string | null; resolverName?: string; say?: Say },
  escrow: EscrowPort,
  conn: Db | null,
): Promise<RemainderCheck> {
  const say = input.say ?? (() => undefined);
  const before = await escrow.readOnChain(input.contractId);
  if (before.roles.disputeResolver !== input.resolver) throw refuse(`${input.resolverName ?? "the configured resolver key"} is not this escrow's dispute resolver`);
  const funder = before.roles.funder;
  const blocker = returnBlocker(before);
  if (blocker) throw refuse(blocker);
  say(`balance: ${before.balance} USDC, milestones: ${before.milestones.length}`);
  say(`escrow funder: ${funder} (the remainder goes to this address)`);

  const campaign = conn ? await campaignOfSweep(input.contractId, funder, conn) : null;
  if (campaign) say(`campaign: ${campaign.slug}`);

  // A campaign that was never funded (abandoned) has no remainder to miss.
  if (campaign?.fundedAt && !campaign.remainderTxHash && (empty(before.balance) || leftElsewhere(before, campaign))) {
    throw new RemainderError("empty_unrecorded", `the escrow is empty and campaign ${campaign.slug} has no remainder recorded`);
  }
  if (empty(before.balance)) return { outcome: "nothing", recordedTxHash: campaign?.remainderTxHash ?? null };
  if (campaign?.remainderTxHash) {
    throw refuse(
      `campaign ${campaign.slug} already has remainder ${campaign.remainderTxHash} recorded while the escrow holds ${before.balance} USDC, sent to it since; nothing was signed. To return it, the resolver's wallet signs what this command writes: ${operatorCommand(`pnpm escrow:direct ${input.contractId} withdraw`)}`,
    );
  }

  const close = before.milestones[0];
  const closeOpen = close !== undefined && !close.disputed && !close.released && !close.resolved;
  if (closeOpen && input.ownFunder !== funder) {
    throw refuse("close milestone not disputed yet: the funder must close the campaign in the app first");
  }
  return { outcome: "sweep", state: before, funder, campaign, disputeFirst: closeOpen };
}

/**
 * Sweep the escrow's whole balance to its own funder and record the
 * transaction on the campaign. The sweep's hash is taken from the signed
 * transaction and said before it is sent, so it is known whatever happens to
 * the reply.
 */
export async function returnRemainder(
  input: { contractId: string; signers: RemainderSigners; say: Say },
  escrow: EscrowPort,
  conn: Db | null,
): Promise<RemainderResult> {
  const { contractId, say } = input;
  const { resolver, ownFunder } = input.signers;

  const check = await checkRemainder({ contractId, resolver: resolver.publicKey(), ownFunder: ownFunder?.publicKey() ?? null, say }, escrow, conn);
  if (check.outcome === "nothing") return check;
  const { funder, campaign, state: before } = check;

  if (check.disputeFirst && ownFunder) {
    for (const u of await escrow.buildDispute(contractId, funder, [0])) {
      say(`dispute close milestone: ${(await escrow.submit(sign(ownFunder, u.unsignedXdr))).txHash}`);
    }
  }

  const sweep = await escrow.buildWithdrawRemaining(contractId, resolver.publicKey(), [{ address: funder, amount: before.balance }]);
  const signed = sign(resolver, sweep.unsignedXdr);
  const txHash = txHashOf(signed);
  say(`withdraw remaining → funder: ${txHash} (signed, sending)`);

  let failure: unknown = null;
  try {
    await escrow.submit(signed);
  } catch (e) {
    failure = e;
  }
  // The reply decides nothing: a lost one can hide a sweep that landed, and an accepted one may never land.
  // Neither does the balance, which another transaction can change. Only this transaction's own success is recorded.
  let landed: boolean;
  try {
    landed = await escrow.txSucceeded(txHash);
  } catch (e) {
    const sent = failure ? `the sweep was sent without a clear answer (${reason(failure)}), and` : "the sweep was sent, but";
    throw new RemainderError("swept_unrecorded", `${sent} Horizon could not confirm ${txHash} (${reason(e)}), so nothing was recorded`, txHash);
  }
  if (!landed) throw failure ?? refuse(`Horizon does not report ${txHash} as successful; nothing was recorded`);
  say(failure ? "the submit failed, but Horizon reports the sweep as successful" : "Horizon reports the sweep as successful");
  await sayBalanceAfter(contractId, before.balance, escrow, say);

  if (!campaign || !conn) return { outcome: "swept", txHash, recorded: false };
  try {
    await recordReturn(campaign.id, txHash, before.balance, conn);
  } catch (e) {
    throw new RemainderError("swept_unrecorded", `the sweep landed but could not be recorded on campaign ${campaign.slug} (${reason(e)})`, txHash);
  }
  say(`recorded remainder on campaign ${campaign.slug}`);
  return { outcome: "swept", txHash, recorded: true };
}

/** Says what the escrow holds once the ledger read shows the sweep of `swept`. For the operator only: nothing depends on it. */
async function sayBalanceAfter(contractId: string, swept: string, escrow: EscrowPort, say: Say): Promise<void> {
  let after = swept;
  try {
    await escrow.waitUntil(async () => {
      after = (await escrow.readOnChain(contractId)).balance;
      return after !== swept;
    });
    say(`balance after: ${after} USDC`);
  } catch (e) {
    say(`the escrow could not be read afterwards (${reason(e)})`);
  }
}

/**
 * Record what happened to a campaign's escrow outside the app, from the
 * transaction itself: the resolver's sweep (`--no-record`, or a run that could
 * not write), a payout released by another client, or a disputed one the
 * resolver settled. Signs nothing. What the transaction did is read from the
 * network and never taken from the caller, so a hash that did not land, or
 * belongs to another escrow, records nothing.
 */
export async function recordOutside(input: { contractId: string; txHash: string; say: Say }, escrow: EscrowPort, conn: Db): Promise<Campaign> {
  const { contractId, txHash, say } = input;
  if (!TX_HASH.test(txHash)) throw refuse("the transaction hash must be 64 lowercase hex characters");
  const call = await escrow.readCall(contractId, txHash);
  if (!call) throw refuse(`Horizon does not report ${txHash} as a successful release, resolution or withdrawal of this escrow; nothing was recorded`);
  if (call.kind === "dispute") {
    throw refuse(
      call.index === 0
        ? "this dispute closed the campaign on the escrow; a close is recorded when the funder presses Close in the app"
        : "a dispute moves no money, so there is nothing to record; record the transaction that settles it",
    );
  }
  const state = await escrow.readOnChain(contractId);
  const { funder } = state.roles;
  try {
    if (call.kind !== "withdraw_remaining") {
      const campaign = await campaignOnRecord(contractId, funder, conn);
      say(`campaign: ${campaign.slug}`);
      const { shortId, paid, written } = await recordSettled(campaign, { ...call, txHash }, escrow, conn);
      if (!written) say(`${shortId}: already recorded`);
      else say(toStroops(paid) === 0n ? `recorded ${shortId}: settled without paying the contributor` : `recorded ${shortId}: paid ${paid} USDC, before the escrow's fee`);
      return campaign;
    }
    if (!isDust(state.balance)) {
      throw refuse(`the escrow still holds ${state.balance} USDC. To return it, the resolver's wallet signs what this command writes: ${operatorCommand(`pnpm escrow:direct ${contractId} withdraw`)}. Then record the withdrawal that returned the remainder`);
    }
    const other = call.distributions.find((d) => d.address !== funder);
    if (other) throw refuse(`the withdrawal paid ${other.address}, not only the escrow's funder; nothing was recorded`);
    const campaign = await campaignOfSweep(contractId, funder, conn);
    say(`campaign: ${campaign.slug}`);
    const row = await recordReturn(campaign.id, txHash, call.distributions.reduce((sum, d) => addAmounts(sum, d.amount), "0"), conn);
    say(`recorded remainder ${txHash} on campaign ${campaign.slug}`);
    return row;
  } catch (e) {
    if (isAppError(e) && (e.code === "CONFLICT" || e.code === "VALIDATION")) throw refuse(e.message);
    throw e;
  }
}
