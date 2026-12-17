import "server-only";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { assertPositiveAmount, fromStroops, toStroops } from "@/escrow/amount";
import { isKnownEscrowCode } from "@/escrow/codes";
import { NETWORKS } from "./network";
import { publicEnv } from "./public-env";

/**
 * Server environment. Parsed once, on first access (see `env` below), so
 * `next build` works without it; a missing or malformed value then throws on
 * that first use instead of running with a bad config.
 *
 * Nothing in here is ever exposed to the client. The only client-visible
 * variables are the NEXT_PUBLIC_* ones in `public-env.ts`.
 */

const secretSeed = z
  .string()
  .refine((v) => StrKey.isValidEd25519SecretSeed(v), "must be a Stellar secret seed (S...)");

const publicKey = z
  .string()
  .refine((v) => StrKey.isValidEd25519PublicKey(v), "must be a Stellar public key (G...)");

/** Comma-separated G-addresses; every entry must be a valid public key. */
const publicKeyList = z
  .string()
  .transform((v) => v.split(",").map((part) => part.trim()).filter((part) => part !== ""))
  .pipe(z.array(publicKey));

/**
 * Friendbot's testnet account: the `funder` Horizon reports for every wallet
 * Friendbot creates, even when a minion account is the transaction source.
 * Read back on testnet 2026-10-12 (README, Shared funding source).
 */
export const FRIENDBOT_ACCOUNT = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";

/** Where X sends the contributor back; `src/app/api/x/callback/route.ts` answers it. */
export const X_CALLBACK_PATH = "/api/x/callback";

/**
 * The callback and nothing else: https (http only on this machine), the
 * callback path, and no query, fragment or credentials in the URL.
 */
function isCallbackUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return false;
  if (url.username !== "" || url.password !== "") return false;
  // `search` and `hash` are empty for a bare "?" or "#", so the raw value is checked too.
  if (url.search !== "" || url.hash !== "" || value.includes("?") || value.includes("#")) return false;
  return url.pathname === X_CALLBACK_PATH;
}

/**
 * A bare origin, written the way a browser sends it in the `Origin` header:
 * https (http only on this machine), lowercase host, optional port, and
 * nothing after it, not even a slash.
 */
function isOrigin(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return false;
  return url.origin === value;
}

/** `.env` templates leave unset values as empty strings; treat those as unset. */
const blankAsUnset = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const optional = <T extends z.ZodTypeAny>(inner: T) => z.preprocess(blankAsUnset, inner.optional());

const featureFlag = z.preprocess(blankAsUnset, z.enum(["0", "1", "false", "true"]).default("false").transform((v) => v === "1" || v === "true"));

/** Whole number from 1 to 9999, digits only: no sign, decimal point or exponent. */
const positiveInteger = z
  .string()
  .trim()
  .regex(/^[1-9]\d{0,3}$/, "must be a whole number from 1 to 9999")
  .transform(Number);

/** Positive USDC amount under the rules of `src/escrow/amount.ts`, kept as a decimal string without trailing zeros. */
const usdcAmount = z
  .string()
  .trim()
  .refine((v) => {
    try {
      assertPositiveAmount(v);
      return true;
    } catch {
      return false;
    }
  }, "must be a positive USDC amount with at most 7 decimals")
  .transform((v) => fromStroops(toStroops(v)));

