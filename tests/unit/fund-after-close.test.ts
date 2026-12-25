import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contestOnNet, FUNDER, said, type Contest } from "./contest-on-net";

/**
 * A campaign that was never funded is closed on its escrow to get back money
 * somebody sent there. A budget that goes in after that can pay nobody: it
 * only comes back with the return, less the escrow's fee. So no fund is built
 * or sent once a close is on its way or on the escrow, whoever made it.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  c.net.gift(await c.contractId(), "5");
  c.net.tick(60 * 60_000);
});
afterEach(() => c.leave());

const balance = async () => (await c.net.getEscrow(await c.contractId())).balance;
/** Somebody closes the escrow with another client: the platform's own key may do that as well as the funder's. */
const closeElsewhere = (by: string) =>
  c.net.elsewhere(async () => {
    const [close] = await c.net.buildDispute(await c.contractId(), by, [0]);
    await c.net.submit(close!.unsignedXdr);
  });
const CLOSING = /^campaign is closing: a close was prepared or sent for it\. Press Close to finish it, or try again in a few minutes if you did not sign it$/;
const CLOSED = /^the escrow of this campaign is already closed on Stellar, so it takes no budget\. Create the campaign again as a new one$/;

describe("a close of the app's own", () => {
  it("prepared in another tab: the fund waits until it can no longer be sent", async () => {
    await c.prepare("close");
    expect(await said(c.prepare("fund"))).toMatch(CLOSING);
    c.net.tick(10 * 60_000);
    await c.press("fund");
    expect((await c.campaign()).fundedAt).not.toBeNull();
  });

  it("sent and not recorded: no fund goes in, also while the node that is asked does not show the close", async () => {
    const op = await c.prepare("close");
    c.net.rpc = 25_000;
    await expect(c.confirm("close", op)).rejects.toThrow(/close transaction landed on Stellar.*press again to record it/);
    expect(await said(c.prepare("fund"))).toMatch(CLOSING);
    c.net.rpc = 0;
    c.net.tick(24 * 60 * 60_000);
    expect(await said(c.prepare("fund"))).toMatch(CLOSING);
    expect(await balance()).toBe("5");
    // The press the page asks for records it, and the money goes back.
    await expect(c.prepare("close")).rejects.toMatchObject({ details: { reason: "confirmed" } });
    await c.press("return");
    expect(await balance()).toBe("0");
  });
});

describe("a close made with another client", () => {
  it("no fund is built", async () => {
    await closeElsewhere(FUNDER);
    expect(await said(c.prepare("fund"))).toMatch(CLOSED);
  });

  it("a fund that was built before it is not sent", async () => {
    const fund = await c.prepare("fund");
    await closeElsewhere("G_ADMIN");
    await expect(c.confirm("fund", fund)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(CLOSED), details: { sent: false } });
    expect(await balance()).toBe("5");
  });
});
