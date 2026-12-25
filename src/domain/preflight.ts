import type { StellarNetwork } from "@/config/network";
import type { EscrowRoles } from "@/escrow/port";
import { describeError } from "@/lib/logger";
import { schemaVersion, type Migration } from "./schema-version";

/**
 * `pnpm preflight`: what must be true before a deployment takes a campaign.
 * Read-only. Each check answers for itself, so one failure never hides the
 * next. No line carries a secret: accounts are named by role and public key.
 */
export interface PreflightInput {
  network: StellarNetwork;
  /** Public keys of the three server accounts. */
  serverAccounts: { admin: string; ops: string; ledger: string };
  /** The resolver offered in the campaign form, if one is configured. */
  resolver: string | undefined;
  xConfigured: boolean;
  rateLimitConfigured: boolean;
  limits: { maxOpenCampaigns: number; maxOpenBudget: string };
  /** Configured PUBLIC_FUNDING_SOURCES (Friendbot not included). */
  publicFundingSources: readonly string[];
  /** Spendable XLM of an account as a decimal string, or null when the account does not exist. */
  spendableXlm: (pubkey: string) => Promise<string | null>;
  /** What the account's own key counts against what a transaction needs; asked only for accounts that exist. */
  ownKeyWeight: (pubkey: string) => Promise<KeyWeight>;
  /** Whether an account holds a trustline to the configured USDC issuer. */
  hasUsdcTrustline: (pubkey: string) => Promise<boolean>;
  /** Resolves when Trustless Work accepts the API key on the configured host. */
  trustlessWork: () => Promise<void>;
  /** The RPC the escrow is read from, which every money step needs. Throws when it is down or behind. */
  sorobanRpc: () => Promise<"ok" | "other-network">;
  /** True while that is the network's public server from `network.ts`, not a provider of our own. */
  sorobanRpcIsPublicDefault: boolean;
  /** The newest migration recorded in the database, or null when it has none, and those in the repository. */
  appliedMigration: () => Promise<number | null>;
  journal: readonly Migration[];
  /** Campaigns already in the database. */
  campaignCount: () => Promise<number>;
  /** Campaigns with an escrow that are not closed yet. */
  openEscrows: () => Promise<ReadonlyArray<{ slug: string; contractId: string }>>;
  /** The roles written into an escrow when it was deployed; they cannot change. */
  escrowRoles: (contractId: string) => Promise<Pick<EscrowRoles, "platformAdmin" | "platformOps" | "approver" | "disputeResolver">>;
}

export interface KeyWeight {
  weight: number;
  needed: number;
}

export interface PreflightLine {
  ok: boolean;
  /** Passes, but the operator should look: printed as WARN and does not fail the run. */
  warn?: boolean;
  text: string;
}

/** A server account pays a network fee for every decision, milestone and approval it signs. */
export const MIN_SERVER_XLM = 2;
/** The admin adds the payouts to the escrow: about 1.5 XLM is bid for ten at once, and the network refuses a bid the account cannot cover. */
export const MIN_ADMIN_XLM = 5;

const reason = describeError;

async function account(label: string, pubkey: string, min: number, input: PreflightInput): Promise<PreflightLine> {
  // The address in full, here and below: it is where the XLM has to go, or the key to look for.
  const who = `${label} ${pubkey}`;
  try {
    const xlm = await input.spendableXlm(pubkey);
    if (xlm === null) return { ok: false, text: `${who} does not exist on the network: send XLM to it` };
    if (Number(xlm) < min) return { ok: false, text: `${who} has ${xlm} XLM free and needs at least ${min}` };
    const key = await input.ownKeyWeight(pubkey);
    if (key.weight < key.needed) {
      return { ok: false, text: `${who} cannot sign alone: its own key counts ${key.weight} and a transaction needs ${key.needed}. Proofwork signs with that one key: lower the account's medium threshold or raise the key's weight` };
    }
    return { ok: true, text: `${who} exists with ${xlm} XLM free` };
  } catch (e) {
    return { ok: false, text: `${who} could not be read: ${reason(e)}` };
  }
}

/** One WARN per unclosed campaign that this deployment's keys cannot serve to its end, or one line that says all are fine. */
async function openCampaigns(input: PreflightInput): Promise<PreflightLine[]> {
  const warn = (text: string): PreflightLine => ({ ok: true, warn: true, text });
  let open: Awaited<ReturnType<PreflightInput["openEscrows"]>>;
  try {
    open = await input.openEscrows();
  } catch (e) {
    return [{ ok: false, text: `unclosed campaigns could not be listed: ${reason(e)}` }];
  }
  const { admin, ops } = input.serverAccounts;
  const lines: PreflightLine[] = [];
  for (const { slug, contractId } of open) {
    try {
      const roles = await input.escrowRoles(contractId);
      const other = [
        ...(roles.platformAdmin === admin ? [] : ["platform admin"]),
        ...(roles.platformOps === ops && roles.approver === ops ? [] : ["platform ops"]),
      ];
      if (other.length > 0) {
        lines.push(warn(`campaign ${slug} is on other ${other.join(" and ")} keys than the configured ones: its budget cannot be paid in and its winners cannot be approved. An escrow's keys never change, so put the old keys back until it is closed`));
      }
      if (input.resolver && roles.disputeResolver !== input.resolver) {
        lines.push(warn(`campaign ${slug} names another dispute resolver (${roles.disputeResolver}): only that key can return its unspent budget, so keep it until the escrow is empty`));
      }
    } catch (e) {
      lines.push(warn(`campaign ${slug}: its escrow could not be read, so its keys were not checked: ${reason(e)}`));
    }
  }
  return lines.length > 0 ? lines : [{ ok: true, text: `${open.length} unclosed campaign(s), all on the configured keys` }];
}

