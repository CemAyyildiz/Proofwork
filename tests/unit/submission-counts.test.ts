import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, payouts, submissions, type Payout, type Submission } from "@/db/schema";
import { countSubmissions, winnerWindow } from "@/domain/campaign-status";
import { countSubmissionsByCampaign } from "@/services/submission-counts";
import { makeTestDb } from "./db";

let conn: Db;
let close: () => Promise<void>;

const NOW = new Date(Date.UTC(2026, 11, 24));
const DAY = 86_400_000;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

const CAMPAIGNS = {
  c_open: { prizes: ["50", "30"], deadlineAt: new Date(NOW.getTime() + DAY), closedAt: null },
  c_picking: { prizes: ["50", "30", "20", "10", "5"], deadlineAt: new Date(NOW.getTime() - DAY), closedAt: null },
  c_full: { prizes: ["50"], deadlineAt: new Date(NOW.getTime() - DAY), closedAt: null },
  c_closed: { prizes: ["50", "30"], deadlineAt: new Date(NOW.getTime() - DAY), closedAt: NOW },
  c_post: { prizes: null, deadlineAt: new Date(NOW.getTime() + DAY), closedAt: null },
  c_empty: { prizes: null, deadlineAt: new Date(NOW.getTime() + DAY), closedAt: null },
} satisfies Record<string, Pick<typeof campaigns.$inferInsert, "prizes" | "deadlineAt" | "closedAt">>;

/** Status, payout step and amount, and how many times: every mix a campaign can hold, several of each. */
const MIX: Array<[Submission["status"], Payout["status"] | null, string | null, number]> = [
  ["pending", null, null, 7],
  ["appealed", null, null, 2],
  ["rejected", null, null, 5],
  ["decided", null, null, 6],
  ["decided", "milestone_added", "10", 1],
  ["decided", "delivered", "5", 1],
  ["decided", "approved", "20", 2],
  ["decided", "failed", "3", 1],
  ["paid", "released", "50.0000001", 1],
  ["paid", "released", "0.4100000", 3],
];

let n = 0;
async function seed(): Promise<void> {
  n = 0;
  for (const [id, c] of Object.entries(CAMPAIGNS)) {
    await conn.insert(campaigns).values({ id, slug: id, title: id, brief: "b".repeat(40), rewardAmount: "5", budget: "1000", funderPubkey: "G_F", disputeResolverPubkey: "G_R", fundedAt: NOW, ...c });
    if (id === "c_empty") continue;
    for (const [status, payoutStatus, amount, times] of MIX) {
      for (let i = 0; i < times; i += 1) {
        n += 1;
        await conn.insert(submissions).values({ id: `sub_${n}`, shortId: `s${n}`, campaignId: id, contributorPubkey: `G_${n}`, workUrl: `https://x.com/a/status/${n}`, status });
        if (payoutStatus) await conn.insert(payouts).values({ id: `pay_${n}`, submissionId: `sub_${n}`, amount: amount as string, status: payoutStatus });
      }
    }
  }
}

describe("countSubmissionsByCampaign", () => {
  it("gives what counting every row one by one gives, for each kind of campaign", async () => {
    await seed();
    const counts = await countSubmissionsByCampaign(Object.keys(CAMPAIGNS), conn, NOW);
    for (const [id, c] of Object.entries(CAMPAIGNS)) {
      const rows = await conn
        .select({ status: submissions.status, payoutStatus: payouts.status, payoutAmount: payouts.amount })
        .from(submissions)
        .leftJoin(payouts, eq(payouts.submissionId, submissions.id))
        .where(eq(submissions.campaignId, id));
      expect(counts.get(id), id).toEqual(countSubmissions(rows, winnerWindow({ prizes: c.prizes, deadlineAt: c.deadlineAt }, NOW), c.closedAt !== null));
    }
    expect(counts.get("c_post")).toMatchObject({ total: 29, inReview: 9, paid: 4, paidAmount: "51.2300001" });
    expect(counts.get("c_empty")?.total).toBe(0);
  });

  it("reads one row per kind of submission, not one per submission", async () => {
    await seed();
    const client = (conn as unknown as { $client: { query: (...a: unknown[]) => Promise<{ rows: unknown[] }> } }).$client;
    const query = client.query.bind(client);
    let read = 0;
    vi.spyOn(client, "query").mockImplementation(async (...a) => {
      const res = await query(...a);
      read += res.rows.length;
      return res;
    });
    await countSubmissionsByCampaign(["c_post"], conn, NOW);
    // The campaign itself and nine kinds: the two released amounts share one.
    expect(read).toBe(1 + 9);
  });
});
