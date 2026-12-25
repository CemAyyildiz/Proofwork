import { and, count, isNotNull, isNull } from "drizzle-orm";
import { env, funderLimits, xConfig } from "../src/config/env";
import { NETWORKS } from "../src/config/network";
import { db } from "../src/db/client";
import journal from "../src/db/migrations/meta/_journal.json";
import { campaigns } from "../src/db/schema";
import { preflight } from "../src/domain/preflight";
import { getEscrow, getPlatformKeys } from "../src/escrow";
import { TrustlessWorkClient } from "../src/escrow/trustless-work/client";
import { appliedMigration } from "../src/services/health";
import { probeSorobanRpc } from "../src/services/soroban-rpc";
import { readFunderAccount } from "../src/wallet/onboarding";

/**
 * Operator tool: check a deployment's environment before it takes a campaign.
 *
 *   pnpm preflight
 *
 * Reads the same environment the app reads (`.env` here; on a host, run it
 * with that host's values). It signs nothing and writes nothing: it reads the
 * server accounts on Horizon, asks Trustless Work whether the API key is
 * accepted, asks the Soroban RPC which network it serves, compares the database's
 * migrations with this checkout, and reads the keys written into the escrow of every
 * unclosed campaign. The checks are `preflight` in src/domain/preflight.ts.
 *
 * Exit codes: 0 every check passed (WARN lines included) · 1 at least one
 * failed · 2 the environment itself was refused.
 */
async function main(): Promise<number> {
  let keys;
  try {
    keys = getPlatformKeys();
  } catch (e) {
    process.stderr.write(`preflight: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const network = NETWORKS[env.STELLAR_NETWORK];
  const lines = await preflight({
    network: env.STELLAR_NETWORK,
    serverAccounts: keys,
    resolver: env.DEFAULT_DISPUTE_RESOLVER_PUBKEY,
    xConfigured: xConfig() !== null,
    rateLimitConfigured: env.UPSTASH_REDIS_REST_URL !== undefined && env.UPSTASH_REDIS_REST_TOKEN !== undefined,
    limits: funderLimits(),
    publicFundingSources: env.PUBLIC_FUNDING_SOURCES ?? [],
    spendableXlm: async (pubkey) => {
      const a = await readFunderAccount(pubkey, { horizonUrl: env.HORIZON_URL, usdcIssuer: env.USDC_ISSUER });
      return a.kind === "account" ? a.xlm.spendable : null;
    },
    ownKeyWeight: async (pubkey) => {
      const a = await readFunderAccount(pubkey, { horizonUrl: env.HORIZON_URL, usdcIssuer: env.USDC_ISSUER });
      if (a.kind !== "account" || !a.signing) throw new Error("Horizon named no signers");
      return a.signing;
    },
    hasUsdcTrustline: async (pubkey) => {
      const a = await readFunderAccount(pubkey, { horizonUrl: env.HORIZON_URL, usdcIssuer: env.USDC_ISSUER });
      return a.kind === "account" && a.usdc !== null;
    },
    trustlessWork: () => new TrustlessWorkClient(env.TW_BASE_URL, env.TW_API_KEY).checkKey(keys.admin),
    sorobanRpc: () => probeSorobanRpc(env.SOROBAN_RPC_URL, network.passphrase, { signal: AbortSignal.timeout(10_000) }),
    sorobanRpcIsPublicDefault: new URL(env.SOROBAN_RPC_URL).host === new URL(network.sorobanRpcUrl).host,
    appliedMigration: () => appliedMigration(db),
    journal: journal.entries,
    campaignCount: async () => (await db.select({ n: count() }).from(campaigns))[0]?.n ?? 0,
    openEscrows: async () => {
      const rows = await db
        .select({ slug: campaigns.slug, contractId: campaigns.escrowContractId })
        .from(campaigns)
        .where(and(isNotNull(campaigns.escrowContractId), isNull(campaigns.closedAt)));
      return rows.flatMap(({ slug, contractId }) => (contractId === null ? [] : [{ slug, contractId }]));
    },
    escrowRoles: async (contractId) => (await getEscrow().readOnChain(contractId)).roles,
  });
  for (const line of lines) process.stdout.write(`${!line.ok ? "FAIL" : line.warn ? "WARN" : "ok  "}  ${line.text}\n`);
  return lines.every((l) => l.ok) ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((e: unknown) => {
    process.stderr.write(`preflight: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(2);
  });
