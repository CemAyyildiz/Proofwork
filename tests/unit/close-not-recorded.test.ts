import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaigns, decisions, escrowOps, submissions } from "@/db/schema";
import { CLOSING } from "@/services/escrow-ops";
import { approveWinners } from "@/services/payout";
import { createSubmission } from "@/services/submission";
import { CAMPAIGN, contestOnNet, FUNDER, hashOf, said, type Contest } from "./contest-on-net";

/**
 * A contest nobody has entered yet may be closed before its deadline. The
 * close can land without the app learning of it: the node it asks is behind,
 * the function is cut off after the send, or the wallet sends it by itself.
 * On Stellar the campaign is closed then. It must not take a post or give a
 * prize as if there had been no close, and one press of Close has to record it.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  await c.press("fund");
  c.net.tick(60 * 60_000);
});
afterEach(() => c.leave());

const found = async () => ({ found: true, authorId: "x", latestId: null }) as const;
const submit = () =>
  createSubmission({ campaignSlug: "contest-1", workUrl: "https://x.com/a/status/99" }, { pubkey: Keypair.random().publicKey() }, c.conn, async () => true, async () => null, found, async () => ({ xUserId: "x" }));
/** The posts that came in have passed, and the deadline is over. */
async function judged(): Promise<string[]> {
  const rows = await c.conn.select().from(submissions);
  for (const [i, s] of rows.entries()) {
    await c.conn.update(submissions).set({ status: "decided" }).where(eq(submissions.id, s.id));
    await c.conn.insert(decisions).values({ id: `dec_${i}`, submissionId: s.id, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:${i}` });
  }
  await c.conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
  return rows.map((s) => s.id);
}
const give = (submissionId: string) => approveWinners(CAMPAIGN, [{ submissionId, place: 1 }], { pubkey: FUNDER }, c.net, c.conn, found);

/** The ways there, each leaving the close on the escrow and the campaign open in the records. */
const LANDED: Array<[string, () => Promise<void>]> = [
  ["the page was told to press again in a minute", async () => {
    const op = await c.prepare("close");
    c.net.rpc = 25_000;
    await expect(c.confirm("close", op)).rejects.toThrow(/close transaction landed on Stellar.*press again to record it/);
    c.net.rpc = 0;
  }],
  ["the function was cut off after the send", async () => {
    const op = await c.prepare("close");
    c.net.rpc = 25_000;
    await said(c.confirm("close", op));
    c.net.rpc = 0;
    // What a request that died after its send leaves: the row as it claimed it, without a word.
    await c.conn.update(escrowOps).set({ error: null }).where(eq(escrowOps.kind, "dispute"));
  }],
  ["the function was cut off before it wrote the campaign's own row", async () => {
    await c.press("close");
    await c.conn.update(campaigns).set({ closedAt: null });
  }],
  ["the wallet sent it by itself", async () => {
    expect(c.net.walletSends(hashOf(await c.prepare("close")))).toBe(true);
  }],
];

describe.each(LANDED)("a close that landed: %s", (_, close) => {
  beforeEach(async () => {
    await close();
    expect((await c.net.getEscrow(await c.contractId())).milestones[0]).toMatchObject({ disputed: true });
    // The funder comes back later than "in a minute".
    c.net.tick(6 * 60_000);
  });

  it("is recorded by the next press, also when a post came in meanwhile and the deadline is far", async () => {
    await said(submit());
    await expect(c.prepare("close")).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await c.campaign()).closedAt).not.toBeNull();
  });

  it("no prize is given after it, and the press that records it frees the whole budget", async () => {
    await said(submit());
    for (const id of await judged()) {
      expect(await said(give(id))).toMatch(/already closed on the escrow.*Press Close to record it/);
    }
    expect((await c.net.getEscrow(await c.contractId())).milestones).toHaveLength(1);
    await expect(c.prepare("close")).rejects.toMatchObject({ details: { reason: "confirmed" } });
    await c.press("return");
    expect((await c.net.getEscrow(await c.contractId())).balance).toBe("0");
  });
});

describe("a close that went out and is not recorded", () => {
  // The wallet that sent it by itself is the last of them: nobody here can know of that one.
  it.each(LANDED.slice(0, -1))("keeps posts out until Close is pressed again, however long that takes: %s", async (_, close) => {
    await close();
    c.net.tick(3 * 86_400_000);
    expect(await said(submit())).toBe(CLOSING);
  });

  it("lets them in again once that press found that it never landed", async () => {
    const op = await c.prepare("close");
    c.net.horizon = "down";
    c.net.plan("throw");
    await expect(c.confirm("close", op)).rejects.toThrow(/could not be asked whether it landed/);
    c.net.horizon = 0;
    c.net.tick(6 * 60_000);
    expect(await said(submit())).toBe(CLOSING);
    // The press finds nothing on Stellar and hands out a new transaction, which the funder does not sign.
    await c.prepare("close");
    c.net.tick(6 * 60_000);
    expect(await said(submit())).toBe("done");
  });
});

describe("a close the wallet sent by itself at the last moment, which Horizon does not show yet", () => {
  /** A post came in between: the prepared close holds them up for two minutes only. */
  beforeEach(async () => {
    const op = await c.prepare("close");
    c.net.tick(115_000);
    expect(c.net.walletSends(hashOf(op))).toBe(true);
    c.net.tick(10_000);
    c.net.horizon = 40_000;
    expect(await said(submit())).toBe("done");
  });

  it("the press of Close waits for it, and does not ask for the deadline of a campaign that is closed", async () => {
    expect(await said(c.prepare("close"))).toMatch(/^the escrow already shows this close.*press again to record it/);
    c.net.horizon = 0;
    await expect(c.prepare("close")).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await c.campaign()).closedAt).not.toBeNull();
  });

  it("no prize is given meanwhile", async () => {
    for (const id of await judged()) expect(await said(give(id))).toMatch(/already closed on the escrow/);
    expect((await c.net.getEscrow(await c.contractId())).milestones).toHaveLength(1);
  });
});

/** Somebody closes the escrow with another client. */
const closeElsewhere = () =>
  c.net.elsewhere(async () => {
    const [close] = await c.net.buildDispute(await c.contractId(), FUNDER, [0]);
    await c.net.submit(close!.unsignedXdr);
  });

describe("a close made with another client, after one prepared here was never signed", () => {
  beforeEach(async () => {
    await c.prepare("close");
    c.net.tick(10 * 60_000);
    expect(await said(submit())).toBe("done");
    await closeElsewhere();
  });

  it("is held to the deadline", async () => {
    await c.conn.update(submissions).set({ status: "rejected" });
    expect(await said(c.prepare("close"))).toBe("a winner campaign with submissions closes after its deadline");
    expect((await c.campaign()).closedAt).toBeNull();
  });

  it("takes no prize from the contributors: the funder can still give it", async () => {
    for (const id of await judged()) expect(await said(give(id))).toBe("done");
    expect((await c.net.getEscrow(await c.contractId())).milestones).toHaveLength(2);
  });
});

it("a prize already given before the close landed can still be finished", async () => {
  await c.passed();
  // The prize is added to the escrow, then the node stops answering, so the approval ends half way.
  const append = c.net.appendMilestones.bind(c.net);
  vi.spyOn(c.net, "appendMilestones").mockImplementationOnce(async (...args) => {
    const sent = await append(...args);
    c.net.rpc = "down";
    return sent;
  });
  await said(c.approve());
  c.net.rpc = 0;
  c.net.tick(11 * 60_000);
  // The app has no close of its own.
  await closeElsewhere();
  expect(await said(c.approve())).toBe("done");
});
