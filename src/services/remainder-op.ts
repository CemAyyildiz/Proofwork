/**
 * The remainder return started in the app (CAP-18, AD-4): the wallet that is
 * a closed campaign's dispute resolver signs `withdraw-remaining-funds` in
 * its own wallet and the server submits it. No server key signs.
 *
 *   prepare → the session wallet must be the campaign's resolver; the same
 *             checks as `pnpm escrow:close` (`checkRemainder`); one
 *             distribution, the whole on-chain balance to the escrow's
 *             on-chain funder
 *   submit  → the signed hash must equal the prepared one; the checks run
 *             again; `remainder_tx_hash` is written once Horizon reports this
 *             op's own transaction as successful
 *
 * The contract lets the resolver name any receiver, so the app builds the one
 * distribution itself and never takes one from the caller.
 */
import "server-only";
import { eq } from "drizzle-orm";
import { db, type Db } from "@/db/client";
import { campaigns, type Campaign } from "@/db/schema";
import type { EscrowPort } from "@/escrow/port";
import { ESCROW_DUST_STROOPS, netOfFee, toStroops } from "@/escrow/amount";
import { AppError } from "@/lib/errors";
import { operatorCommand } from "@/lib/operator-command";
import { beforeSending, findOp, OpUnresolved, prepareOp, stepConflict, submitOp, type OnConfirmed, type Verify } from "./escrow-ops";
import { assertNotBlocked } from "./moderation";
import { recordRemainder } from "./payout";
import { checkRemainder, RemainderError, type RemainderCheck } from "./remainder";

export interface PreparedRemainder {
  opId: string;
  unsignedXdr: string;
  /** The escrow's balance read from chain at prepare: what the transaction returns. */
  amount: string;
  /** The escrow's funder read from chain: the only receiver. */
  funder: string;
}

const KIND = "withdraw_remaining" as const;

/** The campaign, for its dispute resolver only. Nothing is read from chain or built for anyone else. */
async function campaignForResolver(campaignId: string, actor: { pubkey: string }, conn: Db): Promise<Campaign & { escrowContractId: string }> {
  const c = (await conn.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1))[0];
  if (!c) throw AppError.notFound("campaign");
  if (c.disputeResolverPubkey !== actor.pubkey) throw AppError.forbidden("not the dispute resolver of this campaign");
  if (!c.escrowContractId) throw AppError.conflict("campaign has no escrow");
  return { ...c, escrowContractId: c.escrowContractId };
}

/**
 * The checks of `pnpm escrow:close`, with the session wallet as the resolver.
 * Returns what to send and to whom. Its refusals are conflicts: nothing was
 * built when they are thrown. `emptied` says what an escrow that is empty with
 * nothing recorded means where it is met.
 */
async function sweepTarget(c: Campaign & { escrowContractId: string }, actor: { pubkey: string }, escrow: EscrowPort, conn: Db, emptied: () => AppError) {
  let check: RemainderCheck;
  try {
    check = await checkRemainder({ contractId: c.escrowContractId, resolver: actor.pubkey, resolverName: "this wallet" }, escrow, conn);
  } catch (e) {
    if (!(e instanceof RemainderError)) throw e;
    throw e.kind === "empty_unrecorded" ? emptied() : AppError.conflict(e.message);
  }
  if (check.outcome === "nothing") {
    if (!check.recordedTxHash) throw AppError.conflict("the escrow is empty: there is nothing to return");
    throw stepConflict("confirmed", `the remainder was already returned (tx ${check.recordedTxHash})`, { txHash: check.recordedTxHash });
  }
  // The escrow column is unique, so the campaign found by escrow is this one; checked rather than assumed.
  if (check.campaign?.id !== c.id) throw AppError.conflict("this escrow belongs to another campaign");
  return { funder: check.funder, amount: check.state.balance };
}

/**
 * A return that landed is done. The balance cannot say so: anyone may have
 * sent the escrow money since, even the same amount. Of one that is not known
 * to have landed it is the only sign. A return takes all there is, so an
 * escrow that holds as much as it was to take, or more, has not seen it: the
 * sum was only shown, and is under a cent or has grown since.
 */
