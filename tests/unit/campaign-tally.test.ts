import { describe, expect, it } from "vitest";
import { noPayouts, tally, type TallyInput } from "@/components/site/campaign-texts";
import type { Stage } from "@/components/contributor-state";

/** What the public page says about the money once posts are shut: every USDC of the budget has to be somewhere. */
const input = (over: Partial<TallyInput>): TallyInput => ({ winners: true, funderBlocked: false, closing: false, submissions: 3, inReview: 0, toPick: 1, total: 2, given: 2, paid: 1, lost: 0, left: "0", elsewhere: "0", returned: false, ...over });

describe("the tally of a campaign one of whose prizes was settled in a dispute", () => {
  it("says after the close what the settlement sent elsewhere, beside what goes back", () => {
    expect(tally("closed", input({ lost: 1, elsewhere: "20" }))).toMatchObject({ count: 1, of: 2, rest: "20 USDC settled in a dispute" });
    expect(tally("closed", input({ lost: 1, elsewhere: "20", left: "30" }))?.rest).toBe("20 USDC settled in a dispute, 30 USDC · remainder return pending");
    expect(tally("closed", input({ lost: 1, elsewhere: "20", left: "30", returned: true }))?.rest).toBe("20 USDC settled in a dispute, 30 USDC returned to the funder");
    expect(tally("closed", input({ paid: 2 }))?.rest).toBe("Nothing left over");
  });

  it("counts the prizes whose payment is not recorded, and does not call them still to be paid", () => {
    const back = "30 USDC · remainder return pending";
    expect(tally("closed", input({ left: "30" }))).toMatchObject({ count: 1, of: 2, rest: `1 prize not recorded, ${back}` });
    expect(tally("closed", input({ paid: 0, left: "30", returned: true }))?.rest).toBe("2 prizes not recorded, 30 USDC returned to the funder");
    expect(tally("closed", input({ winners: false }))?.rest).toBe("1 payout not recorded");
    // A close is on its way: it is taken only once every payout is over, so by the records too much is left.
    expect(tally("ended", input({ closing: true, left: "80" }))?.rest).toBe("1 prize not recorded. What is left goes back to the funder when they close.");
    expect(tally("ended", input({ closing: true, winners: false, left: "80" }))?.rest).toBe("1 payout not recorded. What is left goes back to the funder when they close.");
  });

  it("does not call what is left the prizes still to be paid when none is", () => {
    expect(tally("ended", input({ lost: 1, elsewhere: "10", left: "10" }))).toMatchObject({ title: "Every prize given", rest: "10 USDC. It goes back to the funder when they close." });
    expect(tally("ended", input({ left: "50" }))?.rest).toBe("50 USDC, for the prizes still to be paid.");
    expect(tally("ended", input({ paid: 2 }))).toMatchObject({ title: "Every prize paid", rest: "Nothing left" });
  });
});

describe("the title of the tally between the deadline and the close", () => {
  const title = (over: Partial<TallyInput>) => tally("ended", input({ given: 1, ...over }))?.title;

  it("names the reviews while one is open, since no place can be given before they are decided", () => {
    expect(title({})).toBe("Picking winners");
    expect(title({ inReview: 1 })).toBe("Finishing the reviews");
  });

  it("does not wait for a review that can win nothing any more, or for one while the funder can give nothing", () => {
    expect(title({ inReview: 1, given: 2 })).toBe("Every prize given");
    expect(title({ inReview: 1, funderBlocked: true })).toBe("Prizes on hold");
  });

  it("waits for no pick when there is none to make: no post, no pass left, or nothing left to give", () => {
    expect(title({ submissions: 0, toPick: 0, given: 0, paid: 0 })).toBe("No posts came in");
    expect(title({ toPick: 0, given: 0, paid: 0 })).toBe("No winner to pick");
    expect(title({ toPick: 0 })).toBe("Winners picked");
    // Nothing is on hold either: a block that ends would change nothing.
    expect(title({ toPick: 0, given: 0, paid: 0, funderBlocked: true })).toBe("No winner to pick");
    expect(title({ funderBlocked: true })).toBe("Prizes on hold");
  });
});

