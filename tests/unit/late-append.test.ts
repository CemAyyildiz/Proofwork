import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, payouts, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveForPayout, approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { prepareRemainderReturn } from "@/services/remainder-op";
import type { PostAuthorReader } from "@/services/submission";
import { asOwner, makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * An approval puts its prizes on the escrow with one transaction, and the app
 * may not learn what became of it: the reply is lost and it lands a minute
 * later, or it landed and the node the app reads is behind. Whatever is
 * pressed next, one place goes to one post, the records name the place the
 * escrow names, and no campaign is closed over a prize that is still open.
 */
const FUNDER = "G_FUNDER";
const RESOLVER = "G_DR";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const funder = { pubkey: FUNDER };
const CAMPAIGN = "cmp_w";
const live: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;
let contractId: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await close();
});

/** A funded campaign past its deadline with three posts that passed. */
async function start(prizes: string[] | null, reward = prizes?.[0] ?? "50"): Promise<void> {
  await conn.insert(campaigns).values({
    id: CAMPAIGN, slug: "contest-1", title: "Contest", brief: "A brief long enough to pass validation.", rewardAmount: reward, prizes, budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER,
  });
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  ({ contractId } = await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn));
  const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  for (const n of [1, 2, 3]) {
    await conn.insert(submissions).values({ id: `sub_${n}`, shortId: `s${n}`, campaignId: CAMPAIGN, contributorPubkey: `G_C${n}`, workUrl: `https://x.com/a/status/${n}`, status: "decided" });
    await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: `sub_${n}`, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:s${n}` });
  }
  await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
}

const award = (submission: string, place: number, post = live) => approveWinners(CAMPAIGN, [{ submissionId: submission, place }], funder, escrow, conn, post);
/** The reward lines on the escrow, without their links. */
const lines = async () => (await escrow.getEscrow(contractId)).milestones.slice(1).map((m) => m.description.replace(/ https.*/, ""));
const recorded = async () => (await conn.select().from(payouts).orderBy(payouts.submissionId)).map((p) => `${p.submissionId} #${p.place}`);
/** X is asked between the plan's read of the escrow and the append: the earlier transaction lands just then. */
const landsMeanwhile: PostAuthorReader = async (id) => {
  escrow.landLate();
  return live(id);
};
async function releaseAll(): Promise<void> {
  for (;;) {
    const [op] = await prepareReleaseOp(CAMPAIGN, ["sub_1", "sub_2", "sub_3"], funder, escrow, conn);
    if (!op) return;
    await confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, funder, escrow, conn);
  }
}
async function closeCampaign(): Promise<void> {
  const op = await prepareClose(CAMPAIGN, funder, escrow, conn);
  await confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, funder, escrow, conn);
}
/** Past the life of every transaction sent so far. */
const later = (minutes = 5) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + minutes * 60_000 });

describe("an approval that lands late, and another one for the same place", () => {
  beforeEach(() => start(["50", "30", "20"]));

  it("is refused when the first lands between the check and the append: one place, one post", async () => {
    escrow.failNextServerOp("lands-late");
    await expect(award("sub_1", 1)).rejects.toThrow(/was sent, but Stellar does not show it yet/);
    await expect(award("sub_2", 1, landsMeanwhile)).rejects.toThrow("place 1 is already given to s1");
    expect(await lines()).toEqual(["s1 #1"]);
    expect(await recorded()).toEqual([]);
  });

  it("is refused when the plan was read from a node that does not show the first yet", async () => {
    // One read for the effect, ten while waiting, then the plan of the second press.
    escrow.lag = 12;
    await expect(award("sub_1", 1)).rejects.toMatchObject({ details: { reason: "unresolved" } });
    escrow.lag = 0;
    await expect(award("sub_2", 1)).rejects.toThrow("place 1 is already given to s1");
    expect(await lines()).toEqual(["s1 #1"]);
  });

  it("goes through when the first never landed, and the first is then refused by its sequence number", async () => {
    escrow.failNextServerOp("lands-late");
    await expect(award("sub_1", 1)).rejects.toThrow(/was sent, but Stellar does not show it yet/);
    await award("sub_2", 1);
    expect(escrow.landLate()).toBe(0);
    expect(await lines()).toEqual(["s2 #1"]);
  });

  it("the campaign can still be paid out and closed in the app", async () => {
    escrow.failNextServerOp("lands-late");
    await expect(award("sub_1", 1)).rejects.toThrow(/was sent, but Stellar does not show it yet/);
    await expect(award("sub_2", 1, landsMeanwhile)).rejects.toThrow();
    // The close finds the open prize and its record; the funder finishes it.
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT" });
    await award("sub_1", 1);
    await releaseAll();
    await closeCampaign();
    expect(await recorded()).toEqual(["sub_1 #1"]);
  });
});

