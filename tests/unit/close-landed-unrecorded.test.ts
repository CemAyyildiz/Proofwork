import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { campaigns, decisions, submissions } from "@/db/schema";
import { approveWinners } from "@/services/payout";
import { createSubmission } from "@/services/submission";
import { CAMPAIGN, contestOnNet, FUNDER, hashOf, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * The app's own close is on the escrow and nothing is recorded of it. When the
 * wallet sent it by itself and the escrow cannot be read for a while, a post
 * can still come in. The server records that close at the next press of Close,
 * whatever came in since, and says so when it refuses a prize: the page has to
 * offer that press.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, net: undefined as unknown }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
const funder = { pubkey: "G_FUNDER", roles: new Set(["funder"]) };
vi.mock("@/lib/current-user", () => ({ currentUser: async () => funder, viewer: async () => funder }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.net }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("100") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net });
  await c.press("deploy");
  await c.press("fund");
  c.net.tick(60 * 60_000);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

/** The Close button as the funder finds it: on, off or not there. */
async function closeButton(): Promise<string> {
  const html = renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) })) as ReactElement);
  const tag = /<button[^>]*>(?:(?!<\/button>).)*(?:Close campaign|Finish the close)/.exec(html)?.[0];
  return tag === undefined ? "gone" : /<button[^>]*\sdisabled=""/.test(tag) ? "off" : "on";
}
const byAuthor = (authorId: string) => async () => ({ found: true, authorId, latestId: null }) as const;
/** A contributor of their own, with an X account of their own. */
const submit = (n: number) =>
  createSubmission({ campaignSlug: "contest-1", workUrl: `https://x.com/a/status/${n}` }, { pubkey: Keypair.random().publicKey() }, c.conn, async () => true, async () => null, byAuthor(`x${n}`), async () => ({ xUserId: `x${n}` }));

/** A post that comes in while the escrow cannot be read, so that nobody here knows of the close. */
async function submitUnseen(n: number): Promise<string> {
  c.net.rpc = "down";
  const answer = await said(submit(n));
  c.net.rpc = 0;
  return answer;
}

async function sentByTheWallet() {
  expect(c.net.walletSends(hashOf(await c.prepare("close")))).toBe(true);
  c.net.tick(6 * 60_000);
}

it("a close sent from here that landed after its send had ended in an error keeps posts out, and Close records it", async () => {
  c.net.plan("lands-late", 0, 45_000);
  await said(c.press("close"));
  c.net.tick(6 * 60_000);
  expect(await said(submit(1))).toMatch(/^the funder is closing this campaign/);
  expect(await closeButton()).toBe("on");
  await expect(c.prepare("close")).rejects.toMatchObject({ details: { reason: "confirmed" } });
});

it("a post that came in since the wallet sent the close does not take the press away that records it", async () => {
  await sentByTheWallet();
  expect(await submitUnseen(1)).toBe("done");
  const button = await closeButton();
  // The server does it.
  await expect(c.prepare("close")).rejects.toMatchObject({ details: { reason: "confirmed" } });
  expect((await c.campaign()).closedAt).not.toBeNull();
  expect(button).toBe("on");
});

it("the page offers the press that the refusal of a prize asks for", async () => {
  await sentByTheWallet();
  expect(await submitUnseen(1)).toBe("done");
  expect(await submitUnseen(2)).toBe("done");
  // The deadline is over: one post has passed, the other still waits for its review.
  const id = (await c.conn.select().from(submissions)).find((row) => row.workUrl.endsWith("/1"))!.id;
  await c.conn.update(submissions).set({ status: "decided" }).where(eq(submissions.id, id));
  await c.conn.insert(decisions).values({ id: "dec_0", submissionId: id, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: "pw:0" });
  await c.conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));

  expect(await said(approveWinners(CAMPAIGN, [{ submissionId: id, place: 1 }], { pubkey: FUNDER }, c.net, c.conn, byAuthor("x1")))).toBe(
    "the campaign is already closed on the escrow, so no more prizes can be given. Press Close to record it",
  );
  expect(await closeButton()).toBe("on");
});

it("while the escrow cannot be read the page stands, and Close is as the records have it", async () => {
  await sentByTheWallet();
  expect(await submitUnseen(1)).toBe("done");
  c.net.rpc = "down";
  expect(await closeButton()).toBe("off");
});