/** Non-negative XLM amount, digits only, at most 7 decimals. */
const xlmAmount = z
  .string()
  .trim()
  .regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,7})?$/, "must be an XLM amount such as 20 or 2.5")
  .transform(Number);

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),

  DATABASE_URL: z.string().url(),

  STELLAR_NETWORK: z.enum(["testnet", "mainnet"]),
  /** These three default to the facts of STELLAR_NETWORK (`network.ts`), see `load`. */
  HORIZON_URL: optional(z.string().url()),
  SOROBAN_RPC_URL: optional(z.string().url()),
  USDC_ISSUER: optional(publicKey),
  TW_BASE_URL: optional(z.string().url()),
  TW_API_KEY: z.string().min(16),
  /** The Trustless Work factory and escrow code a deploy may use. Both or neither; default to the network's (`network.ts`). */
  TW_DEPLOYER_CONTRACT_ID: optional(z.string().refine((v) => StrKey.isValidContract(v), "must be a Stellar contract id (C...)")),
  TW_ESCROW_WASM_HASH: optional(
    z
      .string()
      .regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex characters")
      .refine(isKnownEscrowCode, "must be escrow code the app knows the argument shapes of (src/escrow/codes.ts)"),
  ),

  PLATFORM_ADMIN_SECRET: secretSeed,
  PLATFORM_OPS_SECRET: secretSeed,
  DECISION_LEDGER_SECRET: secretSeed,

  SESSION_SECRET: z.string().min(43, "at least 32 random bytes, base64-encoded"),

  UPSTASH_REDIS_REST_URL: optional(z.string().url()),
  UPSTASH_REDIS_REST_TOKEN: optional(z.string().min(1)),

  DEFAULT_DISPUTE_RESOLVER_PUBKEY: optional(publicKey),

  /** Faucets besides Friendbot whose wallets must not be linked by funding source. */
  PUBLIC_FUNDING_SOURCES: optional(publicKeyList),

  /** Per-funder caps. A campaign counts from its escrow deploy until it is closed. */
  FUNDER_MAX_OPEN_CAMPAIGNS: z.preprocess(blankAsUnset, positiveInteger.default(2)),
  /** Sum of the budgets of a funder's open campaigns, in USDC. */
  FUNDER_MAX_OPEN_BUDGET: z.preprocess(blankAsUnset, usdcAmount.default("100")),

  /** Experimental ReceiptOnly integration. Off unless explicitly enabled. */
  SEALED_DUAL_REVIEW_ENABLED: featureFlag,
  /** Cem/founder wallet for the experimental workflow. Public key only: the backend must not hold its release-signing secret. */
  SEALED_REVIEW_ADMIN_PUBKEY: optional(publicKey),

  /** X: Sign in with X (OAuth 2.0 confidential client) and the app-only token. All four or none, see `load`. */
  X_CLIENT_ID: optional(z.string().min(1)),
  X_CLIENT_SECRET: optional(z.string().min(1)),
  /** Must equal a callback URL registered on the X app. The flow cookie is only sent under /api/x. */
  X_REDIRECT_URI: optional(z.string().url().refine(isCallbackUrl, `must be https://<host>${X_CALLBACK_PATH} with nothing after the path`)),
  /** App-only Bearer Token of the same X app: asks X who wrote a submitted post. It travels in a header, so no spaces or line breaks. */
  X_BEARER_TOKEN: optional(z.string().regex(/^[\x21-\x7e]+$/, "must be the token alone, with no spaces or line breaks")),

  /** Bearer secret of the scheduled post sweep (POST /api/cron/posts). Unset = the endpoint answers 404. It travels in a header, so printable ASCII only. */
  CRON_SECRET: optional(z.string().min(32).regex(/^[\x21-\x7e]+$/, "must be the secret alone, with no spaces or line breaks")),

  /** `/api/health` reports a server account as down below this many spendable XLM. Default 10. */
  HEALTH_MIN_XLM: z.preprocess(blankAsUnset, xlmAmount.default(10)),
  /** Per-account overrides of HEALTH_MIN_XLM: platform admin, platform ops, decision ledger. */
  HEALTH_MIN_XLM_ADMIN: optional(xlmAmount),
  HEALTH_MIN_XLM_OPS: optional(xlmAmount),
  HEALTH_MIN_XLM_LEDGER: optional(xlmAmount),

  /** Origins besides the network's own site that may sign in and write, comma-separated (`allowedOrigins`). */
  APP_HOSTS: optional(
    z
      .string()
      .transform((v) => v.split(",").map((part) => part.trim()).filter((part) => part !== ""))
      .pipe(z.array(z.string().refine(isOrigin, "must be an origin such as https://preview.example.com, with no path or trailing slash"))),
  ),

  /** Set by Vercel on every deployment. On a preview, its own URLs are allowed origins too (`allowedOrigins`). */
  VERCEL_ENV: optional(z.string()),
  /** The deployment's host, without scheme (Vercel). */
  VERCEL_URL: optional(z.string().refine((v) => isOrigin(`https://${v}`), "must be a bare host name")),
  /** The branch's stable host, without scheme (Vercel, previews only). */
  VERCEL_BRANCH_URL: optional(z.string().refine((v) => isOrigin(`https://${v}`), "must be a bare host name")),
});

