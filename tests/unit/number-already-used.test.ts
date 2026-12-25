import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Contest, contestOnNet, FUNDER, said } from "./contest-on-net";

/**
 * Stellar refused the transaction over its sequence number: that number is
 * used, so this one is in no ledger and can never be in one. Horizon and the
 * RPC node are level with the network all the time here. The next press can
 * build a new one at once, as it did in the live version.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
});
afterEach(() => c.leave());

/** What the presses say from now on, up to the one that goes through or for five minutes. */
async function pressUntilDone(step: "fund" | "release"): Promise<string[]> {
  const from = Date.now();
  const answers: string[] = [];
  while (Date.now() - from < 5 * 60_000) {
    const answer = await said(c.press(step));
    answers.push(`${Math.round((Date.now() - from) / 1000)} s: ${answer}`);
    if (answer === "done") break;
    c.net.tick(20_000);
  }
  return answers;
}

describe("a transaction Stellar refused over its sequence number", () => {
  it("does not hold the next press up: a release built by a node that does not show the release before it yet", async () => {
    await c.press("fund");
    for (const n of [1, 2]) await c.passed(n);
    for (const n of [1, 2]) await c.approve(n);
    await c.press("release");
    const op = await c.net.oneNumberBehind(FUNDER, () => c.prepare("release"));
    expect(await said(c.confirm("release", op))).toMatch(/^Stellar did not take the transaction/);
    c.net.tick(5_000);
    expect(await pressUntilDone("release")).toEqual([expect.stringMatching(/s: done$/)]);
    expect(c.net.landings.filter((l) => l.kind === "release")).toHaveLength(2);
  });

  it("nor a fund, when the wallet paid somebody else while it was open", async () => {
    const op = await c.prepare("fund");
    c.net.pays(FUNDER);
    expect(await said(c.confirm("fund", op))).toMatch(/^Stellar did not take the transaction/);
    c.net.tick(5_000);
    expect(await pressUntilDone("fund")).toEqual([expect.stringMatching(/s: done$/)]);
    expect((await c.net.getEscrow(await c.contractId())).balance).toBe("100");
  });
});

describe("a fund that landed, while the RPC node and one of Horizon's servers do not show it yet", () => {
  beforeEach(async () => {
    c.net.tick(60 * 60_000);
    const op = await c.prepare("fund");
    c.net.horizon = "down";
    c.net.plan("landed-then-throw");
    expect(await said(c.confirm("fund", op))).toMatch(/could not be asked whether it landed/);
    c.net.horizon = 0;
    c.net.rpc = 10 * 60_000;
    vi.spyOn(c.net, "txSucceeded").mockResolvedValue(false);
  });

  it.each([
    ["another server names it as the one that used its number", () => undefined, /^the fund transaction landed on Stellar, but the escrow does not show it yet/],
    ["none of them says yet which one used its number", () => void vi.spyOn(c.net, "usedNumber").mockResolvedValue(null), /may still land on Stellar\. Try again in a few minutes/],
  ])("is not followed by a second one: %s", async (_, servers, answer) => {
    servers();
    expect(await said(c.press("fund"))).toMatch(answer);
    vi.restoreAllMocks();
    c.net.rpc = 0;
    expect(await said(c.press("fund"))).toMatch(/^fund already confirmed/);
    expect(c.net.landings.filter((l) => l.kind === "fund")).toHaveLength(1);
  });
});
