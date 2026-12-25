import { cx } from "@/components/ui/cx";
import type { Campaign, Decision, Submission } from "@/db/schema";
import { deadlinePassed, placesFree, tooLateToFund, type CampaignStage, type CloseBlocker, type NextStep, type StepOwner, type SubmissionCounts } from "@/domain/campaign-status";
import { capital, formatDateShort, formatRelative, formatUsdc } from "@/lib/format";

type StageTone = "live" | "money" | "done" | "idle";

const STAGE: Record<CampaignStage, { tone: StageTone; label: string }> = {
  draft: { tone: "idle", label: "Draft" },
  awaiting_funding: { tone: "idle", label: "Awaiting funding" },
  open: { tone: "live", label: "Open" },
  reviewing_and_paying: { tone: "money", label: "Reviewing and paying" },
  ready_to_close: { tone: "money", label: "Ready to close" },
  closed_awaiting_return: { tone: "idle", label: "Closed, awaiting return" },
  settled: { tone: "done", label: "Settled" },
  abandoned: { tone: "idle", label: "Abandoned" },
};

// Yellow is kept for money that moved and the page's one action, so a stage is never yellow.
const TONE: Record<StageTone, string> = {
  live: "border border-white/30 text-text",
  money: "bg-white/[0.12] text-text",
  done: "border border-pass-line text-pass",
  idle: "bg-white/[0.08] text-white/70",
};

export function stageLabel(stage: CampaignStage): string {
  return STAGE[stage].label;
}

/** The stage as a word in a pill, dot first: status is never carried by colour alone. */
export function StagePill({ stage, className }: { stage: CampaignStage; className?: string }) {
  const s = STAGE[stage];
  return (
    <span
      className={cx(
        "inline-flex h-[26px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 font-mono text-[11px] font-semibold uppercase tracking-[0.12em]",
        TONE[s.tone],
        className,
      )}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {s.label}
    </span>
  );
}

export const OWNER_LABEL: Record<StepOwner, string> = {
  funder: "Funder",
  reviewer: "Reviewer",
  contributors: "Contributors",
  resolver: "Resolver",
};

/**
 * True when the step is a reward approval or release on a founder-sealed
 * campaign: the payouts route accepts those only from the campaign's release
 * signer (the founder wallet), never from the funder who created it.
 */
export function foundersStep(step: NextStep, c: Pick<Campaign, "founderSealedReview">): boolean {
  return c.founderSealedReview && (step.kind === "approve" || step.kind === "release");
}

/**
 * Who a step waits on, as a name and a wallet: the funder's or the resolver's
 * wallet, and on a founder-sealed campaign's payout steps the founder wallet.
 * Null when the step waits on nobody.
 */
export function stepOwner(
  step: NextStep,
  c: Pick<Campaign, "funderPubkey" | "disputeResolverPubkey" | "founderSealedReview" | "releaseSignerPubkey">,
): { label: string; wallet: string | null } | null {
  if (!step.owner) return null;
  if (foundersStep(step, c)) return { label: "Founder", wallet: c.releaseSignerPubkey };
  const wallet = step.owner === "funder" ? c.funderPubkey : step.owner === "resolver" ? c.disputeResolverPubkey : null;
  return { label: OWNER_LABEL[step.owner], wallet };
}

/** "1 payout", "3 payouts". */
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** For a deploy or fund that went out with nothing recorded of it (`EscrowFacts.sent`). `button`: what the campaign page calls it. */
const pressAgain = (step: string, button: string) => `The ${step} transaction was sent and is not recorded yet. Press ${button} again: it is looked up first and not sent twice.`;

/** For a close that went out and is not recorded: the next step and the close panel say the same. */
export const CLOSE_SENT =
  "A close was sent to Stellar and is not recorded here yet. Until it is, this campaign takes no posts and gives no new prize. Press Finish the close: it looks that close up first, and asks your wallet to sign again only if it did not go through.";

/** Where the budget of a campaign that is not marked funded is, in the words behind its figure on the funder's pages. */
export function budgetLine(c: Parameters<typeof tooLateToFund>[0], counts: Pick<SubmissionCounts, "escrow" | "resolver" | "filled">, now: Date): string {
  if (counts.escrow.sent === "fund") return "sent and not recorded yet";
  return tooLateToFund(c, counts, now) ? "never funded" : "not in escrow yet";
}

