import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accessLog, accounts, campaigns, decisions, funderRequests, roleGrants, submissions, xAccounts } from "@/db/schema";
import type { DecisionRecord } from "@/ledger/canonical";
import type { DecisionLedger, DecisionTxStatus, SignedDecision } from "@/ledger/decision-ledger";
import { FakeX } from "@/x/fake";
import { makeTestDb } from "./db";

/**
 * Ops blocking a wallet (story 6): the moderation service per matrix row, the
 * admin route, the four services that refuse a blocked wallet, and what the
 * wallet is shown.
 */
const world = vi.hoisted(() => ({ conn: undefined as unknown, jar: new Map<string, string>() }));

vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
  }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
  redirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("@/wallet/kit", () => ({
  signTransaction: async () => "",
  login: async () => undefined,
  logout: async () => undefined,
  WalletCancelled: class WalletCancelled extends Error {},
}));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
  for (const name of ["X_CLIENT_ID", "X_CLIENT_SECRET", "X_REDIRECT_URI", "X_BEARER_TOKEN"]) vi.stubEnv(name, "");
});

const { assertNotBlocked, BLOCKED_LIMIT, blockState, blockWallet, blockedWallets, unblockWallet } = await import("@/services/moderation");
const { isRevoked, recordSignIn } = await import("@/services/auth");
const { publicTotals } = await import("@/services/public-directory");
const { metricsOverview } = await import("@/services/metrics");
const { changeRole, decideRequest, requestFunderAccess } = await import("@/services/access");
const { createSubmission } = await import("@/services/submission");
const { decide, decideSchema, requestAppeal, reviewQueue } = await import("@/services/review");
const { bindXAccount, finishConnect, startConnect } = await import("@/services/x-account");
const { ownData } = await import("@/services/own-data");
const { xNotice, xExploreNotice } = await import("@/components/contributor-state");
const { SubmissionPanel } = await import("@/components/site/submission-panel");
const { encodeSession } = await import("@/lib/session");
const { eraseProfile, getOwnProfile, publicProfile, saveProfile } = await import("@/services/profile");
const { default: PublicProfilePage } = await import("@/app/(public)/u/[pubkey]/page");
const blockRoute = await import("@/app/api/admin/block/route");

/** Lands every record it is given. */
class FakeLedger implements DecisionLedger {
  readonly signed: DecisionRecord[] = [];
  async serialize<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  async sign(record: DecisionRecord): Promise<SignedDecision> {
    this.signed.push(record);
    return { txHash: `tx_${this.signed.length}`, envelopeXdr: "env", expiresAt: new Date(Date.now() + 60_000) };
  }
  async submit(): Promise<void> {}
  async status(): Promise<DecisionTxStatus> {
    return "success";
  }
}

const REASON = "Ten wallets funded from one source, same post template.";
const X_USER = "111";
const POST = "1001";
const NEW_POST = "1002";
const ALL_PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };

