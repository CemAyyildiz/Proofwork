import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaigns } from "@/db/schema";
import { shortfall } from "@/domain/prizes";
import { fromStroops, toStroops, twStroops } from "@/escrow/amount";
import type { MilestoneInput } from "@/escrow/port";
import { contestOnNet, said, type Contest } from "./contest-on-net";

/**
 * If Trustless Work cuts off what floating point leaves below a whole stroop,
 * it cuts the budget and each prize alike (`paysAllCut`). A budget that passes
 * `shortfall` then holds enough for all of its prizes, in whatever order they
 * are given and released.
 */
const BUDGET = "94.57";
const PRIZES = ["59", "20.24", "15.33"];
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.conn.update(campaigns).set({ budget: BUDGET, prizes: PRIZES, rewardAmount: PRIZES[0]! });
});
afterEach(() => c.leave());

const cut = (amount: string) => fromStroops(twStroops(amount).reduce((a, b) => (a < b ? a : b)));
function providerCuts(): void {
  const fund = c.net.buildFund.bind(c.net);
  vi.spyOn(c.net, "buildFund").mockImplementation((id, signer, amount, roles) => fund(id, signer, cut(amount), roles));
  const append = c.net.appendMilestones.bind(c.net);
  vi.spyOn(c.net, "appendMilestones").mockImplementation((id, milestones: MilestoneInput[], ...rest) => append(id, milestones.map((m) => ({ ...m, amount: cut(m.amount) })), ...rest));
}

describe("a budget that arrived too short for its last prize, funded before the rule", () => {
  it("does not take the last place, which nobody could release and which would keep the campaign from closing", async () => {
    await c.press("deploy");
    // 0.41 USDC arrives as 0.4099999, and prizes of 0.21 and 0.2 are written in full.
    await c.conn.update(campaigns).set({ budget: "0.41", prizes: ["0.21", "0.2"], rewardAmount: "0.21", fundedAt: new Date() });
    c.net.gift(await c.contractId(), cut("0.41"));
    providerCuts();
    for (const n of [1, 2]) await c.passed(n);
    await c.approve(1);
    expect(await said(c.approve(2))).toBe("escrow balance 0.4099999 cannot cover 0.2 more in rewards");
    await c.press("release");
    expect(await said(c.press("close"))).toBe("done");
  });
});

describe("a budget in cents that passes the rule", () => {
  it("still pays the last place when another prize was released before", async () => {
    expect(shortfall(BUDGET, PRIZES)).toBeNull();
    expect(PRIZES.reduce((sum, p) => sum + toStroops(cut(p)), 0n)).toBe(toStroops(cut(BUDGET)));
    providerCuts();
    await c.press("deploy");
    await c.press("fund");
    for (const n of [1, 2, 3]) await c.passed(n);
    await c.approve(1);
    await c.approve(3);
    await c.press("release");
    // The first prize is paid and the third approved. The escrow holds exactly the third and the second.
    expect(await said(c.approve(2))).toBe("done");
  });
});