function emptied(escrow: EscrowPort, contractId: string): Verify {
  return async (_res, op, landed) => {
    if (landed) return true;
    const held = toStroops((await escrow.readOnChain(contractId)).balance);
    const { amount } = op.payload as { amount?: string };
    return held < (amount === undefined ? ESCROW_DUST_STROOPS : toStroops(amount));
  };
}

/** The receiver is always the escrow's own funder, so a wallet that cannot take it is named: nobody else can be paid instead. */
async function assertFunderCanReceive(target: { funder: string; amount: string }, escrow: EscrowPort): Promise<void> {
  if (await escrow.canReceive(target.funder, netOfFee(target.amount))) return;
  throw AppError.conflict(
    `the funder's wallet cannot take ${target.amount} USDC now: its USDC trustline is missing or full. Ask them to add USDC to that wallet again, or to raise its limit, then return the remainder`,
  );
}

/** Record the confirmed return on the campaign; the same hash again changes nothing. */
function returned(campaignId: string, conn: Db): OnConfirmed {
  return async (op) => {
    if (!op.txHash) throw new AppError("INTERNAL", "confirmed return has no transaction hash");
    await recordRemainder(campaignId, op.txHash, conn);
  };
}

export async function prepareRemainderReturn(
  campaignId: string,
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db = db,
): Promise<PreparedRemainder> {
  const c = await campaignForResolver(campaignId, actor, conn);
  const contractId = c.escrowContractId;
  // Filled by `build`; read only after prepareOp returns, which it does only after a build.
  const plan: { target?: { funder: string; amount: string } } = {};
  const op = await prepareOp(
    {
      campaignId,
      kind: KIND,
      keyParts: ["withdraw-remaining", campaignId],
      build: async (unlessOurs) => {
        // Here, after a return already sent was reconciled: a block stops a new transaction, never that.
        await assertNotBlocked(actor.pubkey, conn);
        const target = await sweepTarget(c, actor, escrow, conn, () => {
          unlessOurs();
          return AppError.conflict(
            `the escrow is empty and no remainder is recorded on this campaign: Proofwork has no record of the transaction that emptied it. The operator records it with: ${operatorCommand(`pnpm escrow:close ${contractId} --record <tx hash>`)}`,
          );
        });
        await assertFunderCanReceive(target, escrow);
        plan.target = target;
        const u = await escrow.buildWithdrawRemaining(contractId, actor.pubkey, [{ address: target.funder, amount: target.amount }]);
        return { unsignedXdr: u.unsignedXdr, amount: target.amount };
      },
      verify: emptied(escrow, contractId),
      onConfirmed: returned(campaignId, conn),
    },
    escrow,
    conn,
  );
  if (!plan.target) throw new AppError("INTERNAL", "remainder return prepared without a target");
  return { opId: op.opId, unsignedXdr: op.unsignedXdr, amount: plan.target.amount, funder: plan.target.funder };
}

export async function confirmRemainderReturn(
  input: { campaignId: string; opId: string; signedXdr: string },
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db = db,
): Promise<{ txHash: string }> {
  const c = await campaignForResolver(input.campaignId, actor, conn);
  const op = await findOp(input.opId, input.campaignId, conn);
  if (op.kind !== KIND) throw AppError.validation(`operation is a ${op.kind}, not a remainder return`);
  await beforeSending(op, async () => {
    // A blocked resolver sends nothing new; a return already sent is still read back.
    if (op.status === "intent") await assertNotBlocked(actor.pubkey, conn);
    // Again right before sending: a return recorded or a milestone opened since prepare stops it here. So does an escrow
    // that is empty by now, as after a wallet that sent this very return itself; the next prepare finds out whose it was.
    await sweepTarget(c, actor, escrow, conn, () =>
      new OpUnresolved("the escrow is empty already, so this return was not sent again. Reload the page and press Return remainder to record what emptied it"),
    );
  });
  const res = await submitOp({ ...input, expectedKind: KIND, verify: emptied(escrow, c.escrowContractId) }, escrow, conn);
  await returned(input.campaignId, conn)(res.op);
  return { txHash: res.txHash };
}
