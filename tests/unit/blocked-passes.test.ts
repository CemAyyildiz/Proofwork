import { Keypair } from "@stellar/stellar-sdk";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, payouts, roleGrants, submissions, type Campaign } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * A pass of a blocked contributor can be given no prize, and a blocked funder
 * can give none: the board says "Not payable" and the server refuses it. The
 * Next step, the stage, the figures and the lists must then not wait for the
 * funder to approve it, nor ask a blocked funder to start anything.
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
vi.mock("@/services/escrow-balance", () => ({ closeShown: async () => false, ledgerBalance: async () => "0", within: async (p: Promise<unknown>) => p }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: CampaignsPage } = await import("@/app/(workspace)/campaigns/page");
const { default: AdminPage } = await import("@/app/(workspace)/admin/page");

const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const OPS = Keypair.random().publicKey();
const BAD = Keypair.random().publicKey();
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
  h.user = null;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await close();
});

const text = (el: ReactElement) => renderToStaticMarkup(el).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const page = async () => {
  h.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
  return text((await CampaignPage({ params: Promise.resolve({ slug: "contest" }) })) as ReactElement);
};

const seed = (over: Partial<Campaign>) =>
  conn.insert(campaigns).values({
    id: "cmp_1", slug: "contest", title: "A contest", brief: "Write about our wallet and link to it.", rewardAmount: "50", prizes: ["50", "50"], budget: "100",
    createdAt: ago(20), fundedAt: ago(19), deadlineAt: ago(3), escrowContractId: "CA_ESCROW", funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER, ...over,
  });
async function pass(n: number, contributor = Keypair.random().publicKey(), status: "decided" | "paid" = "decided") {
  const id = `sub_${n}`;
  await conn.insert(submissions).values({ id, shortId: `post${n}`, campaignId: "cmp_1", contributorPubkey: contributor, workUrl: `https://x.com/a/status/200000000000000000${n}`, postId: `200000000000000000${n}`, status });
  await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: id, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: PASS, note: "Fine.", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:${n}` });
}

describe("a campaign whose only unpaid pass belongs to a blocked wallet", () => {
  it("winner campaign: the other prize is paid, so the next step is to close, not to pick a winner nobody can pick", async () => {
    await seed({});
    await pass(1, undefined, "paid");
    await conn.insert(payouts).values({ id: "pay_1", submissionId: "sub_1", place: 1, milestoneIndex: 1, amount: "50", status: "released", releaseTxHash: "1".repeat(64), releasedAt: ago(1) });
    await pass(2, BAD);
    await conn.insert(accounts).values({ pubkey: BAD, blockedAt: ago(1), blockedReason: "Farmed three campaigns.", blockedBy: OPS });
    const t = await page();
    expect(t).toContain("Not payable");
    expect.soft(t).not.toContain("Pick winners");
    expect.soft(t).not.toContain("1 to approve");
    expect.soft(t).toContain("Ready to close");
  });

  it("older per-post campaign: nothing is left to approve", async () => {
    await seed({ prizes: null, rewardAmount: "10" });
    await pass(1, BAD);
    await conn.insert(accounts).values({ pubkey: BAD, blockedAt: ago(1), blockedReason: "Farmed three campaigns.", blockedBy: OPS });
    const t = await page();
    expect(t).toContain("Not payable");
    expect.soft(t).not.toContain("Approve 1");
    expect.soft(t).toContain("Ready to close");
  });

  it("the funder's list and the operator's table do not wait for the funder's approval either", async () => {
    await seed({});
    await pass(1, BAD);
    await conn.insert(accounts).values({ pubkey: BAD, blockedAt: ago(1), blockedReason: "Farmed three campaigns.", blockedBy: OPS });
    await conn.insert(roleGrants).values({ pubkey: OPS, role: "ops" });
    h.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
    const list = text((await CampaignsPage()) as ReactElement);
    expect.soft(list).not.toContain("Pick winners");
    h.user = { pubkey: OPS, roles: new Set(["ops"]) };
    const admin = text((await AdminPage({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect.soft(admin).not.toContain("Pick winners");
  });
});

describe("a campaign whose funder is blocked", () => {
  beforeEach(async () => {
    await conn.insert(accounts).values({ pubkey: FUNDER, blockedAt: ago(1), blockedReason: "Fake brief.", blockedBy: OPS });
  });
  const funderList = async (roles: string[]) => {
    h.user = { pubkey: FUNDER, roles: new Set(roles) };
    return text((await CampaignsPage()) as ReactElement);
  };

  it("is not asked to pick winners, and is told that the pass stays unpaid when it closes", async () => {
    await seed({});
    await pass(1);
    const t = await page();
    expect(t).toContain("it can give no new prizes");
    for (const asked of ["Pick winners", "Give a place…", "1 to approve"]) expect.soft(t, asked).not.toContain(asked);
    expect.soft(t).toContain("Ready to close");
    expect.soft(t).toContain("Not payable");
    expect.soft(t).toContain("Nothing to approve or release");
  });

  it("is told on /campaigns what it can still do, with the funder role and after losing it", async () => {
    await seed({});
    await pass(1);
    for (const roles of [["funder"], []]) {
      const t = await funderList(roles);
      expect(t).toContain("it can give no new prizes");
      expect.soft(t).not.toContain("You can still approve payouts");
      expect.soft(t).not.toContain("Pick winners");
    }
    expect(await funderList([])).toContain("You can still release approved payouts and close these campaigns.");
  });

  it("is not asked to share a campaign that takes no posts, or to deploy one it cannot start", async () => {
    await seed({ deadlineAt: ago(-3) });
    const open = await page();
    for (const asked of ["Share the link", "Collect submissions"]) expect.soft(open, asked).not.toContain(asked);
    expect(open).toContain("On hold");
    await conn.update(campaigns).set({ fundedAt: null, escrowContractId: null });
    const draft = await page();
    expect.soft(draft).not.toContain("Deploy escrow");
    expect(draft).toContain("On hold");
  });

  it("still releases a prize it gave before the block", async () => {
    await seed({});
    await pass(1);
    await conn.insert(payouts).values({ id: "pay_1", submissionId: "sub_1", place: 1, milestoneIndex: 1, amount: "50", status: "approved" });
    expect(await page()).toContain("Release 1");
  });
});
