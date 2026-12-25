import { Keypair } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, payouts, submissions } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * What a settled dispute sends to somebody else than the winner has left the escrow. The payout keeps only the
 * winner's share, so the pages take the rest from the settlement itself: it is not still in the escrow, and a
 * campaign whose prizes used the whole budget has nothing left to return.
 */
const world = vi.hoisted(() => ({ conn: undefined as unknown, recorded: [] as Array<string | null | undefined> }));
vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({ get db() { return world.conn; } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  redirect: () => { throw new Error("NEXT_REDIRECT"); },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));
beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
});
vi.mock("@/components/escrow-card", async (original) => {
  const real = await original<typeof import("@/components/escrow-card")>();
  return {
    EscrowCard: (p: Parameters<typeof real.EscrowCard>[0]) => {
      world.recorded.push(p.recorded);
      return real.EscrowCard(p);
    },
  };
});
const { default: CampaignPage } = await import("@/app/(public)/c/[slug]/page");
const { confirmClose, prepareClose, recordSettled } = await import("@/services/payout");
const { prepareRemainderReturn } = await import("@/services/remainder-op");
const { awaitingReturn } = await import("@/services/access");
const { FakeEscrow } = await import("@/escrow/fake");

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY);
const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const WINNER = Keypair.random().publicKey();
const ROLES = { funder: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS", disputeResolver: RESOLVER };
let conn: Db;
let close: () => Promise<void>;
beforeEach(async () => { ({ db: conn, close } = await makeTestDb()); world.conn = conn; world.recorded = []; });
afterEach(async () => close());
const page = async () =>
  renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "launch" }), searchParams: Promise.resolve({}) })) as ReactElement)
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1");

/**
 * A campaign past its deadline whose first place (50 USDC) was given, disputed by its winner and settled by the
 * resolver: on the escrow contract, and in the records by `pnpm escrow:close <contract> --record <tx>`.
 */
async function firstPlaceSettled(shares: { winner: string; funder: string }, budget: string, prizes: string[]) {
  const e = new FakeEscrow();
  const deploy = await e.buildDeploy({ engagementId: "launch", title: "Launch week", description: "d", roles: ROLES, signer: FUNDER, closeMilestone: { description: "close", amount: "0.0000001" } });
  const contract = (await e.submit(deploy.unsignedXdr)).contractId!;
  await e.submit((await e.buildFund(contract, FUNDER, budget, e.rolesOf(contract))).unsignedXdr);
  await e.appendMilestones(contract, [{ description: "sh1 #1 https://x.com/i/status/1", amount: "50", receiver: WINNER }], e.rolesOf(contract));
  await e.submit((await e.buildDispute(contract, WINNER, [1]))[0]!.unsignedXdr);
  const distributions = [{ address: WINNER, amount: shares.winner }, { address: FUNDER, amount: shares.funder }].filter((d) => d.amount !== "0");
  await e.submit((await e.buildResolve(contract, RESOLVER, 1, distributions)).unsignedXdr);
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: "launch", title: "Launch week", brief: "Post about the launch, with the link.", rewardAmount: "50", prizes, budget,
    deadlineAt: at(-1), fundedAt: at(-5), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER, escrowContractId: contract,
  });
  await conn.insert(submissions).values({ id: "sub_1", shortId: "sh1", campaignId: "cmp_1", contributorPubkey: WINNER, workUrl: "https://x.com/i/status/1", postId: "1", status: "decided" });
  await conn.insert(decisions).values({ id: "d1", submissionId: "sub_1", reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "n", canonicalJson: "{}", decisionHash: "h1", ledgerKey: "pw:1", txHash: "a".repeat(64) });
  await conn.insert(payouts).values({ id: "pay_1", submissionId: "sub_1", place: 1, amount: "50", milestoneIndex: 1, status: "approved" });
  const c = (await conn.select().from(campaigns))[0]!;
  await expect(recordSettled(c, { kind: "resolve", index: 1, distributions, txHash: "c".repeat(64), at: new Date() }, e, conn)).resolves.toMatchObject({ paid: shares.winner, written: true });
  return { e, contract };
}

describe.each([
  ["nothing", { winner: "0", funder: "50" }],
  ["30 of the 50 USDC", { winner: "30", funder: "20" }],
])("a disputed 1st prize of which the winner got %s and the funder the rest", (_, shares) => {
  it("is not counted on the public page as still in the escrow", async () => {
    const { e, contract } = await firstPlaceSettled(shares, "100", ["50", "30"]);
    expect((await e.getEscrow(contract)).balance).toBe("50");
    const text = await page();
    const wrong = 100 - Number(shares.winner);
    expect.soft(text).not.toContain(`${wrong} of 100 USDC still in escrow`);
    expect.soft(text).not.toContain(`In escrow ${wrong} USDC`);
    // What the live balance is compared with: another figure than 50 makes the card say in red that the chain differs from Proofwork's records.
    expect.soft(Number(world.recorded.at(-1))).toBe(50);
  });

  it("does not leave a closed campaign waiting for a remainder when that prize was the whole budget", async () => {
    const { e, contract } = await firstPlaceSettled(shares, "50", ["50"]);
    expect((await e.getEscrow(contract)).balance).toBe("0");
    const op = await prepareClose("cmp_1", { pubkey: FUNDER }, e, conn);
    await confirmClose({ campaignId: "cmp_1", opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, e, conn);
    // No step of the app ends it: the return is refused, and there is no transaction the operator could record.
    await expect(prepareRemainderReturn("cmp_1", { pubkey: RESOLVER }, e, conn)).rejects.toThrow(/the escrow is empty/);
    expect.soft(await page()).not.toContain("remainder return pending");
    expect.soft((await awaitingReturn({ pubkey: RESOLVER }, conn)).map((c) => c.slug)).toEqual([]);
  });
});
