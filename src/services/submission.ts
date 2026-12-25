import "server-only";
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, ne, or } from "drizzle-orm";
import { campaignIntakeLock, holdPostLock, withAdvisoryLock } from "@/db/advisory-lock";
import { db, type Db } from "@/db/client";
import { campaigns, decisions, payouts, submissions, type Campaign, type Decision, type Payout, type Submission } from "@/db/schema";
import { env } from "@/config/env";
import { canonicalizeSubmissionUrl, submissionUrlSchema } from "@/domain/submission-url";
import { AppError, isAppError, isUniqueViolation } from "@/lib/errors";
import { formatUsdc } from "@/lib/format";
import { newId, newShortId } from "@/lib/ids";
import { log } from "@/lib/logger";
import { canBePaid, readFundingSource } from "@/wallet/onboarding";
import { getX } from "@/x";
import type { PostAuthor } from "@/x/port";
import { rolesFor } from "./auth";
import { closeShown } from "./escrow-balance";
import { closeInFlight, CLOSING } from "./escrow-ops";
import { assertNotBlocked, blockState } from "./moderation";
import { heldByBlocked, xAccountFor } from "./x-account";
import { recorded } from "./x-lookup";

/** Answers whether a wallet can take an amount of USDC now. Injected so unit tests need no network. */
export type ReceiverReader = (pubkey: string, amount: string) => Promise<boolean>;

/** Default reader: one Horizon read against the configured host. */
export const horizonReceiverReader: ReceiverReader = (pubkey, amount) =>
  canBePaid(pubkey, amount, { horizonUrl: env.HORIZON_URL, usdcIssuer: env.USDC_ISSUER });

/** Answers which account created a wallet, or null when Horizon has no creation record. Injected like `ReceiverReader`. */
export type FundingSourceReader = (pubkey: string) => Promise<string | null>;

/** Default reader: one Horizon read against the configured host. */
export const horizonFundingSourceReader: FundingSourceReader = (pubkey) =>
  readFundingSource(pubkey, { horizonUrl: env.HORIZON_URL });

/** Answers who wrote a post on X, by its numeric ID. Injected like `ReceiverReader`. */
export type PostAuthorReader = (postId: string) => Promise<PostAuthor>;

/**
 * Default reader: one call to X with the app's own token. A deployment
 * without X credentials cannot check anything, and that is a failed lookup,
 * never a pass.
 */
export const xPostAuthorReader: PostAuthorReader = async (postId) => {
  const x = getX();
  if (!x) throw new AppError("X", "x is not configured", { step: "post", reason: "not_configured" });
  return recorded(db, () => x.postAuthor(postId), (a) => ({ answer: a.found ? "found" : a.hidden ? "hidden" : "not_found", reads: 1 }));
};

/**
 * Answers which X account a wallet has connected, or null. Injected like
 * `ReceiverReader`; the default reads `x_account`. Called a second time with
 * `lock` inside the transaction that stores the submission, where the default
 * holds the binding row until the row is stored.
 */
export type XAccountReader = (pubkey: string, conn: Db, lock?: boolean) => Promise<{ xUserId: string } | null>;

export interface PublicCampaign {
  id: string;
  slug: string;
  title: string;
  brief: string;
  rewardAmount: string;
  /** Winner campaign: the prize for each place, place 1 first. Null on a per-post campaign. */
  prizes: string[] | null;
  /** Total budget the funder committed, for the "N of M USDC left" meter. */
  budget: string;
  deadlineAt: Date;
  escrowContractId: string | null;
  open: boolean;
  /** The budget reached the escrow. Until then the page shows a budget, never money "left in escrow". */
  funded: boolean;
  /** It was never funded and can't be any more (`CampaignFacts.barred`). Only its own page asks: the lists hold funded campaigns. */
  barred?: boolean;
  /** In the public lists: funded and not taken off them. */
  listed: boolean;
  closedAt: Date | null;
  /** Resolver's remainder return to the funder; set only once that withdraw is confirmed. */
  remainderTxHash: string | null;
}