describe("a post given another place while its first approval is on its way", () => {
  beforeEach(() => start(["50", "50"]));

  it.each<[string, () => Promise<unknown>]>([
    ["the first lands between the check and the append", async () => {
      escrow.failNextServerOp("lands-late");
      await expect(award("sub_1", 1)).rejects.toThrow(/was sent, but Stellar does not show it yet/);
      return award("sub_1", 2, landsMeanwhile);
    }],
    ["the plan was read from a node that does not show the first yet", async () => {
      escrow.lag = 12;
      await expect(award("sub_1", 1)).rejects.toMatchObject({ details: { reason: "unresolved" } });
      escrow.lag = 0;
      return award("sub_1", 2);
    }],
  ])("%s: it keeps the place the escrow names, and the other place can be given", async (_, press) => {
    await expect(press()).rejects.toThrow("s1 already holds place 1");
    expect(await lines()).toEqual(["s1 #1"]);
    await award("sub_1", 1);
    await award("sub_2", 2);
    expect(await lines()).toEqual(["s1 #1", "s2 #2"]);
    expect(await recorded()).toEqual(["sub_1 #1", "sub_2 #2"]);
  });

  it("says the same when the two places pay different prizes", async () => {
    await conn.update(campaigns).set({ prizes: ["60", "40"] });
    escrow.failNextServerOp("lands-late");
    await expect(award("sub_1", 1)).rejects.toThrow(/was sent, but Stellar does not show it yet/);
    await expect(award("sub_1", 2, landsMeanwhile)).rejects.toThrow("s1 already holds place 1");
  });
});

describe("an older campaign that pays every post the same", () => {
  it("never puts more rewards on the escrow than it can pay", async () => {
    await start(null, "50");
    escrow.failNextServerOp("lands-late");
    await expect(approveForPayout(CAMPAIGN, ["sub_1"], funder, escrow, conn, live)).rejects.toThrow(/was sent, but Stellar does not show it yet/);
    await expect(approveForPayout(CAMPAIGN, ["sub_2", "sub_3"], funder, escrow, conn, landsMeanwhile)).rejects.toThrow(/cannot cover/);
    expect(await lines()).toEqual(["s1"]);
  });
});

describe("a close while an approval is still on its way", () => {
  beforeEach(() => start(["60", "40"]));

  /** Finishes the prize, pays it, closes, and gets the rest back. */
  async function finish(): Promise<void> {
    await award("sub_1", 1);
    await releaseAll();
    await closeCampaign();
    await expect(prepareRemainderReturn(CAMPAIGN, { pubkey: RESOLVER }, escrow, conn)).resolves.toMatchObject({ amount: "40" });
  }

  it("waits while the approval can still land, and then finds the prize it made", async () => {
    escrow.failNextServerOp("lands-late");
    await expect(award("sub_1", 1)).rejects.toThrow(/was sent, but Stellar does not show it yet/);
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ message: expect.stringMatching(/approval sent .* may still .*few minutes/), details: { reason: "unresolved" } });
    escrow.landLate();
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toThrow(/s1 .*approve/);
    await finish();
  });

  it("goes on once the approval can no longer land", async () => {
    escrow.failNextServerOp("lands-late");
    await expect(award("sub_1", 1)).rejects.toThrow(/was sent, but Stellar does not show it yet/);
    later();
    await closeCampaign();
    await expect(prepareRemainderReturn(CAMPAIGN, { pubkey: RESOLVER }, escrow, conn)).resolves.toMatchObject({ amount: "100" });
  });

  it("is asked again when the close is sent, not only when it is prepared", async () => {
    const op = await prepareClose(CAMPAIGN, funder, escrow, conn);
    escrow.failNextServerOp("lands-late");
    // The prepared close counts as on its way for two minutes, and no approval starts meanwhile.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 121_000 });
    await conn.execute(`update escrow_op set updated_at = now() - interval '3 minutes' where id = '${op.opId}'`);
    await expect(award("sub_1", 1)).rejects.toThrow(/was sent, but Stellar does not show it yet/);
    vi.useRealTimers();
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, funder, escrow, conn)).rejects.toMatchObject({ details: { reason: "unresolved", sent: false } });
    expect(escrow.submits).toBe(2);
  });

  it("does not trust a node that does not show an approval that landed", async () => {
    escrow.lag = Infinity;
    await expect(award("sub_1", 1)).rejects.toMatchObject({ details: { reason: "unresolved" } });
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ details: { reason: "unresolved" } });
    // Nor long after, while the node is still behind.
    later(60);
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ details: { reason: "unresolved" } });
    vi.useRealTimers();
    escrow.catchUp();
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toThrow(/s1 .*approve/);
    await finish();
  });

  it("nor one that is behind an approval the app has already seen", async () => {
    await award("sub_1", 1);
    const read = escrow.readOnChain.bind(escrow);
    await asOwner(conn, async () => void (await conn.delete(payouts)));
    // An approval that ended before its records were written, and a close read from a node of a minute ago.
    vi.spyOn(escrow, "readOnChain").mockImplementation(async (id) => {
      const s = await read(id);
      return { ...s, milestones: s.milestones.slice(0, 1) };
    });
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await conn.select().from(campaigns))[0]?.closedAt).toBeNull();
  });
});
