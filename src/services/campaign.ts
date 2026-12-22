import "server-only";
import { StrKey } from "@stellar/stellar-sdk";
import { and, desc, eq, exists, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { env, type FunderLimits } from "@/config/env";
import { campaignIntakeLock, funderCapsLock, withAdvisoryLock } from "@/db/advisory-lock";
import { db, type Db } from "@/db/client";
import { campaigns, escrowOps, type Campaign, type EscrowOp } from "@/db/schema";
import type { SubmissionCounts } from "@/domain/campaign-status";
import { PLAIN, PLAIN_LINES, PLAIN_TEXT, plainLines } from "@/domain/plain-text";
import { largestPrize, prizeSum, prizesSchema } from "@/domain/prizes";
import { assessFunding, describeMissing, type FundingReadiness, type FundingStep } from "@/domain/funding-readiness";
import { assertPositiveAmount, fromStroops, isTwAmount, toStroops } from "@/escrow/amount";
import type { EscrowPort, Submitted } from "@/escrow/port";
import { cutText } from "@/escrow/text";
import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { log } from "@/lib/logger";
import { readFunderAccount, type FunderAccount } from "@/wallet/onboarding";
import { campaignOwnedBy, campaignRoles, findOp, opMayLand, OpUnresolved, opWasSent, prepareOp, submitOp, type OnConfirmed, type PreparedOp, type Verify } from "./escrow-ops";
import { assertNotBlocked } from "./moderation";
import { countSubmissionsByCampaign } from "./submission-counts";
import { publicEnv } from "@/config/public-env";

const CLOSE_MILESTONE_AMOUNT = "0.0000001";

/** Furthest a deadline may be set from creation: a prize pool is locked in escrow until it passes. */
export const MAX_DEADLINE_DAYS = 90;

const amount = z.string().trim().refine((v) => {
  try {
    assertPositiveAmount(v);
    return true;
  } catch {
    return false;
  }
}, "must be a positive USDC amount with at most 7 decimals");

/**
 * Every new campaign is a winner campaign: the funder sets one prize per
 * place, and the places are given after the deadline. Per-post campaigns are
 * no longer created; the ones that exist keep working.
 */
export const createCampaignSchema = z
  .object({
    title: z.string().trim().min(3).max(100).regex(PLAIN_TEXT, PLAIN),
    brief: plainLines(z.string().trim().min(20).max(4000).regex(PLAIN_LINES, PLAIN)),
    prizes: prizesSchema,
    // Rejected, not dropped: a client still sending a per-post reward is told the mode is gone.
    rewardAmount: z.never({ error: "per-post campaigns can no longer be created; set prizes by place instead" }).optional(),
    budget: amount,
    deadlineAt: z.coerce
      .date()
      .refine((d) => d.getTime() > Date.now() + 60 * 60 * 1000, "deadline must be at least one hour away")
      .refine((d) => d.getTime() <= Date.now() + MAX_DEADLINE_DAYS * 86_400_000, `deadline must be at most ${MAX_DEADLINE_DAYS} days away`),
    disputeResolverPubkey: z.string().refine((v) => StrKey.isValidEd25519PublicKey(v), "invalid public key"),
    founderSealedReview: z.boolean().default(false),
  })
  .refine(
    (c) => {
      // An amount that is not well formed is reported by its own field; the sum is checked once every amount is.
      try {
        return toStroops(c.budget) >= toStroops(prizeSum(c.prizes));
      } catch {
        return true;
      }
    },
    { message: "the prizes add up to more than the budget", path: ["prizes"] },
  );

export type CreateCampaignInput = z.infer<typeof createCampaignSchema>;

export function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${base || "campaign"}-${newId("").slice(1, 7).toLowerCase()}`;
}

/** What a funder has open: campaigns whose escrow is deployed, or whose deploy is on its way to the chain, and that are not closed. */
export interface FunderUsage {
  openCampaigns: number;
  /** Sum of their budgets, a USDC decimal string. */
  openBudget: string;
}

/**
 * A campaign counts from the moment its deploy is sent (its op past `intent`)
 * until it is closed. A draft without an escrow counts for nothing, so an
 * abandoned draft never blocks its funder. Counting a deploy in flight is
 * what lets two concurrent confirms see each other (`confirmDeploy`); one
 * that failed stops counting.
 */
export async function funderUsage(pubkey: string, conn: Db = db): Promise<FunderUsage> {
  const deploying = conn
    .select({ id: escrowOps.id })
    .from(escrowOps)
    .where(and(eq(escrowOps.campaignId, campaigns.id), eq(escrowOps.kind, "deploy"), inArray(escrowOps.status, ["submitted", "confirmed"])));
  const open = await conn
    .select({ budget: campaigns.budget })
    .from(campaigns)
    .where(and(eq(campaigns.funderPubkey, pubkey), isNull(campaigns.closedAt), or(isNotNull(campaigns.escrowContractId), exists(deploying))));
  return { openCampaigns: open.length, openBudget: fromStroops(open.reduce((sum, c) => sum + toStroops(c.budget), 0n)) };
}

/**
 * The refusal for a campaign of `budget` that does not fit under the funder's
 * caps, or null when it fits. The message names each cap it breaks, with the
 * limit and what is in use now.
 */
export async function limitRefusal(pubkey: string, budget: string, limits: FunderLimits, conn: Db = db): Promise<AppError | null> {
  const usage = await funderUsage(pubkey, conn);
  const refusals: string[] = [];
  const caps: Array<{ cap: "open_campaigns" | "open_budget"; limit: string; used: string }> = [];
  if (usage.openCampaigns + 1 > limits.maxOpenCampaigns) {
    refusals.push(`open-campaign limit reached: this wallet has ${usage.openCampaigns} of ${limits.maxOpenCampaigns} open campaigns in use, close one first`);
    caps.push({ cap: "open_campaigns", limit: String(limits.maxOpenCampaigns), used: String(usage.openCampaigns) });
  }
  if (toStroops(usage.openBudget) + toStroops(budget) > toStroops(limits.maxOpenBudget)) {
    refusals.push(
      `open-budget limit exceeded: this wallet has ${usage.openBudget} of ${limits.maxOpenBudget} USDC in use, which leaves no room for a ${fromStroops(toStroops(budget))} USDC campaign`,
    );
    caps.push({ cap: "open_budget", limit: limits.maxOpenBudget, used: usage.openBudget });
  }
  return refusals.length > 0 ? new AppError("CONFLICT", refusals.join("; "), { caps }) : null;
}

async function assertWithinLimits(pubkey: string, budget: string, limits: FunderLimits, conn: Db): Promise<void> {
  const refusal = await limitRefusal(pubkey, budget, limits, conn);
  if (refusal) throw refusal;
}

export async function createCampaign(
  input: CreateCampaignInput,
  actor: {
    pubkey: string;
    platformAdmin: string;
    platformOps: string;
    sealedReviewAdmin?: string | null;
    sealedReviewEnabled?: boolean;
    /**
     * The deployment's own resolver key (`pinnedDisputeResolver()`). When set,
     * it is the only resolver a campaign may name: the custody promise holds
     * only while the key that returns the remainder is Proofwork's.
     */
    pinnedDisputeResolver?: string | null;
  },
  limits: FunderLimits,
  conn: Db = db,
): Promise<Campaign> {
  await assertNotBlocked(actor.pubkey, conn);
  const pinned = actor.pinnedDisputeResolver ?? null;
  if (pinned && input.disputeResolverPubkey !== pinned) {
    throw AppError.validation("dispute resolver must be Proofwork's resolver key on this deployment");
  }
  const founder = actor.sealedReviewAdmin ?? null;
  if (input.founderSealedReview && (!actor.sealedReviewEnabled || !founder)) {
    throw AppError.validation("founder-sealed review is not enabled on this deployment");
  }
  if (input.founderSealedReview && founder === actor.pubkey) {
    throw AppError.validation("founder-sealed review requires the founder and campaign creator to be different wallets");
  }
  const taken = new Set([actor.platformAdmin, actor.platformOps, actor.pubkey, ...(founder ? [founder] : [])]);
  if (taken.has(input.disputeResolverPubkey)) {
    throw AppError.validation("dispute resolver must be a neutral key, not the funder or a platform key");
  }
  // A new campaign is not created while a limit is reached. It starts to count only at deploy, where the caps are checked again.
  // Under the funder's caps lock, like every other check of these caps.
  const row = await withAdvisoryLock(conn, funderCapsLock(actor.pubkey), async (tx) => {
    await assertWithinLimits(actor.pubkey, input.budget, limits, tx);
    const [inserted] = await tx
      .insert(campaigns)
      .values({
        id: newId("cmp"),
        slug: slugify(input.title),
        title: input.title,
        brief: input.brief,
        rewardAmount: largestPrize(input.prizes),
        prizes: input.prizes,
        budget: input.budget,
        deadlineAt: input.deadlineAt,
        funderPubkey: actor.pubkey,
        releaseSignerPubkey: input.founderSealedReview ? founder : null,
        founderSealedReview: input.founderSealedReview,
        disputeResolverPubkey: input.disputeResolverPubkey,
      })
      .returning();
    return inserted;
  });
  if (!row) throw new AppError("INTERNAL", "campaign insert returned no row");
  return row;
}

export async function listCampaignsForFunder(pubkey: string, conn: Db = db): Promise<Campaign[]> {
  return conn.select().from(campaigns).where(eq(campaigns.funderPubkey, pubkey)).orderBy(desc(campaigns.createdAt));
}

/** Submission and payout counts for each of `campaignIds`; see `countSubmissionsByCampaign`. */
export async function submissionCountsFor(campaignIds: readonly string[], conn: Db = db): Promise<Map<string, SubmissionCounts>> {
  return countSubmissionsByCampaign(campaignIds, conn);
}

export async function getCampaignBySlug(slug: string, conn: Db = db): Promise<Campaign | null> {
  return (await conn.select().from(campaigns).where(eq(campaigns.slug, slug)).limit(1))[0] ?? null;
}

export async function getCampaignById(id: string, conn: Db = db): Promise<Campaign | null> {
  return (await conn.select().from(campaigns).where(eq(campaigns.id, id)).limit(1))[0] ?? null;
}

/** The contract id prepare read from the deploy transaction itself, if any. */
function preparedContractId(op: EscrowOp): string | undefined {
  return (op.payload as { contractId?: string }).contractId;
}

/**
 * Deploy is visible once its own transaction landed and the contract it
 * created reads back with this campaign's engagement id. The contract id is
 * the one read from the transaction at prepare, else the provider's reply.
 * A deploy that landed with neither is left unresolved, never failed: a
 * failed deploy is prepared again, and that would be a second escrow.
 */
function deployVisible(escrow: EscrowPort, slug: string): Verify {
  return async (res: Submitted, op: EscrowOp) => {
    const predicted = preparedContractId(op);
    if (predicted && res.contractId && predicted !== res.contractId) {
      throw new AppError("ESCROW", "provider reported another contract than the deploy transaction creates", { predicted, reported: res.contractId });
    }
    // Its own transaction first: a deploy that never landed created no contract, and
    // reading the predicted id would fail on every later prepare and wedge the campaign.
    if (!(await escrow.txSucceeded(res.txHash))) return false;
    const contractId = predicted ?? res.contractId;
    if (!contractId) {
      throw new OpUnresolved(
        `the deploy transaction ${res.txHash} landed but its escrow contract id is unknown; do not deploy again, the operator records the contract`,
        { txHash: res.txHash },
      );
    }
    return (await escrow.readOnChain(contractId)).engagementId === slug;
  };
}

/** Funding is visible once its own transaction landed and the escrow balance covers the budget. */
function fundVisible(escrow: EscrowPort, contractId: string | null, budget: string): Verify {
  return async (res: Submitted) => {
    if (!contractId) return false;
    // TW may floor an inexact budget by a stroop (`twStroops`); that fund is the one asked for.
    const balance = toStroops((await escrow.readOnChain(contractId)).balance);
    if (balance < toStroops(budget) && !isTwAmount(balance, budget)) return false;
    return escrow.txSucceeded(res.txHash);
  };
}

/**
 * The deployed escrow, read from chain, is the one this campaign asked for
 * before the budget goes into it: its engagement id, the release signer and
 * resolver the campaign names, and only the close milestone, paying the
 * funder. The adapter checks the platform roles, asset and fee itself.
 */
async function assertEscrowMatches(escrow: EscrowPort, contractId: string, c: Campaign, earlierFundSent = false): Promise<void> {
  const e = await escrow.readOnChain(contractId);
  const wrong: string[] = [];
  if (e.engagementId !== c.slug) wrong.push("engagementId");
  if ((e.roles.releaseSigner ?? e.roles.funder) !== (c.releaseSignerPubkey ?? c.funderPubkey)) wrong.push("releaseSigner");
  if (e.roles.disputeResolver !== c.disputeResolverPubkey) wrong.push("disputeResolver");
  const [close, ...rest] = e.milestones;
  if (!close || rest.length > 0) wrong.push("milestones");
  if (close && (close.receiver !== c.funderPubkey || toStroops(close.amount) !== toStroops(CLOSE_MILESTONE_AMOUNT))) wrong.push("close milestone");
  if (wrong.length > 0) {
    throw new AppError("ESCROW", `the deployed escrow does not match this campaign (${wrong.join(", ")}); nothing was built`, { contractId, fields: wrong });
  }
  // The app funds an escrow once. Money already there came from a transaction it did not prepare.
  // Dust is not that: anyone can send a contract a fraction of a cent, and it must not lock the funder out.
  if (!isDust(toStroops(e.balance), toStroops(c.budget))) {
    if (earlierFundSent) throw AppError.conflict("your earlier fund transaction reached the escrow, so this one was not sent. Reload the page and press Fund again to record it; nothing more leaves your wallet");
    throw AppError.conflict(`the escrow already holds ${fromStroops(toStroops(e.balance))} USDC from a transaction this app did not record; contact the operator`);
  }
}

/**
 * Under one cent of USDC, and under the campaign's budget: an amount no fund
 * of this app's can be (a fund is the whole budget), so an escrow holding it
 * is treated as unfunded. Anything from a cent up still stops a second fund.
 */
export const ESCROW_DUST_STROOPS = 100_000n;
const isDust = (balance: bigint, budget: bigint) => balance < ESCROW_DUST_STROOPS && balance < budget;

/** Record the deployed contract id; the op carries it from prepare or the submit body. */
function deployConfirmed(campaignId: string, conn: Db): OnConfirmed {
  return async (op: EscrowOp) => {
    const contractId = (op.payload as { contractId?: string }).contractId;
    if (!contractId) throw new AppError("ESCROW", "deploy confirmed but no contract id was recorded", { txHash: op.txHash });
    await conn.update(campaigns).set({ escrowContractId: contractId }).where(and(eq(campaigns.id, campaignId), isNull(campaigns.escrowContractId)));
  };
}

function fundConfirmed(campaignId: string, conn: Db): OnConfirmed {
  return async () => {
    await conn.update(campaigns).set({ fundedAt: new Date() }).where(and(eq(campaigns.id, campaignId), isNull(campaigns.fundedAt)));
  };
}

/**
 * No budget goes into a campaign whose deadline has passed: it could take no
 * submissions and would sit in escrow until closed. Checked where a deploy or
 * fund transaction is built or first sent, never when one that already went
 * out is read back.
 */
function assertBeforeDeadline(c: Campaign): void {
  if (c.deadlineAt.getTime() <= Date.now()) {
    throw AppError.conflict("the deadline has passed, so this campaign can no longer be deployed or funded");
  }
}

/** Reads what a funder's wallet holds on Stellar. Injected so unit tests need no network. */
export type FunderAccountReader = (pubkey: string) => Promise<FunderAccount>;

/** Default reader: one Horizon read against the configured testnet host. `timeoutMs` shortens the wait for a page render. */
export function horizonFunderAccountReader(timeoutMs?: number): FunderAccountReader {
  return (pubkey) =>
    readFunderAccount(pubkey, { horizonUrl: env.HORIZON_URL, usdcIssuer: env.USDC_ISSUER, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

/**
 * Whether `pubkey` can pay for the next escrow transaction of a campaign with
 * this budget. A read that fails is logged and reported as `unchecked`, never
 * as ready.
 */
export async function fundingReadiness(pubkey: string, budget: string, step: FundingStep, account: FunderAccountReader): Promise<FundingReadiness> {
  let held: FunderAccount;
  // Only the read is caught: an error in the rules below is a bug, not Stellar failing to answer.
  try {
    held = await account(pubkey);
  } catch (e) {
    log.warn("funder wallet read failed", { wallet: pubkey, step, err: e instanceof Error ? e.message : String(e) });
    return { status: "unchecked" };
  }
  return assessFunding(held, budget, step);
}

/** Refuses to go on to building a transaction the wallet could not pay for, naming every missing item. */
async function assertReady(pubkey: string, budget: string, step: FundingStep, account: FunderAccountReader): Promise<void> {
  const readiness = await fundingReadiness(pubkey, budget, step, account);
  if (readiness.status === "unchecked") throw new AppError("LEDGER", "couldn't check your wallet on Stellar, try again");
  if (readiness.status === "not-ready") {
    const what = step === "deploy" ? "deploy the escrow" : "fund the budget";
    throw new AppError("CONFLICT", `your wallet is not ready to ${what}. ${readiness.missing.map((m) => describeMissing(m, publicEnv.network)).join(" ")}`, { missing: readiness.missing });
  }
}

/**
 * Step 1 of funding: build the deploy transaction for the funder's wallet.
 * The caps and the wallet are checked inside `build`, so they run only when a
 * transaction is about to be built and before any op row is written for it.
 * A deploy that is already confirmed is replayed by `prepareOp` before `build`
 * and never meets either check.
 */
export async function prepareDeploy(
  campaignId: string,
  actor: { pubkey: string; platformAdmin: string; platformOps: string },
  escrow: EscrowPort,
  gate: { limits: FunderLimits; account: FunderAccountReader },
  conn: Db = db,
): Promise<PreparedOp> {
  const c = await campaignOwnedBy(campaignId, actor.pubkey, conn);
  if (c.escrowContractId) throw AppError.conflict("escrow already deployed");
  return prepareOp(
    {
      campaignId,
      kind: "deploy",
      keyParts: ["deploy", campaignId],
      build: async () => {
        // Here, after a deploy already sent was reconciled: a block stops a new transaction, never that.
        await assertNotBlocked(actor.pubkey, conn);
        assertBeforeDeadline(c);
        // This campaign is not deployed yet, so it is added to what the funder's other campaigns use.
        await assertWithinLimits(actor.pubkey, c.budget, gate.limits, conn);
        await assertReady(actor.pubkey, c.budget, "deploy", gate.account);
        return escrow.buildDeploy({
          engagementId: c.slug,
          title: c.title,
          description: cutText(c.brief, 500),
          signer: c.funderPubkey,
          roles: {
            funder: c.funderPubkey,
            releaseSigner: c.releaseSignerPubkey ?? c.funderPubkey,
            approver: actor.platformOps,
            platformAdmin: actor.platformAdmin,
            platformOps: actor.platformOps,
            disputeResolver: c.disputeResolverPubkey,
          },
          closeMilestone: { description: `campaign close · ${c.slug}`, amount: CLOSE_MILESTONE_AMOUNT },
        });
      },
      verify: deployVisible(escrow, c.slug),
      onConfirmed: deployConfirmed(campaignId, conn),
    },
    conn,
  );
}

export async function confirmDeploy(
  input: { campaignId: string; opId: string; signedXdr: string },
  actor: { pubkey: string },
  escrow: EscrowPort,
  limits: FunderLimits,
  conn: Db = db,
): Promise<{ txHash: string; contractId: string }> {
  const c = await campaignOwnedBy(input.campaignId, actor.pubkey, conn);
  // Deploys prepared for several drafts while under the caps must not all go out, so the caps are
  // checked again while this one is still unsent. An op past `intent` gets `submitOp`'s own answer.
  const op = await findOp(input.opId, input.campaignId, conn);
  // A blocked funder sends nothing new; a deploy already sent is still read back.
  if (op.status === "intent") await assertNotBlocked(actor.pubkey, conn);
  const fresh = op.status === "intent" && !c.escrowContractId;
  if (fresh) assertBeforeDeadline(c);
  // The caps check and the claim that sends the deploy run under the funder's caps lock: two
  // concurrent confirms take turns, and the second counts the first's deploy as in flight.
  const claimGuard = { lock: funderCapsLock(actor.pubkey), check: (tx: Db) => assertWithinLimits(actor.pubkey, c.budget, limits, tx) };
  const res = await submitOp({ ...input, expectedKind: "deploy", verify: deployVisible(escrow, c.slug), ...(fresh ? { claimGuard } : {}) }, escrow, conn);
  const contractId = preparedContractId(res.op);
  if (!contractId) throw new AppError("ESCROW", "deploy confirmed but no contract id was recorded", { txHash: res.txHash });
  await deployConfirmed(input.campaignId, conn)(res.op);
  return { txHash: res.txHash, contractId };
}

/**
 * True when a fund transaction for this campaign has already gone to the
 * network, the op's current one or an earlier one. The budget may be in the escrow while
 * `funded_at` is still empty, and only another prepare reconciles that.
 */
export async function fundSubmitted(campaignId: string, conn: Db = db): Promise<boolean> {
  const rows = await conn.select().from(escrowOps).where(and(eq(escrowOps.campaignId, campaignId), eq(escrowOps.kind, "fund")));
  return rows.some(opWasSent);
}

/**
 * True when a fund transaction of this campaign is on chain or can still get
 * there. A fund that failed stops counting once its envelope has expired: the
 * escrow's own balance then says for good whether it landed.
 */
export async function fundMayLand(campaignId: string, conn: Db = db): Promise<boolean> {
  const rows = await conn.select().from(escrowOps).where(and(eq(escrowOps.campaignId, campaignId), eq(escrowOps.kind, "fund")));
  return rows.some(opMayLand);
}

/**
 * Step 2 of funding: move the budget into escrow. The wallet is checked
 * inside `build`, which `prepareOp` reaches only after it has asked the chain
 * about a fund that was already sent. A fund that landed is confirmed there
 * and never meets the check: by then the budget has left the wallet, and the
 * wallet would read as short of USDC.
 */
export async function prepareFund(
  campaignId: string,
  actor: { pubkey: string },
  escrow: EscrowPort,
  account: FunderAccountReader,
  conn: Db = db,
): Promise<PreparedOp> {
  const c = await campaignOwnedBy(campaignId, actor.pubkey, conn);
  if (!c.escrowContractId) throw AppError.conflict("deploy the escrow first");
  if (c.fundedAt) throw AppError.conflict("campaign already funded");
  if (c.closedAt) throw AppError.conflict("campaign is closed");
  const contractId = c.escrowContractId;
  return prepareOp(
    {
      campaignId,
      kind: "fund",
      keyParts: ["fund", campaignId],
      build: async () => {
        // Here, after a fund already sent was reconciled: a block stops a new transaction, never that.
        await assertNotBlocked(actor.pubkey, conn);
        assertBeforeDeadline(c);
        await assertEscrowMatches(escrow, contractId, c);
        await assertReady(actor.pubkey, c.budget, "fund", account);
        return escrow.buildFund(contractId, c.funderPubkey, c.budget, campaignRoles(c));
      },
      verify: fundVisible(escrow, contractId, c.budget),
      onConfirmed: fundConfirmed(campaignId, conn),
    },
    conn,
  );
}

export async function confirmFund(
  input: { campaignId: string; opId: string; signedXdr: string },
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db = db,
): Promise<{ txHash: string }> {
  const c = await campaignOwnedBy(input.campaignId, actor.pubkey, conn);
  // An abandoned campaign takes no money, even through a fund that was prepared before it was abandoned.
  if (c.closedAt) throw AppError.conflict("campaign is closed");
  // A fund that was built but not yet sent is held to the deadline too; one already sent is only read back.
  if ((await findOp(input.opId, input.campaignId, conn)).status === "intent") {
    assertBeforeDeadline(c);
    // An earlier fund may have landed since this one was built: the budget never goes in twice.
    if (c.escrowContractId) await assertEscrowMatches(escrow, c.escrowContractId, c, await fundSubmitted(c.id, conn));
  }
  // Checked again with the claim, under the lock `abandonCampaign` closes under: a campaign given up meanwhile takes no money.
  const claimGuard = {
    lock: campaignIntakeLock(c.id),
    check: async (tx: Db) => {
      const now = (await tx.select({ closedAt: campaigns.closedAt }).from(campaigns).where(eq(campaigns.id, c.id)).limit(1))[0];
      if (!now || now.closedAt) throw AppError.conflict("campaign is closed");
    },
  };
  const res = await submitOp({ ...input, expectedKind: "fund", verify: fundVisible(escrow, c.escrowContractId, c.budget), claimGuard }, escrow, conn);
  await fundConfirmed(input.campaignId, conn)(res.op);
  return { txHash: res.txHash };
}

/**
 * Gives up a campaign whose escrow was deployed and never funded, so that it
 * stops counting against its funder's caps. Allowed only while no fund
 * transaction sent for it can still land and the escrow itself, read through the
 * port, holds nothing: the app's records alone would miss a fund signed and
 * sent outside the app. Nothing is written to the chain. A closed campaign
 * cannot be funded afterwards (`prepareFund`, `confirmFund`).
 */
export async function abandonCampaign(campaignId: string, actor: { pubkey: string }, escrow: EscrowPort, conn: Db = db): Promise<Campaign> {
  const c = await campaignOwnedBy(campaignId, actor.pubkey, conn);
  if (!c.escrowContractId) throw AppError.conflict("the escrow is not deployed, so there is nothing to abandon");
  if (c.closedAt) throw AppError.conflict("campaign already closed");
  if (c.fundedAt) throw AppError.conflict("campaign is funded; close it to return the budget");
  // Before the balance is read: from here on no fund sent earlier can change it.
  if (await fundMayLand(campaignId, conn)) throw AppError.conflict("a fund transaction was sent for this campaign; finish funding it, then close it");
  let balance: string;
  try {
    balance = (await escrow.readOnChain(c.escrowContractId)).balance;
  } catch (e) {
    // Without the read nothing says the escrow is empty, so the campaign stays open.
    log.warn("escrow read failed before abandon", { campaignId, err: e instanceof Error ? e.message : String(e) });
    throw new AppError("ESCROW", "couldn't read the escrow, try again");
  }
  // Dust a stranger sent stays in the contract: it was never the funder's, and no fund of this app's is in it (checked below).
  if (!isDust(toStroops(balance), toStroops(c.budget))) {
    throw AppError.conflict(`the escrow holds ${fromStroops(toStroops(balance))} USDC, so this campaign cannot be abandoned`);
  }
  // Under the lock a fund is claimed for sending with: one sent or confirmed since the checks above leaves the row as it is.
  return withAdvisoryLock(conn, campaignIntakeLock(campaignId), async (tx) => {
    const [row] = (await fundMayLand(campaignId, tx))
      ? []
      : await tx
          .update(campaigns)
          .set({ closedAt: new Date() })
          .where(and(eq(campaigns.id, campaignId), isNotNull(campaigns.escrowContractId), isNull(campaigns.fundedAt), isNull(campaigns.closedAt)))
          .returning();
    if (!row) throw AppError.conflict("campaign changed; reload and try again");
    return row;
  });
}