/** Why a wallet can never enter a campaign, whatever its post: it funds it, it signs for its escrow, or it could review its own work. */
type WalletBar = "funder" | "signer" | "reviewer";
/** The same with the X account it has connected, which may have entered from another wallet or been with a blocked one. */
export type EntryBar = WalletBar | "x-entered" | "x-refused";

async function barOf(c: Pick<Campaign, "id" | "funderPubkey" | "disputeResolverPubkey" | "releaseSignerPubkey">, pubkey: string, conn: Db): Promise<WalletBar | null> {
  if (pubkey === c.funderPubkey) return "funder";
  if (pubkey === c.disputeResolverPubkey || pubkey === c.releaseSignerPubkey) return "signer";
  // Global, or scoped to this campaign.
  return (await rolesFor(pubkey, c.id, conn)).has("reviewer") ? "reviewer" : null;
}

/** The same for the campaign's page, which says it before the wallet connects X and writes a post. */
export async function entryBar(campaignId: string, pubkey: string, conn: Db = db): Promise<EntryBar | null> {
  const [c] = await conn
    .select({ id: campaigns.id, funderPubkey: campaigns.funderPubkey, disputeResolverPubkey: campaigns.disputeResolverPubkey, releaseSignerPubkey: campaigns.releaseSignerPubkey })
    .from(campaigns)
    .where(eq(campaigns.id, campaignId))
    .limit(1);
  if (!c) return null;
  const bar = await barOf(c, pubkey, conn);
  if (bar) return bar;
  const x = await xAccountFor(pubkey, conn);
  if (!x) return null;
  if (await heldByBlocked(pubkey, x.xUserId, conn)) return "x-refused";
  return (await xAccountEntered(c.id, pubkey, x.xUserId, conn)) ? "x-entered" : null;
}

function isOpen(c: Pick<Campaign, "fundedAt" | "closedAt" | "deadlineAt">, now = new Date()): boolean {
  return c.fundedAt !== null && c.closedAt === null && c.deadlineAt.getTime() > now.getTime();
}

export async function publicCampaign(slug: string, conn: Db = db): Promise<PublicCampaign | null> {
  const c = (await conn.select().from(campaigns).where(eq(campaigns.slug, slug)).limit(1))[0];
  return c ? { ...listed(c), brief: c.brief } : null;
}

/** A campaign as the public lists read it. The brief can be long and only the campaign's own page shows it. */
export type ListedCampaign = Omit<PublicCampaign, "brief">;

const LISTED = {
  id: campaigns.id,
  slug: campaigns.slug,
  title: campaigns.title,
  rewardAmount: campaigns.rewardAmount,
  prizes: campaigns.prizes,
  budget: campaigns.budget,
  deadlineAt: campaigns.deadlineAt,
  escrowContractId: campaigns.escrowContractId,
  fundedAt: campaigns.fundedAt,
  unlistedAt: campaigns.unlistedAt,
  closedAt: campaigns.closedAt,
  remainderTxHash: campaigns.remainderTxHash,
};

/**
 * Every funded campaign, open ones first, newest first within each group.
 * Drafts and escrows that were never funded are not listed; their pages stay
 * reachable by link only.
 */
export async function listPublicCampaigns(conn: Db = db, now = new Date()): Promise<ListedCampaign[]> {
  const rows = await conn
    .select(LISTED)
    .from(campaigns)
    .where(and(isNotNull(campaigns.fundedAt), isNull(campaigns.unlistedAt)))
    .orderBy(desc(campaigns.createdAt));
  const list = rows.map((c) => listed(c, now));
  return [...list.filter((c) => c.open), ...list.filter((c) => !c.open)];
}

