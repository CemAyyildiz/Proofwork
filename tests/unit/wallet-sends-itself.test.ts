import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { escrowOps, payouts } from "@/db/schema";
import { contestOnNet, hashOf, said, type Contest, type Step } from "./contest-on-net";

/**
 * Some wallets send what they sign, instead of or besides giving it back. The
 * app then finds the transaction by the hash it handed out, so it must not
 * forget one: not when the button is pressed twice, and not while Horizon and
 * the RPC node have yet to show it. An effect nobody can name would be taken
 * for somebody else's, and a fund that is not looked up would go in twice.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
});
afterEach(() => c.leave());

const ORDER: Step[] = ["deploy", "fund", "release", "close", "return"];
/** Everything before `step` is done. */
async function upTo(step: Step): Promise<void> {
  for (const before of ORDER.slice(0, ORDER.indexOf(step))) {
    if (before === "release") {
      await c.passed();
      await c.approve();
    }
    await c.press(before);
  }
  if (step === "release") {
    await c.passed();
    await c.approve();
  }
}
/** The records hold `step`, with the transaction that did it. */
async function recorded(step: Step, hash: string): Promise<void> {
  const row = await c.campaign();
  const kind = step === "close" ? "dispute" : step === "return" ? "withdraw_remaining" : step;
  expect((await c.conn.select().from(escrowOps)).filter((o) => o.kind === kind)).toMatchObject([{ status: "confirmed", txHash: hash }]);
  // Two deploys are two escrows: the recorded one has to be the one that is on Stellar.
  if (step === "deploy") expect(row.escrowContractId).toBe(c.net.landings.find((l) => l.hash === hash)?.contractId);
  if (step === "fund") expect(row.fundedAt).not.toBeNull();
  if (step === "release") expect(await c.conn.select().from(payouts)).toMatchObject([{ status: "released", releaseTxHash: hash }]);
  if (step === "close") expect(row.closedAt).not.toBeNull();
  if (step === "return") expect(row.remainderTxHash).toBe(hash);
}

describe("a button pressed twice, and the wallet sends the first of the two transactions by itself", () => {
  it.each(ORDER)("%s: the next press records it", async (step) => {
    await upTo(step);
    const first = hashOf(await c.prepare(step));
    c.net.tick(20_000);
    await c.prepare(step);
    expect(c.net.walletSends(first)).toBe(true);
    c.net.tick(5 * 60_000);
    await expect(c.prepare(step)).rejects.toMatchObject({ details: { reason: "confirmed", txHash: first } });
    await recorded(step, first);
  });

  it("the page that still holds the first one reads what became of it", async () => {
    await upTo("fund");
    const first = await c.prepare("fund");
    c.net.tick(20_000);
    await c.prepare("fund");
    await expect(c.confirm("fund", first)).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringMatching(/newer transaction .*press the button again/) });
    expect((await c.net.getEscrow(await c.contractId())).balance).toBe("0");
  });

  it("while it can still land, the campaign is not given up; what was never sent holds nothing up afterwards", async () => {
    await upTo("fund");
    await c.prepare("fund");
    c.net.tick(20_000);
    await c.prepare("fund");
    const { abandonCampaign, fundSubmitted } = await import("@/services/campaign");
    const { FUNDER, CAMPAIGN } = await import("./contest-on-net");
    const abandon = () => abandonCampaign(CAMPAIGN, { pubkey: FUNDER }, c.net, c.conn);
    await expect(abandon()).rejects.toThrow(/your wallet .* could still send it/);
    // Handed out is not sent: the page keeps no button on for it.
    expect(await fundSubmitted(CAMPAIGN, c.conn)).toBe(false);
    c.net.tick(5 * 60_000);
    expect((await abandon()).closedAt).toBeInstanceOf(Date);
  });
});

describe("the wallet sent the transaction by itself while Horizon and the RPC node are 25 seconds behind", () => {
  beforeEach(() => c.net.tick(60 * 60_000));

  it("the next press does not take the budget out of the funder's wallet a second time", async () => {
    await upTo("fund");
    const first = await c.prepare("fund");
    c.net.horizon = 25_000;
    c.net.rpc = 25_000;
    expect(c.net.walletSends(hashOf(first))).toBe(true);
    c.net.tick(5_000);
    // The page said that the wallet gave no signature back, so the funder presses again and signs.
    await said(c.press("fund"));
    expect((await c.net.getEscrow(await c.contractId())).balance).toBe("100");
    c.net.horizon = 0;
    c.net.rpc = 0;
    c.net.tick(60_000);
    await said(c.prepare("fund"));
    await recorded("fund", hashOf(first));
  });

  it("nor is a second escrow deployed", async () => {
    const first = await c.prepare("deploy");
    c.net.horizon = 25_000;
    c.net.rpc = 25_000;
    expect(c.net.walletSends(hashOf(first))).toBe(true);
    c.net.tick(5_000);
    await said(c.press("deploy"));
    expect(c.net.landings.filter((l) => l.kind === "deploy")).toHaveLength(1);
    c.net.horizon = 0;
    c.net.rpc = 0;
    c.net.tick(60_000);
    await said(c.prepare("deploy"));
    await recorded("deploy", hashOf(first));
  });

  it("one that is still in the wallet is not forgotten when the next is built by a node that is behind", async () => {
    await upTo("fund");
    c.net.pays("G_FUNDER");
    const first = await c.prepare("fund");
    // That node hands out a number which is used already: nothing can land with it, and the first one still can.
    const second = await c.net.oneNumberBehind("G_FUNDER", () => c.prepare("fund"));
    expect(c.net.walletSends(hashOf(second))).toBe(false);
    expect(c.net.walletSends(hashOf(first))).toBe(true);
    c.net.tick(60_000);
    await said(c.prepare("fund"));
    await recorded("fund", hashOf(first));
  });

  it("another payment from the same account does not hold the next press up", async () => {
    await upTo("fund");
    const first = await c.prepare("fund");
    // Its number is used by a payment that has nothing to do with the campaign, so the first can never land.
    c.net.pays("G_FUNDER");
    c.net.tick(10_000);
    expect(c.net.walletSends(hashOf(first))).toBe(false);
    await c.press("fund");
    expect((await c.net.getEscrow(await c.contractId())).balance).toBe("100");
    expect((await c.campaign()).fundedAt).not.toBeNull();
  });
});

describe("the wallet sent the transaction and gave it back signed", () => {
  const SOMEBODY_ELSE = /outside Proofwork|this app did not record|no record of the transaction/;

  it.each(ORDER)("%s: it is not called somebody else's, and is recorded at the next press at the latest", async (step) => {
    await upTo(step);
    const op = await c.prepare(step);
    expect(c.net.walletSends(hashOf(op))).toBe(true);
    const answer = await said(c.confirm(step, op));
    expect(answer).not.toMatch(SOMEBODY_ELSE);
    expect(answer).toMatch(/^done$|again/);
    c.net.tick(60_000);
    await said(c.prepare(step));
    await recorded(step, hashOf(op));
  });
});
