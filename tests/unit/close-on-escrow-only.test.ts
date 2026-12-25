import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaigns, escrowOps, roleGrants, submissions } from "@/db/schema";
import { closeShown } from "@/services/escrow-balance";
import { settleLostSteps } from "@/services/escrow-ops";
import { requestAppeal } from "@/services/review";
import { createSubmission } from "@/services/submission";
import { contestOnNet, FUNDER, hashOf, RESOLVER, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * Some wallets send what they sign. One of them has closed the campaign on Stellar and no word of it came here: the
 * funder's page finds that close on the escrow, and until the scheduled job has looked it up, or Close is pressed again,
 * the records know nothing of it. Meanwhile the page has to read the same as after the job, and what it says has to be
 * so: no post and no re-review is taken, because the close would turn each of them down unread.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, net: undefined as unknown, resolver: "", user: null as null | { pubkey: string; roles: Set<string> } }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
vi.mock("@/config/env", async (original) => ({ ...(await original<object>()), pinnedDisputeResolver: () => h.resolver }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.net }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("1000") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");

const CLOSING = "the funder is closing this campaign. If it is still open in a few minutes, try again";

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net, resolver: RESOLVER, user: { pubkey: FUNDER, roles: new Set(["funder"]) } });
  await c.conn.insert(roleGrants).values({ pubkey: FUNDER, role: "funder" });
  await c.press("deploy");
  await c.press("fund");
  c.net.tick(60 * 60_000);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await c.leave();
});

/** The funder signs a close, the wallet sends it, the page never hears of it. Six minutes later the envelope is long over. */
const closedByTheWallet = async () => {
  expect(c.net.walletSends(hashOf(await c.prepare("close")))).toBe(true);
  c.net.tick(6 * 60_000);
};
const page = async () => renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) })) as ReactElement).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const post = (n: number, pubkey = Keypair.random().publicKey()) =>
  createSubmission(
    { campaignSlug: "contest-1", workUrl: `https://x.com/a/status/${n}` },
    { pubkey },
    c.conn,
    async () => true,
    async () => null,
    async () => ({ found: true, authorId: `x${n}`, latestId: null }),
    async () => ({ xUserId: `x${n}` }),
  );

describe("a close that only the escrow shows", () => {
  it("keeps posts out, as the funder's page says", async () => {
    await closedByTheWallet();
    expect(await page()).toContain("this campaign takes no posts and gives no new prize");
    expect(await said(post(1))).toBe(CLOSING);
    expect(await c.conn.select().from(submissions)).toEqual([]);
  });

  it("keeps a re-review out, which would be used up for nothing", async () => {
    await c.passed(1);
    const [row] = await c.conn.update(submissions).set({ status: "rejected" }).returning();
    await closedByTheWallet();
    expect(await said(requestAppeal(row!.id, { pubkey: row!.contributorPubkey }, c.conn))).toBe(CLOSING);
    expect((await c.conn.select().from(submissions).where(eq(submissions.id, row!.id)))[0]?.status).toBe("rejected");
  });

  it("does not stand in the way when the escrow cannot be read: then the records count, as before", async () => {
    await closedByTheWallet();
    c.net.rpc = "down";
    expect(await said(post(1))).toBe("done");
  });

  it("is not looked for while no close was ever prepared", async () => {
    const read = vi.spyOn(c.net, "readOnChain");
    expect(await said(post(1))).toBe("done");
    expect(read).not.toHaveBeenCalled();
  });

  it("is not looked for either when only another campaign has a close: one the funder made with another client has rules to meet first", async () => {
    await c.conn.insert(campaigns).values({ ...(await c.campaign()), id: "cmp_other", slug: "other", escrowContractId: "C_OTHER" });
    await c.conn.insert(escrowOps).values({ id: "op_other", campaignId: "cmp_other", kind: "dispute", idempotencyKey: "k_other", payload: { unsignedHash: "a".repeat(64) }, status: "submitted" });
    const id = await c.contractId();
    await c.net.elsewhere(async () => c.net.submit((await c.net.buildDispute(id, FUNDER, [0]))[0]!.unsignedXdr));
    expect(await closeShown(await c.campaign(), c.conn)).toBe(false);
  });

  it("lets posts in again after a close that was only prepared", async () => {
    await c.prepare("close");
    expect(await said(post(1))).toBe(CLOSING);
    c.net.tick(6 * 60_000);
    expect(await said(post(1))).toBe("done");
  });

  it("gives the page the same stage, figures and rows as after the job found it", async () => {
    /** What the funder reads of the stage, the figure beside the budget, the next step and the row of the post. */
    const facts = (text: string) => ({
      stage: text.match(/Campaigns (.+?) Contest/)?.[1],
      toPay: text.match(/Ready to pay (\d+) (\d+ to approve · \d+ to release)/)?.slice(1).join(", "),
      next: text.match(/Next step (.+?) A close was sent/)?.[1],
      row: text.match(/Not selected Older post/) ? "Not selected" : "other",
    });
    await c.passed(1);
    await closedByTheWallet();
    const fromTheEscrow = facts(await page());
    c.net.tick(12 * 60_000);
    expect(await settleLostSteps(c.net, c.conn)).toEqual({ landed: 1, over: 0 });
    expect(fromTheEscrow).toEqual(facts(await page()));
    expect(fromTheEscrow).toEqual({ stage: "Ready to close", toPay: "0, 0 to approve · 0 to release", next: "Finish the close", row: "Not selected" });
  });
});
