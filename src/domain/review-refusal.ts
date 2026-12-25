/**
 * Why the server refused a review decision, where the card has to do something
 * about it. Sent as `details.reason` beside the message, so the message can be
 * reworded without the card misreading it.
 */
export type ReviewRefusal =
  /** The wallet has no reviewer role for this campaign. */
  | "reviewer_role"
  /** The reviewer funds this campaign, settles its disputes or entered it: none of its posts are theirs to decide. */
  | "own_campaign"
  | "campaign_closed"
  | "already_decided"
  /** The same reviewer recorded a decision before: in another tab, or in a try whose answer never arrived. */
  | "decided_by_you"
  /** X's answer about the post before a PASS: not found yet, not visible, gone for good, or somebody else's post repeated. */
  | "post_missing"
  | "post_hidden"
  | "post_removed"
  | "post_repost";
