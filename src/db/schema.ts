import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * Data model per architecture §5. There is deliberately no `is_planted`
 * column anywhere: the plant list never enters this database (AD-10).
 */

export const submissionStatus = pgEnum("submission_status", [
  "pending",
  "decided",
  "appealed",
  "paid",
  "rejected",
]);

export const decisionOutcome = pgEnum("decision_outcome", ["PASS", "FAIL"]);

export const reasonCode = pgEnum("reason_code", [
  "R00_PASS",
  "R01_ACCOUNT",
  "R02_ORIGINAL",
  "R03_TASK",
  "R04_BRIEF",
  "R05_MULTI",
  "R06_SPAM",
]);

export const payoutStatus = pgEnum("payout_status", [
  "milestone_added",
  "delivered",
  "approved",
  "released",
  "failed",
]);

export const escrowOpKind = pgEnum("escrow_op_kind", [
  "deploy",
  "fund",
  "append_milestones",
  "mark_delivered",
  "approve",
  "release",
  "dispute",
  "resolve",
  "withdraw_remaining",
]);

export const escrowOpStatus = pgEnum("escrow_op_status", ["intent", "submitted", "confirmed", "failed"]);

export const roleName = pgEnum("role_name", ["funder", "reviewer", "ops"]);

export const funderRequestStatus = pgEnum("funder_request_status", ["pending", "approved", "rejected"]);

export const accessAction = pgEnum("access_action", ["grant", "revoke", "block", "unblock"]);

export const accessVia = pgEnum("access_via", ["admin", "script"]);

export const sealedReviewStatus = pgEnum("sealed_review_status", [
  "draft",
  "open",
  "revealing",
  "cleared",
  "finalizing",
  "finalized",
  "expired",
  "failed",
]);

