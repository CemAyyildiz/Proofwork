import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tally } from "@/components/site/campaign-texts";
import { campaignStage, leftOver } from "@/domain/campaign-status";
import { submissionCountsFor } from "@/services/campaign";
import { recordOutside } from "@/services/remainder";
import { CAMPAIGN, contestOnNet, FUNDER, RESOLVER, said, type Contest } from "./contest-on-net";

/**
 * What every page says came back to the funder is what the return took out of
 * the escrow: money that somebody sent there after the close too, and also
 * when the close and the return went out without the app and were recorded
 * later. Until the return is recorded it is what waits for it.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  await c.press("fund");
  c.net.tick(60 * 60_000);
});
afterEach(() => c.leave());

/** One step sent without the app: another client, or `pnpm escrow:direct` while Trustless Work is down. */
async function outside(build: (contractId: string) => Promise<{ unsignedXdr: string } | Array<{ unsignedXdr: string }>>): Promise<string> {
  const id = await c.contractId();
  const built = await c.net.elsewhere(() => build(id));
  const { txHash } = await c.net.submit((Array.isArray(built) ? built[0]! : built).unsignedXdr);
  c.net.tick(60_000);
  return txHash;
}
const release = (index: number) => outside((id) => c.net.buildRelease(id, FUNDER, [index]));
const dispute = (index: number) => outside((id) => c.net.buildDispute(id, FUNDER, [index]));
const withdraw = (amount: string) => outside((id) => c.net.buildWithdrawRemaining(id, RESOLVER, [{ address: FUNDER, amount }]));
const record = async (txHash: string) => said(recordOutside({ contractId: await c.contractId(), txHash, say: () => undefined }, c.net, c.conn));
/** The funder presses Close on a campaign that was closed on its escrow without the app. */
async function closeIsRecorded(): Promise<void> {
  expect(await said(c.prepare("close"))).toMatch(/^the campaign was already closed on the escrow contract/);
}

/** A closed campaign as its public page, its row in the lists and the funder's own page have it. */
async function money(): Promise<{ stage: string; paid: string; rest: string }> {
  const row = await c.campaign();
  const counts = (await submissionCountsFor([CAMPAIGN], c.conn)).get(CAMPAIGN)!;
  const { rest } = tally("closed", {
    winners: true, total: 2, given: counts.paid + counts.lost + counts.unrecorded, paid: counts.paid, lost: counts.lost, submissions: 2, inReview: 0, toPick: 0, closing: false, funderBlocked: false,
    left: leftOver(row, counts), elsewhere: counts.escrow.elsewhere, returned: row.remainderTxHash !== null,
  })!;
  return { stage: campaignStage(row, counts, new Date()), paid: counts.paidAmount, rest };
}

async function firstIsPaid(): Promise<void> {
  await c.passed(1);
  await c.approve(1);
  await c.press("release");
  c.net.tick(60_000);
}
/** The second prize of 40 is settled with 20 for its winner. The other 20 stay in the escrow. */
async function secondIsSettledInPart(): Promise<string> {
  await c.passed(2);
  await c.approve(2);
  await dispute(2);
  return outside((id) => c.net.buildResolve(id, RESOLVER, 2, [{ address: "G_C2", amount: "20" }]));
}

describe("the amount that went back to the funder", () => {
  it("counts what somebody sent the escrow between the close and the return", async () => {
    await firstIsPaid();
    expect(await said(c.press("close"))).toBe("done");
    c.net.gift(await c.contractId(), "7");
    expect(await said(c.press("return"))).toBe("done");
    expect(await money()).toEqual({ stage: "settled", paid: "60", rest: "47 USDC returned to the funder" });
  });

  it("does so for a return made with the operator's tool", async () => {
    await firstIsPaid();
    expect(await said(c.press("close"))).toBe("done");
    c.net.gift(await c.contractId(), "7");
    const back = await withdraw("47");
    expect(await money()).toEqual({ stage: "closed_awaiting_return", paid: "60", rest: "40 USDC · remainder return pending" });
    expect(await record(back)).toBe("done");
    expect(await record(back)).toBe("done");
    expect(await money()).toEqual({ stage: "settled", paid: "60", rest: "47 USDC returned to the funder" });
  });

  it("is right after a prize settled in part, when the close and the return went out without the app", async () => {
    await firstIsPaid();
    expect(await record(await secondIsSettledInPart())).toBe("done");
    await dispute(0);
    const back = await withdraw("20");
    await closeIsRecorded();
    // The return is still to be recorded, and somebody has to be told so.
    expect(await money()).toEqual({ stage: "closed_awaiting_return", paid: "80", rest: "20 USDC · remainder return pending" });
    expect(await record(back)).toBe("done");
    expect(await money()).toEqual({ stage: "settled", paid: "80", rest: "20 USDC returned to the funder" });
  });

  it("does not count a prize that was paid with another client and is not recorded", async () => {
    await c.passed(1);
    await c.approve(1);
    await release(1);
    await dispute(0);
    const back = await withdraw("40");
    await closeIsRecorded();
    expect(await money()).toEqual({ stage: "closed_awaiting_return", paid: "0", rest: "1 prize not recorded, 40 USDC · remainder return pending" });
    expect(await record(back)).toBe("done");
    expect(await money()).toEqual({ stage: "settled", paid: "0", rest: "1 prize not recorded, 40 USDC returned to the funder" });
  });

  it.each([1, 2, 3, 4, 5, 6])("is none when every prize was paid in the app after a close made outside, though read %i of that close meets a node behind the last payment", async (nth) => {
    await dispute(0);
    for (const n of [1, 2]) {
      await c.passed(n);
      await c.approve(n);
      await c.press("release");
    }
    const read = c.net.readOnChain.bind(c.net);
    let reads = 0;
    const spy = vi.spyOn(c.net, "readOnChain").mockImplementation(async (id) => {
      c.net.rpc = (reads += 1) === nth ? 20_000 : 0;
      return read(id).finally(() => { c.net.rpc = 0; });
    });
    if ((await said(c.press("close"))) !== "done" && (await c.campaign()).closedAt === null) await closeIsRecorded();
    spy.mockRestore();
    expect(await money()).toEqual({ stage: "settled", paid: "100", rest: "Nothing left over" });
  });

  it("counts both parts of a return made in two goes, the first of them before the close was recorded", async () => {
    await firstIsPaid();
    await dispute(0);
    await withdraw("15");
    await closeIsRecorded();
    expect(await money()).toEqual({ stage: "closed_awaiting_return", paid: "60", rest: "40 USDC · remainder return pending" });
  });
});
