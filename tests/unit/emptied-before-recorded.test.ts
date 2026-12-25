import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tally } from "@/components/site/campaign-texts";
import { escrowOps } from "@/db/schema";
import { campaignStage, leftOver } from "@/domain/campaign-status";
import { submissionCountsFor } from "@/services/campaign";
import { recordOutside } from "@/services/remainder";
import { CAMPAIGN, contestOnNet, FUNDER, RESOLVER, said, type Contest } from "./contest-on-net";

/**
 * Trustless Work is down. The funder closes and the resolver returns the money
 * with what `pnpm escrow:direct` writes, and both are recorded afterwards, as
 * the tool says: the close by pressing Close in the app, then the return with
 * `pnpm escrow:close <contract> --record <tx>`.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  await c.press("fund");
  c.net.tick(60 * 60_000);
});
afterEach(() => c.leave());

/** What the public page says of the money of a closed campaign without a payout. */
async function theRest(): Promise<string> {
  const row = await c.campaign();
  const counts = (await submissionCountsFor([CAMPAIGN], c.conn)).get(CAMPAIGN)!;
  expect(campaignStage(row, counts, new Date())).toBe("settled");
  return tally("closed", {
    winners: true, total: 2, given: 0, paid: 0, lost: 0, submissions: 0, inReview: 0, toPick: 0, closing: false, funderBlocked: false,
    left: leftOver(row, counts), elsewhere: counts.escrow.elsewhere, returned: row.remainderTxHash !== null,
  })!.rest;
}

/** What the resolver sends with the tool, a minute after the close: all of `amount` to the funder. */
async function returnedOutside(amount: string): Promise<string> {
  c.net.tick(60_000);
  const { unsignedXdr } = await c.net.elsewhere(async () => c.net.buildWithdrawRemaining(await c.contractId(), RESOLVER, [{ address: FUNDER, amount }]));
  const { txHash } = await c.net.submit(unsignedXdr);
  c.net.tick(60_000);
  return txHash;
}
const closedOutside = async () => {
  const id = await c.contractId();
  await c.net.elsewhere(async () => c.net.submit((await c.net.buildDispute(id, FUNDER, [0]))[0]!.unsignedXdr));
};
const record = async (txHash: string) => said(recordOutside({ contractId: await c.contractId(), txHash, say: () => undefined }, c.net, c.conn));

describe("a campaign that was closed and emptied without Trustless Work, and recorded afterwards", () => {
  it("says how much went back to the funder", async () => {
    await closedOutside();
    const returned = await returnedOutside("100");
    expect(await said(c.prepare("close"))).toMatch(/^the campaign was already closed on the escrow contract/);
    expect(await record(returned)).toBe("done");
    expect(await theRest()).toBe("100 USDC returned to the funder");
  });

  it("so it does when the close was the app's own, and only its answer was lost", async () => {
    c.net.plan("landed-then-throw");
    c.net.horizon = "down";
    await said(c.press("close"));
    expect((await c.campaign()).closedAt).toBeNull();
    const returned = await returnedOutside("100");
    c.net.horizon = 0;
    expect(await said(c.prepare("close"))).toMatch(/^close already confirmed/);
    expect(await record(returned)).toBe("done");
    expect(await theRest()).toBe("100 USDC returned to the funder");
  });
});

describe("a campaign whose prizes were all released with another client before it was closed", () => {
  it("does not say that the budget is still in the escrow", async () => {
    for (const n of [1, 2]) {
      await c.passed(n);
      await c.approve(n);
    }
    const id = await c.contractId();
    for (const n of [1, 2]) await c.net.submit((await c.net.elsewhere(async () => c.net.buildRelease(id, FUNDER, [n])))[0]!.unsignedXdr);
    c.net.tick(60_000);
    await closedOutside();
    c.net.tick(60_000);
    expect((await c.net.readOnChain(id)).balance).toBe("0");
    expect(await said(c.prepare("close"))).toMatch(/^the campaign was already closed on the escrow contract/);
    const counts = (await submissionCountsFor([CAMPAIGN], c.conn)).get(CAMPAIGN)!;
    expect(leftOver(await c.campaign(), counts)).toBe("0");
  });
});

describe("a close pressed right after a release, when one read of the escrow meets a node that has seen neither", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("keeps what the escrow really holds, or nothing: read %i", async (nth) => {
    await c.passed(1);
    await c.approve(1);
    c.net.tick(60_000);
    await c.press("release");
    Object.assign(c.net, { reads: 0, rpcEvery: nth, rpc: 40_000 });
    await said(c.press("close"));
    Object.assign(c.net, { rpcEvery: 1, rpc: 0 });
    if ((await c.campaign()).closedAt === null) {
      c.net.tick(10 * 60_000);
      await said(c.press("close"));
    }
    expect((await c.campaign()).closedAt).not.toBeNull();
    const [close] = await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, "dispute"));
    expect(["40", undefined]).toContain((close!.payload as { held?: string }).held);
  });
});