type Parsed = z.infer<typeof schema>;
export type Env = Omit<Parsed, "HORIZON_URL" | "SOROBAN_RPC_URL" | "USDC_ISSUER" | "TW_BASE_URL" | "TW_DEPLOYER_CONTRACT_ID" | "TW_ESCROW_WASM_HASH"> & {
  HORIZON_URL: string;
  SOROBAN_RPC_URL: string;
  USDC_ISSUER: string;
  TW_BASE_URL: string;
  /** Null when the network has no pinned factory and none is set: deploys are refused. */
  TW_DEPLOYER: { contractId: string; wasmHash: string } | null;
};

type Source = Record<string, string | undefined>;

/**
 * The Vercel Marketplace Upstash integration injects its REST credentials as
 * KV_REST_API_URL / KV_REST_API_TOKEN, marked sensitive, so they cannot be
 * copied under our names. Use them when the UPSTASH_* pair is not set.
 */
export function withKvAliases(source: Source): Source {
  const blank = (v: string | undefined) => v === undefined || v.trim() === "";
  if (!blank(source.UPSTASH_REDIS_REST_URL) || !blank(source.UPSTASH_REDIS_REST_TOKEN)) return source;
  return {
    ...source,
    UPSTASH_REDIS_REST_URL: source.KV_REST_API_URL,
    UPSTASH_REDIS_REST_TOKEN: source.KV_REST_API_TOKEN,
  };
}

