import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { escrowOps, payouts, submissions } from "@/db/schema";
import { contestOnNet, FUNDER, hashOf, RESOLVER, said, type Contest } from "./contest-on-net";

/**
 * Two tabs. In the second one the funder approves and releases the last prize,
 * and the answer to the release is lost: it is on Stellar, and pressing Release
 * again would record it. The first tab was drawn before the approval, so its
 * Close button is still on. The server takes that close, and after it no page
 * offers Release any more: the winner's payment stays "Not recorded" for good.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  await c.press("fund");
  await c.passed(1);
  await c.approve(1);
});
afterEach(() => c.leave());

const payout = async () => (await c.conn.select({ status: payouts.status, releaseTxHash: payouts.releaseTxHash }).from(payouts))[0];

describe("a close does not end a campaign over the app's own release that is not recorded yet", () => {
  it.each<[string, (op: Awaited<ReturnType<Contest["prepare"]>>) => Promise<void>]>([
    [
      "Horizon did not answer after the release",
      async (op) => {
        c.net.horizon = "down";
        c.net.plan("landed-then-throw");
        await said(c.confirm("release", op));
        c.net.horizon = 0;
      },
    ],
    [
      "the RPC node was behind",
      async (op) => {
        c.net.rpc = 40_000;
        await said(c.confirm("release", op));
        c.net.rpc = 0;
      },
    ],
  ])("%s", async (_, lose) => {
    const op = await c.prepare("release");
    await lose(op);
    c.net.tick(60_000);
    expect((await c.net.getEscrow(await c.contractId())).milestones[1]?.released).toBe(true);

    // The first tab: its Close was on when it was drawn. It records the release first.
    expect(await said(c.press("close"))).toBe("done");
    expect(await payout()).toEqual({ status: "released", releaseTxHash: hashOf(op) });
  });

  it("not either when the funder comes back much later, and only Horizon can tell it from a release made with another client", async () => {
    const op = await c.prepare("release");
    c.net.horizon = "down";
    c.net.plan("landed-then-throw");
    await said(c.confirm("release", op));
    c.net.horizon = 0;
    // Nothing of that release can land any more.
    c.net.tick(10 * 60_000);
    expect(await said(c.press("close"))).toBe("done");
    expect(await payout()).toEqual({ status: "released", releaseTxHash: hashOf(op) });
  });

  it("the write that marks the prize paid was lost after the release was confirmed", async () => {
    const op = await c.prepare("release");
    await c.confirm("release", op);
    await c.conn.update(payouts).set({ status: "approved", releaseTxHash: null, releasedAt: null });
    await c.conn.update(submissions).set({ status: "decided" });
    expect(await said(c.press("close"))).toBe("done");
    expect(await payout()).toEqual({ status: "released", releaseTxHash: hashOf(op) });
  });
});

it("waits for the request that is sending the release, and leaves the record to it", async () => {
  const op = await c.prepare("release");
  await c.conn.update(escrowOps).set({ status: "submitted" }).where(eq(escrowOps.id, op.opId));
  expect(c.net.walletSends(hashOf(op))).toBe(true);
  expect(await said(c.press("close"))).toBe("s1: release is being submitted; wait for confirmation");
  expect((await payout())?.status).toBe("approved");
});

it("does not wait for a release that was only prepared when the resolver settled the prize instead", async () => {
  await c.prepare("release");
  const id = await c.contractId();
  await c.net.elsewhere(async () => {
    await c.net.submit((await c.net.buildDispute(id, FUNDER, [1]))[0]!.unsignedXdr);
    await c.net.submit((await c.net.buildResolve(id, RESOLVER, 1, [{ address: "G_C1", amount: "60" }])).unsignedXdr);
  });
  expect(await said(c.press("close"))).toBe("done");
});

describe("a release the funder made with another client", () => {
  it("is taken for the app's own while that one can still turn up; after that the close goes on without it", async () => {
    await c.prepare("release");
    const id = await c.contractId();
    await c.net.elsewhere(async () => c.net.submit((await c.net.buildRelease(id, FUNDER, [1]))[0]!.unsignedXdr));

    expect(await said(c.press("close"))).toMatch(/^s1: the escrow already shows this release, but Stellar's records do not show its transaction yet/);
    expect((await c.campaign()).closedAt).toBeNull();

    c.net.tick(10 * 60_000);
    expect(await said(c.press("close"))).toBe("done");
    expect(await payout()).toEqual({ status: "approved", releaseTxHash: null });
  });
});