const id = () => text("id").primaryKey();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const campaigns = pgTable(
  "campaign",
  {
    id: id(),
    slug: text("slug").notNull().unique(),
    title: text("title").notNull(),
    brief: text("brief").notNull(),
    /** Per-post reward on a legacy campaign; on a winner campaign the largest prize, so reads that expect one amount stay valid. */
    rewardAmount: numeric("reward_amount", { precision: 18, scale: 7 }).notNull(),
    /**
     * Winner campaign: one prize per place, place 1 first, as USDC decimal
     * strings (domain/prizes.ts). Fixed at creation. Null = legacy per-post
     * campaign, where every approved pass is paid `reward_amount`.
     */
    prizes: jsonb("prizes").$type<string[]>(),
    budget: numeric("budget", { precision: 18, scale: 7 }).notNull(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    funderPubkey: text("funder_pubkey").notNull(),
    /** New founder-sealed campaigns pin an external wallet as the on-chain release signer. Null keeps the legacy funder signer. */
    releaseSignerPubkey: text("release_signer_pubkey"),
    founderSealedReview: boolean("founder_sealed_review").notNull().default(false),
    disputeResolverPubkey: text("dispute_resolver_pubkey").notNull(),
    escrowContractId: text("escrow_contract_id").unique(),
    fundedAt: timestamp("funded_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    remainderTxHash: text("remainder_tx_hash"),
    /** Payout pipeline lease: the holder's token and when it lapses. Null when free. */
    payoutLockToken: text("payout_lock_token"),
    payoutLockUntil: timestamp("payout_lock_until", { withTimezone: true }),
    /**
     * Set by the operator to take a campaign (a test run) off the public lists, the landing
     * figures and the funder's list. Its own page, decisions and transactions stay reachable
     * by link: the record is not deleted. Null = listed.
     */
    unlistedAt: timestamp("unlisted_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    // A funder's own list, its open-campaign caps and its public profile all read by funder.
    index("campaign_funder_idx").on(t.funderPubkey),
    // The services never store another amount; the database refuses one from a script or a manual fix too.
    check("campaign_budget_positive", sql`${t.budget} > 0`),
    check("campaign_reward_positive", sql`${t.rewardAmount} > 0`),
  ],
);

export const submissions = pgTable(
  "submission",
  {
    id: id(),
    shortId: text("short_id").notNull().unique(),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id),
    contributorPubkey: text("contributor_pubkey").notNull(),
    workUrl: text("work_url").notNull(),
    /**
     * Numeric ID of the submitted X post, from the link. Unique, so one post is
     * submitted once whatever handle or host its link carries. Null on rows
     * the backfill skipped (a post ID another earlier row shares, or one not
     * in the canonical spelling) and on rows the previous release stored
     * between the migration and its own replacement. Those are matched by the
     * ID at the end of `work_url` instead, see `alreadySubmitted`.
     */
    postId: text("post_id"),
    /**
     * Account that created the contributor's wallet, as Horizon reported it at
     * submission. Stored raw (Friendbot included) so the public-source list
     * applies at read time. Null = not looked up or no creation record.
     */
    fundingSource: text("funding_source"),
    status: submissionStatus("status").notNull().default("pending"),
    submittedAt: createdAt(),
    /** Last time X answered about the post, written by decision points and the scheduled sweep. Null = not re-checked since submission. */
    postCheckedAt: timestamp("post_checked_at", { withTimezone: true }),
    /** First not-found answer from X still unanswered by a found one. Null = not suspect. */
    postMissingAt: timestamp("post_missing_at", { withTimezone: true }),
    /**
     * First answer from X that the post is not visible to the app because its
     * author is protected or suspended, still unanswered by a found or
     * not-found one. Not a deletion: it never leads to removal. Null = not hidden.
     */
    postHiddenAt: timestamp("post_hidden_at", { withTimezone: true }),
    /**
     * A second not-found at least 10 minutes after the first (domain/post-state.ts).
     * Final: the row is kept and its link leaves public pages. Null = live.
     */
    postRemovedAt: timestamp("post_removed_at", { withTimezone: true }),
    /**
     * The newest version of the post when X last found it edited after the
     * submitted version: the last ID of its edit history. Written by decision
     * points and the sweep. Null = not edited since submission, or not re-checked.
     */
    postLatestId: text("post_latest_id"),
    /**
     * Set with the removal when it took an in-flight row out (in review or
     * passed, no payout, no FAIL as latest decision). The only thing that
     * frees the wallet's place in the campaign. Null = the row holds it.
     */
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    /**
     * The X account the post's author was checked against at submission: the
     * wallet's binding then. Null on rows stored before X binding existed.
     */
    xUserId: text("x_user_id"),
  },
  (t) => [
    index("submission_campaign_idx").on(t.campaignId),
    // A wallet's own submissions: its profile, its data export and the X disconnect check.
    index("submission_contributor_idx").on(t.contributorPubkey),
    // A withdrawn row frees its contributor's place; a paid or failed one never does.
    uniqueIndex("submission_campaign_contributor_idx").on(t.campaignId, t.contributorPubkey).where(sql`${t.withdrawnAt} is null`),
    // The same place rule per X account, whichever wallet it is bound to when it submits.
    uniqueIndex("submission_campaign_x_user_idx").on(t.campaignId, t.xUserId).where(sql`${t.withdrawnAt} is null and ${t.xUserId} is not null`),
    uniqueIndex("submission_work_url_idx").on(t.workUrl),
    uniqueIndex("submission_post_id_idx").on(t.postId),
  ],
);

export const decisions = pgTable(
  "decision",
  {
    id: id(),
    submissionId: text("submission_id")
      .notNull()
      .references(() => submissions.id),
    reviewerPubkey: text("reviewer_pubkey").notNull(),
    outcome: decisionOutcome("outcome").notNull(),
    reasonCode: reasonCode("reason_code").notNull(),
    /** six booleans keyed by rubric signal id; see domain/rubric.ts */
    signals: jsonb("signals").$type<Record<string, boolean>>().notNull(),
    note: text("note").notNull(),
    appealOf: text("appeal_of"),
    canonicalJson: text("canonical_json").notNull(),
    decisionHash: text("decision_hash").notNull(),
    ledgerKey: text("ledger_key").notNull(),
    txHash: text("tx_hash"),
    decidedAt: createdAt(),
  },
  (t) => [
    index("decision_submission_idx").on(t.submissionId),
    index("decision_reviewer_idx").on(t.reviewerPubkey),
    // One first-pass decision and one re-review per submission, whatever races the service guards miss.
    uniqueIndex("decision_first_pass_idx").on(t.submissionId).where(sql`${t.appealOf} is null`),
    uniqueIndex("decision_appeal_idx").on(t.submissionId).where(sql`${t.appealOf} is not null`),
  ],
);

/**
 * A decision that is on its way to the chain. Written before the ledger
 * commit and removed in the same transaction that stores the decision, so one
 * submission has at most one decision in flight, and a commit whose database
 * write was lost is finished from this row instead of being made again from
 * new input.
 */
export const decisionIntents = pgTable("decision_intent", {
  submissionId: text("submission_id")
    .primaryKey()
    .references(() => submissions.id),
  reviewerPubkey: text("reviewer_pubkey").notNull(),
  /** The exact record that is committed; the decision row is built from it. */
  canonicalJson: text("canonical_json").notNull(),
  /** What is stored beside the record once it is on chain. */
  input: jsonb("input")
    .$type<{ note: string; appealOf: string | null; secondsTotal: number; secondsPerSignal: Record<string, number>; sharedFundingCount: number | null }>()
    .notNull(),
  /**
   * The signed transaction carrying this record, stored before it is sent so
   * a lost answer is resolved by looking this hash up, never by signing a
   * second, different transaction. Null until signed.
   */
  txHash: text("tx_hash"),
  envelopeXdr: text("envelope_xdr"),
  /** The envelope's maxTime: once past and the hash is not on chain, it never will be. */
  envelopeExpiresAt: timestamp("envelope_expires_at", { withTimezone: true }),
  /** Fencing token: the claim that holds this intent. Every write to it is conditioned on this value. */
  createdAt: createdAt(),
});

export const payouts = pgTable(
  "payout",
  {
    id: id(),
    submissionId: text("submission_id")
      .notNull()
      .references(() => submissions.id)
      .unique(),
    milestoneIndex: integer("milestone_index"),
    /** The prize place (1-based) this payout won on a winner campaign; null on a legacy per-post campaign. */
    place: integer("place"),
    amount: numeric("amount", { precision: 18, scale: 7 }).notNull(),
    status: payoutStatus("status").notNull(),
    releaseTxHash: text("release_tx_hash"),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("payout_status_idx").on(t.status),
    check("payout_amount_positive", sql`${t.amount} > 0`),
    check("payout_place_positive", sql`${t.place} is null or ${t.place} >= 1`),
    check("payout_milestone_index_valid", sql`${t.milestoneIndex} is null or ${t.milestoneIndex} >= 0`),
  ],
);

export const escrowOps = pgTable(
  "escrow_op",
  {
    id: id(),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id),
    kind: escrowOpKind("kind").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: escrowOpStatus("status").notNull().default("intent"),
    txHash: text("tx_hash"),
    error: text("error"),
    at: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("escrow_op_campaign_idx").on(t.campaignId), index("escrow_op_status_idx").on(t.status)],
);

/**
 * Login challenges. Used rows (`used_at` set) are the sign-in history the ops
 * weekly series reads: do not prune them without moving that series to
 * another source first.
 */
export const authNonces = pgTable("auth_nonce", {
  nonce: text("nonce").primaryKey(),
  pubkey: text("pubkey").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

/**
 * An account: one row per wallet that has completed a sign-in, written at
 * every successful verify, or blocked by ops before it ever signed in. The
 * wallet public key is the only account key; `first_seen_at` is set at the
 * first sign-in, `last_seen_at` moves on each one. Both are null on a row a
 * block created, and only a row with `first_seen_at` counts as registered.
 * Migration 0016 backfilled it from used `auth_nonce` rows.
 */
export const accounts = pgTable("account", {
  pubkey: text("pubkey").primaryKey(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  /**
   * Set by an ops wallet (services/moderation.ts): the wallet can still sign
   * in and read, but cannot submit, connect X, request funder access or
   * appeal. The three are set and cleared together. Null = not blocked.
   */
  blockedAt: timestamp("blocked_at", { withTimezone: true }),
  /** Why, as ops wrote it. The wallet sees it on the campaign page and in its own data. */
  blockedReason: text("blocked_reason"),
  /** The ops wallet that blocked it. */
  blockedBy: text("blocked_by"),
});

/** Logout invalidates every session token issued before `revokedBefore` (tokens are stateless HMAC). */
export const sessionRevocations = pgTable("session_revocation", {
  pubkey: text("pubkey").primaryKey(),
  revokedBefore: timestamp("revoked_before", { withTimezone: true }).notNull(),
});

export const roleGrants = pgTable(
  "role_grant",
  {
    pubkey: text("pubkey").notNull(),
    role: roleName("role").notNull(),
    /** null = global grant */
    campaignId: text("campaign_id").references(() => campaigns.id),
    grantedAt: createdAt(),
  },
  (t) => [
    uniqueIndex("role_grant_unique_idx").on(t.pubkey, t.role, sql`coalesce(${t.campaignId}, '')`),
  ],
);

/**
 * A wallet's request for funder access, decided by the operator. The partial
 * unique index gives a wallet at most one pending request. A rejection is
 * recorded here and nowhere else: it changes no role.
 */
export const funderRequests = pgTable(
  "funder_request",
  {
    id: id(),
    pubkey: text("pubkey").notNull(),
    team: text("team").notNull(),
    note: text("note").notNull(),
    status: funderRequestStatus("status").notNull().default("pending"),
    createdAt: createdAt(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedBy: text("decided_by"),
  },
  (t) => [
    uniqueIndex("funder_request_pending_idx").on(t.pubkey).where(sql`${t.status} = 'pending'`),
    index("funder_request_pubkey_idx").on(t.pubkey),
  ],
);

/**
 * History of role changes and wallet blocks: one row per grant or revocation
 * that changed `role_grant`, written in the same transaction by `changeRole`
 * (services/access.ts), and one per block or unblock that changed `account`,
 * written by services/moderation.ts. Append-only: no code updates or deletes
 * a row. `actor_pubkey` is the ops wallet that acted; null when `via` is "script".
 */
export const accessLog = pgTable(
  "access_log",
  {
    id: id(),
    pubkey: text("pubkey").notNull(),
    /** The changed role; null on a block or unblock, which changes none. */
    role: roleName("role"),
    action: accessAction("action").notNull(),
    /** The reason ops gave for a block; null on every other entry. */
    reason: text("reason"),
    actorPubkey: text("actor_pubkey"),
    via: accessVia("via").notNull(),
    /** scope of the changed grant; null = global */
    campaignId: text("campaign_id").references(() => campaigns.id),
    /** the approved request behind a grant, when there is one */
    requestId: text("request_id").references(() => funderRequests.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("access_log_at_idx").on(t.at), index("access_log_pubkey_idx").on(t.pubkey)],
);

export const reviewTimes = pgTable("review_time", {
  decisionId: text("decision_id")
    .primaryKey()
    .references(() => decisions.id),
  secondsTotal: integer("seconds_total").notNull(),
  secondsPerSignal: jsonb("seconds_per_signal").$type<Record<string, number>>().notNull(),
  blind: boolean("blind").notNull().default(true),
  /**
   * Shared-funding count the review card showed, posted with the decision:
   * other submissions in the campaign linked by funding source. 0 = checked,
   * no link found. Null = source not checked, or decided before the warning existed.
   */
  sharedFundingCount: integer("shared_funding_count"),
});

/**
 * Experimental Sub Rosa round attached to one otherwise-normal submission.
 * No review plaintext is written here before a verified, cleared receipt.
 */
export const sealedReviews = pgTable(
  "sealed_review",
  {
    id: id(),
    submissionId: text("submission_id")
      .notNull()
      .references(() => submissions.id)
      .unique(),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id),
    status: sealedReviewStatus("status").notNull().default("draft"),
    itemRef: text("item_ref").notNull(),
    schemaRef: text("schema_ref").notNull(),
    contractId: text("contract_id"),
    roundId: text("round_id"),
    revealRound: integer("reveal_round").notNull(),
    commitDeadline: timestamp("commit_deadline", { withTimezone: true }).notNull(),
    revealDeadline: timestamp("reveal_deadline", { withTimezone: true }).notNull(),
    auditorPubkey: text("auditor_pubkey").notNull(),
    operatorPubkey: text("operator_pubkey").notNull(),
    createTxHash: text("create_tx_hash"),
    clearTxHash: text("clear_tx_hash"),
    receiptJson: text("receipt_json"),
    receiptSha256: text("receipt_sha256"),
    receiptVerified: boolean("receipt_verified").notNull().default(false),
    finalDecisionId: text("final_decision_id").references(() => decisions.id),
    failureCode: text("failure_code"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("sealed_review_campaign_idx").on(t.campaignId),
    uniqueIndex("sealed_review_round_idx").on(t.contractId, t.roundId),
    uniqueIndex("sealed_review_create_tx_idx").on(t.createTxHash),
    uniqueIndex("sealed_review_clear_tx_idx").on(t.clearTxHash),
  ],
);

export const sealedReviewAssignments = pgTable(
  "sealed_review_assignment",
  {
    id: id(),
    sealedReviewId: text("sealed_review_id")
      .notNull()
      .references(() => sealedReviews.id),
    reviewerPubkey: text("reviewer_pubkey").notNull(),
    commitment: text("commitment"),
    commitTxHash: text("commit_tx_hash"),
    revealTxHash: text("reveal_tx_hash"),
    /** Populated only after the cleared receipt passes canonical verification. */
    revealedReview: jsonb("revealed_review").$type<Record<string, unknown>>(),
    committedAt: timestamp("committed_at", { withTimezone: true }),
    revealedAt: timestamp("revealed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("sealed_review_assignment_unique_idx").on(t.sealedReviewId, t.reviewerPubkey),
    index("sealed_review_assignment_reviewer_idx").on(t.reviewerPubkey),
    uniqueIndex("sealed_review_assignment_commit_tx_idx").on(t.commitTxHash),
    uniqueIndex("sealed_review_assignment_reveal_tx_idx").on(t.revealTxHash),
  ],
);

/**
 * A wallet's connected X account. The primary key gives one X account per
 * wallet, the unique index one wallet per X account. The numeric account ID is
 * the only thing from X this database holds: no token, handle or name.
 */
export const xAccounts = pgTable("x_account", {
  pubkey: text("pubkey").primaryKey(),
  xUserId: text("x_user_id").notNull().unique(),
  connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Every bind and unbind of an X account: one row per binding, opened in the
 * same transaction that writes `x_account` and closed (`unlinked_at`) in the
 * one that deletes it. Kept after the unbind, so a review card can tell an X
 * account that was bound to other wallets before. Migration 0017 opened one
 * row per binding that existed then, at its `connected_at`.
 */
export const xAccountLinks = pgTable(
  "x_account_link",
  {
    id: id(),
    pubkey: text("pubkey").notNull(),
    xUserId: text("x_user_id").notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
    /** Null = the binding still holds. */
    unlinkedAt: timestamp("unlinked_at", { withTimezone: true }),
  },
  (t) => [
    index("x_account_link_x_user_idx").on(t.xUserId),
    // At most one open binding per X account and per wallet, as in `x_account`.
    uniqueIndex("x_account_link_open_x_user_idx").on(t.xUserId).where(sql`${t.unlinkedAt} is null`),
    uniqueIndex("x_account_link_open_pubkey_idx").on(t.pubkey).where(sql`${t.unlinkedAt} is null`),
  ],
);

/**
 * What a wallet says about itself. Display name and bio are public, on
 * `/u/<pubkey>`; Telegram and city/country are for the owner and ops only.
 * A row with no display name is a wallet that was asked once and skipped:
 * `promptedAt` is what stops the prompt coming back. No email, no avatar.
 */
export const profiles = pgTable("profile", {
  pubkey: text("pubkey").primaryKey(),
  displayName: text("display_name"),
  bio: text("bio"),
  /** Stored without the leading `@`. */
  telegram: text("telegram"),
  /** ISO 3166-1 alpha-2. */
  country: text("country"),
  city: text("city"),
  promptedAt: timestamp("prompted_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Last successful finish of a scheduled job, one row per job: the post sweep
 * writes it, `/api/health` reads it to notice a sweep that stopped running.
 */
export const jobRuns = pgTable("job_run", {
  name: text("name").primaryKey(),
  finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
  summary: jsonb("summary").notNull().default(sql`'{}'::jsonb`),
});

export type Campaign = typeof campaigns.$inferSelect;
export type Submission = typeof submissions.$inferSelect;
export type Decision = typeof decisions.$inferSelect;
export type Payout = typeof payouts.$inferSelect;
export type EscrowOp = typeof escrowOps.$inferSelect;
export type FunderRequest = typeof funderRequests.$inferSelect;
export type AccessLogEntry = typeof accessLog.$inferSelect;
export type SealedReview = typeof sealedReviews.$inferSelect;
export type SealedReviewAssignment = typeof sealedReviewAssignments.$inferSelect;
