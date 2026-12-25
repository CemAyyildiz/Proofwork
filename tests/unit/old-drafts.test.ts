import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, escrowOps } from "@/db/schema";
import { MAX_PRIZES } from "@/domain/prizes";
import { FakeEscrow } from "@/escrow/fake";
import { abandonCampaign, confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * A campaign can lie saved for weeks before its budget goes in, and the rules
 * for a new one are looked at when it is created. A draft from before one of
 * them would lock its budget in an escrow that cannot do what the campaign
 * promises: with more prizes than fit into one Stellar transaction the last
 * winners could never be paid, and with a resolver key that was lost or leaked
 * nobody, or somebody else, could return what is left.
 */
const CAMPAIGN = "cmp_old";
const actor = { pubkey: "G_FUNDER", platformAdmin: "G_ADMIN", platformOps: "G_OPS", pinnedDisputeResolver: "G_DR" };

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
});
afterEach(() => close());

const saved = (prizes: number, resolver = "G_DR") =>
  conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "launch-week",
    title: "Launch week",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "2",
    prizes: Array<string>(prizes).fill("2"),
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: actor.pubkey,
    disputeResolverPubkey: resolver,
  });
type Actor = typeof actor | (Omit<typeof actor, "pinnedDisputeResolver"> & { pinnedDisputeResolver: null });
const deploy = (as: Actor = actor) => prepareDeploy(CAMPAIGN, as, escrow, openGate(), conn);
const fund = (as: Actor = actor) => prepareFund(CAMPAIGN, as, escrow, openGate(), conn);
const signed = (op: { opId: string; unsignedXdr: string }) => ({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr });
const nothingSent = async () => {
  expect(escrow.submits).toBe(0);
  expect(await conn.select().from(escrowOps)).toEqual([]);
};

describe("a draft with more prizes than an escrow has room for", () => {
  it("is not deployed, and says what to do instead", async () => {
    await saved(MAX_PRIZES + 1);
    await expect(deploy()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/promises 11 prizes.*new campaign with at most 10 prizes/) });
    await nothingSent();
  });

  it("with as many as fit it goes in", async () => {
    await saved(MAX_PRIZES);
    await confirmDeploy(signed(await deploy()), actor, escrow, LIMITS, conn);
    await expect(confirmFund(signed(await fund()), actor, escrow, LIMITS, conn)).resolves.toMatchObject({ txHash: expect.any(String) });
  });
});

describe("a draft that names a resolver key this site no longer uses", () => {
  const OLD_KEY = /names a dispute resolver key that Proofwork no longer uses.*new campaign/;

  it("is not deployed, and says what to do instead", async () => {
    await saved(3, "G_LOST");
    await expect(deploy()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(OLD_KEY) });
    await nothingSent();
  });

  it("one prepared before the key was replaced is not sent", async () => {
    await saved(3, "G_LOST");
    const op = await deploy({ ...actor, pinnedDisputeResolver: "G_LOST" });
    await expect(confirmDeploy(signed(op), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ message: expect.stringMatching(OLD_KEY), details: { sent: false } });
    expect(escrow.submits).toBe(0);
  });

  it("deployed before, it takes no budget, by a new fund or by one prepared before, and can be given up", async () => {
    await saved(3, "G_LOST");
    const before = { ...actor, pinnedDisputeResolver: "G_LOST" };
    const { contractId } = await confirmDeploy(signed(await deploy(before)), before, escrow, LIMITS, conn);
    const op = await fund(before);
    await expect(confirmFund(signed(op), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ message: expect.stringMatching(OLD_KEY), details: { sent: false } });
    await expect(fund()).rejects.toMatchObject({ message: expect.stringMatching(OLD_KEY) });
    expect((await escrow.getEscrow(contractId)).balance).toBe("0");
  });

  it("a fund that landed before the key was replaced is still recorded", async () => {
    await saved(3, "G_LOST");
    const before = { ...actor, pinnedDisputeResolver: "G_LOST" };
    await confirmDeploy(signed(await deploy(before)), before, escrow, LIMITS, conn);
    await escrow.submit((await fund(before)).unsignedXdr);
    await expect(fund()).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await conn.select().from(campaigns))[0]?.fundedAt).toBeInstanceOf(Date);
  });

  it("where the site sets no key, the campaign's own is not judged", async () => {
    await saved(3, "G_ANY");
    const op = await deploy({ ...actor, pinnedDisputeResolver: null });
    await expect(confirmDeploy(signed(op), { ...actor, pinnedDisputeResolver: null }, escrow, LIMITS, conn)).resolves.toMatchObject({ contractId: expect.any(String) });
  });
});

it("an empty escrow of such a campaign can be given up", async () => {
  await saved(3, "G_LOST");
  const before = { ...actor, pinnedDisputeResolver: "G_LOST" };
  await confirmDeploy(signed(await deploy(before)), before, escrow, LIMITS, conn);
  expect((await abandonCampaign(CAMPAIGN, actor, escrow, conn)).closedAt).toBeInstanceOf(Date);
});