function load(): Env {
  const parsed = schema.safeParse(withKvAliases(process.env));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${issues}`);
  }
  const facts = NETWORKS[parsed.data.STELLAR_NETWORK];
  const { TW_DEPLOYER_CONTRACT_ID: deployer, TW_ESCROW_WASM_HASH: wasmHash, ...rest } = parsed.data;
  if ((deployer === undefined) !== (wasmHash === undefined)) {
    throw new Error("Invalid environment: set TW_DEPLOYER_CONTRACT_ID and TW_ESCROW_WASM_HASH together, or neither");
  }
  const env: Env = {
    ...rest,
    HORIZON_URL: parsed.data.HORIZON_URL ?? facts.horizonUrl,
    SOROBAN_RPC_URL: parsed.data.SOROBAN_RPC_URL ?? facts.sorobanRpcUrl,
    USDC_ISSUER: parsed.data.USDC_ISSUER ?? facts.usdcIssuer,
    TW_BASE_URL: parsed.data.TW_BASE_URL ?? facts.twBaseUrl,
    TW_DEPLOYER: deployer !== undefined && wasmHash !== undefined ? { contractId: deployer, wasmHash } : facts.twDeployer,
  };
  // The browser bundle signs and links for the network it was built with; the server must sign for the same one.
  if (env.STELLAR_NETWORK !== publicEnv.network) {
    throw new Error(
      `Invalid environment: STELLAR_NETWORK is ${env.STELLAR_NETWORK} but the app was built for ${publicEnv.network}; set NEXT_PUBLIC_STELLAR_NETWORK to the same value and rebuild`,
    );
  }
  // Real money: no override may point a mainnet deployment at a testnet host or at another USDC.
  if (env.STELLAR_NETWORK === "mainnet") {
    if (env.USDC_ISSUER !== facts.usdcIssuer) throw new Error("Invalid environment: USDC_ISSUER must be Circle's mainnet issuer on mainnet");
    // Compared by host, so a trailing slash or another path cannot slip a testnet host through.
    if (sameHost(env.HORIZON_URL, NETWORKS.testnet.horizonUrl)) throw new Error("Invalid environment: HORIZON_URL is the testnet Horizon on mainnet");
    if (sameHost(env.SOROBAN_RPC_URL, NETWORKS.testnet.sorobanRpcUrl)) throw new Error("Invalid environment: SOROBAN_RPC_URL is the testnet RPC on mainnet");
    if (sameHost(env.TW_BASE_URL, NETWORKS.testnet.twBaseUrl)) throw new Error("Invalid environment: TW_BASE_URL is the Trustless Work testnet host on mainnet");
    // Every money check reads these hosts, and one carries the Trustless Work key: never in cleartext.
    for (const [name, url] of [["HORIZON_URL", env.HORIZON_URL], ["SOROBAN_RPC_URL", env.SOROBAN_RPC_URL], ["TW_BASE_URL", env.TW_BASE_URL]] as const) {
      if (new URL(url).protocol !== "https:") throw new Error(`Invalid environment: ${name} must be an https:// URL on mainnet`);
    }
    // Custody (AD-3): the remainder goes back through Proofwork's own resolver key, so mainnet pins it.
    if (!env.DEFAULT_DISPUTE_RESOLVER_PUBKEY) throw new Error("Invalid environment: DEFAULT_DISPUTE_RESOLVER_PUBKEY is required on mainnet");
    // Founder-sealed review makes the founder wallet the release signer; on mainnet only the funder releases.
    if (env.SEALED_DUAL_REVIEW_ENABLED) throw new Error("Invalid environment: sealed dual review cannot be enabled on mainnet");
  }
  const seeds = [env.PLATFORM_ADMIN_SECRET, env.PLATFORM_OPS_SECRET, env.DECISION_LEDGER_SECRET];
  if (new Set(seeds).size !== seeds.length) {
    throw new Error("Invalid environment: server signing keys must be distinct");
  }
  if (env.DEFAULT_DISPUTE_RESOLVER_PUBKEY && seeds.some((seed) => Keypair.fromSecret(seed).publicKey() === env.DEFAULT_DISPUTE_RESOLVER_PUBKEY)) {
    throw new Error("Invalid environment: DEFAULT_DISPUTE_RESOLVER_PUBKEY must not be a server key");
  }
  if (env.SEALED_DUAL_REVIEW_ENABLED) {
    if (!env.SEALED_REVIEW_ADMIN_PUBKEY) {
      throw new Error("Invalid environment: SEALED_REVIEW_ADMIN_PUBKEY is required when sealed dual review is enabled");
    }
    const serverPubkeys = new Set(seeds.map((seed) => Keypair.fromSecret(seed).publicKey()));
    if (serverPubkeys.has(env.SEALED_REVIEW_ADMIN_PUBKEY)) {
      throw new Error("Invalid environment: sealed-review admin must be an external wallet whose secret is not held by the backend");
    }
  }
  const x = [env.X_CLIENT_ID, env.X_CLIENT_SECRET, env.X_REDIRECT_URI, env.X_BEARER_TOKEN].filter((v) => v !== undefined);
  if (x.length !== 0 && x.length !== 4) {
    throw new Error("Invalid environment: set X_CLIENT_ID, X_CLIENT_SECRET, X_REDIRECT_URI and X_BEARER_TOKEN together, or none of them");
  }
  return env;
}

function sameHost(a: string, b: string): boolean {
  return new URL(a).host.toLowerCase() === new URL(b).host.toLowerCase();
}

/**
 * The dispute resolver every new campaign must use, or null when the
 * deployment has none (testnet only: `load` requires it on mainnet).
 */
export function pinnedDisputeResolver(): string | null {
  return env.DEFAULT_DISPUTE_RESOLVER_PUBKEY ?? null;
}

let cached: Env | undefined;

/**
 * Lazily parsed on first access so `next build` can import server modules
 * without a full environment; any real use at runtime still fails fast.
 */
export const env: Env = new Proxy({} as Env, {
  get(_t, prop: string | symbol) {
    cached ??= load();
    return cached[prop as keyof Env];
  },
});

/**
 * Accounts anyone can get a wallet from, so sharing one says nothing about who
 * is behind it: Friendbot on testnet, plus the configured accounts (faucets,
 * and on mainnet the exchange wallets contributors withdraw from). Configuration
 * only; never built from user input.
 */
