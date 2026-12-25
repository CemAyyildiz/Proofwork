import "server-only";
import { and, eq, ne } from "drizzle-orm";
import { db, type Db } from "@/db/client";
import { decisions } from "@/db/schema";
import { getDecision } from "@/services/review";

/** A decision with the other decision on the same submission, if there is one: a post has at most a first decision and one re-review. */
export async function decisionPage(id: string, conn: Db = db) {
  const row = await getDecision(id, conn);
  if (!row) return null;
  const [other] = await conn
    .select({ id: decisions.id, outcome: decisions.outcome, decisionHash: decisions.decisionHash })
    .from(decisions)
    .where(and(eq(decisions.submissionId, row.s.id), ne(decisions.id, row.d.id)))
    .limit(1);
  return { ...row, other: other ?? null };
}
