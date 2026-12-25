import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { LIMITS, openGate } from "./funder-wallet";
import { makeTestDb } from "./db";

/**
 * Every submission, PASS and prize of every campaign needs one answer from X,
 * and X counts the requests of the whole app. A contributor may cause 20 of
 * them a day (`submitDay`). How many may one funder cause?
 *
 * `approve` asks X once per place, a dry run included, and each request counts
 * as one of 300 in ten minutes (`limiters.payout`), whatever it asks.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, escrow: undefined as unknown, asked: 0 }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("@/x", () => ({
  getX: () => ({
    postAuthor: async () => {
      world.asked += 1;
      return { found: true, authorId: "x", latestId: null };
    },
  }),
}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("@/escrow", () => ({ getEscrow: () => world.escrow, getPlatformKeys: () => ({ admin: "G_ADMIN", ops: "G_OPS", ledger: "G_LEDGER" }) }));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  for (const key of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(key, Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
});

const route = await import("@/app/api/campaigns/[id]/payouts/route");
const { encodeSession } = await import("@/lib/session");
const { confirmDeploy, confirmFund, prepareDeploy, prepareFund } = await import("@/services/campaign");

const CAMPAIGN = "cmp_1";
const PLACES = 10;
const FUNDER = Keypair.random().publicKey();
let conn: Db;
let close: () => Promise<void>;

/** A funded winner campaign past its deadline, ten prizes of 1 USDC and ten passes. */
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  const escrow = new FakeEscrow();
  Object.assign(world, { conn, escrow, asked: 0 });
  world.jar.set("pw_session", encodeSession(FUNDER));
  await conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "camp-1",
    title: "Campaign",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "1",
    prizes: Array.from({ length: PLACES }, () => "1"),
    budget: String(PLACES),
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: FUNDER,
    disputeResolverPubkey: "G_DR",
  });
  const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
  for (let i = 1; i <= PLACES; i++) {
    await conn.insert(submissions).values({ id: `sub_${i}`, shortId: `s${i}`, campaignId: CAMPAIGN, contributorPubkey: Keypair.random().publicKey(), postId: String(100 + i), workUrl: `https://x.com/a/status/${100 + i}`, status: "decided" });
    await conn.insert(decisions).values({ id: `dec_${i}`, submissionId: `sub_${i}`, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: `h${i}`, ledgerKey: `pw:s${i}`, txHash: `t${i}` });
  }
});
afterEach(async () => {
  await close();
});

const winners = Array.from({ length: PLACES }, (_, i) => ({ submissionId: `sub_${i + 1}`, place: i + 1 }));
async function check(): Promise<number> {
  const body = JSON.stringify({ action: "approve", winners, dryRun: true });
  const req = new Request(`https://proofwork.test/api/campaigns/${CAMPAIGN}/payouts`, { method: "POST", headers: { "content-type": "application/json", origin: "https://proofwork.test" }, body });
  return (await route.POST(req, { params: Promise.resolve({ id: CAMPAIGN }) })).status;
}

it("one funder cannot use up the X requests every campaign shares", async () => {
  // A page asks this once per press. 300 in ten minutes is what the limiter takes.
  let accepted = 0;
  for (let i = 0; i < 300; i++) if ((await check()) === 200) accepted += 1;
  expect(world.asked, `${accepted} requests accepted in ${PLACES} places each, nothing given to anyone`).toBeLessThanOrEqual(450);
}, 120_000);
