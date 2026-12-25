import type { Stage } from "@/components/contributor-state";
import { publicEnv } from "@/config/public-env";
import { unrecordedLine } from "@/domain/campaign-status";
import { prizeSum } from "@/domain/prizes";
import { ESCROW_DUST_STROOPS, toStroops } from "@/escrow/amount";
import { formatUsdc } from "@/lib/format";
import type { PublicCampaign } from "@/services/submission";
import { amount } from "./amount";

/** What the ticket says about the money once posts are shut: how far the prizes are, and where the rest of the budget is. */
export interface Tally {
  title: string;
  /** The big figure and what it is out of. */
  count: number;
  of: number;
  unit: string;
  restLabel: string;
  rest: string;
}

export interface TallyInput {
  /** Prizes by place, not a reward per approved post. */
  winners: boolean;
  funderBlocked: boolean;
  /** The funder's close is on its way: no new prize is given meanwhile. */
  closing: boolean;
  submissions: number;
  /** Posts still waiting for a review or a re-review: no new place can be given before they are decided. */
  inReview: number;
  /** Passes without a payout that can still be given one: now, or once a block of the funder's wallet ends. */
  toPick: number;
  /** Places, or posts the budget pays for. */
  total: number;
  given: number;
  paid: number;
  /** Of `given`: settled in a dispute without paying the contributor. */
  lost: number;
  /** USDC the escrow should still hold, a decimal string. */
  left: string;
  /** USDC a settled dispute sent to somebody else than the contributor. */
  elsewhere: string;
  /** The remainder is back with the funder, by its confirmed transaction. */
  returned: boolean;
}

/** Whether what is left can go back to the funder: under one cent stays in the escrow for good (`nothingLeft`), no return is made for it. */
export const somethingLeft = (left: string): boolean => toStroops(left) >= ESCROW_DUST_STROOPS;

/** What a settled dispute sent to somebody else than the contributor, or null. */
export const settledElsewhere = (elsewhere: string): string | null => (somethingLeft(elsewhere) ? `${amount(elsewhere)} USDC settled in a dispute` : null);

/** Payouts that are over on the escrow without a transaction recorded here: a campaign is closed only once each one is over. */
const unrecorded = (stage: Stage, m: Pick<TallyInput, "closing" | "given" | "paid" | "lost">): number => (stage === "closed" || m.closing ? m.given - m.paid - m.lost : 0);

/** The same in words, or null. While a close is on its way it stands in place of what is left in the escrow: by the records these are still in it. */
export function notRecorded(stage: Stage, m: Pick<TallyInput, "winners" | "closing" | "given" | "paid" | "lost">): string | null {
  const over = unrecorded(stage, m);
  return over > 0 ? `${over} ${m.winners ? "prize" : "payout"}${over === 1 ? "" : "s"} not recorded` : null;
}

/** How far the prizes of an ended campaign are. A review can only hold up places that are still free. */
function prizeTitle(m: TallyInput): string {
  if (m.given >= m.total) return m.paid >= m.total ? "Every prize paid" : "Every prize given";
  if (m.submissions === 0) return "No posts came in";
  // Before the rest: from now on no pass is given a place, so the figures alone would say that none had passed.
  if (m.closing) return "Being closed";
  if (m.inReview === 0 && m.toPick === 0) return m.given > 0 ? "Winners picked" : "No winner to pick";
  if (m.funderBlocked) return "Prizes on hold";
  return m.inReview > 0 ? "Finishing the reviews" : "Picking winners";
}

/**
 * Null while the campaign takes posts or was never funded. "Final" is said of
 * a closed campaign only: winners are picked after the deadline, so every
 * winner campaign passes through a time with nothing paid and all still to come.
 */
export function tally(stage: Stage, m: TallyInput): Tally | null {
  const left = somethingLeft(m.left) ? `${amount(m.left)} USDC` : null;
  const missing = notRecorded(stage, m);
  if (stage === "closed") {
    // The amount that left the escrow, before the 0.3% protocol fee.
    const back = left === null ? null : m.returned ? `${left} returned to the funder` : `${left} · remainder return pending`;
    return {
      title: "Final tally",
      count: m.paid,
      of: m.total,
      unit: `${m.winners ? "prizes" : "posts"} paid from this escrow`,
      restLabel: "The rest",
      rest: [settledElsewhere(m.elsewhere), missing, back].filter((p) => p !== null).join(", ") || "Nothing left over",
    };
  }
  if (stage !== "ended") return null;
  const closing = missing && `${missing}. What is left goes back to the funder when they close.`;
  if (!m.winners) {
    return {
      title: "Paid so far",
      count: m.paid,
      of: m.total,
      unit: "posts paid from this escrow",
      restLabel: "In escrow",
      rest: closing ?? (left === null ? "Nothing left" : `${left}. What is not paid out goes back to the funder when they close.`),
    };
  }
  const allGiven = m.given >= m.total;
  const unpaid = m.given - m.paid - m.lost;
  return {
    title: prizeTitle(m),
    count: m.given,
    of: m.total,
    unit: `prizes given so far, ${m.paid} paid`,
    restLabel: "In escrow",
    rest:
      closing ??
      (left === null
        ? "Nothing left"
        : !allGiven
          ? `${left}. Prizes not given go back to the funder when they close.`
          : unpaid > 0
            ? `${left}, for the prizes still to be paid.`
            : `${left}. It goes back to the funder when they close.`),
  };
}

