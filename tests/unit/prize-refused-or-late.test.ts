import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { escrowOps } from "@/db/schema";
import { contestOnNet, said, type Contest } from "./contest-on-net";

/** Giving a prize is a transaction of the platform's own. What the funder reads, and what the records keep, when it goes wrong. */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  await c.press("fund");
  await c.passed(1);
});
afterEach(() => c.leave());
const append = async () => (await c.conn.select().from(escrowOps)).find((o) => o.kind === "append_milestones")!;

describe("a prize that is put on the escrow", () => {
  it("was taken by the provider and refused by the contract in its ledger: said in words, and it can be given again", async () => {
    c.net.plan("accept-without-effect");
    vi.spyOn(c.net, "txFailed").mockResolvedValueOnce(true);
    expect(await said(c.approve(1))).toBe("Stellar did not take the transaction; nothing was changed");
    expect(await append()).toMatchObject({ status: "failed", error: "Stellar did not take the transaction; nothing was changed" });
    expect(await said(c.approve(1))).toBe("done");
  });

  it("landed from an earlier press while a later one was refused: the records name the one that landed", async () => {
    c.net.plan("lands-late", 0, 100_000);
    expect(await said(c.approve(1))).toMatch(/was sent, but Stellar does not show it yet/);
    const first = [...c.net.made.values()].find((m) => m.kind === "append")!;
    // Pressed again. Its look finds nothing, and the first one lands before the second is sent: both have the same number.
    const build = c.net.appendMilestones.bind(c.net);
    vi.spyOn(c.net, "appendMilestones").mockImplementationOnce((id, wanted, roles, beforeSend, check) =>
      build(id, wanted, roles, async (...args) => {
        await beforeSend?.(...args);
        c.net.tick(120_000);
      }, check));
    c.net.tick(30_000);
    await said(c.approve(1));
    const row = await append();
    expect(c.net.landings.filter((l) => l.kind === "append").map((l) => l.hash)).toEqual([first.hash]);
    expect(row).toMatchObject({ status: "confirmed", txHash: first.hash });
  });
});
