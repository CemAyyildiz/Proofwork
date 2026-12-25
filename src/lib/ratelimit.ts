import "server-only";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { env } from "@/config/env";
import { AppError, RATE_LIMITED_MESSAGE } from "./errors";
import { log } from "./logger";

/** `name` is the limiter's key in `limiters`, for the log line when its backend fails. */
export type Limiter = { name: string; limit: (key: string, count?: number) => Promise<{ success: boolean }> };

type LimiterName = "auth" | "loginIp" | "authIp" | "payout" | "payoutPosts" | "payoutPrepare" | "submit" | "submitDay" | "appeal" | "x" | "access" | "accessIp" | "admin" | "campaign" | "escrowPrepare" | "review" | "profile" | "account" | "cron";

function makeLimiter(name: LimiterName, requests: number, windowSeconds: number): Limiter {
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    const redis = new Redis({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN });
    // The testnet and mainnet deployments share one Redis and its quota; the network keeps their counters apart.
    const upstash = new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(requests, `${windowSeconds} s`), prefix: `pw:${env.STELLAR_NETWORK}` });
    return {
      name,
      async limit(key, count = 1) {
        const answer = await upstash.limit(key, { rate: count });
        // The library gives up on a slow Redis after 5 s and answers `success: true`. That request was not counted: it is a failed backend, not a pass.
        if (answer.reason === "timeout") throw new Error("Upstash did not answer in time");
        return answer;
      },
    };
  }
  if (env.NODE_ENV === "production") {
    throw new Error("Upstash rate limiting is required in production (UPSTASH_REDIS_REST_URL / _TOKEN)");
  }
  // Development fallback only.
  const hits = new Map<string, number[]>();
  return {
    name,
    async limit(key, count = 1) {
      const now = Date.now();
      const windowStart = now - windowSeconds * 1000;
      const recent = (hits.get(key) ?? []).filter((t) => t > windowStart);
      for (let i = 0; i < count; i += 1) recent.push(now);
      hits.set(key, recent);
      return { success: recent.length <= requests };
    },
  };
}

const cache: Partial<Record<LimiterName, Limiter>> = {};
/** Limiters are created on first use so importing this module never touches the environment. */
export const limiters = {
  get auth(): Limiter {
    return (cache.auth ??= makeLimiter("auth", 10, 600));
  },
  /**
   * Login attempts from one address, whatever the wallet: a fresh public key per
   * request must not get past the limit. Wide enough for a room of people behind
   * one address, three tries each. Asked before `auth`: past the limit the answer
   * comes from memory, while each new wallet key costs the shared Redis several commands.
   */
  get loginIp(): Limiter {
    return (cache.loginIp ??= makeLimiter("loginIp", 300, 600));
  },
  /** Everything else asked without a session, per address and purpose: signing out, a refused cross-site write, a wrong bearer token. */
  get authIp(): Limiter {
    return (cache.authIp ??= makeLimiter("authIp", 60, 600));
  },
  /** Approving, and sending a signed release or close, per session wallet: each call reads or writes the escrow. */
  get payout(): Limiter {
    return (cache.payout ??= makeLimiter("payout", 300, 600));
  },
  /**
   * The posts X is asked about before an approval, per session wallet: each is
   * one request of the allowance every campaign shares. A press asks about each
   * chosen post twice, in the check of the whole choice and when it is approved.
   */
  get payoutPosts(): Limiter {
    return (cache.payoutPosts ??= makeLimiter("payoutPosts", 200, 600));
  },
  /**
   * Asking for a release or a close to sign, per session wallet. Each one is a
   * request to Trustless Work, whose 50 a minute every funder shares. An
   * escrow holds at most 49 rewards, and each is asked for once.
   */
  get payoutPrepare(): Limiter {
    return (cache.payoutPrepare ??= makeLimiter("payoutPrepare", 60, 600));
  },
  get submit(): Limiter {
    return (cache.submit ??= makeLimiter("submit", 5, 600));
  },
  /** Submission tries per day, refused ones included, counted by wallet and by X account: each costs a paid X read, and one entry per campaign needs few. */
  get submitDay(): Limiter {
    return (cache.submitDay ??= makeLimiter("submitDay", 20, 86_400));
  },
  get appeal(): Limiter {
    return (cache.appeal ??= makeLimiter("appeal", 3, 3600));
  },
  /** Sign in with X: starting the flow, the callback and disconnecting, counted separately by key prefix. */
  get x(): Limiter {
    return (cache.x ??= makeLimiter("x", 10, 600));
  },
  /** Funder access requests. A wallet has one pending request at a time, so this is ample for retries. */
  get access(): Limiter {
    return (cache.access ??= makeLimiter("access", 5, 3600));
  },
  /** Funder access requests from one address, whatever the wallet: a fresh keypair per request must not get past the limit. */
  get accessIp(): Limiter {
    return (cache.accessIp ??= makeLimiter("accessIp", 20, 3600));
  },
  /** Operator decisions on funder access, and the resolver's remainder return (keyed apart), per session wallet. */
  get admin(): Limiter {
    return (cache.admin ??= makeLimiter("admin", 60, 600));
  },
  /** Saving a campaign, per session wallet. */
  get campaign(): Limiter {
    return (cache.campaign ??= makeLimiter("campaign", 20, 600));
  },
  /** Asking for a deploy or fund transaction, per session wallet: each one reads the wallet on Horizon. */
  get escrowPrepare(): Limiter {
    return (cache.escrowPrepare ??= makeLimiter("escrowPrepare", 30, 600));
  },
  /** Recording a review decision, per session wallet: each one writes a Stellar transaction. */
  get review(): Limiter {
    return (cache.review ??= makeLimiter("review", 120, 600));
  },
  /** Saving a profile or skipping the prompt, per session wallet. */
  get profile(): Limiter {
    return (cache.profile ??= makeLimiter("profile", 20, 600));
  },
  /** Downloading the wallet's own data and erasing its profile, per session wallet, counted apart by key prefix. */
  get account(): Limiter {
    return (cache.account ??= makeLimiter("account", 10, 60));
  },
  /** Scheduled jobs called with the cron secret, one key per job: a run every 15 minutes plus manual ones. */
  get cron(): Limiter {
    return (cache.cron ??= makeLimiter("cron", 10, 600));
  },
};

/**
 * Counts one request under `key`, or as `count` of them when it costs that
 * many. Past the limit: RATE_LIMITED (429), with `message` when the general one
 * would not say how long to wait. When the limiter's backend (Upstash) fails,
 * the request is neither let through uncounted nor answered as a server fault:
 * it is refused as UNAVAILABLE (503), and each failure is logged once with the
 * limiter's name.
 */
export async function enforce(limiter: Limiter, key: string, message = RATE_LIMITED_MESSAGE, count = 1): Promise<void> {
  let success: boolean;
  try {
    ({ success } = await limiter.limit(key, count));
  } catch (e) {
    // Upstash repeats the failed command after its reason, and the command holds the key: an IP address and often a wallet.
    const reason = (e instanceof Error ? e.message : String(e)).split(", command was:")[0];
    log.error("ratelimit unavailable", { limiter: limiter.name, err: reason });
    // Every route counts the request before it acts, so a signed step that stops here sent nothing.
    throw new AppError("UNAVAILABLE", "this service is briefly unavailable; try again in a minute", { sent: false });
  }
  if (!success) throw new AppError("RATE_LIMITED", message);
}
