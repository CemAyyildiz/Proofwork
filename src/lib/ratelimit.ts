import "server-only";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { env } from "@/config/env";
import { AppError } from "./errors";

type Limiter = { limit: (key: string) => Promise<{ success: boolean }> };

function makeLimiter(requests: number, windowSeconds: number): Limiter {
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    const redis = new Redis({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN });
    // The testnet and mainnet deployments share one Redis; the network keeps their counters apart.
    return new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(requests, `${windowSeconds} s`), prefix: `pw:${env.STELLAR_NETWORK}` });
  }
  if (env.NODE_ENV === "production") {
    throw new Error("Upstash rate limiting is required in production (UPSTASH_REDIS_REST_URL / _TOKEN)");
  }
  // Development fallback only.
  const hits = new Map<string, number[]>();
  return {
    async limit(key) {
      const now = Date.now();
      const windowStart = now - windowSeconds * 1000;
      const recent = (hits.get(key) ?? []).filter((t) => t > windowStart);
      recent.push(now);
      hits.set(key, recent);
      return { success: recent.length <= requests };
    },
  };
}

const cache: Partial<Record<"auth" | "authIp" | "payout" | "submit" | "appeal" | "x" | "access" | "accessIp" | "admin" | "campaign" | "escrowPrepare" | "review" | "profile" | "account" | "cron", Limiter>> = {};
/** Limiters are created on first use so importing this module never touches the environment. */
export const limiters = {
  get auth(): Limiter {
    return (cache.auth ??= makeLimiter(10, 600));
  },
  /** Login attempts from one address, whatever the wallet: a fresh public key per request must not get past the limit. */
  get authIp(): Limiter {
    return (cache.authIp ??= makeLimiter(60, 600));
  },
  /** Approve, release and close, per session wallet: each call reads or writes the escrow. A full campaign is 49 payouts, two calls each. */
  get payout(): Limiter {
    return (cache.payout ??= makeLimiter(300, 600));
  },
  get submit(): Limiter {
    return (cache.submit ??= makeLimiter(5, 600));
  },
  get appeal(): Limiter {
    return (cache.appeal ??= makeLimiter(3, 3600));
  },
  /** Sign in with X: starting the flow, the callback and disconnecting, counted separately by key prefix. */
  get x(): Limiter {
    return (cache.x ??= makeLimiter(10, 600));
  },
  /** Funder access requests. A wallet has one pending request at a time, so this is ample for retries. */
  get access(): Limiter {
    return (cache.access ??= makeLimiter(5, 3600));
  },
  /** Funder access requests from one address, whatever the wallet: a fresh keypair per request must not get past the limit. */
  get accessIp(): Limiter {
    return (cache.accessIp ??= makeLimiter(20, 3600));
  },
  /** Operator decisions on funder access, and the resolver's remainder return (keyed apart), per session wallet. */
  get admin(): Limiter {
    return (cache.admin ??= makeLimiter(60, 600));
  },
  /** Saving a campaign, per session wallet. */
  get campaign(): Limiter {
    return (cache.campaign ??= makeLimiter(20, 600));
  },
  /** Asking for a deploy or fund transaction, per session wallet: each one reads the wallet on Horizon. */
  get escrowPrepare(): Limiter {
    return (cache.escrowPrepare ??= makeLimiter(30, 600));
  },
  /** Recording a review decision, per session wallet: each one writes a Stellar transaction. */
  get review(): Limiter {
    return (cache.review ??= makeLimiter(120, 600));
  },
  /** Saving a profile or skipping the prompt, per session wallet. */
  get profile(): Limiter {
    return (cache.profile ??= makeLimiter(20, 600));
  },
  /** Downloading the wallet's own data and erasing its profile, per session wallet, counted apart by key prefix. */
  get account(): Limiter {
    return (cache.account ??= makeLimiter(10, 60));
  },
  /** Scheduled jobs called with the cron secret, one key per job: a run every 15 minutes plus manual ones. */
  get cron(): Limiter {
    return (cache.cron ??= makeLimiter(10, 600));
  },
};

export async function enforce(limiter: Limiter, key: string): Promise<void> {
  const { success } = await limiter.limit(key);
  if (!success) throw new AppError("RATE_LIMITED", "too many requests");
}