export async function preflight(input: PreflightInput): Promise<PreflightLine[]> {
  const lines: PreflightLine[] = [{ ok: true, text: `network: ${input.network}; the server and the build agree` }];
  const { admin, ops, ledger } = input.serverAccounts;

  lines.push(await account("platform admin", admin, MIN_ADMIN_XLM, input));
  lines.push(await account("platform ops", ops, MIN_SERVER_XLM, input));
  lines.push(await account("decision ledger", ledger, MIN_SERVER_XLM, input));
  // Trustless Work refuses to deploy an escrow whose platformAddress cannot hold the asset.
  try {
    lines.push(
      (await input.hasUsdcTrustline(admin))
        ? { ok: true, text: `platform admin ${admin} holds the USDC trustline` }
        : { ok: false, text: `platform admin ${admin} has no USDC trustline: Trustless Work refuses every escrow deploy until it does` },
    );
  } catch (e) {
    lines.push({ ok: false, text: `platform admin ${admin} trustline could not be read: ${reason(e)}` });
  }

  if (!input.resolver) {
    lines.push({ ok: false, text: "dispute resolver: DEFAULT_DISPUTE_RESOLVER_PUBKEY is not set, so every funder has to type a resolver key" });
  } else if ([admin, ops, ledger].includes(input.resolver)) {
    lines.push({ ok: false, text: "dispute resolver is one of the server keys: it must be a key that never reaches the server" });
  } else {
    // The resolver only pays the fee of a remainder return, so one transaction's worth is enough.
    lines.push(await account("dispute resolver", input.resolver, 0.5, input));
  }

  try {
    await input.trustlessWork();
    lines.push({ ok: true, text: "Trustless Work accepts the API key on the configured host" });
  } catch (e) {
    lines.push({ ok: false, text: `Trustless Work check failed: ${reason(e)}` });
  }

  try {
    lines.push(
      (await input.sorobanRpc()) === "ok"
        ? { ok: true, text: `Soroban RPC is healthy and serves ${input.network}` }
        : { ok: false, text: `SOROBAN_RPC_URL serves another network than ${input.network}` },
    );
  } catch (e) {
    lines.push({ ok: false, text: `Soroban RPC: ${reason(e)}. No campaign can fund, approve, release or close without it` });
  }
  if (input.sorobanRpcIsPublicDefault && input.network === "mainnet") {
    lines.push({ ok: true, warn: true, text: "SOROBAN_RPC_URL is the public default, which anyone may use up: set it to a provider account of your own" });
  }

  lines.push(
    input.xConfigured
      ? { ok: true, text: "X credentials are set" }
      : { ok: false, text: "X credentials are not set: no campaign can take a submission" },
  );
  lines.push(
    input.rateLimitConfigured
      ? { ok: true, text: "rate limiting has its Redis credentials" }
      : { ok: false, text: "rate limiting has no Redis credentials (UPSTASH_REDIS_REST_URL and _TOKEN)" },
  );

  try {
    const { state, detail } = schemaVersion(await input.appliedMigration(), input.journal);
    lines.push(state === "behind" ? { ok: false, text: `${detail}: run pnpm db:migrate` } : { ok: true, text: `database migrations: ${detail}` });
  } catch (e) {
    lines.push({ ok: false, text: `database could not be read: ${reason(e)}` });
  }

  try {
    const n = await input.campaignCount();
    lines.push(
      n > 0 && input.network === "mainnet"
        ? { ok: true, warn: true, text: `database already holds ${n} campaign(s): a mainnet deployment starts on a new, empty database, not a reused testnet one` }
        : { ok: true, text: `database holds ${n} campaign(s)` },
    );
  } catch (e) {
    lines.push({ ok: false, text: `campaigns could not be counted: ${reason(e)}` });
  }

  lines.push(...(await openCampaigns(input)));

  const sources = input.publicFundingSources.length;
  lines.push(
    sources === 0 && input.network === "mainnet"
      ? {
          ok: true,
          warn: true,
          text: "PUBLIC_FUNDING_SOURCES is empty: contributors who withdrew from the same exchange will be flagged to reviewers as linked",
        }
      : { ok: true, text: `public funding sources: ${sources} configured${input.network === "testnet" ? " besides Friendbot" : ""}` },
  );

  lines.push({
    ok: true,
    text: `funder caps: ${input.limits.maxOpenCampaigns} open campaigns and ${input.limits.maxOpenBudget} USDC of open budget per funder${
      input.network === "mainnet" ? " (real USDC: confirm these are the values you mean)" : ""
    }`,
  });
  return lines;
}
