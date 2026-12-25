import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { escrowOps } from "@/db/schema";
import { contestOnNet, hashOf, said, type Contest } from "./contest-on-net";

/**
 * A transaction made by the version of the app before this one is on record
 * without its sequence number. While Stellar's nodes are behind nobody can say
 * what became of it, and a second one would do the step twice. So it is waited
 * for, which takes minutes, and only while the versions change over.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  c.net.tick(60_000);
  Object.assign(c.net, { rpc: 60_000, horizon: 40_000 });
});
afterEach(() => c.leave());

const funds = () => c.net.landings.filter((l) => l.kind === "fund").length;
/** The row of the fund as the old version leaves it. */
const asBefore = (opId: string, row: Partial<typeof escrowOps.$inferInsert>) =>
  c.conn.update(escrowOps).set({ ...row, payload: sql`${escrowOps.payload} - 'sequence' - 'amount'` }).where(eq(escrowOps.id, opId));

it.each([
  [
    "it sent, whose effect it did not see",
    async () => {
      const op = await c.prepare("fund");
      await c.net.submit(op.unsignedXdr);
      await asBefore(op.opId, { status: "failed", error: "effect not visible on chain" });
    },
  ],
  [
    "it gave to a wallet that sends what it signs",
    async () => {
      const op = await c.prepare("fund");
      expect(c.net.walletSends(hashOf(op))).toBe(true);
      await asBefore(op.opId, {});
    },
  ],
  [
    "it built, and this version sent",
    async () => {
      const op = await c.prepare("fund");
      await asBefore(op.opId, {});
      expect(await said(c.confirm("fund", op))).toMatch(/could not be asked whether it landed/);
    },
  ],
])("the budget does not go in twice after a fund that %s", async (_, before) => {
  await before();
  c.net.tick(10_000);
  expect(await said(c.press("fund"))).toMatch(/^an earlier transaction of this step may still land on Stellar\. Try again in a few minutes/);
  expect(funds()).toBe(1);

  // The nodes are level again, and the next press records the fund that landed.
  Object.assign(c.net, { rpc: 0, horizon: 0 });
  c.net.tick(60_000);
  expect(await said(c.press("fund"))).toMatch(/^fund already confirmed/);
  expect(funds()).toBe(1);
  expect((await c.campaign()).fundedAt).not.toBeNull();
});
