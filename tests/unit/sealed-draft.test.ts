import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, escrowOps } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { abandonCampaign, confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * No new founder-sealed campaign is taken, because its posts would never get
 * a decision. A draft made before that rule takes no money either.
 */
const actor = { pubkey: "G_FUNDER", platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const CAMPAIGN = "cmp_s";

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  await conn.insert(campaigns).values({
    id: CAMPAIGN, slug: "sealed-draft", title: "Sealed draft", brief: "A brief long enough to pass validation.", rewardAmount: "10", budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: actor.pubkey, disputeResolverPubkey: "G_DR", founderSealedReview: true, releaseSignerPubkey: "G_FOUNDER",
  });
});
afterEach(() => close());

const sealed = (on: boolean) => conn.update(campaigns).set({ founderSealedReview: on }).where(eq(campaigns.id, CAMPAIGN));
const deploy = () => prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
const fund = () => prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
/** Taken through a step as an ordinary campaign: how one looks whose step was sent before the rule. */
async function deployed(): Promise<void> {
  await sealed(false);
  const d = await deploy();
  await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
}

describe("a founder-sealed draft made before such campaigns were refused", () => {
  it("is not deployed", async () => {
    await expect(deploy()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("founder-sealed review takes no new campaigns") });
    expect(await conn.select().from(escrowOps)).toEqual([]);
  });

  it("takes no budget when it was deployed before, and can be abandoned", async () => {
    await deployed();
    await sealed(true);
    await expect(fund()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("founder-sealed review takes no new campaigns") });
    expect((await abandonCampaign(CAMPAIGN, actor, escrow, conn)).closedAt).toBeInstanceOf(Date);
  });

  it("a fund prepared before is not sent any more; one that landed is still recorded", async () => {
    await deployed();
    const op = await fund();
    await sealed(true);
    await expect(confirmFund({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toThrow(/founder-sealed/);
    await escrow.submit(op.unsignedXdr);
    await expect(fund()).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await conn.select().from(campaigns))[0]?.fundedAt).toBeInstanceOf(Date);
  });
});
