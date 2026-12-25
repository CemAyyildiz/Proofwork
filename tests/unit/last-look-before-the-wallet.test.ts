import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaigns, submissions } from "@/db/schema";
import { abandonCampaign } from "@/services/campaign";
import { CAMPAIGN, contestOnNet, FUNDER, said, type Contest } from "./contest-on-net";
import { otherServer } from "./other-server";

/**
 * Two requests at once on two servers. The one that holds the campaign's lock writes what stands against the other's
 * step, and commits. A wallet may send what it signs by itself, so the last look before a transaction is handed out
 * has to come after that commit: it takes the same lock.
 */
vi.mock("@/db/advisory-lock", async (original) => (await import("./other-server")).beside(original));

let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
});
afterEach(async () => {
  otherServer.does = null;
  await c.leave();
});

const givenUp = () => c.conn.update(campaigns).set({ closedAt: new Date() });
const postCameIn = () =>
  c.conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: CAMPAIGN, contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/1", postId: "1", xUserId: "x1" });
const approvalStarted = () => c.conn.update(campaigns).set({ payoutLockUntil: new Date(Date.now() + 60_000) });

describe("a transaction that was built while another request changed the campaign is not handed to the wallet", () => {
  it("no fund for a campaign that was given up meanwhile", async () => {
    otherServer.does = givenUp;
    expect(await said(c.prepare("fund"))).toBe("campaign is closed");
  });

  it.each([
    ["a post that came in", postCameIn, "1 submission(s) still in review; decide them first"],
    ["an approval that started", approvalStarted, "payout run in progress"],
  ] as const)("no close over %s meanwhile", async (_what, writes, answer) => {
    await c.press("fund");
    await c.conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) });
    otherServer.does = writes;
    expect(await said(c.prepare("close"))).toBe(answer);
  });
});

it("a campaign whose fund was handed out first is not given up", async () => {
  await c.prepare("fund");
  expect(await said(abandonCampaign(CAMPAIGN, { pubkey: FUNDER }, c.net, c.conn))).toBe("your wallet was given a fund transaction a moment ago and could still send it. Try again in a few minutes, when it can no longer land");
});
