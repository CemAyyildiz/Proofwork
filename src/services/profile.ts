import "server-only";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { NO_SUBMISSIONS } from "@/domain/campaign-status";
import { plainLines, plainText } from "@/domain/plain-text";
import { db, type Db } from "@/db/client";
import { campaigns, payouts, profiles, submissions, xAccounts } from "@/db/schema";
import { holdOf, submissionState, type SubmissionState, type SubmissionStateInput } from "@/domain/submission-state";
import { isCountryCode, PROFILE_LIMITS, TELEGRAM_PATTERN } from "@/domain/profile";
import { pubkeySchema } from "@/domain/wallet-auth";
import { AppError } from "@/lib/errors";
import { closesInFlight } from "./escrow-ops";
import { assertNotBlocked, blockedAmong, blockState } from "./moderation";
import { placesGiven } from "./my-submissions";
import { contributorPayouts, type RecentPayout } from "./public-directory";
import { countSubmissionsByCampaign } from "./submission-counts";

/**
 * A wallet's profile. Display name and bio are public; Telegram and
 * city/country are returned only by `getOwnProfile`, which callers use for
 * the session wallet. `profileView` selects the public columns by name, so
 * a contact field cannot reach a public page by accident.
 */

/** An optional field: missing, null or blank all mean "not given". */
function optional<T extends z.ZodType>(inner: T) {
  return z.preprocess((v) => (v === undefined || (typeof v === "string" && v.trim() === "") ? null : v), inner.nullable());
}

/** The body of a save. It has no pubkey: the row is always the session wallet's. Unknown keys are dropped. */
export const profileSchema = z.object({
  displayName: plainText(1, PROFILE_LIMITS.displayName),
  bio: optional(plainLines(0, PROFILE_LIMITS.bio)),
  telegram: optional(
    z
      .string()
      .trim()
      .regex(TELEGRAM_PATTERN, "a Telegram username: 5–32 letters, digits or underscores, starting with a letter")
      .transform((v) => v.replace(/^@/, "")),
  ),
  country: optional(z.string().refine(isCountryCode, "an ISO 3166-1 alpha-2 country code")),
  city: optional(plainText(0, PROFILE_LIMITS.city)),
});

/** What a caller hands `saveProfile`; the schema decides what is kept. */
export interface ProfileInput {
  displayName: string;
  bio?: string | null;
  telegram?: string | null;
  country?: string | null;
  city?: string | null;
}

export interface OwnProfile {
  displayName: string | null;
  bio: string | null;
  telegram: string | null;
  country: string | null;
  city: string | null;
  promptedAt: Date;
  updatedAt: Date;
}

/** The session wallet's own profile, contact fields included. Never call this for another wallet. */
export async function getOwnProfile(pubkey: string, conn: Db = db): Promise<OwnProfile | null> {
  const row = (await conn.select().from(profiles).where(eq(profiles.pubkey, pubkey)).limit(1))[0];
  if (!row) return null;
  return { displayName: row.displayName, bio: row.bio, telegram: row.telegram, country: row.country, city: row.city, promptedAt: row.promptedAt, updatedAt: row.updatedAt };
}

function ownerOf(actor: { pubkey: string }): string {
  const pk = pubkeySchema.safeParse(actor.pubkey);
  if (!pk.success) throw AppError.unauthenticated();
  return pk.data;
}

/**
 * Saves the actor's own profile; the row is keyed by the actor alone, whatever
 * the input carries. Refused for a blocked wallet, which can still erase it.
 */
export async function saveProfile(input: ProfileInput, actor: { pubkey: string }, conn: Db = db): Promise<OwnProfile> {
  const pubkey = ownerOf(actor);
  await assertNotBlocked(pubkey, conn);
  const parsed = profileSchema.safeParse(input);
  if (!parsed.success) {
    throw AppError.validation("invalid profile", { issues: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })) });
  }
  const v = parsed.data;
  const fields = { displayName: v.displayName, bio: v.bio, telegram: v.telegram, country: v.country, city: v.city, updatedAt: new Date() };
  const [row] = await conn
    .insert(profiles)
    .values({ pubkey, ...fields })
    .onConflictDoUpdate({ target: profiles.pubkey, set: fields })
    .returning();
  if (!row) throw new AppError("INTERNAL", "profile write returned no row");
  return { displayName: row.displayName, bio: row.bio, telegram: row.telegram, country: row.country, city: row.city, promptedAt: row.promptedAt, updatedAt: row.updatedAt };
}