describe("what stands where the payouts go while there is none", () => {
  const line = (stage: Stage, over: Partial<TallyInput> & { funded?: boolean; fundSent?: boolean; passed?: number }) => {
    const none = noPayouts(stage, { ...input({ given: 0, paid: 0, ...over }), funded: true, fundSent: false, passed: 0, ...over });
    return `${none.heading} ${none.line}`;
  };
  const SHOWN = "Every payout shows up with its transaction.";

  it("says yet as long as a payout can still come, and what it waits for", () => {
    for (const winners of [true, false]) {
      const next = winners ? "Prizes go out once the funder picks the winners." : "The first approved post here gets paid first.";
      expect(line("open", { winners, submissions: 0, toPick: 0 })).toBe(`Nobody yet. ${next} ${SHOWN}`);
      expect(line("ended", { winners })).toBe(`Nobody yet. ${next} ${SHOWN}`);
      expect(line("ended", { winners, inReview: 1, toPick: 0 })).toBe(`Nobody yet. ${next} ${SHOWN}`);
    }
    expect(line("ended", { given: 1 })).toBe(`Nobody yet. Each prize given goes out once the funder signs it. ${SHOWN}`);
    expect(line("ended", { given: 2, lost: 1, toPick: 0 })).toBe(`Nobody yet. Each prize given goes out once the funder signs it. ${SHOWN}`);
    expect(line("ended", { winners: false, given: 1, toPick: 0 })).toBe(`Nobody yet. Each approved post is paid once the funder signs it. ${SHOWN}`);
  });

  it("while the funder is blocked, waits for no pick; what was given before still goes out", () => {
    for (const stage of ["paused", "ended"] as const) {
      expect(line(stage, { funderBlocked: true })).toBe(`Nobody yet. Prizes are on hold: the funder can give none right now. ${SHOWN}`);
      expect(line(stage, { winners: false, funderBlocked: true })).toBe(`Nobody yet. Payouts are on hold: the funder can approve none right now. ${SHOWN}`);
      expect(line(stage, { funderBlocked: true, given: 1 })).toContain("Each prize given goes out once the funder signs it.");
    }
    // A draft says nothing of it: no prize could be given there anyway.
    expect(line("unfunded", { funderBlocked: true, funded: false })).toBe(`Nobody yet. Prizes go out once the funder picks the winners. ${SHOWN}`);
  });

  it("does not say nobody was paid where a payout is over and its transaction is not recorded", () => {
    expect(line("closed", { given: 1, toPick: 0 })).toBe("None recorded. 1 prize was already released or settled on the escrow, and its transaction is not recorded here.");
    expect(line("ended", { given: 2, lost: 1, toPick: 0, closing: true })).toBe("None recorded. 1 prize was already released or settled on the escrow, and its transaction is not recorded here.");
    expect(line("closed", { winners: false, given: 2 })).toBe("None recorded. 2 payouts were already released or settled on the escrow, and their transactions are not recorded here.");
    expect(line("closed", { given: 1, lost: 1 })).toBe("Nobody. This bounty closed without a payout.");
  });

  it("does not say yet once none can come any more", () => {
    expect(line("ended", { submissions: 0, toPick: 0 })).toBe("Nobody. No post came in before the deadline.");
    expect(line("ended", { submissions: 0, toPick: 0, funderBlocked: true })).toBe("Nobody. No post came in before the deadline.");
    expect(line("ended", { toPick: 0 })).toBe("Nobody. No passed post is left to pick a winner from.");
    expect(line("ended", { toPick: 0, winners: false })).toBe("Nobody. No passed post is left to pay.");
    // Every place is given, so a post still in review can win nothing.
    expect(line("ended", { given: 2, lost: 2, inReview: 1, toPick: 0 })).toBe("Nobody. Every prize given was settled in a dispute without paying its winner.");
    expect(line("ended", { given: 1, lost: 1, toPick: 0 })).toBe("Nobody. Every prize given was settled in a dispute without paying its winner.");
    expect(line("ended", { given: 1, lost: 1 })).toContain("Nobody yet. Prizes go out once the funder picks the winners.");
  });
});