export function publicFundingSources(): ReadonlySet<string> {
  return new Set([...(env.STELLAR_NETWORK === "testnet" ? [FRIENDBOT_ACCOUNT] : []), ...(env.PUBLIC_FUNDING_SOURCES ?? [])]);
}

export interface FunderLimits {
  /** Campaigns one funder may have open at once. */
  maxOpenCampaigns: number;
  /** Total budget one funder may have open at once: a USDC decimal string. */
  maxOpenBudget: string;
}

/** The per-funder caps of this deployment. The same values for every funder; there is no override. */
export function funderLimits(): FunderLimits {
  return { maxOpenCampaigns: env.FUNDER_MAX_OPEN_CAMPAIGNS, maxOpenBudget: env.FUNDER_MAX_OPEN_BUDGET };
}

export function sealedDualReviewEnabled(): boolean {
  return env.SEALED_DUAL_REVIEW_ENABLED;
}

/** Trusted founder identity for sealed review and release signing. Never sourced from a request body. */
export function sealedReviewAdminPubkey(): string {
  const pubkey = env.SEALED_REVIEW_ADMIN_PUBKEY;
  if (!pubkey) throw new Error("SEALED_REVIEW_ADMIN_PUBKEY is not configured");
  return pubkey;
}

export interface XConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  bearerToken: string;
}

/**
 * The X app's credentials, or null when the deployment has none. Sign in with
 * X is then off and no post's author can be checked, so no submission is accepted.
 */
export function xConfig(): XConfig | null {
  const { X_CLIENT_ID: clientId, X_CLIENT_SECRET: clientSecret, X_REDIRECT_URI: redirectUri, X_BEARER_TOKEN: bearerToken } = env;
  // `load` guarantees all four or none.
  if (clientId === undefined || clientSecret === undefined || redirectUri === undefined || bearerToken === undefined) return null;
  return { clientId, clientSecret, redirectUri, bearerToken };
}

/** The post sweep's bearer secret, or null when the deployment runs no sweep. */
export function cronSecret(): string | null {
  return env.CRON_SECRET ?? null;
}

/** Spendable XLM below which `/api/health` reports each server account as down. */
export function healthMinXlm(): { admin: number; ops: number; ledger: number } {
  const all = env.HEALTH_MIN_XLM;
  return { admin: env.HEALTH_MIN_XLM_ADMIN ?? all, ops: env.HEALTH_MIN_XLM_OPS ?? all, ledger: env.HEALTH_MIN_XLM_LEDGER ?? all };
}

/**
 * Each network's own site. www.proofwork.online only redirects to the apex,
 * so no page is served from it and it is not listed.
 */
export const SITE_ORIGINS = {
  mainnet: ["https://proofwork.online"],
  testnet: ["https://testnet.proofwork.online"],
} as const satisfies Record<"mainnet" | "testnet", readonly string[]>;

/** This machine by name or loopback address, on any port: allowed outside production only. */
const LOCAL_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;

/**
 * The origins this deployment answers sign-ins and writes from: its network's
 * site, APP_HOSTS, and on a Vercel preview the preview's own deployment and
 * branch URLs. Outside production, http://localhost, 127.0.0.1 and [::1] on
 * any port are accepted as well (`isAllowedOrigin`, `isAllowedHost`).
 */
export function allowedOrigins(): readonly string[] {
  const preview = env.VERCEL_ENV === "preview" ? [env.VERCEL_URL, env.VERCEL_BRANCH_URL].flatMap((h) => (h ? [`https://${h}`] : [])) : [];
  return [...SITE_ORIGINS[env.STELLAR_NETWORK], ...(env.APP_HOSTS ?? []), ...preview];
}

/** True when a browser's `Origin` header names one of `allowedOrigins`. */
export function isAllowedOrigin(origin: string): boolean {
  if (env.NODE_ENV !== "production" && LOCAL_ORIGIN.test(origin)) return true;
  return allowedOrigins().includes(origin);
}

/** True when a request's host (name and port, as in the request URL) is the host of one of `allowedOrigins`. */
export function isAllowedHost(host: string): boolean {
  if (env.NODE_ENV !== "production" && LOCAL_HOST.test(host)) return true;
  return allowedOrigins().some((origin) => new URL(origin).host === host);
}
