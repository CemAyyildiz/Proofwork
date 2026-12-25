import { Keypair } from "@stellar/stellar-sdk";
import { type ReactElement } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, profiles, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveForPayout, approveWinners, confirmClose, prepareClose } from "@/services/payout";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/** What strangers read of a campaign: one that runs, one whose close is on its way, and one that can no longer go live. */
const h = vi.hoisted(() => ({ db: undefined as unknown, escrow: undefined as unknown }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => null, viewer: async () => null }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.escrow }));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/",
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  redirect: () => { throw new Error("NEXT_REDIRECT"); },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
const { default: CampaignPage } = await import("@/app/(public)/c/[slug]/page");
const { default: PublicProfilePage } = await import("@/app/(public)/u/[pubkey]/page");

const DAY = 86_400_000;
const FUNDER = Keypair.random().publicKey();
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const live = async () => ({ found: true as const, authorId: "x", latestId: null });
let conn: Db;
let leave: () => Promise<void>;
let escrow: FakeEscrow;
beforeEach(async () => {
  for (const [name, value] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(name, value);
  for (const name of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(name, Keypair.random().secret());
  ({ db: conn, close: leave } = await makeTestDb());
  Object.assign(h, { db: conn, escrow: (escrow = new FakeEscrow()) });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await leave();
});

const campaign = (over: Partial<typeof campaigns.$inferInsert>) =>
  conn.insert(campaigns).values({
    id: "cmp_1", slug: "contest", title: "A contest", brief: "Write about our wallet and link to it.", rewardAmount: "60", prizes: ["60", "40"], budget: "100",
    createdAt: new Date(Date.now() - 9 * DAY), deadlineAt: new Date(Date.now() + DAY), funderPubkey: FUNDER, disputeResolverPubkey: "G_DR", ...over,
  });
/** Funded; one post has passed and was approved, and waits for the funder to release it. */
async function oneApproved(contest: boolean) {
  const d = await prepareDeploy("cmp_1", actor, escrow, openGate(), conn);
  await confirmDeploy({ campaignId: "cmp_1", opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund("cmp_1", actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: "cmp_1", opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/1", status: "decided" });
  await conn.insert(decisions).values({ id: "dec_1", submissionId: "sub_1", reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: "pw:s1", txHash: "1".repeat(64) });
  if (contest) {
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - DAY) });
    await approveWinners("cmp_1", [{ submissionId: "sub_1", place: 1 }], actor, escrow, conn, live);
  } else {
    await approveForPayout("cmp_1", ["sub_1"], actor, escrow, conn, live);
  }
}
/** The funder releases that one with another client, then the answer to the close is lost. */
async function closingWithOneReleasedElsewhere(contest: boolean) {
  await oneApproved(contest);
  await escrow.submit((await escrow.buildRelease("C_0001", FUNDER, [1]))[0]!.unsignedXdr);
  const op = await prepareClose("cmp_1", actor, escrow, conn);
  vi.spyOn(escrow, "txSucceeded").mockRejectedValueOnce(new Error("horizon down"));
  escrow.failNextSubmit("landed-then-throw");
  await expect(confirmClose({ campaignId: "cmp_1", opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, conn)).rejects.toThrow();
  expect((await escrow.readOnChain("C_0001")).balance).toBe("40");
}

const words = (html: string) => html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " ");
const element = async () => (await CampaignPage({ params: Promise.resolve({ slug: "contest" }), searchParams: Promise.resolve({}) })) as ReactElement;

it("the live balance is not said to differ from the records while a prize that is over is not recorded", async () => {
  await campaign({});
  await closingWithOneReleasedElsewhere(true);
  const stream = await renderToReadableStream(await element());
  await stream.allReady;
  const page = words(await new Response(stream).text());
  expect(page).toContain("40 USDC held");
  expect(page).not.toContain("Differs from Proofwork's records");
});

it("a campaign that pays per post gives no figure for what is left before its deadline either", async () => {
  await campaign({ rewardAmount: "60", prizes: null });
  await closingWithOneReleasedElsewhere(false);
  const page = words(renderToStaticMarkup(await element()));
  expect(page).toContain("Left 1 payout not recorded");
  expect(page).not.toContain("Left 100 USDC");
});

it("one that can no longer go live does not say that payouts are still to come", async () => {
  await campaign({ rewardAmount: "10", prizes: Array<string>(12).fill("10"), budget: "121" });
  const page = words(renderToStaticMarkup(await element()));
  expect(page).toContain("Nobody. This bounty was never funded.");
  expect(page).not.toContain("Nobody yet.");
});

it("nor that it was never funded when its budget was sent and is not recorded yet", async () => {
  await campaign({});
  const d = await prepareDeploy("cmp_1", actor, escrow, openGate(), conn);
  await confirmDeploy({ campaignId: "cmp_1", opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund("cmp_1", actor, escrow, openGate(), conn);
  vi.spyOn(escrow, "txSucceeded").mockRejectedValueOnce(new Error("horizon down"));
  escrow.failNextSubmit("landed-then-throw");
  await expect(confirmFund({ campaignId: "cmp_1", opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toThrow();
  // It has twelve prizes, from the time before there was a limit.
  await conn.update(campaigns).set({ rewardAmount: "8", prizes: Array<string>(12).fill("8") });
  const page = words(renderToStaticMarkup(await element()));
  expect(page).toContain("sent to escrow, not recorded yet");
  expect(page).not.toMatch(/never funded/i);
});

it("a prize that waits for its release is not called \"not recorded\" on the funder's profile while the campaign runs", async () => {
  await conn.insert(profiles).values({ pubkey: FUNDER, displayName: "Known Project" });
  await campaign({});
  await oneApproved(true);
  const page = words(renderToStaticMarkup((await PublicProfilePage({ params: Promise.resolve({ pubkey: FUNDER }) })) as ReactElement));
  expect(page).toContain("100 USDC budget No payouts yet");
  expect(page).not.toContain("not recorded");
});
