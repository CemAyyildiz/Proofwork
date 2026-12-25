import { Keypair } from "@stellar/stellar-sdk";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, escrowOps, roleGrants } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * A campaign that was never funded but whose escrow held somebody's money is
 * closed on chain, and the resolver has to send that money back. Until then
 * no page may say that nothing is left to do.
 */

const h = vi.hoisted(() => ({ db: undefined as unknown, user: null as { pubkey: string; roles: Set<string> } | null }));
vi.mock("@/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/services/escrow-balance", () => ({ closeShown: async () => false, ledgerBalance: async () => "1", within: async (p: Promise<unknown>) => p }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: AdminPage } = await import("@/app/(workspace)/admin/page");

const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
const FUNDER = Keypair.random().publicKey();
/** Operator and resolver in one wallet, as the operator's table and the return list are then on one page. */
const OPS = Keypair.random().publicKey();

let conn: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  ({ db: conn, close } = await makeTestDb());
  h.db = conn;
  // Deployed, never funded, closed on chain because its escrow held 1 USDC.
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: "contest", title: "A contest", brief: "Write about our wallet and link to it.", rewardAmount: "50", prizes: ["50", "50"], budget: "100",
    createdAt: ago(20), deadlineAt: ago(3), escrowContractId: "CA_ESCROW", funderPubkey: FUNDER, disputeResolverPubkey: OPS, closedAt: ago(1),
  });
  await conn.insert(escrowOps).values([
    { id: "op_d", campaignId: "cmp_1", kind: "deploy", idempotencyKey: "deploy:cmp_1", payload: {}, status: "confirmed", txHash: "d".repeat(64) },
    { id: "op_c", campaignId: "cmp_1", kind: "dispute", idempotencyKey: "close:cmp_1", payload: {}, status: "confirmed", txHash: "c".repeat(64) },
  ]);
  await conn.insert(roleGrants).values({ pubkey: OPS, role: "ops" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await close();
});

const text = (el: ReactElement) => renderToStaticMarkup(el).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("a never funded campaign that was closed because its escrow held money", () => {
  it("does not tell its funder that nothing is left to do while the money is still in the escrow", async () => {
    h.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
    const t = text((await CampaignPage({ params: Promise.resolve({ slug: "contest" }) })) as ReactElement);
    // The Escrow section knows it.
    expect(t).toContain("The dispute resolver returns what this escrow holds to your wallet.");
    expect.soft(t).not.toContain("Nothing left to do");
    expect.soft(t).toContain("Waits on Resolver");
  });

  it("is counted among the operator's remainders to return, as the list above it says", async () => {
    h.user = { pubkey: OPS, roles: new Set(["ops"]) };
    const t = text((await AdminPage({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect(t).toContain("Awaiting your return");
    // The label is drawn before its figure.
    expect(t).toContain("remainder to return 1");
  });
});
