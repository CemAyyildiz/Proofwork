import { stageOf, type Stage } from "@/components/contributor-state";
import { landingEvidence, type LandingEvidence } from "@/components/landing/evidence";
import { amount } from "@/components/site/amount";
import { Home, type HomeData } from "@/components/site/home";
import { publicEnv } from "@/config/public-env";
import { prizeSum } from "@/domain/prizes";
import { currentUser } from "@/lib/current-user";
import { formatDateShort, formatRelative, truncateMiddle } from "@/lib/format";
import { log } from "@/lib/logger";
import { latestDecisionEvidence, latestDecisionId, publicDirectory, publicTotals, recentPayouts } from "@/services/public-directory";

export const dynamic = "force-dynamic";

const STATUS: Record<Stage, string> = { open: "Open", closed: "Closed", ended: "Deadline passed", unfunded: "Not funded yet" };

/**
 * The newest decision on this network and what the landing lets anyone check.
 * Testnet keeps its recorded run; mainnet shows its own latest decision, so a
 * mainnet page never shows testnet evidence. A failed read leaves out only
 * this part, never the rest of the landing.
 */
async function latest(): Promise<{ decision: string | null; evidence: LandingEvidence | null }> {
  try {
    if (!publicEnv.isMainnet) return { decision: await latestDecisionId(), evidence: landingEvidence(publicEnv.network, null) };
    const chain = await latestDecisionEvidence();
    return { decision: chain?.id ?? null, evidence: landingEvidence(publicEnv.network, chain) };
  } catch (e) {
    log.warn("landing evidence not read", { err: e instanceof Error ? e.message : String(e) });
    return { decision: null, evidence: landingEvidence(publicEnv.network, null) };
  }
}

/** Reads the live figures; the landing page must still render when the database cannot be reached. */
async function load(now: Date) {
  try {
    const [list, totals, paid, { decision, evidence }] = await Promise.all([publicDirectory(undefined, now), publicTotals(), recentPayouts(8), latest()]);
    return { list, totals, paid, decision, evidence };
  } catch (e) {
    log.warn("landing data not read", { err: e instanceof Error ? e.message : String(e) });
    return { list: [], totals: null, paid: [], decision: null, evidence: landingEvidence(publicEnv.network, null) };
  }
}

export default async function HomePage() {
  const now = new Date();
  const [user, { list, totals, paid, decision, evidence }] = await Promise.all([currentUser(), load(now)]);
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
    bounties: list.map((c) => {
      const stage = stageOf(c, now.getTime());
      return {
        slug: c.slug,
        title: c.title,
        team: c.team,
        reward: amount(c.rewardAmount),
        prizes: c.prizes ? { pool: amount(prizeSum(c.prizes)), places: c.prizes.length } : null,
        budget: amount(c.budget),
        paid: c.paid,
        submissions: c.submissions,
        open: c.open,
        deadline: c.deadlineAt.toISOString(),
        distance: formatRelative(c.deadlineAt, now),
        status: STATUS[stage],
        dateLabel: formatDateShort(c.closedAt ?? c.deadlineAt),
      };
    }),
    cta,
  };
  return <Home data={data} />;
}
