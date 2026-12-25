import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { cronSecret } from "@/config/env";
import { db } from "@/db/client";
import { getEscrow } from "@/escrow";
import { AppError } from "@/lib/errors";
import { clientIp, errorResponse } from "@/lib/http";
import { log } from "@/lib/logger";
import { enforce, limiters } from "@/lib/ratelimit";
import { pruneNonces } from "@/services/auth";
import { settleLostSteps } from "@/services/escrow-ops";
import { recordJobRun } from "@/services/job-run";
import { sweepPosts, xPostsStatusReader } from "@/services/post-check";

export const runtime = "nodejs";
/** The sweep stops starting batches after 45 s (SWEEP_BUDGET_MS), so it ends inside this. */
export const maxDuration = 60;

const authorization = z.string().regex(/^Bearer [\x21-\x7e]+$/);

/** Constant-time: both sides are hashed first, so neither the content nor the length of the secret leaks through timing. */
function sameSecret(given: string, secret: string): boolean {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(given), digest(secret));
}

/**
 * One post sweep (services/post-check.ts), called by the scheduled GitHub
 * Actions workflow with `Authorization: Bearer <CRON_SECRET>`. Answers 404
 * when the deployment has no secret, 429 past the per-address limit, 401
 * before any database read when the header is missing or wrong, and otherwise
 * the run's counts and nothing else: 200, or 502 when X answered for no row
 * the run tried, so the scheduled job goes red. The same run clears up behind
 * people who did not come back: expired sign-in challenges, and escrow steps
 * whose outcome nobody has looked up.
 *
 * Exempt from the cross-site write check (`assertSameSiteWrite`): no browser
 * calls it, the workflow sends no Origin, and the bearer secret is what
 * authorizes it, not a cookie a page could ride on.
 */
export async function POST(req: Request): Promise<Response> {
  const began = Date.now();
  try {
    const secret = cronSecret();
    if (secret === null) throw AppError.notFound("page");
    // Wrong-secret attempts from one address are limited before the secret is compared.
    await enforce(limiters.authIp, `cron-ip:${clientIp(req)}`);
    const header = authorization.safeParse(req.headers.get("authorization"));
    if (!header.success || !sameSecret(header.data.slice("Bearer ".length), secret)) throw AppError.unauthenticated("bearer token required");
    await enforce(limiters.cron, "post-sweep");
    const { checked, live, missing, hidden, removed, failed } = await sweepPosts(xPostsStatusReader, db, new Date());
    // Housekeeping on the same schedule: unused sign-in challenges long expired. Bounded, and never the job's failure.
    try {
      const pruned = await pruneNonces(db, new Date());
      if (pruned > 0) log.info("expired sign-in challenges pruned", { pruned });
    } catch (e) {
      log.warn("nonce prune failed", { err: e instanceof Error ? e.message : String(e) });
    }
    const status = checked === 0 && failed > 0 ? 502 : 200;
    // Heartbeat for /api/health: only a run that reached X (or had nothing due) counts as finished.
    // The sweep's work is already written, so a failed heartbeat is logged, not answered as a failure.
    if (status === 200) {
      try {
        await recordJobRun(db, "post-sweep", new Date(), { checked, live, missing, hidden, removed, failed });
      } catch (e) {
        log.warn("heartbeat write failed", { job: "post-sweep", err: e instanceof Error ? e.message : String(e) });
      }
    }
    // Last, as it may wait for Horizon: what the sweep did is on record by now.
    try {
      const { landed, over } = await settleLostSteps(getEscrow(), db, began);
      if (landed + over > 0) log.info("escrow steps nobody came back to were looked up", { landed, over });
    } catch (e) {
      log.warn("escrow steps not looked up", { err: e instanceof Error ? e.message : String(e) });
    }
    return NextResponse.json({ checked, live, missing, hidden, removed, failed }, { status, headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e, req);
  }
}
