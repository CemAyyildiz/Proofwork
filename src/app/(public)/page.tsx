import { landingEvidence, type LandingEvidence } from "@/components/landing/evidence";
import { amount } from "@/components/site/amount";
import { bountyCard } from "@/components/site/bounty-card-data";
import { Home, type HomeData } from "@/components/site/home";
import { publicEnv } from "@/config/public-env";
import { fundedByLine } from "@/domain/funded-by";
import { viewer } from "@/lib/current-user";
import { formatRelative, truncateMiddle } from "@/lib/format";
import { log } from "@/lib/logger";
import { within } from "@/lib/within";
import { ledgerAccounts } from "@/services/ledger-account";
import { latestDecisionEvidence, latestDecisionId, publicDirectory, publicTotals, recentPayouts } from "@/services/public-directory";

export const dynamic = "force-dynamic";

/**
 * The longest one read here may hold the page back. Without it a stalled database
 * connection would outlast the page's own time limit, and the visitor would get the
 * host's error page instead of the landing.
 */
const READ_TIMEOUT_MS = 4_000;

/** `read`, or null when it fails or runs late: the page then leaves that part out, or says it could not be read. */
async function readOrNull<T>(what: string, read: Promise<T>): Promise<T | null> {
  try {
    return await within(read, READ_TIMEOUT_MS);
  } catch (e) {
    log.warn("landing part not read", { what, err: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/**
 * The newest decision on this network and what the landing lets anyone check.
 * Testnet keeps its recorded run; mainnet shows its own latest decision, so a
 * mainnet page never shows testnet evidence.
 */
async function latest(): Promise<{ decision: string | null; evidence: LandingEvidence | null }> {
  if (!publicEnv.isMainnet) return { decision: await latestDecisionId(), evidence: landingEvidence(publicEnv.network, null) };
  const chain = await latestDecisionEvidence();
  return { decision: chain?.id ?? null, evidence: landingEvidence(publicEnv.network, chain, ledgerAccounts()) };
}

/** Reads the live figures side by side; the landing page must still render when the database cannot be reached or does not answer. */
async function load(now: Date) {
  const [list, ledger, proof] = await Promise.all([
    readOrNull("bounties", publicDirectory(undefined, now)),
    // One read: totals without their payouts would show a ledger that says nothing was paid yet.
    readOrNull("payouts", Promise.all([publicTotals(), recentPayouts(8)])),
    readOrNull("evidence", latest()),
  ]);
  const { decision, evidence } = proof ?? { decision: null, evidence: landingEvidence(publicEnv.network, null) };
  return { list, totals: ledger?.[0] ?? null, paid: ledger?.[1] ?? [], decision, evidence };
}

export default async function HomePage() {
  const now = new Date();
  const [user, { list, totals, paid, decision, evidence }] = await Promise.all([viewer(), load(now)]);
  const cta = user?.roles.has("funder")
    ? { href: "/campaigns", label: "Open your campaigns" }
    : user?.roles.has("reviewer")
      ? { href: "/review", label: "Open the review queue" }
      : { href: "/explore", label: "Find a bounty" };

  const data: HomeData = {
    network: publicEnv.networkName,
    latestDecision: decision ? `/verify/${encodeURIComponent(decision)}` : null,
    evidence,
    totals: totals
      ? {
          paid: amount(totals.paidAmount),
          payouts: totals.payouts,
          decisions: totals.decisions,
          campaigns: totals.campaigns,
          registered: totals.registered,
          xVerified: totals.xVerified,
          paidContributors: totals.paidContributors,
          fundedBy: fundedByLine(totals.ownCampaigns, totals.campaigns),
        }
      : null,
    payouts: paid.map((p) => ({
      amount: amount(p.amount),
      campaign: p.campaignTitle,
      slug: p.campaignSlug,
      hash: truncateMiddle(p.releaseTxHash, 6, 6),
      href: publicEnv.explorerTxUrl(p.releaseTxHash),
      ago: formatRelative(p.releasedAt, now),
    })),
    bounties: list?.map((c) => bountyCard(c, now)) ?? null,
    cta,
  };
  return <Home data={data} />;
}