let conn: Db;
let close: () => Promise<void>;
let x: FakeX;
/** Fresh keys per test, so the in-memory rate limiter starts empty for each. */
let OPS: string;
let WALLET: string;
let OTHER: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  OPS = Keypair.random().publicKey();
  WALLET = Keypair.random().publicKey();
  OTHER = Keypair.random().publicKey();
  x = new FakeX();
  x.addPost(POST, X_USER);
  x.addPost(NEW_POST, X_USER);
  await changeRole({ pubkey: OPS, role: "ops", action: "grant" }, { via: "script" }, conn);
  await conn.insert(campaigns).values({
    id: "cmp_1",
    slug: "camp-1",
    title: "Campaign",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    fundedAt: new Date(),
    funderPubkey: "G_FUNDER",
    disputeResolverPubkey: "G_DR",
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

const ops = () => ({ pubkey: OPS });
const account = async (pubkey = WALLET) => (await conn.select().from(accounts).where(eq(accounts.pubkey, pubkey)))[0];
/** Access-log entries other than the ops bootstrap grant. */
const blockLog = async () => (await conn.select().from(accessLog)).filter((e) => e.action === "block" || e.action === "unblock");

describe("blockWallet / unblockWallet", () => {
  it("block: sets the three columns, writes one log row with the ops wallet and reason, and the list shows it", async () => {
    await conn.insert(accounts).values({ pubkey: WALLET, firstSeenAt: new Date(0), lastSeenAt: new Date(1_000) });
    await blockWallet({ pubkey: WALLET, reason: `  ${REASON}  ` }, ops(), conn);

    const row = await account();
    expect(row).toMatchObject({ blockedReason: REASON, blockedBy: OPS, firstSeenAt: new Date(0), lastSeenAt: new Date(1_000) });
    expect(row?.blockedAt).toBeInstanceOf(Date);
    expect(await blockLog()).toMatchObject([{ pubkey: WALLET, role: null, action: "block", actorPubkey: OPS, via: "admin", reason: REASON }]);
    expect(await blockedWallets(ops(), conn)).toEqual({ wallets: [{ pubkey: WALLET, blockedAt: row?.blockedAt, reason: REASON, blockedBy: OPS, xUserIds: [], campaigns: [] }], cut: false });
    expect(await blockState(WALLET, conn)).toEqual({ blockedAt: row?.blockedAt, reason: REASON });
  });

  it("block: a wallet with no account row gets one that does not count as registered until it signs in", async () => {
    await recordSignIn(OTHER, conn);
    const registered = (await publicTotals(conn)).registered;
    const users = (await metricsOverview(ops(), conn)).summary.users;
    const now = new Date();
    await blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn, now);
    expect(await account()).toMatchObject({ pubkey: WALLET, firstSeenAt: null, lastSeenAt: null, blockedAt: now });
    expect((await publicTotals(conn)).registered).toBe(registered);
    expect((await metricsOverview(ops(), conn)).summary.users).toBe(users);

    const signedIn = new Date(now.getTime() + 60_000);
    await recordSignIn(WALLET, conn, signedIn);
    expect(await account()).toMatchObject({ firstSeenAt: signedIn, lastSeenAt: signedIn, blockedAt: now, blockedReason: REASON });
    expect((await publicTotals(conn)).registered).toBe(registered + 1);
    await recordSignIn(WALLET, conn, new Date(signedIn.getTime() + 60_000));
    expect((await account())?.firstSeenAt).toEqual(signedIn);
  });

  it("a blocked ops wallet can neither unblock itself nor block or unblock others", async () => {
    const OPS2 = Keypair.random().publicKey();
    await changeRole({ pubkey: OPS2, role: "ops", action: "grant" }, { via: "script" }, conn);
    await blockWallet({ pubkey: OTHER, reason: REASON }, ops(), conn);
    // Refused for a wallet that is an operator (operator-block.test.ts), so this one was blocked before it became one.
    await conn.insert(accounts).values({ pubkey: OPS2, blockedAt: new Date(), blockedReason: REASON, blockedBy: OPS });
    await expect(unblockWallet({ pubkey: OPS2 }, { pubkey: OPS2 }, conn)).rejects.toMatchObject({ code: "FORBIDDEN", message: "this wallet is blocked" });
    await expect(unblockWallet({ pubkey: OTHER }, { pubkey: OPS2 }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(blockWallet({ pubkey: WALLET, reason: REASON }, { pubkey: OPS2 }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await account(OPS2))?.blockedAt).toBeInstanceOf(Date);
    expect(await account()).toBeUndefined();
    expect(await blockLog()).toHaveLength(1);
  });

  it("the list stops at BLOCKED_LIMIT and says it was cut", async () => {
    const at = new Date();
    await conn.insert(accounts).values(
      Array.from({ length: BLOCKED_LIMIT + 1 }, (_, i) => ({ pubkey: `G_BLOCKED_${i}`, blockedAt: new Date(at.getTime() - i * 1000), blockedReason: REASON, blockedBy: OPS })),
    );
    const list = await blockedWallets(ops(), conn);
    expect(list.cut).toBe(true);
    expect(list.wallets).toHaveLength(BLOCKED_LIMIT);
    expect(list.wallets[0]?.pubkey).toBe("G_BLOCKED_0");
  });

  it("block self: refused with CONFLICT, nothing written", async () => {
    for (const reason of ["spam\u0000 posts", "spam \u202e posts"]) await expect(blockWallet({ pubkey: WALLET, reason }, ops(), conn)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(blockWallet({ pubkey: OPS, reason: REASON }, ops(), conn)).rejects.toMatchObject({ code: "CONFLICT", message: "you cannot block your own wallet" });
    expect(await account(OPS)).toBeUndefined();
    expect(await blockLog()).toEqual([]);
  });

  it("non-ops: block, unblock and the list are refused with FORBIDDEN", async () => {
    await expect(blockWallet({ pubkey: WALLET, reason: REASON }, { pubkey: OTHER }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn);
    await expect(unblockWallet({ pubkey: WALLET }, { pubkey: OTHER }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(blockedWallets({ pubkey: OTHER }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await account())?.blockedAt).toBeInstanceOf(Date);
    expect(await blockLog()).toHaveLength(1);
  });

  it("bad input: malformed pubkey, short or long reason are refused with VALIDATION", async () => {
    await expect(blockWallet({ pubkey: "G_NOT_A_KEY", reason: REASON }, ops(), conn)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(blockWallet({ pubkey: WALLET, reason: "  no " }, ops(), conn)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(blockWallet({ pubkey: WALLET, reason: "x".repeat(501) }, ops(), conn)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(unblockWallet({ pubkey: "nope" }, ops(), conn)).rejects.toMatchObject({ code: "VALIDATION" });
    expect(await blockLog()).toEqual([]);
  });

  it("blocking twice is refused and keeps the first reason", async () => {
    await blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn);
    await expect(blockWallet({ pubkey: WALLET, reason: "another reason" }, ops(), conn)).rejects.toMatchObject({ code: "CONFLICT", message: "this wallet is already blocked" });
    expect((await account())?.blockedReason).toBe(REASON);
    expect(await blockLog()).toHaveLength(1);
  });

  it("unblock: clears the columns and writes a log row; unblocking again is refused", async () => {
    await blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn);
    await unblockWallet({ pubkey: WALLET }, ops(), conn);
    expect(await account()).toMatchObject({ blockedAt: null, blockedReason: null, blockedBy: null });
    expect(await blockLog()).toMatchObject([
      { action: "block", reason: REASON },
      { pubkey: WALLET, role: null, action: "unblock", actorPubkey: OPS, via: "admin", reason: null },
    ]);
    expect(await blockedWallets(ops(), conn)).toEqual({ wallets: [], cut: false });
    await expect(unblockWallet({ pubkey: WALLET }, ops(), conn)).rejects.toMatchObject({ code: "CONFLICT", message: "this wallet is not blocked" });
    expect(await blockLog()).toHaveLength(2);
  });

  it("block turns down the wallet's pending funder request; an unblocked wallet can ask again", async () => {
    await requestFunderAccess({ team: "Team", note: "We want to run a campaign." }, { pubkey: WALLET }, conn);
    await requestFunderAccess({ team: "Other", note: "We want to run a campaign." }, { pubkey: OTHER }, conn);
    await blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn);
    const rows = await conn.select().from(funderRequests);
    expect(rows.find((r) => r.pubkey === WALLET)).toMatchObject({ status: "rejected", decidedBy: OPS, decidedAt: expect.any(Date) });
    expect(rows.find((r) => r.pubkey === OTHER)?.status).toBe("pending");
    await unblockWallet({ pubkey: WALLET }, ops(), conn);
    await expect(requestFunderAccess({ team: "Team", note: "We want to run a campaign." }, { pubkey: WALLET }, conn)).resolves.toMatchObject({ status: "pending" });
  });

  it("revokes no role", async () => {
    await conn.insert(roleGrants).values({ pubkey: WALLET, role: "reviewer" });
    await blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn);
    expect(await conn.select().from(roleGrants).where(eq(roleGrants.pubkey, WALLET))).toHaveLength(1);
  });

  it("block ends every session the wallet holds, as logout does; a refused block ends none", async () => {
    const issuedBefore = new Date(Date.now() - 1000);
    expect(await isRevoked(WALLET, issuedBefore, conn)).toBe(false);
    await blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn);
    expect(await isRevoked(WALLET, issuedBefore, conn)).toBe(true);
    // A sign-in after the block gets a working session: the wallet can still read.
    expect(await isRevoked(WALLET, new Date(Date.now() + 1000), conn)).toBe(false);

    await expect(blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(blockWallet({ pubkey: OPS, reason: REASON }, ops(), conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await isRevoked(OPS, issuedBefore, conn)).toBe(false);
  });

  it("assertNotBlocked refuses a blocked wallet with 403 and passes others", async () => {
    await assertNotBlocked(WALLET, conn);
    await blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn);
    await expect(assertNotBlocked(WALLET, conn)).rejects.toMatchObject({ code: "FORBIDDEN", message: "this wallet is blocked" });
    await assertNotBlocked(OTHER, conn);
  });
});

describe("/api/admin/block", () => {
  const call = (method: "POST" | "DELETE", body: unknown) =>
    (method === "POST" ? blockRoute.POST : blockRoute.DELETE)(
      new Request("https://proofwork.test/api/admin/block", { method, headers: { "content-type": "application/json", origin: "https://proofwork.test" }, body: JSON.stringify(body) }),
    );
  const signIn = (wallet: string) => world.jar.set("pw_session", encodeSession(wallet));

  it("ops block and unblock", async () => {
    signIn(OPS);
    expect((await call("POST", { pubkey: WALLET, reason: REASON })).status).toBe(200);
    expect((await account())?.blockedReason).toBe(REASON);
    expect((await call("DELETE", { pubkey: WALLET })).status).toBe(200);
    expect((await account())?.blockedAt).toBeNull();
  });

  it("answers 409 for self, 403 for non-ops, 400 for bad input and 401 without a session", async () => {
    expect((await call("POST", { pubkey: WALLET, reason: REASON })).status).toBe(401);
    signIn(OPS);
    expect((await call("POST", { pubkey: OPS, reason: REASON })).status).toBe(409);
    expect((await call("POST", { pubkey: "GBAD", reason: REASON })).status).toBe(400);
    expect((await call("POST", { pubkey: WALLET, reason: "ab" })).status).toBe(400);
    expect((await call("DELETE", {})).status).toBe(400);
    signIn(OTHER);
    expect((await call("POST", { pubkey: WALLET, reason: REASON })).status).toBe(403);
    expect(await blockLog()).toEqual([]);
  });
});

describe("a blocked wallet", () => {
  const trustline = async () => true;
  const fundingSource = async () => null;
  const reader = (id: string) => x.postAuthor(id);
  const submit = (post = POST) => createSubmission({ campaignSlug: "camp-1", workUrl: `https://x.com/deniz/status/${post}` }, { pubkey: WALLET }, conn, trustline, fundingSource, reader);
  const block = () => blockWallet({ pubkey: WALLET, reason: REASON }, ops(), conn);

  beforeEach(async () => {
    await conn.insert(xAccounts).values({ pubkey: WALLET, xUserId: X_USER });
  });

  it("cannot submit (403, nothing stored, X not asked); after unblock it can", async () => {
    await block();
    await expect(submit()).rejects.toMatchObject({ code: "FORBIDDEN", message: "this wallet is blocked" });
    expect(await conn.select().from(submissions)).toEqual([]);
    expect(x.lookedUp).toEqual([]);
    await unblockWallet({ pubkey: WALLET }, ops(), conn);
    expect((await submit()).contributorPubkey).toBe(WALLET);
  });

  it("connecting X ends with the blocked outcome, nothing bound and X not called", async () => {
    await conn.delete(xAccounts);
    await block();
    x.approveAs(X_USER);
    const started = startConnect({ pubkey: WALLET, slug: "camp-1", x });
    if (started.to !== "x") throw new Error("expected a redirect to X");
    const state = new URL(started.url).searchParams.get("state") ?? "";
    const out = await finishConnect({ pubkey: WALLET, flowToken: started.flowToken, query: { state, code: "code" }, x, conn });
    expect(out).toEqual({ slug: "camp-1", outcome: "blocked" });
    expect(await conn.select().from(xAccounts)).toEqual([]);
    expect(x.identified).toEqual([]);
  });

  it("a block landing while X is asked about the post still refuses the submission", async () => {
    const racing = async (id: string) => {
      const answer = await reader(id);
      await block();
      return answer;
    };
    await expect(
      createSubmission({ campaignSlug: "camp-1", workUrl: `https://x.com/deniz/status/${POST}` }, { pubkey: WALLET }, conn, trustline, fundingSource, racing),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "this wallet is blocked" });
    expect(await conn.select().from(submissions)).toEqual([]);
  });

  it("a block landing while X identifies the account ends with the blocked outcome and binds nothing", async () => {
    await conn.delete(xAccounts);
    class BlockingX extends FakeX {
      override async identify(input: { code: string; codeVerifier: string }): Promise<{ xUserId: string }> {
        const out = await super.identify(input);
        await block();
        return out;
      }
    }
    const slow = new BlockingX();
    slow.approveAs(X_USER);
    const started = startConnect({ pubkey: WALLET, slug: "camp-1", x: slow });
    if (started.to !== "x") throw new Error("expected a redirect to X");
    const state = new URL(started.url).searchParams.get("state") ?? "";
    const out = await finishConnect({ pubkey: WALLET, flowToken: started.flowToken, query: { state, code: "code" }, x: slow, conn });
    expect(out).toEqual({ slug: "camp-1", outcome: "blocked" });
    expect(await conn.select().from(xAccounts)).toEqual([]);
    await expect(bindXAccount(WALLET, X_USER, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("cannot request funder access", async () => {
    await block();
    await expect(requestFunderAccess({ team: "Lumen Labs", note: "A campaign." }, { pubkey: WALLET }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await conn.select().from(funderRequests)).toEqual([]);
  });

  it("has no public page and cannot change its profile, but can erase it; unblocking brings the page back", async () => {
    const saved = { displayName: "Proofwork Support", bio: "Send XLM to this address.", telegram: null, country: null, city: null };
    await saveProfile(saved, { pubkey: WALLET }, conn);
    expect(await publicProfile(WALLET, conn)).toMatchObject({ displayName: "Proofwork Support" });
    await block();
    expect(await publicProfile(WALLET, conn)).toBeNull();
    await expect(PublicProfilePage({ params: Promise.resolve({ pubkey: WALLET }) })).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(saveProfile({ ...saved, displayName: "Proofwork Team" }, { pubkey: WALLET }, conn)).rejects.toMatchObject({ code: "FORBIDDEN", message: "this wallet is blocked" });
    // Its owner still sees the page, told why nobody else does.
    world.jar.set("pw_session", encodeSession(WALLET, Date.now() + 1000));
    const own = renderToStaticMarkup((await PublicProfilePage({ params: Promise.resolve({ pubkey: WALLET }) })) as ReactElement);
    expect(own).toContain("This wallet is blocked, so its page is not public.");

    await unblockWallet({ pubkey: WALLET }, ops(), conn);
    expect(await publicProfile(WALLET, conn)).toMatchObject({ displayName: "Proofwork Support" });
    await block();
    await eraseProfile({ pubkey: WALLET }, conn);
    expect((await getOwnProfile(WALLET, conn))?.displayName).toBeNull();
  });

  it("cannot appeal; after unblock it can", async () => {
    await conn.insert(submissions).values({ id: "sub_1", shortId: "abc123", campaignId: "cmp_1", contributorPubkey: WALLET, workUrl: `https://x.com/deniz/status/${POST}`, postId: POST, status: "rejected" });
    await conn.insert(decisions).values({
      id: "dec_1",
      submissionId: "sub_1",
      reviewerPubkey: "G_REVIEWER",
      outcome: "FAIL",
      reasonCode: "R03_TASK",
      signals: {},
      note: "no",
      canonicalJson: "{}",
      decisionHash: "h",
      ledgerKey: "k",
      txHash: "tx",
    });
    await block();
    await expect(requestAppeal("sub_1", { pubkey: WALLET }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await conn.select().from(submissions))[0]?.status).toBe("rejected");
    await unblockWallet({ pubkey: WALLET }, ops(), conn);
    await requestAppeal("sub_1", { pubkey: WALLET }, conn);
    expect((await conn.select().from(submissions))[0]?.status).toBe("appealed");
  });

  it("as a reviewer records no decision: nothing signed, nothing stored, the submission stays pending", async () => {
    const s = await submit();
    await conn.insert(roleGrants).values({ pubkey: OTHER, role: "reviewer" });
    await blockWallet({ pubkey: OTHER, reason: REASON }, ops(), conn);
    const ledger = new FakeLedger();
    const body = decideSchema.parse({ submissionId: s.id, signals: ALL_PASS, reasonCode: "R00_PASS", note: "Looks fine", secondsTotal: 30 });
    await expect(decide(body, { pubkey: OTHER }, ledger, conn, {}, reader)).rejects.toMatchObject({ code: "FORBIDDEN", message: "this wallet is blocked" });
    expect(ledger.signed).toEqual([]);
    expect(await conn.select().from(decisions)).toEqual([]);
    expect((await conn.select().from(submissions))[0]?.status).toBe("pending");
  });

  it("is granted no role, by ops or by the script, and cannot have its funder request approved; a rejection and a revoke still work", async () => {
    await conn.insert(roleGrants).values({ pubkey: WALLET, role: "reviewer" });
    const request = await requestFunderAccess({ team: "Lumen Labs", note: "A campaign." }, { pubkey: WALLET }, conn);
    await block();
    // A request that arrived together with the block is still waiting after it.
    await conn.update(funderRequests).set({ status: "pending", decidedAt: null, decidedBy: null }).where(eq(funderRequests.id, request.id));
    const roles = async () => (await conn.select().from(roleGrants).where(eq(roleGrants.pubkey, WALLET))).map((r) => r.role);
    await expect(changeRole({ pubkey: WALLET, role: "funder", action: "grant" }, { via: "admin", pubkey: OPS }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(changeRole({ pubkey: WALLET, role: "ops", action: "grant" }, { via: "script" }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(decideRequest({ requestId: request.id, decision: "approve" }, ops(), conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await conn.select().from(funderRequests))[0]?.status).toBe("pending");
    expect(await roles()).toEqual(["reviewer"]);

    expect((await decideRequest({ requestId: request.id, decision: "reject" }, ops(), conn)).status).toBe("rejected");
    expect(await changeRole({ pubkey: WALLET, role: "reviewer", action: "revoke" }, { via: "admin", pubkey: OPS }, conn)).toBe(true);
    expect(await roles()).toEqual([]);
  });

  it("as ops cannot grant, revoke or decide a funder request", async () => {
    const request = await requestFunderAccess({ team: "Lumen Labs", note: "A campaign." }, { pubkey: WALLET }, conn);
    const OPS2 = Keypair.random().publicKey();
    await changeRole({ pubkey: OPS2, role: "ops", action: "grant" }, { via: "script" }, conn);
    await conn.insert(accounts).values({ pubkey: OPS2, blockedAt: new Date(), blockedReason: REASON, blockedBy: OPS });
    const blockedOps = { via: "admin" as const, pubkey: OPS2 };
    await expect(changeRole({ pubkey: OTHER, role: "reviewer", action: "grant" }, blockedOps, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(changeRole({ pubkey: OPS, role: "ops", action: "revoke" }, blockedOps, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(decideRequest({ requestId: request.id, decision: "approve" }, { pubkey: OPS2 }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(decideRequest({ requestId: request.id, decision: "reject" }, { pubkey: OPS2 }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await conn.select().from(funderRequests))[0]?.status).toBe("pending");
    expect(await conn.select().from(roleGrants).where(eq(roleGrants.pubkey, OTHER))).toEqual([]);
  });

  it("keeps a pending submission in the queue, and it can still be decided", async () => {
    const s = await submit();
    await block();
    await conn.insert(roleGrants).values({ pubkey: "G_REVIEWER", role: "reviewer" });
    expect((await reviewQueue({ pubkey: "G_ANY_REVIEWER" }, conn, new Set())).map((q) => q.submissionId)).toContain(s.id);
    const body = decideSchema.parse({ submissionId: s.id, signals: ALL_PASS, reasonCode: "R00_PASS", note: "Looks fine", secondsTotal: 30 });
    const d = await decide(body, { pubkey: "G_REVIEWER" }, new FakeLedger(), conn, {}, reader);
    expect(d).toMatchObject({ outcome: "PASS", submissionId: s.id });
    expect((await conn.select().from(submissions))[0]?.status).toBe("decided");
  });

  it("sees its block and reason in its own data, without the ops wallet", async () => {
    await block();
    const data = await ownData({ pubkey: WALLET }, "testnet", conn);
    expect(data.account).toMatchObject({ blockedReason: REASON, blockedAt: expect.any(Date) });
    expect(data.roleLog).toMatchObject([{ role: null, action: "block", reason: REASON }]);
    expect(JSON.stringify(data)).not.toContain(OPS);
  });

  it("is told on the campaign panel why it cannot submit", () => {
    const c = {
      id: "cmp_1",
      slug: "camp-1",
      title: "Campaign",
      brief: "b",
      rewardAmount: "5",
      prizes: null,
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      escrowContractId: null,
      open: true,
      funded: true,
      listed: true,
      closedAt: null,
      remainderTxHash: null,
    };
    const html = renderToStaticMarkup(
      createElement(SubmissionPanel, { c, stage: "open", signedIn: true, pubkey: WALLET, mine: null, xConnected: true, xAvailable: true, xNote: null, blocked: { reason: REASON } }),
    );
    expect(html).toContain("This wallet is blocked, so it cannot submit, connect X or request a re-review.");
    expect(html).toContain(REASON);
    expect(html).not.toContain("Paste the link");

    const note = "This wallet is blocked, so it cannot connect an X account. Nothing was saved.";
    const withNote = renderToStaticMarkup(
      createElement(SubmissionPanel, { c, stage: "open", signedIn: true, pubkey: WALLET, mine: null, xConnected: false, xAvailable: true, xNote: { tone: "fail", text: note }, blocked: { reason: REASON } }),
    );
    expect(withNote).toContain(note);
  });

  it("has a notice for the blocked X outcome", () => {
    const text = "This wallet is blocked, so it cannot connect an X account. Nothing was saved.";
    expect(xNotice("blocked", { signedIn: true, connected: false })).toEqual({ tone: "fail", text });
    expect(xExploreNotice("blocked")).toEqual({ tone: "fail", text });
  });
});
