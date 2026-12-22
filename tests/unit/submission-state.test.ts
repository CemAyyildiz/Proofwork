import { describe, expect, it } from "vitest";
import { submissionState, submissionStateLabel, type SubmissionStateInput } from "@/domain/submission-state";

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

  it("is payment failed for a failed payout, on both campaign kinds", () => {
    const failed = { status: "failed", place: 1, amount: "5", releaseTxHash: null };
    expect(label(input({ status: "decided", decisions: [PASS], payout: failed }))).toBe("Payment failed");
    expect(label(input({ status: "decided", decisions: [PASS], payout: failed }, { winners: true }))).toBe("Payment failed");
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
