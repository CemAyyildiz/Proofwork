import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { jobRuns } from "@/db/schema";

/** Scheduled jobs that leave a heartbeat in `job_run`. */
export type JobName = "post-sweep";

/** Records that `name` finished successfully at `finishedAt`; one row per job, overwritten each run. */
export async function recordJobRun(conn: Db, name: JobName, finishedAt: Date, summary: Record<string, unknown>): Promise<void> {
  await conn
    .insert(jobRuns)
    .values({ name, finishedAt, summary })
    .onConflictDoUpdate({ target: jobRuns.name, set: { finishedAt, summary } });
}

/** When `name` last finished successfully, or null when it never has. */
export async function lastJobRun(conn: Db, name: JobName): Promise<Date | null> {
  const [row] = await conn.select({ finishedAt: jobRuns.finishedAt }).from(jobRuns).where(eq(jobRuns.name, name)).limit(1);
  return row?.finishedAt ?? null;
}
