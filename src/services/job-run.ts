import type { Db } from "@/db/client";
import { jobRuns } from "@/db/schema";

/**
 * What leaves a row in `job_run`, one each, overwritten by the next:
 *   - "post-sweep": the heartbeat of the last sweep that finished;
 *   - "escrow-refused": the last transaction built by Trustless Work that the
 *     guard refused, summary `{ op, check }`;
 *   - "x-lookup": what X last answered to a look-up of a post.
 */
export type JobName = "post-sweep" | "escrow-refused" | "x-lookup";

/** Records `name` as of `finishedAt`. */
export async function recordJobRun(conn: Db, name: JobName, finishedAt: Date, summary: Record<string, unknown>): Promise<void> {
  await conn
    .insert(jobRuns)
    .values({ name, finishedAt, summary })
    .onConflictDoUpdate({ target: jobRuns.name, set: { finishedAt, summary } });
}

export interface JobRun {
  at: Date;
  summary: unknown;
}

/** Every row by name, in one read: `/api/health` looks at all of them, and each read of its own would take one of the pool's few connections. */
export async function lastJobRuns(conn: Db): Promise<ReadonlyMap<string, JobRun>> {
  const rows = await conn.select({ name: jobRuns.name, at: jobRuns.finishedAt, summary: jobRuns.summary }).from(jobRuns);
  return new Map(rows.map(({ name, ...run }) => [name, run]));
}
