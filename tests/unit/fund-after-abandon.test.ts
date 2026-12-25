import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { abandonCampaign, confirmDeploy, prepareDeploy, prepareFund } from "@/services/campaign";
import { confirmClose, prepareClose } from "@/services/payout";
import { prepareRemainderReturn } from "@/services/remainder-op";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * A wallet can send the fund transaction it was handed by itself, minutes
 * after the funder changed their mind. A campaign abandoned meanwhile would
 * hold a budget that no press in the app can bring back.
 */
const FUNDER = "G_FUNDER";
const RESOLVER = "G_DR";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const CAMPAIGN = "cmp_w";

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;
let contractId: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  await conn.insert(campaigns).values({
    id: CAMPAIGN, slug: "contest-1", title: "Contest", brief: "A brief long enough to pass validation.", rewardAmount: "60", prizes: ["60", "40"], budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER,
  });
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  ({ contractId } = await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await close();
});

const fund = () => prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
const abandon = () => abandonCampaign(CAMPAIGN, actor, escrow, conn);
const row = async () => (await conn.select().from(campaigns))[0];

describe("a campaign given up in another tab while its fund transaction is being built", () => {
  it("hands the wallet no transaction, so none can bring the budget into a closed campaign", async () => {
    const build = escrow.buildFund.bind(escrow);
    vi.spyOn(escrow, "buildFund").mockImplementationOnce(async (...args) => {
      await abandon();
      return build(...args);
    });
    await expect(fund()).rejects.toMatchObject({ code: "CONFLICT", message: "campaign is closed" });
    expect((await row())?.closedAt).toBeInstanceOf(Date);
  });
});

describe("a fund transaction handed to the wallet and never sent through the app", () => {
  it("holds the campaign open while the wallet could still send it, and the budget comes back", async () => {
    const prepared = await fund();
    await expect(abandon()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/your wallet .* could still send it.*few minutes/) });
    expect((await row())?.closedAt).toBeNull();
    // The wallet sends it.
    await escrow.submit(prepared.unsignedXdr);
    expect((await escrow.getEscrow(contractId)).balance).toBe("100");
    // What is in the escrow is said at once, not after a wait.
    await expect(abandon()).rejects.toThrow(/reached the escrow.*Fund budget/);

    // Fund records it, Close closes, and the resolver returns the budget.
    await expect(fund()).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await row())?.fundedAt).toBeInstanceOf(Date);
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    await confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    await expect(prepareRemainderReturn(CAMPAIGN, { pubkey: RESOLVER }, escrow, conn)).resolves.toMatchObject({ amount: "100" });
  });

  it("holds nothing up once it has expired", async () => {
    await fund();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 });
    expect((await abandon()).closedAt).toBeInstanceOf(Date);
  });

  it("one the wallet did send is found after it expired", async () => {
    const prepared = await fund();
    await escrow.submit(prepared.unsignedXdr);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 });
    await expect(abandon()).rejects.toThrow(/reached the escrow.*Fund budget/);
  });
});
