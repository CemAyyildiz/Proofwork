import { describe, expect, it } from "vitest";
import { differsFromRecord, type ShownDecision } from "@/domain/decision-record";
import { SIGNALS } from "@/domain/rubric";

/** /verify shows a green check only while everything it shows is what was hashed. */
const signals = Object.fromEntries(SIGNALS.map((s) => [s.id, true]));
const shown: ShownDecision = {
  submission: "s1",
  campaign: "launch-week",
  reviewer: "G_REV",
  outcome: "PASS",
  reason: "R00_PASS",
  signals,
  appealOf: null,
  decidedAt: new Date("2026-12-12T10:00:00.000Z"),
};
const record = JSON.stringify({ ...shown, decidedAt: shown.decidedAt.toISOString() });

describe("differsFromRecord", () => {
  it("says nothing when the page shows what was hashed", () => {
    expect(differsFromRecord(record, shown)).toEqual([]);
  });

  it.each<[string, Partial<ShownDecision>]>([
    ["submission", { submission: "s2" }],
    ["campaign", { campaign: "another-week" }],
    ["outcome", { outcome: "FAIL" }],
    ["reason", { reason: "R06_SPAM" }],
    ["answers", { signals: { ...signals, [SIGNALS[0].id]: false } }],
    ["reviewer", { reviewer: "G_OTHER" }],
    ["earlier decision", { appealOf: "0".repeat(64) }],
    ["time", { decidedAt: new Date("2026-12-12T10:00:00.001Z") }],
  ])("names a changed %s, and only that", (words, change) => {
    expect(differsFromRecord(record, { ...shown, ...change })).toEqual([words]);
  });
});
