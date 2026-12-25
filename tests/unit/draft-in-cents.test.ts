import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaigns } from "@/db/schema";
import { shortfall } from "@/domain/prizes";
import { fromStroops, twStroops } from "@/escrow/amount";
import type { MilestoneInput } from "@/escrow/port";
import { contestOnNet, said, type Contest } from "./contest-on-net";

/**
 * A budget in cents can reach the escrow one stroop short of its prizes, so a
 * new campaign with such a budget is refused (`shortfall`). This one was saved
 * on the live version, before that rule, and is still a draft: 0.41 USDC for
 * prizes of 0.21 and 0.2.
 */
const BUDGET = "0.41";
const PRIZES = ["0.21", "0.2"];
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.conn.update(campaigns).set({ budget: BUDGET, prizes: PRIZES, rewardAmount: PRIZES[0]! });
});
afterEach(() => c.leave());

/** What Trustless Work writes on chain if it cuts off what floating point leaves below a whole stroop. */
const cut = (amount: string) => fromStroops(twStroops(amount).reduce((a, b) => (a < b ? a : b)));
function providerCuts(): void {
  const fund = c.net.buildFund.bind(c.net);
  vi.spyOn(c.net, "buildFund").mockImplementation((id, signer, amount, roles) => fund(id, signer, cut(amount), roles));
  const append = c.net.appendMilestones.bind(c.net);
  vi.spyOn(c.net, "appendMilestones").mockImplementation((id, milestones: MilestoneInput[], ...rest) => append(id, milestones.map((m) => ({ ...m, amount: cut(m.amount) })), ...rest));
}

describe("a draft from before the rule for budgets in cents", () => {
  it("is not deployed, as no new campaign like it can be created", async () => {
    expect(shortfall(BUDGET, PRIZES)).toMatch(/^make the budget 0\.01 USDC larger/);
    expect(await said(c.press("deploy"))).toMatch(/can no longer be deployed or funded/);
  });

  it("does not lock its budget where its last winner cannot be paid", async () => {
    providerCuts();
    if ((await said(c.press("deploy"))) !== "done") return;
    await c.press("fund");
    await c.passed(1);
    await c.passed(2);
    await c.approve(1);
    await c.press("release");
    expect(await said(c.approve(2))).toBe("done");
  });
});
