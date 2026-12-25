import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { campaignStage, leftOver } from "@/domain/campaign-status";
import { submissionCountsFor } from "@/services/campaign";
import { showsClose } from "@/services/escrow-ops";
import { CAMPAIGN, contestOnNet, FUNDER, RESOLVER, said, type Contest } from "./contest-on-net";

/**
 * What a close keeps of the escrow (`heldAtClose`) is the figure every page
 * gives for the money that goes back. One case for each of its rules; those
 * for a return that was made already are in `amount-returned.test.ts`.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
});
afterEach(() => c.leave());

/** The stage every page shows after the close, and the money it says is left. */
async function afterClose(): Promise<{ stage: string; left: string }> {
  const row = await c.campaign();
  expect(row.closedAt).not.toBeNull();
  const counts = (await submissionCountsFor([CAMPAIGN], c.conn)).get(CAMPAIGN)!;
  return { stage: campaignStage(row, counts, new Date()), left: leftOver(row, counts) };
}

it("money somebody sent the escrow is part of what goes back, beside a budget that was not given away", async () => {
  await c.press("fund");
  c.net.gift(await c.contractId(), "5");
  c.net.tick(60_000);
  expect(await said(c.press("close"))).toBe("done");
  expect((await c.net.readOnChain(await c.contractId())).balance).toBe("105");
  expect(await afterClose()).toEqual({ stage: "closed_awaiting_return", left: "105" });
});

it("a prize the resolver settled is out of the escrow like one that was released, also before that is recorded", async () => {
  await c.press("fund");
  for (const n of [1, 2]) await c.passed(n);
  for (const n of [1, 2]) await c.approve(n);
  await c.press("release");
  const id = await c.contractId();
  await c.net.elsewhere(async () => {
    await c.net.submit((await c.net.buildDispute(id, FUNDER, [2]))[0]!.unsignedXdr);
    await c.net.submit((await c.net.buildResolve(id, RESOLVER, 2, [{ address: "G_C2", amount: "40" }])).unsignedXdr);
  });
  c.net.tick(60_000);
  expect(await said(c.press("close"))).toBe("done");
  expect((await c.net.readOnChain(id)).balance).toBe("0");
  expect((await afterClose()).left).toBe("0");
});

it("a campaign that was never funded waits for no return once the money somebody sent it went back, although its close was recorded only then", async () => {
  const id = await c.contractId();
  c.net.gift(id, "5");
  c.net.tick(60_000);
  c.net.plan("landed-then-throw");
  c.net.horizon = "down";
  await said(c.press("close"));
  expect((await c.campaign()).closedAt).toBeNull();
  c.net.tick(60_000);
  await c.net.elsewhere(async () => c.net.submit((await c.net.buildWithdrawRemaining(id, RESOLVER, [{ address: FUNDER, amount: "5" }])).unsignedXdr));
  c.net.horizon = 0;
  c.net.tick(60_000);
  expect(await said(c.prepare("close"))).toMatch(/^close already confirmed/);
  expect(await afterClose()).toEqual({ stage: "abandoned", left: "0" });
});

it.each([
  ["the last release", () => c.press("release"), "40"],
  // Not recorded, so nothing but the close itself tells that this node is behind. The pages name the prize then instead of a figure.
  ["a release made with another client", () => c.net.elsewhere(async () => c.net.submit((await c.net.buildRelease(await c.contractId(), FUNDER, [1]))[0]!.unsignedXdr)), "100"],
])("a node that does not show the close yet is not asked how much there is: it may show the money from before %s", async (_, release, left) => {
  await c.press("fund");
  await c.passed(1);
  await c.approve(1);
  c.net.tick(60 * 60_000);
  await release();
  // The step's own check sees the close. The read after it meets a node that is a minute behind.
  const read = c.net.readOnChain.bind(c.net);
  let seen = false;
  vi.spyOn(c.net, "readOnChain").mockImplementation(async (id) => {
    c.net.rpc = seen ? 60_000 : 0;
    const state = await read(id);
    c.net.rpc = 0;
    seen ||= showsClose(state);
    return state;
  });
  expect(await said(c.press("close"))).toBe("done");
  expect(seen).toBe(true);
  vi.restoreAllMocks();
  expect((await c.net.readOnChain(await c.contractId())).balance).toBe("40");
  expect((await submissionCountsFor([CAMPAIGN], c.conn)).get(CAMPAIGN)!.escrow.held).toBeNull();
  expect(await afterClose()).toEqual({ stage: "closed_awaiting_return", left });
});
