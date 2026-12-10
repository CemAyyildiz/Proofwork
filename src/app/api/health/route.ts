import { createHash, timingSafeEqual } from "node:crypto";
import { Redis } from "@upstash/redis";
import { NextResponse } from "next/server";
import { z } from "zod";
import { cronSecret, env, healthMinXlm } from "@/config/env";
import { db } from "@/db/client";
import journal from "@/db/migrations/meta/_journal.json";
import { getPlatformKeys } from "@/escrow";
import { TrustlessWorkClient } from "@/escrow/trustless-work/client";
import { AppError, isAppError } from "@/lib/errors";
import { clientIp, errorResponse } from "@/lib/http";
import { log } from "@/lib/logger";
import { enforce, limiters } from "@/lib/ratelimit";
import { appliedMigration, checkHealth, pingDatabase, type HealthReport } from "@/services/health";
import { lastJobRun } from "@/services/job-run";
import { readFunderAccount } from "@/wallet/onboarding";

export const runtime = "nodejs";
/** Every probe gives up after 5 s and they run side by side, so a run ends well inside this. */
export const maxDuration = 30;

/** A report is reused for this long, so a burst of calls costs one round of probes (and one Trustless Work read). */
const CACHE_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;

const authorization = z.string().regex(/^Bearer [\x21-\x7e]+$/);

/** Constant-time, as in the cron route: both sides are hashed first. */
function sameSecret(given: string, secret: string): boolean {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(given), digest(secret));
}

/** The newest migration bundled with this build: the database must be at exactly this one. */
function expectedMigration(): { when: number; tag: string } {
  const last = journal.entries.at(-1);
  if (!last) throw new Error("migration journal is empty");
  return { when: last.when, tag: last.tag };
}

function runChecks(): Promise<HealthReport> {
  const keys = getPlatformKeys();
  const horizon = { horizonUrl: env.HORIZON_URL, usdcIssuer: env.USDC_ISSUER, timeoutMs: PROBE_TIMEOUT_MS };
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  return checkHealth({
    database: () => pingDatabase(db),
    appliedMigration: () => appliedMigration(db),
    expectedMigration: expectedMigration(),
    migrationTags: new Map(journal.entries.map((e) => [e.when, e.tag])),
    redis:
      url && token
        ? async () => {
            await new Redis({ url, token, retry: false }).ping();
          }
        : env.NODE_ENV === "production"
          ? () => Promise.reject(new Error("Upstash credentials are not set"))
          : null,
    horizon: async () => {
      const res = await fetch(`${env.HORIZON_URL.replace(/\/+$/, "")}/`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`Horizon answered ${res.status}`);
    },
    trustlessWork: () => new TrustlessWorkClient(env.TW_BASE_URL, env.TW_API_KEY).checkKey(keys.admin),
    accounts: [
      { label: "platform-admin", pubkey: keys.admin },
      { label: "platform-ops", pubkey: keys.ops },
      { label: "decision-ledger", pubkey: keys.ledger },
    ],
    spendableXlm: async (pubkey) => {
      const a = await readFunderAccount(pubkey, horizon);
      return a.kind === "account" ? a.xlm.spendable : null;
    },
    minXlm: healthMinXlm(),
    lastSweep: cronSecret() === null ? null : () => lastJobRun(db, "post-sweep"),
    now: () => new Date(),
    timeoutMs: PROBE_TIMEOUT_MS,
  });
}

let cached: { expires: number; report: Promise<HealthReport> } | undefined;

/** One round of probes per CACHE_MS per instance; concurrent callers share the round in flight. */
function report(): Promise<HealthReport> {
  const now = Date.now();
  if (cached && cached.expires > now) return cached.report;
  const round = runChecks();
  const entry = { expires: now + CACHE_MS, report: round };
  cached = entry;
  // A round that failed outright is not kept: the next call tries again.
  round.catch(() => {
    if (cached === entry) cached = undefined;
  });
  return round;
}

/**
 * GET /api/health. Without an Authorization header, `{ ok }` and nothing
 * else: 200 when every component is up, 503 otherwise, so a public monitor
 * learns no balance, host or version. With `Authorization: Bearer
 * <CRON_SECRET>` (the uptime workflow), the same status plus each component's
 * state. Any other Authorization header answers 401. Limited per address
 * before the secret is compared; when the limiter itself is down the check
 * still answers, since Redis is one of the things it reports on.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    try {
      await enforce(limiters.authIp, `health-ip:${clientIp(req)}`);
    } catch (e) {
      if (isAppError(e) && e.code === "RATE_LIMITED") throw e;
      log.warn("health rate limit unavailable; answering anyway", { err: e instanceof Error ? e.message : String(e) });
    }
    const raw = req.headers.get("authorization");
    let full = false;
    if (raw !== null) {
      const secret = cronSecret();
      const header = authorization.safeParse(raw);
      if (secret === null || !header.success || !sameSecret(header.data.slice("Bearer ".length), secret)) throw AppError.unauthenticated();
      full = true;
    }
    const r = await report();
    const status = r.ok ? 200 : 503;
    return NextResponse.json(full ? r : { ok: r.ok }, { status, headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
