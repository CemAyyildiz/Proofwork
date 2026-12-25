import { and, count, eq, inArray, isNull, ne, notExists, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@/db/client";
import { campaigns, funderRequests, submissions } from "@/db/schema";
import { describeError, log } from "@/lib/logger";
import type { Role } from "./auth";
import { blockState } from "./moderation";

/**
 * The submissions a reviewer has to decide, as a condition on `submission`
 * joined to `campaign`: in review, still on X, in a campaign that is open,
 * not reviewed as sealed, and in which the reviewer has no part.
 */
export function reviewableBy(reviewer: { pubkey: string }, conn: Db): SQL | undefined {
  const own = alias(submissions, "own");
  return and(
    inArray(submissions.status, ["pending", "appealed"]),
    isNull(submissions.postRemovedAt),
    isNull(campaigns.closedAt),
    eq(campaigns.founderSealedReview, false),
    ne(campaigns.funderPubkey, reviewer.pubkey),
    ne(campaigns.disputeResolverPubkey, reviewer.pubkey),
    notExists(
      conn
        .select({ id: own.id })
        .from(own)
        .where(and(eq(own.campaignId, campaigns.id), eq(own.contributorPubkey, reviewer.pubkey), isNull(own.withdrawnAt))),
    ),
  );
}

async function reviewsWaiting(reviewer: { pubkey: string }, conn: Db): Promise<number> {
  const [row] = await conn.select({ n: count() }).from(submissions).innerJoin(campaigns, eq(campaigns.id, submissions.campaignId)).where(reviewableBy(reviewer, conn));
  return row?.n ?? 0;
}

async function requestsWaiting(conn: Db): Promise<number> {
  const [row] = await conn.select({ n: count() }).from(funderRequests).where(eq(funderRequests.status, "pending"));
  return row?.n ?? 0;
}

/** What waits on the signed-in wallet, beside its nav items. Null = it does not hold the role, or the count could not be read. */
export interface NavCounts {
  /** Submissions in its review queue. */
  review: number | null;
  /** Funder requests to answer. */
  admin: number | null;
}

/** Two queries per role held. Every workspace page asks, so a count that cannot be read is left out and never fails the page. */
export async function navCounts(user: { pubkey: string; roles: ReadonlySet<Role> }, conn: Db): Promise<NavCounts> {
  const read = async (role: Role, waiting: () => Promise<number>): Promise<number | null> => {
    if (!user.roles.has(role)) return null;
    try {
      // A blocked wallet keeps its roles and can decide nothing, so nothing waits on it.
      return (await blockState(user.pubkey, conn)) ? 0 : await waiting();
    } catch (e) {
      log.warn("nav count could not be read", { role, error: describeError(e) });
      return null;
    }
  };
  const [review, admin] = await Promise.all([read("reviewer", () => reviewsWaiting(user, conn)), read("ops", () => requestsWaiting(conn))]);
  return { review, admin };
}
