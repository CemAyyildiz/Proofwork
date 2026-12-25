import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaigns, escrowOps, submissions } from "@/db/schema";
import { CAMPAIGN, contestOnNet, FUNDER, hashOf, said, type Contest } from "./contest-on-net";
import { otherServer } from "./other-server";

/**
 * Close is pressed twice, or while a post comes in, and one of the two is slow.
 * What the first has written by the time the second gets there counts.
 */
vi.mock("@/db/advisory-lock", async (original) => (await import("./other-server")).beside(original));

let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  await c.press("fund");
});
afterEach(async () => {
  otherServer.does = null;
  await c.leave();
});

const closeOp = async () => (await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, "dispute")))[0]!;
/** Runs `other` once, right before the escrow is read for the `nth` time. */
function beforeRead(nth: number, other: () => Promise<unknown>): void {
  const read = c.net.readOnChain.bind(c.net);
  let reads = 0;
  const slow = vi.spyOn(c.net, "readOnChain").mockImplementation(async (id) => {
    if ((reads += 1) === nth) {
      slow.mockImplementation(read);
      await other();
    }
    return read(id);
  });
}

describe("a second press of Close that meets the first one's close on the escrow", () => {
  it.each([1, 2, 3, 4])("leaves it recorded with its transaction: read %i", async (nth) => {
    let hash = "";
    beforeRead(nth, async () => {
      const op = await c.prepare("close");
      hash = hashOf(op);
      expect(await said(c.confirm("close", op))).toBe("done");
    });
    expect(await said(c.press("close"))).toBe(`close already confirmed (tx ${hash})`);
    expect(await closeOp()).toMatchObject({ status: "confirmed", txHash: hash });
    expect((await closeOp()).payload["outside"]).toBeUndefined();
  });

  it.each([1, 2, 3, 4])("waits when the first one's wallet has sent it and nobody has recorded it yet: read %i", async (nth) => {
    let hash = "";
    beforeRead(nth, async () => {
      const op = await c.prepare("close");
      hash = hashOf(op);
      expect(c.net.walletSends(hash)).toBe(true);
    });
    expect(await said(c.press("close"))).not.toMatch(/outside Proofwork/);
    expect((await closeOp()).payload["outside"]).toBeUndefined();
    c.net.tick(5 * 60_000);
    expect(await said(c.press("close"))).toMatch(/^(close already confirmed|campaign already closed)/);
    expect(await closeOp()).toMatchObject({ status: "confirmed", txHash: hash });
  });
});

describe("a post that is stored while a close of its campaign is recorded", () => {
  it("is turned down with the others, and not left in review for good", async () => {
    // Some minutes ago the wallet sent the close by itself, so nothing of it is on its way any more.
    const op = await c.prepare("close");
    expect(c.net.walletSends(hashOf(op))).toBe(true);
    c.net.tick(8 * 60_000);
    otherServer.does = () => c.conn.insert(submissions).values({ id: "sub_late", shortId: "late", campaignId: CAMPAIGN, contributorPubkey: "G_C9", workUrl: "https://x.com/a/status/9", status: "pending" });
    expect(await said(c.press("close"))).toMatch(/^close already confirmed/);
    expect(otherServer.does).toBeNull();
    expect((await c.conn.select().from(campaigns))[0]).toMatchObject({ funderPubkey: FUNDER, closedAt: expect.any(Date) });
    expect(await c.conn.select({ status: submissions.status }).from(submissions)).toEqual([{ status: "rejected" }]);
  });
});
