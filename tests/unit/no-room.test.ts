import { Keypair } from "@stellar/stellar-sdk";
import { isValidElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, payouts, submissions } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * An older per-post campaign whose escrow has no room for another reward: the
 * Next step says the pass left over can't be approved and points to Close. The
 * close, which asks once more, must not then tell the funder to approve it.
 */

const h = vi.hoisted(() => ({ db: undefined as unknown, user: null as { pubkey: string; roles: Set<string> } | null }));
vi.mock("@/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }), usePathname: () => "/campaigns", notFound: () => undefined, redirect: () => undefined }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));
vi.mock("@/services/escrow-balance", () => ({ closeShown: async () => false, ledgerBalance: async () => "0", within: async (p: Promise<unknown>) => p }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");

const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
const FUNDER = Keypair.random().publicKey();
const PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };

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
  h.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await close();
});

type Any = Record<string, unknown>;
/** The props of every element in a tree that was built and not drawn. */
function elements(node: unknown, out: Any[] = []): Any[] {
  if (Array.isArray(node)) for (const n of node) elements(n, out);
  else if (isValidElement(node)) {
    out.push(node.props as Any);
    elements((node.props as Any)["children"], out);
  }
  return out;
}

async function pass(n: number, paid: boolean) {
  const id = `sub_${n}`;
  await conn.insert(submissions).values({ id, shortId: `post${n}`, campaignId: "cmp_1", contributorPubkey: Keypair.random().publicKey(), workUrl: `https://x.com/a/status/200000000000000000${n}`, postId: `200000000000000000${n}`, status: paid ? "paid" : "decided" });
  await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: id, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: PASS, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:${n}` });
  if (paid) await conn.insert(payouts).values({ id: `pay_${n}`, submissionId: id, milestoneIndex: n, amount: "50", status: "released", releaseTxHash: String(n).repeat(64), releasedAt: ago(1) });
}

describe("closing a per-post campaign whose escrow has no room for the last pass", () => {
  it("does not ask the funder to approve and release it first", async () => {
    await conn.insert(campaigns).values({
      id: "cmp_1", slug: "older", title: "Older", brief: "Write about our wallet and link to it.", rewardAmount: "50", prizes: null, budget: "100",
      createdAt: ago(20), fundedAt: ago(19), deadlineAt: ago(3), escrowContractId: "CA_ESCROW", funderPubkey: FUNDER, disputeResolverPubkey: Keypair.random().publicKey(),
    });
    await pass(1, true);
    await pass(2, true);
    await pass(3, false);
    const tree = elements(await CampaignPage({ params: Promise.resolve({ slug: "older" }) }));
    // What the Next step says: "The escrow has no room left for another reward, so they can't be approved. Close the campaign to settle it."
    expect(tree.find((p) => "noRoom" in p)?.["noRoom"]).toBe(true);
    const close = tree.find((p) => "blockers" in p && "unpaid" in p)!;
    expect(close["blockers"]).toEqual([]);
    expect(String(close["unpaid"])).not.toContain("approve and release it first");
  });
});