function listed(c: Pick<Campaign, keyof typeof LISTED>, now = new Date()): ListedCampaign {
  return {
    id: c.id,
    slug: c.slug,
    title: c.title,
    rewardAmount: c.rewardAmount,
    prizes: c.prizes,
    budget: c.budget,
    deadlineAt: c.deadlineAt,
    escrowContractId: c.escrowContractId,
    open: isOpen(c, now),
    funded: c.fundedAt !== null,
    listed: c.fundedAt !== null && c.unlistedAt === null,
    closedAt: c.closedAt,
    remainderTxHash: c.remainderTxHash,
  };
}

/**
 * Why a submission cannot be stored: this wallet already holds its place in
 * the campaign, or the post is already in the app. Null when neither holds.
 * Only a withdrawn row (an in-flight post removed from X) gives the place
 * back; a paid or failed row keeps it. The removed post stays taken.
 * `postIds` are the IDs of one post: the submitted one and, once X answered,
 * its other versions, since every edit on X gives the post a new ID.
 */
async function alreadySubmitted(campaignId: string, pubkey: string, postIds: readonly string[], conn: Db): Promise<AppError | null> {
  const own = (
    await conn
      .select({ id: submissions.id })
      .from(submissions)
      .where(and(eq(submissions.campaignId, campaignId), eq(submissions.contributorPubkey, pubkey), isNull(submissions.withdrawnAt)))
      .limit(1)
  )[0];
  if (own) return AppError.conflict("you already submitted to this campaign");

  // One post, one submission across the app, whatever handle or host the link
  // carried. Rows without a post ID are matched by the ID that ends their
  // stored link; the ID is digits only, so it holds no LIKE wildcard.
  const dup = (
    await conn
      .select({ id: submissions.id })
      .from(submissions)
      .where(or(inArray(submissions.postId, [...postIds]), inArray(submissions.postLatestId, [...postIds]), ...postIds.map((id) => like(submissions.workUrl, `%/status/${id}`))))
      .limit(1)
  )[0];
  return dup ? AppError.conflict("this post has already been submitted") : null;
}

/**
 * Why the wallet's X account cannot enter the campaign: a row it was checked
 * against already holds its place there, from another wallet. Only a withdrawn
 * row gives the place back, as for a wallet.
 */
async function xAccountEntered(campaignId: string, pubkey: string, xUserId: string, conn: Db): Promise<AppError | null> {
  const held = (
    await conn
      .select({ id: submissions.id })
      .from(submissions)
      .where(
        and(eq(submissions.campaignId, campaignId), eq(submissions.xUserId, xUserId), ne(submissions.contributorPubkey, pubkey), isNull(submissions.withdrawnAt)),
      )
      .limit(1)
  )[0];
  return held ? AppError.conflict("this X account already entered this campaign") : null;
}

/** The person learns that this X account is not accepted and whom to ask, not that another wallet is blocked. */
async function assertXAccountAccepted(pubkey: string, xUserId: string, conn: Db): Promise<void> {
  if (await heldByBlocked(pubkey, xUserId, conn)) {
    throw AppError.forbidden("This X account cannot enter campaigns here. If you think this is a mistake, write to @proofworkapp on X.");
  }
}

/**
 * Accepts a submission into the review queue, or refuses it. The post must
 * have been written by the X account connected to the submitting wallet: X is
 * asked for the post's author by post ID, and nothing is accepted unverified.
 * This gate decides acceptance only; no review outcome follows from it. A
 * blocked wallet is refused before anything else is read, and an X account
 * that one held before X is asked. A campaign whose funder is blocked takes no
 * posts: the funder can give no new prize there.
 */
