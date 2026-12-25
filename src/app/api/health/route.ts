import { createHash, timingSafeEqual } from "node:crypto";
import { Redis } from "@upstash/redis";
import { NextResponse } from "next/server";
import { z } from "zod";
import { cronSecret, env, healthMinXlm, xConfig } from "@/config/env";
import { NETWORKS } from "@/config/network";
import { db } from "@/db/client";
import journal from "@/db/migrations/meta/_journal.json";
import { getPlatformKeys, getTrustlessWork } from "@/escrow";
import { AppError, isAppError } from "@/lib/errors";
import { clientIp, errorResponse } from "@/lib/http";
import { log } from "@/lib/logger";
import { enforce, limiters } from "@/lib/ratelimit";
import { appliedMigration, checkCore, checkHealth, pingDatabase, type CoreProbes, type HealthReport } from "@/services/health";
import { lastJobRuns, type JobName } from "@/services/job-run";
import { probeSorobanRpc } from "@/services/soroban-rpc";
import { readFunderAccount } from "@/wallet/onboarding";

export const runtime = "nodejs";
/** Every probe gives up after 5 s and they run side by side, so a run ends well inside this. */
export const maxDuration = 30;

/** A report is reused for this long, so a burst of calls costs one round of probes (and one Trustless Work read). */
const CACHE_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;
/** A limiter that has not answered by then counts as down: the check answers anyway. */
const LIMITER_TIMEOUT_MS = 2_000;

const authorization = z.string().regex(/^Bearer [\x21-\x7e]+$/);

/** Constant-time, as in the cron route: both sides are hashed first. */
function sameSecret(given: string, secret: string): boolean {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(given), digest(secret));
}

function coreProbes(): CoreProbes {
  return {
    database: () => pingDatabase(db),
    appliedMigration: () => appliedMigration(db),
    journal: journal.entries,
    now: () => new Date(),
    timeoutMs: PROBE_TIMEOUT_MS,
  };
}

/** `fetch` whose request also stops when the probe's signal is aborted. */
const fetchWith =
  (signal: AbortSignal): typeof fetch =>
  (input, init) =>
    fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });

function runFull(): Promise<HealthReport> {
  const keys = getPlatformKeys();
  const min = healthMinXlm();
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  let runs: ReturnType<typeof lastJobRuns> | undefined;
  const job = async (name: JobName) => (await (runs ??= lastJobRuns(db))).get(name) ?? null;
  return checkHealth({
    ...coreProbes(),
    redis:
      url && token
        ? async (signal) => {
            await new Redis({ url, token, retry: false, signal }).ping();
          }
        : env.NODE_ENV === "production"
          ? () => Promise.reject(new Error("Upstash credentials are not set"))
          : null,
    horizon: async (signal) => {
      const res = await fetch(`${env.HORIZON_URL.replace(/\/+$/, "")}/`, { headers: { accept: "application/json" }, signal });
      if (!res.ok) throw new Error(`Horizon answered ${res.status}`);
    },
    sorobanRpc: (signal) => probeSorobanRpc(env.SOROBAN_RPC_URL, NETWORKS[env.STELLAR_NETWORK].passphrase, { signal }),
    trustlessWork: (signal) => getTrustlessWork().probe(keys.admin, signal),
    accounts: [
      { label: "platform-admin", pubkey: keys.admin, minXlm: min.admin },
      { label: "platform-ops", pubkey: keys.ops, minXlm: min.ops },
      { label: "decision-ledger", pubkey: keys.ledger, minXlm: min.ledger },
    ],
    spendableXlm: async (pubkey, signal) => {
      const a = await readFunderAccount(pubkey, { horizonUrl: env.HORIZON_URL, usdcIssuer: env.USDC_ISSUER, timeoutMs: PROBE_TIMEOUT_MS, fetch: fetchWith(signal) });
      return a.kind === "account" ? a.xlm.spendable : null;
    },
    lastSweep: cronSecret() === null ? null : async () => (await job("post-sweep"))?.at ?? null,
    lastRefusal: () => job("escrow-refused"),
    lastXAnswer: xConfig() === null ? null : () => job("x-lookup"),
  });
}

interface Cache {
  expires: number;
  report: Promise<HealthReport>;
}
const caches: { core?: Cache; full?: Cache } = {};

/** One round of probes per CACHE_MS per instance; concurrent callers share the round in flight. */
function report(scope: "core" | "full"): Promise<HealthReport> {
  const cached = caches[scope];
  if (cached && cached.expires > Date.now()) return cached.report;
  const round = scope === "core" ? checkCore(coreProbes()) : runFull();
  const entry = { expires: Date.now() + CACHE_MS, report: round };
  caches[scope] = entry;
  // A round that failed outright is not kept: the next call tries again.
  round.catch(() => {
    if (caches[scope] === entry) delete caches[scope];
  });
  return round;
}

/**
 * Per-address limit. A limiter that fails or takes longer than
 * LIMITER_TIMEOUT_MS is logged and passed: Redis is one of the things the
 * check reports on, so its outage must not hide the answer.
 */
async function limit(req: Request): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      enforce(limiters.authIp, `health-ip:${clientIp(req)}`),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${LIMITER_TIMEOUT_MS} ms`)), LIMITER_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    if (isAppError(e) && e.code === "RATE_LIMITED") throw e;
    log.warn("health rate limit unavailable; answering anyway", { err: e instanceof Error ? e.message : String(e) });
  } finally {
    clearTimeout(timer);
  }
}

const answer = (body: object, ok: boolean) => NextResponse.json(body, { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } });

/**
 * GET /api/health. Without an Authorization header, `{ ok }` and nothing
 * else, from the database and schema checks alone: 200 when both are up, 503
 * otherwise, so a public monitor learns no balance, host or version. It is
 * answered without the rate limiter, whose provider bills each request: the
 * cache already holds it to one round of the two checks per CACHE_MS and
 * instance. With `Authorization: Bearer <CRON_SECRET>` (the uptime workflow),
 * every component and its state, limited per address before the secret is
 * compared. Any other Authorization header answers 401.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const raw = req.headers.get("authorization");
    if (raw === null) {
      const r = await report("core");
      return answer({ ok: r.ok }, r.ok);
    }
    await limit(req);
    const secret = cronSecret();
    const header = authorization.safeParse(raw);
    if (secret === null || !header.success || !sameSecret(header.data.slice("Bearer ".length), secret)) throw AppError.unauthenticated("bearer token required");
    const r = await report("full");
    return answer(r, r.ok);
  } catch (e) {
    return errorResponse(e, req);
  }
}
