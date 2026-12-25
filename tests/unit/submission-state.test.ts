import { describe, expect, it } from "vitest";
import { hiddenPostNote, holdOf, submissionState, submissionStateLabel, type SubmissionStateInput } from "@/domain/submission-state";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const FUTURE = new Date(NOW + 86_400_000);
const PAST = new Date(NOW - 86_400_000);

const PASS = { outcome: "PASS", txHash: "a".repeat(64) } as const;
const FAIL = { outcome: "FAIL", txHash: "b".repeat(64) } as const;

function input(over: Partial<SubmissionStateInput> = {}, campaign: Partial<SubmissionStateInput["campaign"]> = {}): SubmissionStateInput {
  return {
    status: "pending",
    postRemovedAt: null,
    decisions: [],
    payout: null,
    ...over,
    campaign: { winners: false, closedAt: null, deadlineAt: FUTURE, placesLeft: 0, ...campaign },
  };
}

const label = (i: SubmissionStateInput) => submissionStateLabel(submissionState(i, NOW));

describe("submissionState", () => {
  it("is in review with no decision, with a decision not yet on Stellar, and during a re-review", () => {
    expect(label(input())).toBe("In review");
    expect(label(input({ status: "decided", decisions: [{ outcome: "PASS", txHash: null }] }))).toBe("In review");
    expect(label(input({ status: "appealed", decisions: [FAIL] }))).toBe("In review");
  });

  it("is passed or not passed from the latest recorded decision", () => {
    expect(label(input({ status: "decided", decisions: [PASS] }))).toBe("Passed");
    expect(label(input({ status: "rejected", decisions: [FAIL] }))).toBe("Not passed");
    expect(label(input({ status: "decided", decisions: [FAIL, PASS] }))).toBe("Passed");
    expect(label(input({ status: "rejected", decisions: [FAIL, FAIL] }))).toBe("Not passed");
  });

  it("is paid only for a released payout with its transaction, and carries the transaction", () => {
    const released = { status: "released", place: null, amount: "5", releaseTxHash: "c".repeat(64) };
    expect(submissionState(input({ status: "paid", decisions: [PASS], payout: released }), NOW)).toEqual({
      kind: "paid",
      place: null,
      amount: "5",
      releaseTxHash: "c".repeat(64),
    });
    expect(label(input({ status: "paid", decisions: [PASS], payout: released }))).toBe("Paid");
    // Released without a hash is not shown as paid.
    expect(label(input({ status: "decided", decisions: [PASS], payout: { ...released, releaseTxHash: null } }))).toBe("Passed");
    expect(label(input({ status: "decided", decisions: [PASS], payout: { ...released, status: "approved", releaseTxHash: null } }))).toBe("Passed");
  });

  it("names the place won on a winner campaign, paid or not", () => {
    const won = { status: "approved", place: 2, amount: "30", releaseTxHash: null };
    expect(label(input({ status: "decided", decisions: [PASS], payout: won }, { winners: true }))).toBe("Won 2nd place");
    expect(label(input({ status: "paid", decisions: [PASS], payout: { ...won, status: "released", releaseTxHash: "d".repeat(64) } }, { winners: true }))).toBe(
      "Paid · 2nd place",
    );
  });

  it("a payout still open in the records of a closed campaign, or of one being closed, waits for no signature: it is over on the escrow", () => {
    const open = { status: "approved", place: 2, amount: "30", releaseTxHash: null };
    const row = (payout: typeof open | { status: string; place: null; amount: string; releaseTxHash: null }, campaign: Partial<SubmissionStateInput["campaign"]>) => input({ status: "decided", decisions: [PASS], payout }, campaign);
    for (const shut of [{ closedAt: PAST }, { closing: true }]) {
      const prize = row(open, { winners: true, ...shut });
      expect(submissionState(prize, NOW)).toEqual({ kind: "unrecorded", place: 2, winners: true });
      expect(label(prize)).toBe("Won 2nd place");
      expect(label(row({ ...open, place: null }, shut))).toBe("Passed");
      // What the records do know stays as it is.
      expect(label(row({ ...open, status: "failed" }, { winners: true, ...shut }))).toBe("Not paid");
      expect(submissionState(input({ status: "paid", decisions: [PASS], payout: { ...open, status: "released", releaseTxHash: "c".repeat(64) } }, { winners: true, ...shut }), NOW).kind).toBe("paid");
      // And nothing is said to hold it up.
      expect(holdOf(prize, { wallet: false, funder: true }, NOW)).toBeNull();
    }
  });

  it("is not selected for a pass without a place once the campaign closed or every place is given after the deadline", () => {
    const pass = { status: "decided" as const, decisions: [PASS] };
    expect(label(input(pass, { winners: true, deadlineAt: FUTURE, placesLeft: 0 }))).toBe("Passed");
    expect(label(input(pass, { winners: true, deadlineAt: PAST, placesLeft: 1 }))).toBe("Passed");
    expect(label(input(pass, { winners: true, deadlineAt: PAST, placesLeft: 0 }))).toBe("Not selected");
    expect(label(input(pass, { winners: true, deadlineAt: PAST, placesLeft: 3, closedAt: PAST }))).toBe("Not selected");
  });

  it("a pass on a winner campaign is eligible, not owed money; one a per-post campaign closed on stays unpaid", () => {
    const pass = { status: "decided", decisions: [PASS] } as const;
    expect(submissionState(input(pass, { winners: true, placesLeft: 1 }), NOW).kind).toBe("eligible");
    expect(submissionState(input(pass, { winners: true, placesLeft: 1, deadlineAt: PAST }), NOW).kind).toBe("eligible");
    expect(submissionState(input(pass), NOW).kind).toBe("passed");
    expect(label(input(pass, { closedAt: PAST }))).toBe("Closed unpaid");
  });

  it("is closed unreviewed for a submission the campaign closed on before any recorded decision, on both campaign kinds", () => {
    expect(label(input({ status: "rejected" }, { closedAt: PAST }))).toBe("Closed unreviewed");
    expect(label(input({ status: "rejected" }, { closedAt: PAST, winners: true, deadlineAt: PAST }))).toBe("Closed unreviewed");
  });

  it("is not paid for a payout settled without the contributor, on both campaign kinds", () => {
    const failed = { status: "failed", place: 1, amount: "5", releaseTxHash: null };
    expect(label(input({ status: "decided", decisions: [PASS], payout: failed }))).toBe("Not paid");
    expect(label(input({ status: "decided", decisions: [PASS], payout: failed }, { winners: true }))).toBe("Not paid");
  });

  it("is removed when the post left X, unless it already has a payout row", () => {
    const removedAt = new Date(NOW - 60_000);
    expect(label(input({ status: "rejected", postRemovedAt: removedAt }))).toBe("Post removed from X");
    expect(label(input({ status: "decided", decisions: [PASS], postRemovedAt: removedAt }))).toBe("Post removed from X");
    expect(label(input({ status: "decided", decisions: [PASS], postRemovedAt: removedAt, payout: { status: "approved", place: 1, amount: "5", releaseTxHash: null } }, { winners: true }))).toBe(
      "Won 1st place",
    );
    expect(label(input({ status: "paid", postRemovedAt: removedAt, payout: { status: "released", place: null, amount: "5", releaseTxHash: "e".repeat(64) } }))).toBe("Paid");
  });
});

