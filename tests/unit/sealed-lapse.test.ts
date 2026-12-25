import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, sealedReviews, submissions, type SealedReview } from "@/db/schema";
import { SEALED_GRACE_MS, sealedReviewLapsed } from "@/domain/sealed-review";
import { countSubmissionsByCampaign, lapsedSealedSubmissions } from "@/services/submission-counts";
import { makeTestDb } from "./db";

const NOW = new Date("2026-12-24T12:00:00Z");
const HOUR = 3_600_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);

describe("sealedReviewLapsed", () => {
  const ended = at(-HOUR);
  const round = (over: Partial<Pick<SealedReview, "status" | "commitDeadline" | "revealDeadline">>) => ({
    status: "open" as const,
    commitDeadline: at(-2 * HOUR),
    revealDeadline: at(HOUR),
    ...over,
  });

  it("holds for a round that expired, or a draft past its commit deadline", () => {
    expect(sealedReviewLapsed(ended, round({ status: "expired" }), NOW)).toBe(true);
    expect(sealedReviewLapsed(ended, round({ status: "draft" }), NOW)).toBe(true);
    expect(sealedReviewLapsed(ended, round({ status: "draft", commitDeadline: at(HOUR) }), NOW)).toBe(false);
  });

  it("holds for an open round nobody revealed in time, though no page has marked it expired yet", () => {
    expect(sealedReviewLapsed(ended, round({ status: "open", revealDeadline: at(-1) }), NOW)).toBe(true);
    expect(sealedReviewLapsed(ended, round({ status: "open" }), NOW)).toBe(false);
  });

  it("never holds for a round that is still being judged, or one with a decision", () => {
    for (const status of ["revealing", "cleared", "finalizing", "finalized"] as const) {
      expect(sealedReviewLapsed(ended, round({ status, revealDeadline: at(-HOUR) }), NOW)).toBe(false);
    }
  });

  it("gives a submission without a round seven days after the deadline", () => {
    expect(SEALED_GRACE_MS).toBe(7 * 24 * HOUR);
    expect(sealedReviewLapsed(at(-SEALED_GRACE_MS + 1), null, NOW)).toBe(false);
    expect(sealedReviewLapsed(at(-SEALED_GRACE_MS), null, NOW)).toBe(true);
  });

  it("never holds before the campaign's deadline", () => {
    expect(sealedReviewLapsed(at(1), round({ status: "expired" }), NOW)).toBe(false);
  });
});

describe("counts of a founder-sealed campaign", () => {
  let conn: Db;
  let close: () => Promise<void>;
  beforeEach(async () => {
    ({ db: conn, close } = await makeTestDb());
  });
  afterEach(() => close());

  async function seed(id: string, founderSealedReview: boolean, deadlineAt: Date) {
    await conn.insert(campaigns).values({
      id, slug: id, title: "T", brief: "A brief long enough to pass.", rewardAmount: "5", prizes: ["5"], budget: "5", deadlineAt, founderSealedReview,
      funderPubkey: Keypair.random().publicKey(), disputeResolverPubkey: Keypair.random().publicKey(), escrowContractId: `C_${id}`, fundedAt: at(-30 * 24 * HOUR),
    });
  }
  async function submit(id: string, campaignId: string, status: "pending" | "decided" = "pending") {
    await conn.insert(submissions).values({ id, shortId: id, campaignId, contributorPubkey: Keypair.random().publicKey(), workUrl: `https://x.com/a/status/${id.length}${id.charCodeAt(2)}`, status });
  }
  const expired = (submissionId: string, campaignId: string) =>
    conn.insert(sealedReviews).values({
      id: `r_${submissionId}`, submissionId, campaignId, status: "expired", itemRef: "i", schemaRef: "s", revealRound: 1, commitDeadline: at(-3 * HOUR), revealDeadline: at(-2 * HOUR),
      auditorPubkey: "a", operatorPubkey: "o", createdBy: "o",
    });

  it("no longer waits for a dead round, still waits for one never opened, and leaves other campaigns alone", async () => {
    await seed("sealed", true, at(-HOUR));
    await seed("plain", false, at(-30 * 24 * HOUR));
    await submit("s_a", "sealed");
    await submit("s_b", "sealed");
    await submit("s_c", "plain");
    await expired("s_a", "sealed");
    const counts = await countSubmissionsByCampaign(["sealed", "plain"], conn, NOW);
    expect(counts.get("sealed")).toMatchObject({ inReview: 1, unreviewed: 1 });
    expect(counts.get("plain")).toMatchObject({ inReview: 1, unreviewed: 0 });
    expect(await lapsedSealedSubmissions(["sealed", "plain"], conn, NOW)).toEqual(new Set(["s_a"]));
    // A week after the deadline the one without a round stops counting too.
    expect((await countSubmissionsByCampaign(["sealed"], conn, at(8 * 24 * HOUR))).get("sealed")).toMatchObject({ inReview: 0, unreviewed: 2 });
  });
});