/** Short label and one explanatory line for a next step, shared by the list row and the campaign page. */
export function describeStep(step: NextStep, c: Pick<Campaign, "budget" | "rewardAmount"> & Partial<Pick<Campaign, "prizes" | "founderSealedReview">>): { title: string; body: string } {
  const n = step.count ?? 0;
  switch (step.kind) {
    case "deploy":
      return { title: "Deploy escrow", body: step.sent ? pressAgain("deploy", "Deploy escrow") : "Sign one transaction to create this campaign's escrow on Stellar. No money moves yet." };
    case "fund":
      return { title: `Fund ${formatUsdc(c.budget)}`, body: step.sent ? pressAgain("fund", "Fund budget") : "Sign the transfer of the budget into escrow. Submissions open the moment it lands." };
    case "expired":
      return { title: "Deadline passed", body: "The deadline passed before this campaign was funded, so it can take no submissions." };
    case "barred":
      return { title: "Cannot go live", body: `${capital(step.why ?? "")}.` };
    case "paused":
      return { title: "On hold", body: "Proofwork blocked the funder's wallet. While that lasts, nothing new starts on this campaign: no funding, no posts and no new prize." };
    case "revoked":
      return { title: "No funder access", body: "The funder's wallet no longer has funder access. Without it this campaign can't be deployed or funded." };
    case "release":
      return { title: `Release ${n}`, body: `${plural(n, "payout is", "payouts are")} approved on chain and waiting for your signature. The reward moves when you sign.` };
    case "approve":
      if (c.prizes && step.finish) {
        return {
          title: "Finish approving",
          body: `${plural(n, "prize was", "prizes were")} started on chain and stopped before ${n === 1 ? "its" : "their"} approval. Approve ${n === 1 ? "it" : "them"} again on the board; ${n === 1 ? "its place stays" : "their places stay"} the same.`,
        };
      }
      if (c.prizes) {
        return { title: "Pick winners", body: `${plural(n, "pass is", "passes are")} eligible. Give each winner a place on the board; the place sets the prize.` };
      }
      return { title: `Approve ${n}`, body: `${plural(n, "submission", "submissions")} passed review. Approve the ones you want to pay: ${formatUsdc(c.rewardAmount)} each.` };
    case "review":
      return {
        title: `Review ${n}`,
        body: c.founderSealedReview
          ? "This campaign uses founder-sealed review: you and the founder wallet each review every post, sealed until both are in. Only you can open the sealed round of a post."
          : `A reviewer scores each ${c.prizes ? "post" : "submission"} against the rubric.${step.noPrize ? "" : c.prizes ? " You give the places after the deadline, once every post is decided." : " Passes come back here to pay."}`,
      };
    case "share":
      return { title: "Share the link", body: "The escrow holds the budget. Post the contributor link where contributors will see it." };
    case "collect":
      return { title: "Collect submissions", body: "Nothing waits on review or payment. New submissions go to review first." };
    case "close":
      if (step.sent) return { title: "Finish the close", body: CLOSE_SENT };
      return { title: "Close campaign", body: "Review and payouts are finished. Closing records the end on Stellar; anything left in the escrow can then go back to your wallet." };
    case "remainder":
      return { title: "Return remainder", body: "The dispute resolver sends what is left in escrow back to the funder's wallet. Its transaction appears here." };
    case "done":
      return { title: "Nothing left to do", body: "Every transaction for this campaign is recorded on Stellar." };
  }
}

/** What the campaign's public page is good for now, under its link: to be shared only while a post can still come in. `barred`: it is not funded, and cannot be for another reason than its deadline or a block. */
export function linkHint(stage: CampaignStage, { expired, paused, barred = false, closing = false }: { expired: boolean; paused: boolean; barred?: boolean; closing?: boolean }): string {
  if (closing) return "The page takes no posts while a close is not recorded.";
  switch (stage) {
    case "draft":
    case "awaiting_funding":
    case "open":
      if (expired) return "The page takes no posts: the deadline has passed.";
      if (barred) return "The page takes no posts: this campaign can't be funded.";
      if (paused) return "The page takes no posts while the funder's wallet is blocked.";
      return stage === "open"
        ? "Share it where contributors will see it. The page takes posts until the deadline."
        : "Share it once the budget is in escrow: the page takes posts from then on.";
    case "reviewing_and_paying":
    case "ready_to_close":
      return "The page takes no new posts since the deadline. Contributors read their result there.";
    case "closed_awaiting_return":
    case "settled":
      return "The page stays public, with every payout and its transaction.";
    case "abandoned":
      return "The page takes no posts: the campaign was given up before it was funded.";
  }
}