/** "Later": records that the actor was asked, so the prompt never comes back. A saved profile is left as it is. */
export async function dismissPrompt(actor: { pubkey: string }, conn: Db = db): Promise<void> {
  const pubkey = ownerOf(actor);
  await conn.insert(profiles).values({ pubkey }).onConflictDoNothing({ target: profiles.pubkey });
}

/**
 * Erases the actor's own profile fields: name, bio, Telegram, city and
 * country become null. The row stays, so the first-sign-in prompt does not
 * come back, and with no name `/u/<pubkey>` is not found, as for a wallet that
 * never saved one. Submissions, decisions and payouts are not touched.
 */
export async function eraseProfile(actor: { pubkey: string }, conn: Db = db): Promise<void> {
  const pubkey = ownerOf(actor);
  const fields = { displayName: null, bio: null, telegram: null, country: null, city: null, updatedAt: new Date() };
  await conn
    .insert(profiles)
    .values({ pubkey, ...fields })
    .onConflictDoUpdate({ target: profiles.pubkey, set: fields });
}

/** A released payout as a receipt carries it: what left the escrow and the transaction that paid it. */
export interface WorkPayout {
  amount: string;
  releaseTxHash: string;
  releasedAt: Date;
}

export interface ApprovedSubmission {
  workUrl: string;
  campaignTitle: string;
  campaignSlug: string;
  submittedAt: Date;
  /** Null until the payout is released on chain. */
  payout: WorkPayout | null;
  /** What follows from the pass: paid, a payout on its way, a chance at a prize, nothing while a block lasts (`held`), or none of them (`settled`: its payout was disputed and the prize went elsewhere). */
  standing: "paid" | "waiting" | "eligible" | "held" | "no-prize" | "unpaid" | "settled" | "unrecorded";
}

function standingOf(state: SubmissionState): ApprovedSubmission["standing"] {
  switch (state.kind) {
    case "paid":
    case "eligible":
    case "unrecorded":
      return state.kind;
    case "not-selected":
      return "no-prize";
    case "closed-unpaid":
      return "unpaid";
    case "not-paid":
      return "settled";
    default:
      return "waiting";
  }
}

/** A listed campaign the wallet funded that reached funded or later. */
export interface FundedCampaign {
  title: string;
  slug: string;
  budget: string;
  fundedAt: Date;
  closedAt: Date | null;
  /** Set once what was left in the escrow went back to the funder. */
  remainderTxHash: string | null;
  deadlineAt: Date;
  /** Payouts released from its escrow so far. */
  paid: number;
  /** Payouts that are over on the escrow, by the close or one on its way, without a transaction recorded here (`payoutOver`). */
  unrecorded: number;
  /** The wallet is blocked or its close is on its way, so the campaign takes no posts before the deadline either. */
  paused: boolean;
}

/**
 * Everything the identity card and the activity lists show for one wallet.
 * Public facts only: the contact fields are never read here.
 */
export interface ProfileView extends ProfileHeader {
  bio: string | null;
  /** The newest approved posts, each with its payout once released, and the released payouts, at most `LIST_LIMIT` each. */
  submissions: ApprovedSubmission[];
  payouts: RecentPayout[];
  /** Newest first, at most `LIST_LIMIT`. */
  funded: FundedCampaign[];
  /**
   * Counted over every row, not just the listed ones, and only in listed
   * campaigns. An approved post removed from X leaves its count; its payout
   * stays in `payoutCount` and `paidAmount`, since the money did move.
   */
  approvedCount: number;
  payoutCount: number;
  fundedCount: number;
  /** Sum of the released payouts as they left the escrow, a USDC decimal string. */
  paidAmount: string;
}