/** What stands in place of the payouts while there is none: "yet" only as long as one can still come. */
export function noPayouts(
  stage: Stage,
  c: Pick<TallyInput, "winners" | "funderBlocked" | "closing" | "submissions" | "inReview" | "toPick" | "total" | "given" | "lost"> & { funded: boolean; fundSent: boolean; passed: number },
): { heading: string; line: string } {
  if (!c.funded && (stage === "ended" || stage === "closed" || stage === "barred")) return { heading: "Nobody.", line: c.fundSent ? "This bounty took no posts." : "This bounty was never funded." };
  const over = unrecorded(stage, { ...c, paid: 0 });
  if (over > 0) return { heading: "None recorded.", line: unrecordedLine(over, c.winners) };
  if (stage === "closed") return { heading: "Nobody.", line: `This bounty closed without a payout.${c.passed > 0 ? ` ${c.passed} ${c.passed === 1 ? "post" : "posts"} had passed.` : ""}` };
  const yet = (line: string) => ({ heading: "Nobody yet.", line: `${line} Every payout shows up with its transaction.` });
  if (c.given > c.lost) return yet(c.winners ? "Each prize given goes out once the funder signs it." : "Each approved post is paid once the funder signs it.");
  if (stage === "ended" && ((c.winners && c.given >= c.total) || (c.inReview === 0 && c.toPick === 0))) {
    if (c.submissions === 0) return { heading: "Nobody.", line: "No post came in before the deadline." };
    if (c.lost > 0) return { heading: "Nobody.", line: `Every ${c.winners ? "prize given" : "approved payout"} was settled in a dispute without paying its ${c.winners ? "winner" : "contributor"}.` };
    if (!c.closing) return { heading: "Nobody.", line: `No passed post is left to ${c.winners ? "pick a winner from" : "pay"}.` };
  }
  if (c.funded && c.closing) return { heading: "Nobody.", line: "The funder is closing this bounty." };
  if (c.funded && c.funderBlocked) return yet(c.winners ? "Prizes are on hold: the funder can give none right now." : "Payouts are on hold: the funder can approve none right now.");
  return yet(c.winners ? "Prizes go out once the funder picks the winners." : "The first approved post here gets paid first.");
}

/** The end of a share text by stage. An unfunded campaign promises nothing, and does not say so: X keeps a card for days, past the deposit. */
const SHARE_END: Record<Stage, { sentence: string; footer: string | null }> = {
  open: { sentence: ", paid from escrow on Stellar.", footer: "paid from escrow" },
  unfunded: { sentence: ".", footer: null },
  barred: { sentence: ". Not taking posts.", footer: "not taking posts" },
  paused: { sentence: ". Not taking posts right now.", footer: "not taking posts" },
  ended: { sentence: ". The deadline has passed.", footer: "deadline passed" },
  closed: { sentence: ". This campaign is closed.", footer: "closed" },
};

type Offer = Pick<PublicCampaign, "prizes" | "rewardAmount">;
const winnersOf = (prizes: readonly string[]) => `${prizes.length} ${prizes.length === 1 ? "winner" : "winners"}`;

/** The description a shared link carries. */
export function shareDescription(c: Offer, stage: Stage): string {
  const net = publicEnv.isMainnet ? "" : " (testnet)";
  const offer = c.prizes ? `${formatUsdc(prizeSum(c.prizes))}${net} prize pool for ${winnersOf(c.prizes)}` : `${formatUsdc(c.rewardAmount)}${net} per approved post`;
  return `${offer}, reviewed by a person${SHARE_END[stage].sentence}`;
}

/** The last line of the share image. */
export function shareFooter(c: Offer, stage: Stage): string {
  const offer = c.prizes ? `${formatUsdc(prizeSum(c.prizes))} prize pool · ${winnersOf(c.prizes)}` : `${formatUsdc(c.rewardAmount)} per approved post`;
  return [offer, "reviewed by a person", SHARE_END[stage].footer].filter((p) => p !== null).join(" · ");
}