/** Why Close is off, one line per blocker. */
export function describeBlocker(b: CloseBlocker): string {
  switch (b.kind) {
    case "deadline":
      return "a winner campaign with submissions closes after its deadline, once you can give its places";
    case "lease":
      return "payout run in progress";
    case "review":
      return `${plural(b.count, "submission", "submissions")} still in review`;
    case "unfinished":
      return `${plural(b.count, "payout was", "payouts were")} started and not approved; approve again to finish`;
    case "release":
      return `${plural(b.count, "approved payout", "approved payouts")} not yet released`;
  }
}

/** A winner's wallet can lose its USDC line or fill it up after the approval, and the winner can dispute the prize: until that is settled, neither the release nor the close goes through. */
export const STUCK_RELEASE =
  "If a release is refused because the winner's wallet cannot take the USDC, ask the winner to add USDC to that wallet again, or to raise its USDC limit, then release. If that does not help, or the prize is in dispute, write to @proofworkapp on X.";

/**
 * What closing now would leave unpaid, or null. On a winner campaign only the
 * free places could still be paid, not every pass. `noRoom`: the escrow has
 * no room for another reward, so none of these passes could be approved.
 */
export function unpaidLine(counts: SubmissionCounts, prizes: readonly string[] | null, noRoom = false): string | null {
  const n = counts.readyToPay - counts.unfinished;
  const lines: string[] = [];
  if (n > 0 && prizes === null) {
    lines.push(`${plural(n, "passed submission stays", "passed submissions stay")} unpaid${noRoom ? ": the escrow has no room for another reward." : `; approve and release ${n === 1 ? "it" : "them"} first if you mean to pay.`}`);
  } else if (n > 0 && prizes !== null) {
    const free = placesFree(prizes, counts);
    lines.push(`${plural(n, "post is", "posts are")} eligible for ${plural(free, "free place", "free places")}. Give the places and release the prizes first if you mean to pay them.`);
  }
  if (counts.blocked > 0) lines.push(`${plural(counts.blocked, "passed submission stays", "passed submissions stay")} unpaid: a blocked wallet can neither give nor get a new prize.`);
  return lines.length > 0 ? lines.join(" ") : null;
}

/**
 * Who could still ask for the one re-review, or null when nobody can. A close
 * ends that right, and the last rejections are often minutes old by then.
 */
export function reReviewLine(rows: readonly { submission: Pick<Submission, "status" | "postRemovedAt">; latest: Pick<Decision, "outcome" | "appealOf" | "decidedAt"> | null }[], now: Date): string | null {
  const decided = rows.flatMap(({ submission: s, latest }) => (s.status === "rejected" && s.postRemovedAt === null && latest?.outcome === "FAIL" && latest.appealOf === null ? [latest.decidedAt.getTime()] : []));
  if (decided.length === 0) return null;
  const last = formatRelative(new Date(Math.max(...decided)), now);
  return decided.length === 1
    ? `1 contributor whose post failed can still ask for the one re-review; it was decided ${last}. Closing ends that.`
    : `${decided.length} contributors whose post failed can still ask for their one re-review; the last of them was decided ${last}. Closing ends that.`;
}

/** The dates for a campaign in its stage: the deadline always, the close date once closed. */
export function dateLine(c: Pick<Campaign, "deadlineAt" | "closedAt">, stage: CampaignStage, now: Date): string {
  const deadline = `${formatDateShort(c.deadlineAt)} · ${formatRelative(c.deadlineAt, now)}`;
  switch (stage) {
    case "draft":
    case "awaiting_funding":
      return deadlinePassed(c, now) ? `Deadline passed ${deadline}` : `Deadline ${deadline}`;
    case "open":
      return `Submissions close ${deadline}`;
    case "reviewing_and_paying":
    case "ready_to_close":
      return `Submissions closed ${deadline}`;
    case "closed_awaiting_return":
    case "settled":
      return `Deadline ${formatDateShort(c.deadlineAt)} · Closed ${c.closedAt ? formatDateShort(c.closedAt) : "—"}`;
    case "abandoned":
      return `Deadline ${formatDateShort(c.deadlineAt)} · Abandoned ${c.closedAt ? formatDateShort(c.closedAt) : "—"}`;
  }
}
