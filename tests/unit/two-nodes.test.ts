import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { escrowOps } from "@/db/schema";
import { contestOnNet, said, type Contest, type Step } from "./contest-on-net";

/**
 * The RPC provider answers from several nodes, and one of them can be some
 * ledgers behind the others. One press reads the escrow more than once, so its
 * reads can contradict each other. What the app did itself must not be called
 * somebody else's for it, and a refusal has to say what to do.
 */
const SOMEBODY_ELSE = /outside Proofwork|this app did not record|no record of the transaction/;

let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  c.net.tick(60 * 60_000);
});
afterEach(() => c.leave());

/** The next `reads` reads of the escrow meet a node that is `ms` behind; the ones after them do not. */
function firstReadsBehind(reads: number, ms: number): void {
  const read = c.net.readOnChain.bind(c.net);
  let asked = 0;
  vi.spyOn(c.net, "readOnChain").mockImplementation(async (contractId) => {
    c.net.rpc = (asked += 1) <= reads ? ms : 0;
    try {
      return await read(contractId);
    } finally {
      c.net.rpc = 0;
    }
  });
}

// A press reads the escrow a few times, and any of its reads can be the first that meets a node which is level.
describe.each([1, 2, 3, 4])("the app's own step, on the escrow and not in Horizon yet, with %i reads that do not see it either", (reads) => {
  /** Sends the step while Horizon is 40 seconds behind, then presses again. */
  async function pressedAgain(step: Step): Promise<string> {
    const op = await c.prepare(step);
    c.net.horizon = 40_000;
    await expect(c.confirm(step, op)).rejects.toThrow(/could not be asked whether it landed.*press again/);
    firstReadsBehind(reads, 40_000);
    const answer = await said(c.prepare(step));
    vi.restoreAllMocks();
    c.net.horizon = 0;
    c.net.tick(5 * 60_000);
    return answer;
  }

  it("a fund is not called foreign money that needs a close", async () => {
    expect(await pressedAgain("fund")).not.toMatch(SOMEBODY_ELSE);
    await said(c.prepare("fund"));
    expect((await c.campaign()).fundedAt).not.toBeNull();
  });

  it("a release is not called one made outside Proofwork", async () => {
    await c.press("fund");
    await c.passed();
    await c.approve();
    c.net.tick(60 * 60_000);
    expect(await pressedAgain("release")).not.toMatch(SOMEBODY_ELSE);
  });

  it("a return is not left to the operator's script", async () => {
    await c.press("fund");
    c.net.tick(60 * 60_000);
    await c.press("close");
    c.net.tick(60 * 60_000);
    expect(await pressedAgain("return")).not.toMatch(SOMEBODY_ELSE);
    await said(c.prepare("return"));
    expect((await c.campaign()).remainderTxHash).not.toBeNull();
  });

  it("a close is not recorded for good as made outside Proofwork, without its transaction", async () => {
    await c.press("fund");
    c.net.tick(60 * 60_000);
    await pressedAgain("close");
    await said(c.prepare("close"));
    expect((await c.campaign()).closedAt).not.toBeNull();
    expect((await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, "dispute")))[0]?.txHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("a prize the first node shows and the next one does not", () => {
  beforeEach(async () => {
    await c.press("fund");
    await c.passed();
    c.net.tick(60 * 60_000);
  });
  const COME_BACK = /^the payout for s1 is on Stellar, but the escrow does not show it yet\. Reload the page in a minute and press again to go on from there$/;
  const NOTHING_BUILT = "the escrow does not show the approval of s1 yet, so nothing was built. Reload the page in a minute and press Release again";

  it("an approval says so and what to do, and goes through at the next press", async () => {
    // Every second read meets a node two ledgers behind.
    c.net.rpc = 10_000;
    c.net.rpcEvery = 2;
    expect(await said(c.approve())).toMatch(COME_BACK);
    c.net.rpc = 0;
    expect(await said(c.approve())).toBe("done");
  });

  it("a release right after the approval does not call the prize another one's", async () => {
    await c.approve();
    c.net.rpc = 40_000;
    expect(await said(c.prepare("release"))).toBe(NOTHING_BUILT);
    c.net.rpc = 0;
    expect(await said(c.prepare("release"))).toBe("done");
  });

  it("nor does it ask to leave it out of a selection: it only has to wait", async () => {
    await c.approve();
    await c.passed(2);
    await c.approve(2);
    c.net.rpc = 40_000;
    expect(await said(c.prepare("release"))).toBe(NOTHING_BUILT);
  });
});

describe("a platform step whose first try failed and whose second one landed without a reply", () => {
  beforeEach(async () => {
    await c.press("fund");
    await c.passed();
    c.net.tick(60 * 60_000);
  });

  // The run sends the append (0), the delivery (1) and the approval (2).
  it.each([
    ["mark_delivered", 1],
    ["approve", 2],
  ] as const)("%s is recorded with a transaction that is on Stellar, or with none", async (kind, nth) => {
    c.net.plan("accept-without-effect", nth);
    await said(c.approve());
    const [failed] = ((await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, kind)))[0]?.payload as { sent: string[] }).sent;
    c.net.tick(60_000);
    // Both servers fall behind: the next try lands, and nobody can say so yet.
    c.net.horizon = 45_000;
    c.net.rpc = 30_000;
    await expect(c.approve()).rejects.toThrow("the payout for s1 is on the escrow, but the next step of its approval is not confirmed yet. Reload the page in a minute and press again to go on from there");
    // Pressed again. The two reads that plan the run still meet the node that is behind.
    firstReadsBehind(2, 30_000);
    expect(await said(c.approve())).toBe("done");
    const [done] = await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, kind));
    expect(done?.status).toBe("confirmed");
    expect(failed).toMatch(/^[0-9a-f]{64}$/);
    expect(done?.txHash).not.toBe(failed);
    // "": known to be done, its transaction not known.
    expect(["", ...c.net.landings.map((l) => l.hash)]).toContain(done?.txHash);
  });
});
