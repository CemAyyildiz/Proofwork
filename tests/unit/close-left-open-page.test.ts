import { Keypair } from "@stellar/stellar-sdk";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, escrowOps, submissions, type Campaign, type EscrowOp } from "@/db/schema";
import { idempotencyKey } from "@/lib/ids";
import { makeTestDb } from "./db";
import { button, mount, press, words } from "./drive";
import { wallet } from "./funder-wallet";

/**
 * A close that was sent and that nobody could say the outcome of. It has most
 * likely landed, the server takes no post and gives no prize until the funder
 * presses Close again, and every page has to say so: the funder is not sent
 * out to share the link, and nobody writes a post that is refused.
 */

const h = vi.hoisted(() => ({ db: undefined as unknown, user: null as { pubkey: string; roles: Set<string> } | null, held: "0", signed: 0 }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }), usePathname: () => "/campaigns", notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, redirect: () => { throw new Error("NEXT_REDIRECT"); } }));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => { h.signed += 1; return "signed"; }, login: async () => null, logout: async () => undefined }));
vi.mock("@/services/escrow-balance", () => ({ closeShown: async () => false, ledgerBalance: async () => h.held, cachedEscrowBalance: async () => h.held, within: async (p: Promise<unknown>) => p }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("1000") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: PublicPage } = await import("@/app/(public)/c/[slug]/page");
const { ClosePanel } = await import("@/components/workspace/close-panel");
const { publicDirectory } = await import("@/services/public-directory");
const { createSubmission, publicCampaign } = await import("@/services/submission");

const DAY = 86_400_000;
const FUNDER = Keypair.random().publicKey();
const VISITOR = Keypair.random().publicKey();
let conn: Db;
let leave: () => Promise<void>;
beforeEach(async () => {
  for (const name of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(name, Keypair.random().secret());
  for (const [name, value] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(name, value);
  ({ db: conn, close: leave } = await makeTestDb());
  Object.assign(h, { db: conn, user: null, held: "0", signed: 0 });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await leave();
});

/** A contest open for five more days, with no post yet: the one a funder may close before its deadline. */
const seed = (over: Partial<Campaign> = {}) =>
  conn.insert(campaigns).values({
    id: "cmp_1", slug: "contest", title: "A contest", brief: "Write about our wallet.", rewardAmount: "50", prizes: ["50", "30"], budget: "100", createdAt: new Date(Date.now() - 5 * DAY),
    fundedAt: new Date(Date.now() - 4 * DAY), deadlineAt: new Date(Date.now() + 5 * DAY), escrowContractId: "CA_ESCROW", funderPubkey: FUNDER, disputeResolverPubkey: "G_DR", ...over,
  });
const closeOp = (over: Partial<EscrowOp>) =>
  conn.insert(escrowOps).values({ id: "op_close", campaignId: "cmp_1", kind: "dispute", idempotencyKey: idempotencyKey(["dispute-close", "cmp_1"]), payload: { milestoneIndex: 0, maxTime: Math.floor(Date.now() / 1000) - 3_600 }, updatedAt: new Date(Date.now() - DAY), status: "submitted", ...over });
const LEFT_OPEN = { error: "the close transaction landed on Stellar and could not be read back" };
/** What each way to stop between the send and the campaign's own row leaves behind. */
const UNRECORDED: Array<[string, Partial<EscrowOp>]> = [
  ["its request could not say what became of it", LEFT_OPEN],
  ["its request was cut off after the send", { error: null }],
  ["it was found landed, and the campaign's own row was not written after that", { status: "confirmed", txHash: "c".repeat(64) }],
];

const plain = (el: unknown) => renderToStaticMarkup(el as ReactElement).replace(/<[^>]+>/g, " ").replace(/&#x27;|&rsquo;|’/g, "'").replace(/\s+/g, " ");
const params = Promise.resolve({ slug: "contest" });
async function funderPage(): Promise<string> {
  h.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
  return plain(await CampaignPage({ params }));
}
async function visitorPage(pubkey: string | null): Promise<string> {
  h.user = pubkey ? { pubkey, roles: new Set() } : null;
  return plain(await PublicPage({ params, searchParams: Promise.resolve({}) }));
}
const enter = () => createSubmission({ campaignSlug: "contest", workUrl: "https://x.com/a/status/99" }, { pubkey: VISITOR }, conn);

describe.each(UNRECORDED)("a close that was sent and is not recorded: %s", (_, left) => {
  beforeEach(async () => {
    await seed();
    expect(await funderPage()).toContain("Share the link");
    await closeOp(left);
  });

  it("is the funder's next step, and the link is not one to share", async () => {
    const page = await funderPage();
    expect(page).toContain("Finish the close");
    expect(page).toContain("Waits on Funder (you)");
    expect(page).toContain("A close was sent to Stellar and is not recorded here yet.");
    expect(page).toContain("The page takes no posts while a close is not recorded.");
    for (const wrong of ["Share the link", "Share it where", "Closing now stops new submissions"]) expect(page).not.toContain(wrong);
  });

  it("is said to a visitor before a post is written, as the server refuses one", async () => {
    await expect(enter()).rejects.toThrow("the funder is closing this campaign");
    for (const visitor of [null, VISITOR]) {
      const page = await visitorPage(visitor);
      expect(page).toContain("Not taking posts");
      expect(page).toContain("The funder is closing this campaign, so it takes no posts now.");
      for (const wrong of ["Submit your post", "Connect a wallet to submit", "Proofwork blocked"]) expect(page).not.toContain(wrong);
    }
    expect((await publicDirectory(conn)).map((c) => c.open)).toEqual([false]);
  });

  it("does not keep the button off for what came in before it", async () => {
    await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: VISITOR, workUrl: "https://x.com/a/status/98", postId: "98", status: "pending" });
    const page = await funderPage();
    expect(page).toContain("Finish the close");
    expect(page).not.toContain("Close is off until these clear");
  });
});

it("a close that is only being signed keeps posts out as well, for the minutes it takes", async () => {
  await seed();
  await closeOp({ status: "intent", updatedAt: new Date() });
  await expect(enter()).rejects.toThrow("the funder is closing this campaign");
  expect(await visitorPage(VISITOR)).toContain("The funder is closing this campaign, so it takes no posts now.");
  // Not finished by the funder it is no step of theirs, and an hour later the campaign takes posts again.
  expect(await funderPage()).toContain("Share the link");
  await conn.update(escrowOps).set({ updatedAt: new Date(Date.now() - 3_600_000) });
  expect(await visitorPage(VISITOR)).toContain("Submit your post");
  expect((await publicCampaign("contest", conn))?.open).toBe(true);
});

it("on a campaign closed to get money back that was never funded, neither the budget nor giving up is offered any more", async () => {
  await seed({ fundedAt: null });
  h.held = "5";
  expect(await funderPage()).toContain("2 · Fund budget");
  await closeOp(LEFT_OPEN);
  // The balance may be unreadable at that moment as well.
  for (const held of ["5", "0"]) {
    h.held = held;
    const page = await funderPage();
    expect(page).toContain("Finish the close");
    for (const wrong of ["Fund budget", "Abandon", "although the campaign was never funded"]) expect(page).not.toContain(wrong);
  }
});

describe("the panel's button after a close that was sent", () => {
  const props = { campaignId: "c", funderPubkey: "G", blockers: [], unpaid: "2 posts are eligible.", reReviews: "1 contributor can still ask.", ended: false };
  const answer = (status: number, body: object) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it("looks it up at once: the question was answered when it was sent", async () => {
    answer(409, { error: "CONFLICT", message: "already confirmed", details: { reason: "confirmed", txHash: "a".repeat(64) } });
    const draw = mount(ClosePanel, { ...props, sent: true });
    expect(words(draw())).not.toContain("contributor can still ask");
    press(draw(), "Finish the close");
    await vi.waitFor(() => expect(words(draw())).toContain("Campaign closed."));
    expect(h.signed).toBe(0);
    expect(button(draw(), "Sign and close")).toBeUndefined();
  });

  it("asks once more when nothing was sent, as before", () => {
    const draw = mount(ClosePanel, props);
    press(draw(), "Close campaign");
    expect(button(draw(), "Sign and close")).toBeDefined();
    expect(words(draw())).toContain("2 posts are eligible.");
  });
});