export interface PublicProfile extends ProfileView {
  displayName: string;
}

const LIST_LIMIT = 50;

/**
 * What the hub's one-line header shows: the name and the X account. Never a
 * handle: a submitted link keeps whatever handle was typed into it, so only
 * the account's numeric ID, which X resolves, names it.
 */
export interface ProfileHeader {
  pubkey: string;
  /** Null until the wallet saves a name; the card then shows the short address. */
  displayName: string | null;
  /** Built from the connected X account's numeric ID; X resolves it to the profile. */
  xUrl: string | null;
}

/** Where X shows an account by its numeric ID, whatever its handle is today. */
export function xProfileUrl(xUserId: string): string {
  return `https://x.com/i/user/${xUserId}`;
}

/** The header alone: two small reads, for the hub tabs that show no activity. */
export async function profileHeader(pubkey: string, conn: Db = db): Promise<ProfileHeader> {
  const [row] = await conn.select({ displayName: profiles.displayName }).from(profiles).where(eq(profiles.pubkey, pubkey)).limit(1);
  const [x] = await conn.select({ xUserId: xAccounts.xUserId }).from(xAccounts).where(eq(xAccounts.pubkey, pubkey)).limit(1);
  return { pubkey, displayName: row?.displayName ?? null, xUrl: x ? xProfileUrl(x.xUserId) : null };
}

/**
 * One wallet's card and activity, with or without a saved name: the session
 * wallet's own hub reads it directly, `/u/<pubkey>` through `publicProfile`.
 */