export async function createSubmission(
  input: { campaignSlug: string; workUrl: string },
  actor: { pubkey: string },
  conn: Db = db,
  receiver: ReceiverReader = horizonReceiverReader,
  fundingSource: FundingSourceReader = horizonFundingSourceReader,
  postAuthor: PostAuthorReader = xPostAuthorReader,
  xAccount: XAccountReader = xAccountFor,
): Promise<Submission> {
  await assertNotBlocked(actor.pubkey, conn);
  const c = (await conn.select().from(campaigns).where(eq(campaigns.slug, input.campaignSlug)).limit(1))[0];
  if (!c) throw AppError.notFound("campaign");
  if (!isOpen(c) || (await blockState(c.funderPubkey, conn))) throw AppError.conflict("campaign is not accepting submissions");
  // closeConfirmed rejects every pending submission without a decision. The escrow can show a close that nobody here has heard of.
  if ((await closeInFlight(c.id, conn)) || (await closeShown(c, conn))) throw AppError.conflict(CLOSING);
  const bar = await barOf(c, actor.pubkey, conn);
  if (bar) throw AppError.forbidden(bar === "reviewer" ? "reviewers cannot submit to campaigns they review" : "campaign roles cannot submit to their own campaign");
  const parsed = submissionUrlSchema.safeParse(input.workUrl);
  if (!parsed.success) throw AppError.validation(parsed.error.issues[0]?.message ?? "invalid url");
  const { url, statusId: postId } = canonicalizeSubmissionUrl(parsed.data);

  const taken = await alreadySubmitted(c.id, actor.pubkey, [postId], conn);
  if (taken) throw taken;

  const account = await xAccount(actor.pubkey, conn);
  if (!account) throw AppError.conflict("connect your X account first");
  await assertXAccountAccepted(actor.pubkey, account.xUserId, conn);
  const entered = await xAccountEntered(c.id, actor.pubkey, account.xUserId, conn);
  if (entered) throw entered;

  // A release to a wallet without room for it fails on chain, so a submission
  // that could win a prize its wallet cannot take is refused here, not only in the UI.
  let canReceive: boolean;
  try {
    canReceive = await receiver(actor.pubkey, c.rewardAmount);
  } catch (e) {
    log.warn("receiver check failed", { err: e instanceof Error ? e.message : String(e) });
    throw new AppError("LEDGER", "couldn't check your wallet on Stellar, try again", undefined, { cause: e });
  }
  if (!canReceive) {
    throw AppError.conflict(`your wallet cannot take a prize of up to ${formatUsdc(c.rewardAmount)} now: it has no USDC trustline, or the trustline has no room for it`);
  }

  // Asked last of the gates, so X quota is spent only on a submission that
  // could otherwise be accepted. Only the author's ID comes back.
  let author: PostAuthor;
  try {
    author = await postAuthor(postId);
  } catch (e) {
    // Four named fields of the adapter's own error, never the error itself: nothing X sent and no credential is written down.
    const failure = isAppError(e) && e.code === "X" ? e.details : undefined;
    log.warn("post author lookup failed", {
      campaign: c.slug,
      wallet: actor.pubkey,
      step: failure?.["step"],
      reason: failure?.["reason"] ?? "unexpected",
      status: failure?.["status"],
      resetAt: failure?.["resetAt"],
    });
    throw new AppError("X", "couldn't check the post with X, try again");
  }
  if (!author.found) throw new AppError("NOT_FOUND", "this post could not be found on X, it must be public");
  if (author.authorId !== account.xUserId) {
    throw AppError.forbidden("this post was not written by the X account connected to your wallet. See or change that account in Settings, under Connections.");
  }
  // X names the account that reposted as the author, so the check above lets a repost of someone else's work through.
  if (author.repost) throw AppError.conflict("This is a repost. Submit a post you wrote.");
  const versions = author.versions ?? [];
  const postIds = [...new Set([postId, ...versions])];
  if (versions.length > 0) {
    const edited = await alreadySubmitted(c.id, actor.pubkey, postIds, conn);
    if (edited) throw edited;
  }

  // The source only feeds a reviewer warning, so a failed lookup never costs
  // the contributor their submission: it stays unknown and the card says so.
  let source: string | null = null;
  try {
    source = await fundingSource(actor.pubkey);
  } catch (e) {
    log.warn("funding source lookup failed", { campaign: c.slug, wallet: actor.pubkey, err: e instanceof Error ? e.message : String(e) });
  }

  try {
    // Under the campaign's intake lock: a close being claimed for an early return takes turns with this insert,
    // so either the close sees this submission or this sees the close in flight.
    return await withAdvisoryLock(conn, campaignIntakeLock(c.id), async (tx) => {
      if (await closeInFlight(c.id, tx)) throw AppError.conflict(CLOSING);
      // The checks above ask Stellar and X and can outlast the deadline.
      const now = (await tx.select().from(campaigns).where(eq(campaigns.id, c.id)).limit(1))[0];
      if (!now || !isOpen(now) || (await blockState(now.funderPubkey, tx))) throw AppError.conflict("campaign is not accepting submissions");
      // The unique index knows one ID per post, so two versions sent to two campaigns at once take turns here.
      const oldest = versions[0];
      if (oldest !== undefined) {
        await holdPostLock(tx, oldest);
        const edited = await alreadySubmitted(c.id, actor.pubkey, postIds, tx);
        if (edited) throw edited;
      }
      // The binding is held while the row is stored: a disconnect either
      // finished first and this finds no X account, or it waits and then sees
      // this submission in flight.
      // Again here, so a block that landed while X was asked is not missed.
      await assertNotBlocked(actor.pubkey, tx);
      await assertXAccountAccepted(actor.pubkey, account.xUserId, tx);
      const held = await xAccount(actor.pubkey, tx, true);
      if (!held) throw AppError.conflict("connect your X account first");
      if (held.xUserId !== account.xUserId) throw AppError.conflict("your X account changed while submitting, try again");
      const [row] = await tx
        .insert(submissions)
        .values({
          id: newId("sub"),
          shortId: newShortId(),
          campaignId: c.id,
          contributorPubkey: actor.pubkey,
          workUrl: url,
          postId,
          fundingSource: source,
          xUserId: account.xUserId,
        })
        .returning();
      return row as Submission;
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // Another request stored the same post, this wallet's submission or this
    // X account's since the checks above: the database refused this one, so
    // answer as those checks would.
    // Every unique index on submission is a place already taken; if its holder was withdrawn before the re-query, still answer CONFLICT, never the raw error.
    throw (
      (await alreadySubmitted(c.id, actor.pubkey, postIds, conn)) ??
      (await xAccountEntered(c.id, actor.pubkey, account.xUserId, conn)) ??
      AppError.conflict("this X account already entered this campaign")
    );
  }
}

export interface MySubmission {
  submission: Submission;
  decisions: Decision[];
  /** The payout row, if one exists. Only `released` with a `releaseTxHash` means paid. */
  payout: Payout | null;
}

/** How many payouts a campaign has, at any step: on a winner campaign, the places given. */
export async function payoutCount(campaignId: string, conn: Db = db): Promise<number> {
  const rows = await conn
    .select({ id: payouts.id })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .where(eq(submissions.campaignId, campaignId));
  return rows.length;
}

/** The wallet's newest submission to the campaign: after a removed post, the one it submitted next, if any. */
export async function mySubmission(campaignId: string, pubkey: string, conn: Db = db): Promise<MySubmission | null> {
  const s = (
    await conn
      .select()
      .from(submissions)
      .where(and(eq(submissions.campaignId, campaignId), eq(submissions.contributorPubkey, pubkey)))
      .orderBy(desc(submissions.submittedAt), desc(submissions.id))
      .limit(1)
  )[0];
  if (!s) return null;
  const ds = await conn.select().from(decisions).where(eq(decisions.submissionId, s.id)).orderBy(asc(decisions.decidedAt));
  const payout = (await conn.select().from(payouts).where(eq(payouts.submissionId, s.id)).limit(1))[0] ?? null;
  return { submission: s, decisions: ds, payout };
}
