import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, payouts, submissions } from "@/db/schema";
import { makeTestDb } from "./db";

/** Migration 0025: the database itself refuses an amount no service would store. */
let conn: Db;
let close: () => Promise<void>;

const campaign = (id: string, over: Partial<typeof campaigns.$inferInsert> = {}): typeof campaigns.$inferInsert => ({
  id,
  slug: id,
  title: "Campaign",
  brief: "A brief long enough to pass validation.",
  rewardAmount: "5",
  budget: "50",
  deadlineAt: new Date(Date.now() + 86_400_000),
  funderPubkey: "G_FUNDER",
  disputeResolverPubkey: "G_RESOLVER",
  ...over,
});

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  await conn.insert(campaigns).values(campaign("c_ok"));
  await conn.insert(submissions).values({ id: "s_1", shortId: "s1", campaignId: "c_ok", contributorPubkey: "G_C1", workUrl: "https://x.com/u/status/1" });
});

afterEach(async () => {
  await close();
});

/** The database's own message: drizzle wraps it as the cause of a "Failed query" error. */
const refused = async (run: Promise<unknown>): Promise<string> => {
  const e = await run.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(e instanceof Error)) throw new Error("the statement was accepted");
  return e.cause instanceof Error ? e.cause.message : e.message;
};

describe("amount checks", () => {
  it("a campaign needs a budget and a reward above zero", async () => {
    expect(await refused(conn.insert(campaigns).values(campaign("c_zero", { budget: "0" })))).toContain("campaign_budget_positive");
    expect(await refused(conn.insert(campaigns).values(campaign("c_neg", { rewardAmount: "-5" })))).toContain("campaign_reward_positive");
  });

  it("a payout needs an amount above zero, a place from 1 and a milestone index from 0", async () => {
    const payout = (over: Partial<typeof payouts.$inferInsert>) => conn.insert(payouts).values({ id: "p_1", submissionId: "s_1", amount: "5", status: "approved", ...over });
    expect(await refused(payout({ amount: "0" }))).toContain("payout_amount_positive");
    expect(await refused(payout({ amount: "-1" }))).toContain("payout_amount_positive");
    expect(await refused(payout({ place: 0 }))).toContain("payout_place_positive");
    expect(await refused(payout({ milestoneIndex: -1 }))).toContain("payout_milestone_index_valid");
    await payout({ place: 1, milestoneIndex: 0 });
    expect(await conn.select().from(payouts)).toHaveLength(1);
  });
});
