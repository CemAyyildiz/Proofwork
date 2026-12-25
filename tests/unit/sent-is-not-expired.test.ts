import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { escrowOps } from "@/db/schema";
import { contestOnNet, hashOf, type Contest } from "./contest-on-net";

/**
 * The funder signs late, and the envelope runs out while Horizon is asked what
 * became of it. "Expired" is said only after a refusal (`refusalOf`): it means
 * that nothing was sent. Said of a send whose answer was lost, it would call a
 * budget that is in the escrow money that never left the wallet.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
});
afterEach(() => c.leave());

it("a send whose answer was lost is not called expired because its envelope ran out while Horizon was asked", async () => {
  c.net.tick(60 * 60_000);
  const op = await c.prepare("fund");
  const { maxTime } = c.net.made.get(hashOf(op))!;
  // Sent 34 seconds before the end. The send times out after 20, it lands after 30, and Horizon is 8 seconds behind.
  c.net.tick(maxTime * 1000 - Date.now() - 34_000);
  c.net.horizon = 8_000;
  c.net.plan("lands-late", 0, 30_000);
  await expect(c.confirm("fund", op)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/was sent, but Stellar does not show it yet/), details: { reason: "unresolved" } });
  expect(Date.now()).toBeGreaterThan(maxTime * 1000);
  expect((await c.net.getEscrow(await c.contractId())).balance).toBe("100");
  expect((await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, "fund")))[0]).toMatchObject({ status: "submitted", error: expect.stringMatching(/does not show it yet/) });

  c.net.horizon = 0;
  await expect(c.prepare("fund")).rejects.toMatchObject({ details: { reason: "confirmed", txHash: hashOf(op) } });
});