describe("hiddenPostNote", () => {
  const note = (i: SubmissionStateInput, canAskReReview = false, postHiddenAt: Date | null = PAST) => hiddenPostNote({ ...i, postHiddenAt, canAskReReview }, NOW);
  const keptFrom = (what: string) => `Post not visible on X (protected or suspended account). It cannot ${what} until X shows it again.`;
  const passed = { status: "decided", decisions: [PASS] } as const;
  const failed = { status: "rejected", decisions: [FAIL] } as const;

  it("says what the post is kept from while X does not show it: a pass, a prize or its payment", () => {
    expect(note(input())).toBe(keptFrom("pass a review"));
    expect(note(input({ status: "appealed", decisions: [FAIL] }))).toBe(keptFrom("pass a review"));
    expect(note(input(failed), true)).toBe(keptFrom("pass a review"));
    expect(note(input(passed, { winners: true, placesLeft: 1 }))).toBe(keptFrom("be given a prize"));
    expect(note(input(passed, { winners: true, placesLeft: 1, deadlineAt: PAST }))).toBe(keptFrom("be given a prize"));
    expect(note(input(passed))).toBe(keptFrom("be paid"));
  });

  it("says nothing of a post X shows", () => {
    expect(note(input(), false, null)).toBeNull();
    expect(note(input(passed, { winners: true, placesLeft: 1 }), false, null)).toBeNull();
  });

  it("says nothing where X is not asked any more: a payout that exists, a final result, a deleted post", () => {
    const payout = (status: string) => ({ status, place: 1, amount: "5", releaseTxHash: status === "released" ? "c".repeat(64) : null });
    for (const status of ["pending", "approved", "released", "failed"]) {
      expect(note(input({ ...passed, payout: payout(status) }, { winners: true, deadlineAt: PAST }))).toBeNull();
      expect(note(input({ ...passed, payout: payout(status) }))).toBeNull();
    }
    expect(note(input(failed))).toBeNull();
    expect(note(input({ status: "rejected", decisions: [FAIL, FAIL] }))).toBeNull();
    expect(note(input(passed, { winners: true, deadlineAt: PAST, placesLeft: 0 }))).toBeNull();
    expect(note(input(passed, { closedAt: PAST }))).toBeNull();
    expect(note(input({ status: "rejected" }, { closedAt: PAST }))).toBeNull();
    expect(note(input({ ...passed, postRemovedAt: PAST }))).toBeNull();
  });
});
