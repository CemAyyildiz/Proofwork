import { Keypair } from "@stellar/stellar-sdk";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, profiles, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveWinners, confirmClose, prepareClose } from "@/services/payout";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * A prize the funder released with another client, then a close. By the records that prize is still in the escrow,
 * so until its transaction is recorded no part of a public page gives a figure that counts it as such, or says that
 * nobody was paid.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, escrow: undefined as unknown, user: null as { pubkey: string; roles: Set<string> } | null }));
vi.mock("@/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.escrow }));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
const { default: CampaignPage } = await import("@/app/(public)/c/[slug]/page");
const { default: PublicProfilePage } = await import("@/app/(public)/u/[pubkey]/page");
const { mySubmissions } = await import("@/services/my-submissions");

const DAY = 86_400_000;
const [FUNDER, RESOLVER, FIRST, SECOND] = [0, 1, 2, 3].map(() => Keypair.random().publicKey()) as [string, string, string, string];
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
let conn: Db;
let leave: () => Promise<void>;
let escrow: FakeEscrow;

/** 100 USDC for three places; the deadline passed, two posts passed, the first got the 60 and the funder released it elsewhere. */
beforeEach(async () => {
  for (const [name, value] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(name, value);
  for (const name of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(name, Keypair.random().secret());
  ({ db: conn, close: leave } = await makeTestDb());
  Object.assign(h, { db: conn, escrow: (escrow = new FakeEscrow()), user: null });
  await conn.insert(profiles).values({ pubkey: FUNDER, displayName: "Known Project" });
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: "contest", title: "A contest", brief: "Write about our wallet and link to it.", rewardAmount: "60", prizes: ["60", "30", "10"], budget: "100",
    createdAt: new Date(Date.now() - 9 * DAY), deadlineAt: new Date(Date.now() + DAY), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER,
  });
  const d = await prepareDeploy("cmp_1", actor, escrow, openGate(), conn);
  await confirmDeploy({ campaignId: "cmp_1", opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund("cmp_1", actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: "cmp_1", opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  for (const [i, contributorPubkey] of [FIRST, SECOND].entries()) {
    const n = i + 1;
    await conn.insert(submissions).values({ id: `sub_${n}`, shortId: `s${n}`, campaignId: "cmp_1", contributorPubkey, workUrl: `https://x.com/a/status/${n}`, status: "decided" });
    await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: `sub_${n}`, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:s${n}`, txHash: `${n}`.repeat(64) });
  }
  await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - DAY) });
  await approveWinners("cmp_1", [{ submissionId: "sub_1", place: 1 }], actor, escrow, conn, async () => ({ found: true as const, authorId: "x", latestId: null }));
  await escrow.submit((await escrow.buildRelease("C_0001", FUNDER, [1]))[0]!.unsignedXdr);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await leave();
});

const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " ");
async function publicPage() {
  const html = renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest" }), searchParams: Promise.resolve({}) })) as ReactElement);
  const [start, end] = [html.indexOf("<aside"), html.indexOf("</aside>")];
  return { hero: words(html.slice(0, html.indexOf('data-surface="paper"'))), ticket: words(html.slice(start, end)), rest: words(html.slice(end)) };
}
const funderPage = async () => words(renderToStaticMarkup((await PublicProfilePage({ params: Promise.resolve({ pubkey: FUNDER }) })) as ReactElement));

it("while the close is sent and not recorded, no part of the page says that the released prize is still in the escrow", async () => {
  const op = await prepareClose("cmp_1", actor, escrow, conn);
  vi.spyOn(escrow, "txSucceeded").mockRejectedValueOnce(new Error("horizon down"));
  escrow.failNextSubmit("landed-then-throw");
  await expect(confirmClose({ campaignId: "cmp_1", opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, conn)).rejects.toThrow();
  expect((await escrow.readOnChain("C_0001")).balance).toBe("40");

  const page = await publicPage();
  expect(page.ticket).toContain("1 prize not recorded. What is left goes back to the funder when they close.");
  expect(page.hero).toContain("0 paid · no new posts 1 prize not recorded");
  expect(page.hero + page.ticket + page.rest).not.toMatch(/100 (of 100 )?USDC (still|left)/);
  expect(await funderPage()).toContain("100 USDC budget 1 payout not recorded");
});

it("once closed, the hero names the prize whose payment is not recorded, and the funder's page does not say no payouts", async () => {
  const op = await prepareClose("cmp_1", actor, escrow, conn);
  await confirmClose({ campaignId: "cmp_1", opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, conn);
  expect((await mySubmissions(FIRST, conn))[0]?.state.kind).toBe("unrecorded");

  const page = await publicPage();
  expect(page.ticket).toContain("1 prize not recorded, 40 USDC · remainder return pending");
  expect(page.rest).toContain("None recorded.");
  expect(page.hero).toContain("0 of 100 USDC paid out · 1 prize not recorded · remainder return pending");
  expect(await funderPage()).toContain("100 USDC budget 1 payout not recorded");
});
