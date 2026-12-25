import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { escrowOps } from "@/db/schema";
import { stepSent } from "@/domain/campaign-status";
import { deploySubmitted, funderUsage, submissionCountsFor } from "@/services/campaign";
import { closeInFlight, settleLostSteps } from "@/services/escrow-ops";
import { CAMPAIGN, contestOnNet, FUNDER, said, type Contest } from "./contest-on-net";

/**
 * A transaction was sent and Stellar did not show it. The funder presses
 * again, as the page says, and closes the wallet's window: the row now carries
 * a transaction that was never sent, and the one before it is still open. The
 * step stays "sent" everywhere until somebody has looked that one up.
 */
let c: Contest;
beforeEach(async () => { c = await contestOnNet(); });
afterEach(() => c.leave());

const STEPS = ["deploy", "fund", "close"] as const;
const says = async () => ({
  sent: (await submissionCountsFor([CAMPAIGN], c.conn)).get(CAMPAIGN)!.escrow.sent,
  deploying: await deploySubmitted(CAMPAIGN, c.conn),
  counted: await funderUsage(FUNDER, c.conn),
  closing: await closeInFlight(CAMPAIGN, c.conn),
});

describe("a step that was sent, and pressed again without a signature", () => {
  it.each(STEPS)("stays sent until the job has looked it up: %s", async (step) => {
    for (const before of STEPS.slice(0, STEPS.indexOf(step))) await c.press(before);
    c.net.plan("throw");
    expect(await said(c.press(step))).toMatch(/^the \w+ transaction was sent, but Stellar does not show it yet/);
    await c.prepare(step);
    const kind = step === "close" ? "dispute" : step;
    const row = async () => (await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, kind)))[0]!;
    expect(await row()).toMatchObject({ status: "intent", payload: { earlier: [{ unsignedHash: expect.any(String) }] } });

    const open = { sent: step, deploying: true, counted: { openCampaigns: 1, openBudget: "100" }, closing: step === "close" };
    expect(await says()).toEqual(open);
    // None of its transactions can land any more, and nobody has asked yet.
    c.net.tick(8 * 60_000);
    expect(await says()).toEqual(open);

    c.net.tick(8 * 60_000);
    expect(await settleLostSteps(c.net, c.conn)).toEqual({ landed: 0, over: 1 });
    expect(stepSent(await row())).toBe(false);
    const deployed = step !== "deploy";
    expect(await says()).toEqual({ sent: null, deploying: deployed, counted: { openCampaigns: deployed ? 1 : 0, openBudget: deployed ? "100" : "0" }, closing: false });
  });
});

describe("stepSent", () => {
  const sent = { unsignedHash: "a" };
  const handed = { unsignedHash: "b", handed: true };
  it.each([
    ["submitted", {}, true],
    ["submitted", { lookedUp: true }, true],
    ["confirmed", {}, true],
    ["intent", {}, false],
    ["intent", { earlier: [handed] }, false],
    ["intent", { earlier: [handed, sent] }, true],
    ["intent", { earlier: [sent], lookedUp: true }, false],
    ["failed", {}, false],
    ["failed", { earlier: [sent] }, true],
    ["failed", { earlier: [sent], lookedUp: true }, false],
  ] as const)("%s %j: %s", (status, payload, is) => expect(stepSent({ status, payload })).toBe(is));
});
