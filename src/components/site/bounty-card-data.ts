import { STAGE_LABEL, stageOf } from "@/components/contributor-state";
import { amount } from "@/components/site/amount";
import type { BountyCardData } from "@/components/site/bounty-card";
import { prizeSum } from "@/domain/prizes";
import { formatDateShort, formatRelative } from "@/lib/format";
import type { DirectoryRow } from "@/services/public-directory";

/** A listed campaign as its card shows it, the same on the home page and on /explore. */
export function bountyCard(c: DirectoryRow, now: Date): BountyCardData {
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
    status: STAGE_LABEL[stage],
    dateLabel: `${stage === "paused" ? "deadline " : ""}${formatDateShort(c.closedAt ?? c.deadlineAt)}`,
  };
}
