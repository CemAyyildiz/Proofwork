import type { Campaign } from "@/db/schema";
import { toStroops } from "@/escrow/amount";
import { MAX_PRIZES, shortfall } from "./prizes";

/** The reveal waits on a network the pages may not reach (the CSP), so no round can be finished on the site: a submission would never get its decision. */
export const NO_NEW_SEALED = "founder-sealed review takes no new campaigns";

const AGAIN = "so it can no longer be deployed or funded. Create it again as a new campaign";

/** Why a campaign gets no fund whose escrow holds its budget already, from somewhere else: the escrow would hold twice what the campaign can pay. */
export const filledRefusal = (held: string) =>
  `the escrow already holds ${held} USDC from a transaction this app did not record. Close the campaign to get it back, or write to the operator`;

/**
 * Why a saved campaign can no longer be deployed or funded, or null. The rules
 * for a new campaign are looked at when it is created, and it can lie saved
 * for weeks before its budget goes in. One from before a rule would lock that
 * budget in an escrow that cannot do what the campaign promises: its posts get
 * no decision, its last winners cannot be paid, or a key that was lost or
 * leaked is the only one that can return what is left.
 *
 * `pinnedResolver` is the site's own resolver key (`pinnedDisputeResolver()`),
 * null where the site sets none.
 */
export function goLiveRefusal(
  c: Pick<Campaign, "founderSealedReview" | "prizes" | "budget" | "rewardAmount" | "disputeResolverPubkey">,
  pinnedResolver: string | null,
): string | null {
  if (c.founderSealedReview) return `${NO_NEW_SEALED}, so this one can no longer be deployed or funded`;
  // One without a prize list pays every post that passes, as many as its budget holds.
  const places = c.prizes?.length ?? Number(toStroops(c.budget) / toStroops(c.rewardAmount));
  if (places > MAX_PRIZES) {
    return `this campaign promises ${places} ${c.prizes ? "prizes" : "payouts"}, and only ${MAX_PRIZES} can be paid from one escrow, ${AGAIN} with at most ${MAX_PRIZES} prizes`;
  }
  if (c.prizes && shortfall(c.budget, c.prizes)) return `the budget of this campaign can reach the escrow too short to pay its last prize, ${AGAIN} with a budget 0.01 USDC larger`;
  if (pinnedResolver !== null && c.disputeResolverPubkey !== pinnedResolver) return `this campaign names a dispute resolver key that Proofwork no longer uses, ${AGAIN}`;
  return null;
}
