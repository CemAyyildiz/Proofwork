import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, submissions } from "@/db/schema";
import { CLOSING, STALE_SUBMITTED_MS } from "@/services/escrow-ops";
import { requestAppeal } from "@/services/review";
import { makeTestDb } from "./db";

const CAMPAIGN = "cmp_1";
const SUB = "sub_1";
const CONTRIBUTOR = "G_C1";

let conn: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  await conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "camp-1",
    title: "Campaign",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "10",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: "G_FUNDER",
    disputeResolverPubkey: "G_DR",
  });
  await conn.insert(submissions).values({ id: SUB, shortId: "s1", campaignId: CAMPAIGN, contributorPubkey: CONTRIBUTOR, workUrl: "https://x.com/a/status/1", status: "rejected" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

async function fail(n: number): Promise<void> {
  await conn.insert(decisions).values({
    id: `dec_${n}`,
    submissionId: SUB,
    reviewerPubkey: "G_REV",
    outcome: "FAIL",
    reasonCode: "R02_ORIGINAL",
    signals: {},
    note: "",
    // A second decision is the re-review of the first: the table holds one of each per submission.
    appealOf: n > 1 ? "dec_1" : null,
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: `pw:s1:${n}`,
  });
}

const appeal = () => requestAppeal(SUB, { pubkey: CONTRIBUTOR }, conn);

async function status() {
  return (await conn.select().from(submissions).where(eq(submissions.id, SUB)))[0]?.status;
}

describe("requestAppeal", () => {
  it("a rejected submission with one decision on an open campaign is appealed", async () => {
    await fail(1);
    await appeal();
    expect(await status()).toBe("appealed");
  });

  it("refused on a closed campaign", async () => {
    await fail(1);
    await conn.update(campaigns).set({ closedAt: new Date() }).where(eq(campaigns.id, CAMPAIGN));
    await expect(appeal()).rejects.toMatchObject({ code: "CONFLICT", message: "campaign is closed" });
    expect(await status()).toBe("rejected");
  });

  it("a close landing between the checks and the write leaves the submission rejected", async () => {
    await fail(1);
    const select = conn.select.bind(conn);
    let calls = 0;
    vi.spyOn(conn, "select").mockImplementation(((...args: Parameters<typeof conn.select>) => {
      calls += 1;
      // The first two reads are the block and the submission; the close lands after them.
      if (calls === 3) void conn.update(campaigns).set({ closedAt: new Date() }).where(eq(campaigns.id, CAMPAIGN)).execute();
      return select(...args);
    }) as typeof conn.select);
    await expect(appeal()).rejects.toMatchObject({ code: "CONFLICT", message: "submission changed concurrently; retry" });
    expect(await status()).toBe("rejected");
  });

  it.each(["intent", "submitted"] as const)("refused while a %s close is in flight", async (opStatus) => {
    await fail(1);
    await conn.insert(escrowOps).values({ id: "op_close", campaignId: CAMPAIGN, kind: "dispute", idempotencyKey: "dispute-close:cmp_1", payload: {}, status: opStatus });
    await expect(appeal()).rejects.toMatchObject({ code: "CONFLICT", message: CLOSING });
    expect(await status()).toBe("rejected");
  });

  it("allowed once an unsigned close is stale", async () => {
    await fail(1);
    await conn.insert(escrowOps).values({
      id: "op_close",
      campaignId: CAMPAIGN,
      kind: "dispute",
      idempotencyKey: "dispute-close:cmp_1",
      payload: {},
      status: "intent",
      updatedAt: new Date(Date.now() - STALE_SUBMITTED_MS - 1_000),
    });
    await appeal();
    expect(await status()).toBe("appealed");
  });

  it("refused without a decision to appeal", async () => {
    await expect(appeal()).rejects.toMatchObject({ code: "CONFLICT", message: "no decision to appeal" });
    expect(await status()).toBe("rejected");
  });

  it("refused once the one re-review is used", async () => {
    await fail(1);
    await fail(2);
    await expect(appeal()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/already been used/) });
    expect(await status()).toBe("rejected");
  });

  it.each(["decided", "paid"] as const)("refused for a post that is %s: a PASS is final, and nothing goes back to review", async (passed) => {
    // As the table can hold it, with one decision: the status alone has to refuse.
    await fail(1);
    await conn.update(submissions).set({ status: passed }).where(eq(submissions.id, SUB));
    await expect(appeal()).rejects.toMatchObject({ code: "CONFLICT", message: "only a rejected submission can be appealed" });
    expect(await status()).toBe(passed);
  });

  it("a PASS landing between the checks and the write stays a PASS", async () => {
    await fail(1);
    const select = conn.select.bind(conn);
    let calls = 0;
    vi.spyOn(conn, "select").mockImplementation(((...args: Parameters<typeof conn.select>) => {
      calls += 1;
      // The first two reads are the block and the submission; this lands after its status was read.
      if (calls === 3) void conn.update(submissions).set({ status: "decided" }).where(eq(submissions.id, SUB)).execute();
      return select(...args);
    }) as typeof conn.select);
    await expect(appeal()).rejects.toMatchObject({ code: "CONFLICT", message: "submission changed concurrently; retry" });
    expect(await status()).toBe("decided");
  });

  it("refused for another contributor", async () => {
    await fail(1);
    await expect(requestAppeal(SUB, { pubkey: "G_OTHER" }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refused on a founder-sealed campaign, whose one round is final", async () => {
    await fail(1);
    await conn.update(campaigns).set({ founderSealedReview: true }).where(eq(campaigns.id, CAMPAIGN));
    await expect(appeal()).rejects.toMatchObject({ code: "CONFLICT", message: "a founder-sealed decision is final; this campaign has no re-review" });
    expect(await status()).toBe("rejected");
  });
});
