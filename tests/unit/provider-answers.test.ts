import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { escrowOps } from "@/db/schema";
import { TrustlessWorkAdapter } from "@/escrow/trustless-work/adapter";
import { TrustlessWorkClient } from "@/escrow/trustless-work/client";
import { contestOnNet, said, type Contest } from "./contest-on-net";
import { fakeFetch, type FakeReply } from "./fake-fetch";

/**
 * What the provider answered when a step was sent decides what the funder
 * reads: an answer that the transaction was not taken ends the step at once,
 * and one that says nothing about it leaves the step open.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
});
afterEach(() => c.leave());

/** What the app's own adapter makes of this answer to `send-transaction`. */
async function answered(reply: FakeReply, xdr: string): Promise<never> {
  const client = new TrustlessWorkClient("https://tw.test", "k".repeat(20), fakeFetch(() => reply));
  await TrustlessWorkAdapter.prototype.submit.call({ client, passphrase: "Test SDF Network ; September 2015" }, xdr);
  throw new Error("the answer was not noticed");
}
const step = async () => (await c.conn.select().from(escrowOps)).find((o) => o.kind === "fund")!;

describe("a fund that was sent", () => {
  it("stays open when the provider ran into a time limit of its own (HTTP 408), and is recorded once it landed", async () => {
    const send = c.net.submit.bind(c.net);
    vi.spyOn(c.net, "submit").mockImplementationOnce(async (xdr) => {
      c.net.plan("lands-late", 0, 40_000);
      await send(xdr).catch(() => undefined);
      return answered({ status: 408, body: { statusCode: 408, message: "Request Timeout" } }, xdr);
    });
    expect(await said(c.press("fund"))).toMatch(/^the fund transaction was sent, but Stellar does not show it yet/);
    expect((await step()).status).toBe("submitted");
    c.net.tick(60_000);
    expect(await said(c.prepare("fund"))).toMatch(/^fund already confirmed/);
    expect((await c.net.getEscrow(await c.contractId())).balance).toBe("100");
  });

  it("is over at once when the provider says that the network rejected it, and can be pressed again", async () => {
    vi.spyOn(c.net, "submit").mockImplementationOnce((xdr) => answered({ status: 201, body: { status: "FAILED", message: "tx_failed" } }, xdr));
    expect(await said(c.press("fund"))).toBe("Stellar did not take the transaction; nothing was changed. Press again to build a new one");
    expect((await step()).status).toBe("failed");
    expect(await said(c.press("fund"))).toBe("done");
    expect((await c.net.getEscrow(await c.contractId())).balance).toBe("100");
  });
});
