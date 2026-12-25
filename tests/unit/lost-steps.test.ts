import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { escrowOps } from "@/db/schema";
import { closeInFlight, settleLostSteps } from "@/services/escrow-ops";
import { CAMPAIGN, contestOnNet, hashOf, said, type Contest } from "./contest-on-net";

/**
 * The funder signed, and nobody came back to say what became of it: the wallet
 * sent it by itself, or its answer was lost and the tab closed. Every page
 * goes by the records. A close that landed must not take posts for weeks, and
 * one that never landed must not keep them out until somebody presses Close.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
});
afterEach(() => c.leave());

const settle = () => settleLostSteps(c.net, c.conn);
const step = async (opId: string) => (await c.conn.select().from(escrowOps).where(eq(escrowOps.id, opId)))[0]!;
const closing = () => closeInFlight(CAMPAIGN, c.conn);
/** No transaction of the step can land any more, and Horizon's servers have had their time to show it. */
const wait = () => c.net.tick(15 * 60_000);

describe("a close nobody came back to", () => {
  beforeEach(() => c.press("fund"));

  it("that the wallet sent by itself is marked as sent, so no post is taken and Close records it", async () => {
    const op = await c.prepare("close");
    expect(c.net.walletSends(hashOf(op))).toBe(true);
    wait();
    expect(await closing()).toBe(false);

    expect(await settle()).toEqual({ landed: 1, over: 0 });
    expect(await step(op.opId)).toMatchObject({ status: "submitted", error: expect.stringMatching(/^the close transaction landed on Stellar and is not recorded yet\. Press again to record it/) });
    expect(await closing()).toBe(true);
    // The campaign itself is closed by the press, under the rules of a close.
    expect((await c.campaign()).closedAt).toBeNull();
    expect(await said(c.press("close"))).toMatch(/^close already confirmed/);
    expect((await c.campaign()).closedAt).not.toBeNull();
  });

  it("that was sent and never landed is over, and posts are taken again", async () => {
    c.net.plan("throw");
    const op = await c.prepare("close");
    await said(c.confirm("close", op));
    wait();
    expect(await closing()).toBe(true);

    expect(await settle()).toEqual({ landed: 0, over: 1 });
    expect(await step(op.opId)).toMatchObject({ status: "failed", error: expect.stringMatching(/did not get onto Stellar/) });
    expect(await closing()).toBe(false);
    expect(await said(c.press("close"))).toBe("done");
  });

  it("that was only signed changes nothing, not even for the two minutes a new one would", async () => {
    const op = await c.prepare("close");
    wait();
    const before = await step(op.opId);
    expect(await settle()).toEqual({ landed: 0, over: 1 });
    expect(await step(op.opId)).toMatchObject({ status: "intent", error: null, updatedAt: before.updatedAt });
    expect(await closing()).toBe(false);
  });
});

it.each(["deploy", "fund"] as const)("a %s that landed unseen becomes the funder's next step on every page", async (kind) => {
  if (kind === "deploy") {
    await c.leave();
    c = await contestOnNet();
  }
  const op = await c.prepare(kind);
  expect(c.net.walletSends(hashOf(op))).toBe(true);
  wait();
  expect(await settle()).toEqual({ landed: 1, over: 0 });
  expect((await step(op.opId)).status).toBe("submitted");
  expect(await said(c.press(kind))).toMatch(new RegExp(`^${kind} already confirmed`));
});

describe("what is asked of Horizon", () => {
  it("nothing while the transaction can still land, then once, and again only for a new one", async () => {
    const asked = vi.spyOn(c.net, "txSucceeded");
    const times = async () => {
      const before = asked.mock.calls.length;
      await settle();
      return asked.mock.calls.length - before;
    };
    await c.prepare("fund");
    // The transaction lives for two minutes. A server of Horizon may be some minutes behind the others.
    for (const minutes of [1, 9]) {
      c.net.tick(minutes * 60_000);
      expect(await times()).toBe(0);
    }
    wait();
    expect(await times()).toBe(1);
    expect(await times()).toBe(0);
    await c.prepare("fund");
    wait();
    expect(await times()).toBe(1);
  });

  it("nothing about the steps of a campaign that is closed", async () => {
    await c.press("fund");
    await c.press("close");
    await c.conn.update(escrowOps).set({ status: "submitted" });
    wait();
    expect(await settle()).toEqual({ landed: 0, over: 0 });
  });

  it("one that is behind or gives no answer settles nothing: the next run asks again", async () => {
    const op = await c.prepare("fund");
    expect(c.net.walletSends(hashOf(op))).toBe(true);
    wait();
    for (const horizon of ["down", 20 * 60_000] as const) {
      c.net.horizon = horizon;
      expect(await settle()).toEqual({ landed: 0, over: 0 });
      expect((await step(op.opId)).status).toBe("intent");
    }
    c.net.horizon = 0;
    expect(await settle()).toEqual({ landed: 1, over: 0 });
  });
});

it("a run that has already taken half a minute leaves the look-up to the next one", async () => {
  await c.prepare("fund");
  wait();
  const asked = vi.spyOn(c.net, "txSucceeded");
  expect(await settleLostSteps(c.net, c.conn, Date.now() - 30_000)).toEqual({ landed: 0, over: 0 });
  expect(asked).not.toHaveBeenCalled();
  expect(await settle()).toEqual({ landed: 0, over: 1 });
});

describe("a step pressed again while Horizon is being asked about it is left to that press", () => {
  /** Runs the look-up, with a press of Fund budget right after Horizon's answer. */
  async function settleWhilePressed() {
    const ask = c.net.txSucceeded.bind(c.net);
    let pressed: unknown;
    vi.spyOn(c.net, "txSucceeded").mockImplementationOnce(async (hash, o) => {
      const answer = await ask(hash, o);
      pressed = await c.prepare("fund").then(hashOf, (e: Error) => e.message);
      return answer;
    });
    expect(await settle()).toEqual({ landed: 0, over: 0 });
    return pressed;
  }

  it.each([
    ["sent", async (op: Awaited<ReturnType<Contest["prepare"]>>) => {
      c.net.plan("throw");
      await said(c.confirm("fund", op));
    }],
    ["only signed", async () => undefined],
  ])("one that was %s and has a new transaction now, which is looked up in its turn", async (_, before) => {
    const op = await c.prepare("fund");
    await before(op);
    wait();
    const second = await settleWhilePressed();
    expect(await step(op.opId)).toMatchObject({ status: "intent", error: null, payload: { unsignedHash: second } });
    wait();
    expect(await settle()).toEqual({ landed: 0, over: 1 });
  });

  it("one that is recorded now", async () => {
    const op = await c.prepare("fund");
    expect(c.net.walletSends(hashOf(op))).toBe(true);
    wait();
    expect(await settleWhilePressed()).toMatch(/^fund already confirmed/);
    expect(await step(op.opId)).toMatchObject({ status: "confirmed", error: null });
  });
});

it("a release is left to the next press of Release or Close, which records it", async () => {
  await c.press("fund");
  await c.passed(1);
  await c.approve(1);
  expect(c.net.walletSends(hashOf(await c.prepare("release")))).toBe(true);
  wait();
  expect(await settle()).toEqual({ landed: 0, over: 0 });
  expect(await said(c.press("release"))).toMatch(/^release already confirmed/);
});
