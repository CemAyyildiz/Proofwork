import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { jobRuns } from "@/db/schema";
import { isAppError } from "@/lib/errors";
import { describeError, log } from "@/lib/logger";

/**
 * What the app last heard from X about posts, and how many posts it read today.
 * Kept in one `job_run` row beside the sweep's heartbeat, so `/api/health` can
 * tell when look-ups stop working (credit used up, token revoked) without
 * asking X, which costs a read. No post, wallet or X account is in it.
 */
const ROW = "x-lookup";

/** `posts`: a sweep's batch, which holds many answers at once. */
export type XAnswer = "found" | "not_found" | "hidden" | "posts";

/**
 * Post reads in one UTC day at which the log warns. Reads cost credit that
 * every submission, PASS and prize needs. Only ever a warning: a cap would
 * stop honest contributors the same way an empty balance does.
 */
const READS_WARN_AT = [100, 500, 1_000, 5_000, 10_000, 50_000, 100_000] as const;

/** The row's own day count; `answeredAt`, `answer`, `failedAt` and `failure` beside it are read by `services/health.ts`. */
const stored = z.object({ reads: z.number().optional() });

/** The failure to record, or null when X was never asked. */
function failureOf(e: unknown): string | null {
  const d = isAppError(e) && e.code === "X" ? e.details : undefined;
  if (d?.["reason"] === "status") return `status ${String(d["status"])}`;
  return d?.["reason"] === "unreachable" || d?.["reason"] === "body" ? d["reason"] : null;
}

async function answered(conn: Db, answer: XAnswer, reads: number, now: Date): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  const today = { day, reads, answeredAt: now.toISOString(), answer };
  const readsBefore = sql`case when ${jobRuns.summary}->>'day' = ${day} then coalesce((${jobRuns.summary}->>'reads')::int, 0) else 0 end`;
  const [row] = await conn
    .insert(jobRuns)
    .values({ name: ROW, finishedAt: now, summary: today })
    .onConflictDoUpdate({
      target: jobRuns.name,
      set: { finishedAt: now, summary: sql`${JSON.stringify(today)}::jsonb || jsonb_build_object('reads', ${readsBefore} + ${reads}::int)` },
    })
    .returning({ summary: jobRuns.summary });
  const total = stored.parse(row?.summary).reads ?? reads;
  const passed = READS_WARN_AT.filter((n) => total - reads < n && n <= total).at(-1);
  if (passed !== undefined) log.warn("x post reads today", { day, passed, reads: total });
}

async function unanswered(conn: Db, failure: string, now: Date): Promise<void> {
  const last = { failedAt: now.toISOString(), failure };
  await conn
    .insert(jobRuns)
    .values({ name: ROW, finishedAt: now, summary: last })
    .onConflictDoUpdate({ target: jobRuns.name, set: { summary: sql`${jobRuns.summary} || ${JSON.stringify(last)}::jsonb` } });
}

/**
 * Asks X through `ask` and records how it went. `describe` names the answer
 * and how many posts it cost. The record is only a note: when it cannot be
 * written, the answer or the failure still reaches the caller unchanged.
 */
export async function recorded<T>(conn: Db, ask: () => Promise<T>, describe: (answer: T) => { answer: XAnswer; reads: number }, now: Date = new Date()): Promise<T> {
  const note = async (write: () => Promise<void>) => {
    try {
      await write();
    } catch (e) {
      log.warn("x look-up not recorded", { err: describeError(e) });
    }
  };
  let out: T;
  try {
    out = await ask();
  } catch (e) {
    const failure = failureOf(e);
    if (failure !== null) await note(() => unanswered(conn, failure, now));
    throw e;
  }
  await note(() => {
    const { answer, reads } = describe(out);
    return answered(conn, answer, reads, now);
  });
  return out;
}