export async function profileView(pubkey: string, conn: Db = db): Promise<ProfileView> {
  const [row] = await conn.select({ displayName: profiles.displayName, bio: profiles.bio }).from(profiles).where(eq(profiles.pubkey, pubkey)).limit(1);
  const [x] = await conn.select({ xUserId: xAccounts.xUserId }).from(xAccounts).where(eq(xAccounts.pubkey, pubkey)).limit(1);

  // A PASS leaves a submission `decided`; its release makes it `paid`.
  // A post removed from X leaves the public list and its count; its payout still counts as paid.
  // Unlisted test runs stay off profiles, as off every public list: posts, payouts and funded campaigns alike.
  const isApproved = and(eq(submissions.contributorPubkey, pubkey), inArray(submissions.status, ["decided", "paid"]), isNull(submissions.postRemovedAt), isNull(campaigns.unlistedAt));
  const released = and(eq(payouts.status, "released"), isNotNull(payouts.releaseTxHash), isNotNull(payouts.releasedAt));
  const approved = await conn
    .select({
      workUrl: submissions.workUrl,
      campaignTitle: campaigns.title,
      campaignSlug: campaigns.slug,
      submittedAt: submissions.submittedAt,
      campaignId: campaigns.id,
      prizes: campaigns.prizes,
      funder: campaigns.funderPubkey,
      closedAt: campaigns.closedAt,
      deadlineAt: campaigns.deadlineAt,
      postRemovedAt: submissions.postRemovedAt,
      status: submissions.status,
      payoutStatus: payouts.status,
      place: payouts.place,
      amount: payouts.amount,
      releaseTxHash: payouts.releaseTxHash,
      releasedAt: payouts.releasedAt,
    })
    .from(submissions)
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .leftJoin(payouts, eq(payouts.submissionId, submissions.id))
    .where(isApproved)
    .orderBy(desc(submissions.submittedAt))
    .limit(LIST_LIMIT);
  const given = await placesGiven(approved.filter((s) => s.prizes !== null).map((s) => s.campaignId), conn);
  const blocked = await blockedAmong([pubkey, ...approved.map((s) => s.funder)], conn);
  const [approvedTotal] = await conn
    .select({ n: sql<number>`count(*)::int` })
    .from(submissions)
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(isApproved);
  // The same rows `contributorPayouts` lists: released, with the transaction that paid them, from a listed campaign.
  const [paid] = await conn
    .select({ n: sql<number>`count(*)::int`, amount: sql<string>`coalesce(sum(${payouts.amount}), 0)::text` })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(and(eq(submissions.contributorPubkey, pubkey), released, isNull(campaigns.unlistedAt)));

  // Funded or later: a closed campaign was funded first.
  const isFunded = and(eq(campaigns.funderPubkey, pubkey), isNotNull(campaigns.fundedAt), isNull(campaigns.unlistedAt));
  const fundedRows = await conn
    .select({
      id: campaigns.id,
      title: campaigns.title,
      slug: campaigns.slug,
      budget: campaigns.budget,
      // Never null here (`isFunded`); read through the column's own mapping so the row is typed so.
      fundedAt: sql<Date>`${campaigns.fundedAt}`.mapWith(campaigns.fundedAt),
      closedAt: campaigns.closedAt,
      remainderTxHash: campaigns.remainderTxHash,
      deadlineAt: campaigns.deadlineAt,
    })
    .from(campaigns)
    .where(isFunded)
    .orderBy(desc(campaigns.fundedAt))
    .limit(LIST_LIMIT);
  const [fundedTotal] = await conn.select({ n: sql<number>`count(*)::int` }).from(campaigns).where(isFunded);
  const counts = await countSubmissionsByCampaign(
    fundedRows.map((c) => c.id),
    conn,
  );
  const closing = await closesInFlight([...approved.map((s) => s.campaignId), ...fundedRows.map((c) => c.id)], conn);

  return {
    pubkey,
    displayName: row?.displayName ?? null,
    bio: row?.bio ?? null,
    xUrl: x ? xProfileUrl(x.xUserId) : null,
    submissions: approved.map(({ workUrl, campaignTitle, campaignSlug, submittedAt, amount, releaseTxHash, releasedAt, ...s }) => {
      const post: SubmissionStateInput = {
        status: s.status,
        postRemovedAt: s.postRemovedAt,
        // Every row here is approved, so its latest decision is a pass.
        decisions: [{ outcome: "PASS", txHash: "recorded" }],
        payout: s.payoutStatus !== null && amount !== null ? { status: s.payoutStatus, place: s.place, amount, releaseTxHash } : null,
        campaign: { winners: s.prizes !== null, closedAt: s.closedAt, deadlineAt: s.deadlineAt, placesLeft: s.prizes ? s.prizes.length - (given.get(s.campaignId) ?? 0) : 0, closing: closing.has(s.campaignId) },
      };
      return {
        workUrl,
        campaignTitle,
        campaignSlug,
        submittedAt,
        payout: s.payoutStatus === "released" && amount !== null && releaseTxHash !== null && releasedAt !== null ? { amount, releaseTxHash, releasedAt } : null,
        standing: holdOf(post, { wallet: blocked.has(pubkey), funder: blocked.has(s.funder) }) ? "held" : standingOf(submissionState(post)),
      };
    }),
    payouts: await contributorPayouts(pubkey, LIST_LIMIT, conn),
    funded: fundedRows.map(({ id, ...c }) => {
      const n = counts.get(id) ?? NO_SUBMISSIONS;
      return { ...c, paid: n.paid, unrecorded: c.closedAt || closing.has(id) ? n.unrecorded + n.awaitingSignature + n.unfinished : 0, paused: blocked.has(pubkey) || closing.has(id) };
    }),
    approvedCount: approvedTotal?.n ?? 0,
    payoutCount: paid?.n ?? 0,
    fundedCount: fundedTotal?.n ?? 0,
    paidAmount: paid?.amount ?? "0",
  };
}

/**
 * What `/u/<pubkey>` shows, or null when the wallet never saved a display name
 * or is blocked: a name and a bio are the wallet's own words, and a block takes
 * them off the site. No contact field is read.
 */
export async function publicProfile(pubkey: string, conn: Db = db): Promise<PublicProfile | null> {
  // A wallet without a name is not read any further.
  const [named] = await conn.select({ n: profiles.displayName }).from(profiles).where(and(eq(profiles.pubkey, pubkey), isNotNull(profiles.displayName))).limit(1);
  if (!named || (await blockState(pubkey, conn))) return null;
  const view = await profileView(pubkey, conn);
  const { displayName } = view;
  return displayName ? { ...view, displayName } : null;
}
