import { createHash, createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { and, eq, getTableName, is as isA, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import * as schema from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { FakeDecisionLedger } from "@/ledger/decision-ledger";
import { makeTestDb } from "./db";
import { horizonAccount, horizonAccountsOnly, openGate } from "./funder-wallet";

/**
 * Who may do what: every kind of action of every route a signed-in browser
 * calls, and every page of the workspace, against every kind of caller. The
 * tables are TABLE and PAGES below; the callers are in CALLERS.
 *
 * The real handlers and pages run on one database that holds one team's
 * campaign in every state and another team's beside it. Each request is taken
 * back afterwards, so all of them meet the same world. A refusal has to leave
 * every table as it was, send nothing to the escrow, the ledger or X, say
 * something, and tell nothing private.
 *
 * How much each limit allows is in route-limits.test.ts, requests from
 * another site are in write-routes.test.ts.
 */
const world = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  conn: undefined as unknown,
  escrow: undefined as unknown,
  ledger: undefined as unknown,
  /** The X account that wrote the post X is asked about. */
  author: "",
  /** Every key a limiter counted, and every call to the escrow, the ledger, X or Horizon, in order. */
  events: [] as string[],
}));

vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("404");
  },
  redirect: (to: string) => {
    throw new Error(`-> ${to}`);
  },
  useRouter: () => ({ refresh: () => undefined, push: () => undefined, replace: () => undefined }),
  usePathname: () => "/campaigns",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children) }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "", WalletCancelled: class extends Error {} }));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("@/x", () => ({
  getX: () => ({
    postAuthor: async () => {
      world.events.push("x.postAuthor");
      return { found: true, authorId: world.author, latestId: null };
    },
  }),
}));
vi.mock("@/escrow", () => ({
  getEscrow: () => watched("escrow", world.escrow as object),
  getLedger: () => watched("ledger", world.ledger as object),
  getPlatformKeys: () => ({ admin: "G_ADMIN", ops: "G_OPS", ledger: "G_LEDGER" }),
}));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), canBePaid: async () => true, readFundingSource: async () => null }));
vi.mock("@/lib/ratelimit", async (original) => ({ ...(await original<object>()), enforce: async (_: unknown, key: string) => void world.events.push(`limit ${key}`) }));

function watched(name: string, target: object): object {
  return new Proxy(target, {
    get(t, k) {
      const v: unknown = Reflect.get(t, k, t);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        world.events.push(`${name}.${String(k)}`);
        return (v as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
}
/** The calls that put something on Stellar. */
const SENDS = /^(escrow\.(submit|appendMilestones|approveMilestones|markDelivered)|ledger\.(sign|submit))$/;

const SECRET = "s".repeat(43);
const wallet = (name: string) => Keypair.fromRawEd25519Seed(createHash("sha256").update(name).digest()).publicKey();
/** Sealed reviews: the one who releases what a sealed campaign pays. */
const FOUNDER = wallet("the founder");

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", SECRET);
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
  vi.stubEnv("FUNDER_MAX_OPEN_CAMPAIGNS", "50");
  vi.stubEnv("FUNDER_MAX_OPEN_BUDGET", "100000");
  vi.stubEnv("SEALED_DUAL_REVIEW_ENABLED", "true");
  vi.stubEnv("SEALED_REVIEW_ADMIN_PUBKEY", FOUNDER);
  vi.stubGlobal(
    "fetch",
    horizonAccountsOnly(() => {
      world.events.push("horizon.account");
      return { status: 200, body: horizonAccount("1000.0000000") };
    }),
  );
});

const campaign = await import("@/services/campaign");
const payout = await import("@/services/payout");
const remainder = await import("@/services/remainder-op");
const { encodeSession } = await import("@/lib/session");

type Handler = (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
const routes = {
  "access/requests": await import("@/app/api/access/requests/route"),
  "admin/access": await import("@/app/api/admin/access/route"),
  "admin/block": await import("@/app/api/admin/block/route"),
  "admin/metrics": await import("@/app/api/admin/metrics/route"),
  "admin/x-accounts": await import("@/app/api/admin/x-accounts/route"),
  "auth/me": await import("@/app/api/auth/me/route"),
  campaigns: await import("@/app/api/campaigns/route"),
  "campaigns/[id]/escrow": await import("@/app/api/campaigns/[id]/escrow/route"),
  "campaigns/[id]/payouts": await import("@/app/api/campaigns/[id]/payouts/route"),
  "campaigns/[id]/remainder": await import("@/app/api/campaigns/[id]/remainder/route"),
  "campaigns/[id]/review-log": await import("@/app/api/campaigns/[id]/review-log/route"),
  "me/export": await import("@/app/api/me/export/route"),
  profile: await import("@/app/api/profile/route"),
  "profile/erase": await import("@/app/api/profile/erase/route"),
  review: await import("@/app/api/review/route"),
  "sealed-reviews": await import("@/app/api/sealed-reviews/route"),
  submissions: await import("@/app/api/submissions/route"),
  "submissions/[id]/appeal": await import("@/app/api/submissions/[id]/appeal/route"),
  "x/disconnect": await import("@/app/api/x/disconnect/route"),
};
/** The routes no page calls with `sendJson` or a download link, and the test that holds each. */
const ELSEWHERE: Record<string, string> = {
  "auth/challenge POST": "auth-challenge",
  "auth/verify POST": "auth-challenge",
  "auth/logout POST": "sign-out",
  "x/connect GET": "x-routes",
  "x/callback GET": "x-routes",
  "cron/posts POST": "cron-posts-route",
  "health GET": "health-route",
};

// ---- the people --------------------------------------------------------------

/** Who asks, and whose wallet that is. */
const CALLERS = {
  /** Signed in, with a profile and an X account, and without a role or a part in any campaign. */
  stranger: "stranger",
  /** The team behind these campaigns; after the operator took its role away; after the operator blocked it; the team behind the other one. */
  funder: "funder",
  exfunder: "funder",
  "funder!": "funder",
  funder2: "funder2",
  /** Reviews every campaign; only these; only the other one. */
  reviewer: "reviewer",
  "rev-here": "rev-here",
  "rev-2": "rev-2",
  "reviewer!": "reviewer",
  /** The operator, and a wallet with that role for these campaigns alone, which is worth nothing. */
  ops: "ops",
  "ops!": "ops",
  "ops-here": "ops-here",
  /** Settles the disputes of these campaigns; of the other one. */
  resolver: "resolver",
  resolver2: "resolver2",
  "resolver!": "resolver",
  /** Has posts in these campaigns; in the other one. */
  author: "author",
  author2: "author2",
  "author!": "author",
} as const;
type Caller = keyof typeof CALLERS;
const EVERYBODY = Object.keys(CALLERS) as Caller[];
const NOT_BLOCKED = EVERYBODY.filter((c) => !c.endsWith("!"));
const PEOPLE = [...new Set(Object.values(CALLERS))];
const keyOf = (c: Caller) => wallet(CALLERS[c]);
const xOf = (person: string) => `90${100 + (PEOPLE as string[]).indexOf(person)}`;

// ---- the world ---------------------------------------------------------------

const DAY = 86_400_000;
const LIMITS = { maxOpenCampaigns: 50, maxOpenBudget: "100000" };
const gate = () => ({ ...openGate(), limits: LIMITS });
/**
 * The team's campaigns, `cmp_<word>` and `<word>-camp`: not deployed;
 * deployed; deployed with a fund handed out; open with a post in review and a
 * failed one; ended with a winner approved and a pass left; paid per post,
 * with a pass; ended with nothing left to do; closed and unlisted, with a
 * remainder to return; under a sealed review.
 */
const STATES = ["draft", "idle", "empty", "open", "ended", "posts", "done", "closed", "sealed"] as const;

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;
/** The steps the funder and the resolver were given to sign, signed. */
const signed: Record<string, { opId: string; signedXdr: string }> = {};

async function build(): Promise<void> {
  const team = (name: string) => ({ pubkey: wallet(name), platformAdmin: "G_ADMIN", platformOps: "G_OPS" });
  const funder = team("funder");
  const add = (word: string, more: Partial<typeof schema.campaigns.$inferInsert> = {}) =>
    conn.insert(schema.campaigns).values({
      id: `cmp_${word}`, slug: `${word}-camp`, title: `The ${word} campaign`, brief: "A brief long enough to pass validation.",
      rewardAmount: "50", prizes: ["50", "30"], budget: "100", deadlineAt: new Date(Date.now() + 10 * DAY),
      funderPubkey: funder.pubkey, disputeResolverPubkey: wallet("resolver"), ...more,
    });
  const answer = (word: string, op: { opId: string; unsignedXdr: string }) => ({ campaignId: `cmp_${word}`, opId: op.opId, signedXdr: op.unsignedXdr });
  const deploy = async (word: string, by = funder) =>
    campaign.confirmDeploy(answer(word, await campaign.prepareDeploy(`cmp_${word}`, by, escrow, gate(), conn)), by, escrow, LIMITS, conn);
  const fund = async (word: string, by = funder) => {
    await deploy(word, by);
    await campaign.confirmFund(answer(word, await campaign.prepareFund(`cmp_${word}`, by, escrow, gate(), conn)), by, escrow, LIMITS, conn);
  };
  const over = (word: string) => conn.update(schema.campaigns).set({ deadlineAt: new Date(Date.now() - DAY) }).where(eq(schema.campaigns.id, `cmp_${word}`));
  let n = 0;
  const post = async (word: string, name: string, by: string, status: "pending" | "decided" | "rejected") => {
    const id = `sub_${word}_${name}`;
    const postId = `70${100 + n++}`;
    await conn.insert(schema.submissions).values({ id, shortId: `${word}-${name}`, campaignId: `cmp_${word}`, contributorPubkey: wallet(by), workUrl: `https://x.com/w/status/${postId}`, postId, status });
    if (status === "pending") return;
    const [outcome, reasonCode] = status === "rejected" ? (["FAIL", "R06_SPAM"] as const) : (["PASS", "R00_PASS"] as const);
    await conn.insert(schema.decisions).values({
      id: `dec_${word}_${name}`, submissionId: id, reviewerPubkey: wallet("judge"), outcome, reasonCode, signals: {}, note: `Note on ${word} ${name}`,
      canonicalJson: "{}", decisionHash: `h ${id}`, ledgerKey: `pw:${id}`, txHash: `t ${id}`,
    });
  };

  await conn.insert(schema.accounts).values([
    ...PEOPLE.map((p) => ({ pubkey: wallet(p), firstSeenAt: new Date(), lastSeenAt: new Date() })),
    { pubkey: wallet("outlaw"), blockedAt: new Date(), blockedReason: "Reason of outlaw", blockedBy: wallet("ops") },
  ]);
  await conn.insert(schema.profiles).values(PEOPLE.map((p) => ({ pubkey: wallet(p), displayName: `Name of ${p}`, bio: `Bio of ${p}`, telegram: `tg_of_${p}`, city: `City of ${p}`, country: "TR" })));
  await conn.insert(schema.xAccounts).values(PEOPLE.map((p) => ({ pubkey: wallet(p), xUserId: xOf(p) })));
  await conn.insert(schema.xAccountLinks).values(PEOPLE.map((p) => ({ id: `xln_${p}`, pubkey: wallet(p), xUserId: xOf(p) })));
  // Everybody ended their earlier sign-ins an hour ago.
  await conn.insert(schema.sessionRevocations).values(PEOPLE.map((p) => ({ pubkey: wallet(p), revokedBefore: new Date(Date.now() - 3_600_000) })));
  await conn.insert(schema.funderRequests).values({ id: "frq_waiting", pubkey: wallet("applicant"), team: "Team of applicant", note: "Plan of applicant" });
  for (const word of ["draft", "idle", "empty", "open", "ended", "done", "closed"]) await add(word);
  await add("posts", { prizes: null, rewardAmount: "10" });
  await add("other", { funderPubkey: wallet("funder2"), disputeResolverPubkey: wallet("resolver2") });
  await add("sealed", { prizes: null, rewardAmount: "10", founderSealedReview: true, releaseSignerPubkey: FOUNDER, escrowContractId: "C_SEALED", fundedAt: new Date() });
  await conn.insert(schema.roleGrants).values([
    { pubkey: wallet("funder"), role: "funder" },
    { pubkey: wallet("funder2"), role: "funder" },
    { pubkey: wallet("reviewer"), role: "reviewer" },
    { pubkey: wallet("ops"), role: "ops" },
    ...STATES.flatMap((word) => [
      { pubkey: wallet("rev-here"), role: "reviewer" as const, campaignId: `cmp_${word}` },
      { pubkey: wallet("ops-here"), role: "ops" as const, campaignId: `cmp_${word}` },
    ]),
    { pubkey: wallet("rev-2"), role: "reviewer", campaignId: "cmp_other" },
  ]);

  await deploy("idle");
  await deploy("empty");
  for (const word of ["open", "ended", "posts", "done", "closed"]) await fund(word);
  await fund("other", team("funder2"));
  // The sealed one is from before new ones were refused, so its escrow is a copy.
  escrow.escrows.set("C_SEALED", { ...structuredClone([...escrow.escrows.values()][0]!), engagementId: "sealed-camp" });
  await post("open", "new", "writer", "pending");
  await post("open", "failed", "author", "rejected");
  await post("other", "failed", "author2", "rejected");
  await post("posts", "passed", "writer", "decided");
  await post("sealed", "new", "writer", "pending");
  await post("sealed", "read", "author", "decided");
  await post("ended", "passed", "author", "decided");
  await post("ended", "won", "writer", "decided");
  for (const word of ["ended", "done", "closed"]) await over(word);
  await payout.approveWinners("cmp_ended", [{ submissionId: "sub_ended_won", place: 1 }], funder, escrow, conn, async () => ({ found: true, authorId: "1", latestId: null }));
  await payout.confirmClose(answer("closed", await payout.prepareClose("cmp_closed", funder, escrow, conn)), funder, escrow, conn);
  await conn.update(schema.campaigns).set({ unlistedAt: new Date() }).where(eq(schema.campaigns.id, "cmp_closed"));
  await conn.insert(schema.sealedReviews).values({
    id: "sdr_sealed", submissionId: "sub_sealed_read", campaignId: "cmp_sealed", status: "finalized", itemRef: "item", schemaRef: "schema", contractId: "C_ROUND", roundId: "1", revealRound: 1,
    commitDeadline: new Date(), revealDeadline: new Date(), auditorPubkey: "auditor", operatorPubkey: funder.pubkey, receiptVerified: true, finalDecisionId: "dec_sealed_read", createdBy: funder.pubkey,
  });
  await conn.insert(schema.sealedReviewAssignments).values([FOUNDER, funder.pubkey].map((reviewerPubkey, i) => ({ id: `sra_sealed_${i}`, sealedReviewId: "sdr_sealed", reviewerPubkey })));

  // Handed out last: each carries its wallet's next sequence number.
  const hand = (name: string, op: { opId: string; unsignedXdr: string } | undefined) => {
    if (!op) throw new Error(`nothing to sign for ${name}`);
    signed[name] = { opId: op.opId, signedXdr: op.unsignedXdr };
  };
  hand("deploy", await campaign.prepareDeploy("cmp_draft", funder, escrow, gate(), conn));
  hand("fund", await campaign.prepareFund("cmp_empty", funder, escrow, gate(), conn));
  hand("release", (await payout.prepareReleaseOp("cmp_ended", ["sub_ended_won"], funder, escrow, conn))[0]);
  hand("close", await payout.prepareClose("cmp_done", funder, escrow, conn));
  hand("return", await remainder.prepareRemainderReturn("cmp_closed", { pubkey: wallet("resolver") }, escrow, conn));
}

beforeAll(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.escrow = escrow = new FakeEscrow();
  world.ledger = new FakeDecisionLedger();
  await build();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await close();
});

// ---- the table: who may do what ------------------------------------------------

interface Ask {
  /** The route's folder under src/app/api. */
  to: keyof typeof routes;
  method: string;
  body?: unknown;
  /** The id in the address. */
  id?: string;
  query?: string;
  /** What every row it changes names; the caller's own wallet unless given. */
  about?: string;
}
const post = (to: Ask["to"], body: unknown, more: Partial<Ask> = {}): Ask => ({ to, method: "POST", body, ...more });
const get = (to: Ask["to"], more: Partial<Ask> = {}): Ask => ({ to, method: "GET", ...more });
const on = (word: string) => ({ id: `cmp_${word}`, about: word });
const HASH = "a".repeat(64);
const YES = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const NO = { ...YES, account_genuine: false, content_original: false, not_spam: false };

/** Who gets it done, and who is told instead that it cannot be done now (409). Everybody else is refused (403). */
type Line = [ask: () => Ask, may: string, notNow?: string];
const admin = (to: Ask["to"], body: () => Record<string, string>, about: string, method = "POST"): Line => [() => post(to, body(), { method, about: wallet(about) }), "ops"];
const step = (to: "escrow" | "payouts" | "remainder", word: string, body: () => object, may: string): Line => [() => post(`campaigns/[id]/${to}`, body(), on(word)), may];
const sealed = (body: object): Line => [() => post("sealed-reviews", body), "", "funder exfunder"];

const TABLE: Record<string, Line> = {
  "ask for funder access": [() => post("access/requests", { team: "Team new", note: "What we plan." }), NOT_BLOCKED.join(" "), "funder funder2"],
  "approve a request": admin("admin/access", () => ({ action: "approve", requestId: "frq_waiting" }), "applicant"),
  "refuse a request": admin("admin/access", () => ({ action: "reject", requestId: "frq_waiting" }), "applicant"),
  "take the funder role": admin("admin/access", () => ({ action: "revoke", pubkey: wallet("funder2") }), "funder2"),
  "make a reviewer": admin("admin/access", () => ({ action: "grant_reviewer", pubkey: wallet("applicant") }), "applicant"),
  "take the reviewer role": admin("admin/access", () => ({ action: "revoke_reviewer", pubkey: wallet("reviewer") }), "reviewer"),
  "block a wallet": admin("admin/block", () => ({ pubkey: wallet("applicant"), reason: "Farming." }), "applicant"),
  "lift a block": admin("admin/block", () => ({ pubkey: wallet("outlaw") }), "outlaw", "DELETE"),
  "read the metrics": [() => get("admin/metrics"), "ops ops!"],
  "read the X accounts": [() => get("admin/x-accounts"), "ops ops!"],

  "create a campaign": [() => post("campaigns", { title: "One more", brief: "A brief long enough to pass validation.", prizes: ["5"], budget: "10", deadlineAt: new Date(Date.now() + DAY).toISOString(), disputeResolverPubkey: wallet("resolver2") }), "funder funder2"],
  "list its campaigns": [() => get("campaigns"), "funder funder! funder2"],
  "prepare the deploy": step("escrow", "draft", () => ({ action: "prepare", kind: "deploy" }), "funder"),
  "send the deploy": step("escrow", "draft", () => ({ action: "submit", kind: "deploy", ...signed["deploy"] }), "funder"),
  "prepare the fund": step("escrow", "empty", () => ({ action: "prepare", kind: "fund" }), "funder"),
  "send the fund": step("escrow", "empty", () => ({ action: "submit", kind: "fund", ...signed["fund"] }), "funder funder!"),
  "give the campaign up": step("escrow", "idle", () => ({ action: "abandon" }), "funder exfunder funder!"),
  "check a winner": step("payouts", "ended", () => ({ action: "approve", winners: [{ submissionId: "sub_ended_passed", place: 2 }], dryRun: true }), "funder exfunder"),
  "pick a winner": step("payouts", "ended", () => ({ action: "approve", winners: [{ submissionId: "sub_ended_passed", place: 2 }] }), "funder exfunder"),
  "approve a post": step("payouts", "posts", () => ({ action: "approve", submissionIds: ["sub_posts_passed"] }), "funder exfunder"),
  "approve a sealed post": step("payouts", "sealed", () => ({ action: "approve", submissionIds: ["sub_sealed_read"] }), ""),
  "prepare the release": step("payouts", "ended", () => ({ action: "prepare", kind: "release", submissionIds: ["sub_ended_won"] }), "funder exfunder funder!"),
  "send the release": step("payouts", "ended", () => ({ action: "submit", kind: "release", ...signed["release"] }), "funder exfunder funder!"),
  "prepare the close": step("payouts", "done", () => ({ action: "prepare", kind: "close" }), "funder exfunder funder!"),
  "send the close": step("payouts", "done", () => ({ action: "submit", kind: "close", ...signed["close"] }), "funder exfunder funder!"),
  "prepare the return": step("remainder", "closed", () => ({ action: "prepare" }), "resolver"),
  "send the return": step("remainder", "closed", () => ({ action: "submit", ...signed["return"] }), "resolver"),
  "read the review log": [() => get("campaigns/[id]/review-log", on("open")), "funder exfunder funder! reviewer rev-here reviewer!"],
  "read it as JSON": [() => get("campaigns/[id]/review-log", { ...on("open"), query: "?format=json" }), "funder exfunder funder! reviewer rev-here reviewer!"],

  "pass a post": [() => post("review", { submissionId: "sub_open_new", signals: YES, reasonCode: "R00_PASS", note: "Fine.", secondsTotal: 30 }, { about: "sub_open_new" }), "reviewer rev-here"],
  "fail a post": [() => post("review", { submissionId: "sub_open_new", signals: NO, reasonCode: "R06_SPAM", note: "Spam.", secondsTotal: 30 }, { about: "sub_open_new" }), "reviewer rev-here"],
  "decide a sealed post": [() => post("review", { submissionId: "sub_sealed_new", signals: YES, reasonCode: "R00_PASS", note: "Fine.", secondsTotal: 30 }), ""],
  "enter the campaign": [() => post("submissions", { campaignSlug: "open-camp", workUrl: "https://x.com/w/status/5555" }), "stranger funder2 rev-2 ops ops-here resolver2 author2", "author"],
  "ask for the re-review": [() => post("submissions/[id]/appeal", {}, { id: "sub_open_failed", about: "sub_open_failed" }), "author"],
  "seal a post": sealed({ action: "prepare", submissionId: "sub_sealed_new" }),
  "register the round": sealed({ action: "register", sealedReviewId: "sdr_sealed", roundId: "2", txHash: HASH }),
  "record a commit": sealed({ action: "commit", sealedReviewId: "sdr_sealed", txHash: HASH }),
  "record a reveal": sealed({ action: "reveal", sealedReviewId: "sdr_sealed", txHash: HASH }),
  "clear the round": sealed({ action: "clear", sealedReviewId: "sdr_sealed", txHash: HASH }),
  "record its decision": [() => post("sealed-reviews", { action: "finalize", sealedReviewId: "sdr_sealed", selectedReviewer: FOUNDER }), ""],

  "who am I": [() => get("auth/me"), EVERYBODY.join(" ")],
  "save my profile": [() => post("profile", { displayName: "New name" }, { method: "PUT" }), NOT_BLOCKED.join(" ")],
  "put the profile off": [() => post("profile", { action: "later" }), EVERYBODY.join(" ")],
  "erase my profile": [() => post("profile/erase", {}), EVERYBODY.join(" ")],
  "get my data": [() => get("me/export"), EVERYBODY.join(" ")],
  "disconnect my X": [() => post("x/disconnect", {}), NOT_BLOCKED.join(" "), "author author2"],
};
const NAMES = Object.keys(TABLE);
const has = (list: string | undefined, c: Caller) => (list ?? "").split(" ").includes(c);
const expected = ([, may, notNow]: Line, c: Caller) => (has(notNow, c) ? 409 : has(may, c) ? 200 : 403);
/** Somebody the action is open to; the funder where it is open to nobody. */
const doerOf = (name: string): Caller => (EVERYBODY.find((c) => expected(TABLE[name]!, c) === 200) ?? "funder") as Caller;

// ---- the pages -------------------------------------------------------------------

const page = {
  admin: (await import("@/app/(workspace)/admin/page")).default,
  metrics: (await import("@/app/(workspace)/admin/metrics/page")).default,
  campaigns: (await import("@/app/(workspace)/campaigns/page")).default,
  campaign: (await import("@/app/(workspace)/campaigns/[slug]/page")).default,
  create: (await import("@/app/(workspace)/campaigns/new/page")).default,
  mine: (await import("@/app/(workspace)/me/submissions/page")).default,
  profile: (await import("@/app/(workspace)/profile/page")).default,
  review: (await import("@/app/(workspace)/review/page")).default,
  sealed: (await import("@/app/(workspace)/review/sealed/page")).default,
  round: (await import("@/app/(workspace)/review/sealed/[id]/page")).default,
  layout: (await import("@/app/(workspace)/layout")).default,
} as unknown as Record<string, (props: Record<string, unknown>) => Promise<unknown>>;
const query = (o: Record<string, string> = {}) => ({ searchParams: Promise.resolve(o) });
const under = (o: Record<string, string>) => ({ params: Promise.resolve(o), ...query() });
const campaignPage = (slug: string) => () => page["campaign"]!(under({ slug }));
const settings = (section: string) => () => page["profile"]!(query({ tab: "settings", section }));
const ALL = EVERYBODY.join(" ");
const OWNER = "funder exfunder funder!";

/** Who sees the page, and what everybody else gets, a 404 unless said. */
const PAGES: Record<string, [open: () => Promise<unknown>, may: string, otherwise?: string]> = {
  "/admin": [() => page["admin"]!(query()), "ops ops! resolver resolver!"],
  "/admin?requests=2": [() => page["admin"]!(query({ requests: "2" })), "ops ops! resolver resolver!"],
  "/admin/metrics": [() => page["metrics"]!(query()), "ops ops!"],
  "/campaigns": [() => page["campaigns"]!({}), ALL],
  "/campaigns/new": [() => page["create"]!({}), "funder funder2", "-> /campaigns"],
  // Without an escrow there is nothing for its owner to finish or get back once the role is gone.
  "/campaigns/draft-camp": [campaignPage("draft-camp"), "funder funder!"],
  ...Object.fromEntries(["idle", "empty", "open", "ended", "posts", "done", "closed", "sealed"].map((word) => [`/campaigns/${word}-camp`, [campaignPage(`${word}-camp`), OWNER]])),
  "/campaigns/other-camp": [campaignPage("other-camp"), "funder2"],
  "/campaigns/nowhere": [campaignPage("nowhere"), ""],
  "/campaigns/cmp_open": [campaignPage("cmp_open"), ""],
  "/me/submissions": [async () => page["mine"]!({}), "", "-> /profile?tab=submissions"],
  "/profile": [() => page["profile"]!(query()), ALL],
  "/profile?tab=submissions": [() => page["profile"]!(query({ tab: "submissions" })), ALL],
  ...Object.fromEntries(["profile", "connections", "wallet", "privacy"].map((s) => [`/profile, settings, ${s}`, [settings(s), ALL]])),
  "/review": [() => page["review"]!({}), ALL],
  "/review/sealed": [() => page["sealed"]!({}), ALL],
  "/review/sealed/sdr_sealed": [() => page["round"]!(under({ id: "sdr_sealed" })), OWNER],
  "/review/sealed/sdr_nowhere": [() => page["round"]!(under({ id: "sdr_nowhere" })), ""],
  "the menu": [() => page["layout"]!({ children: null }), ALL],
};

async function look([open]: (typeof PAGES)[string]): Promise<{ is: string; html: string }> {
  world.events.length = 0;
  try {
    const html = renderToStaticMarkup((await open()) as ReactElement);
    return { is: html.includes("Connect your Stellar wallet to continue") ? "sign in" : "page", html };
  } catch (e) {
    return { is: (e as Error).message, html: "" };
  }
}

// ---- asking ------------------------------------------------------------------------

const TABLES = (Object.values(schema) as unknown[]).filter((t): t is PgTable => isA(t, PgTable)).map((t) => getTableName(t));
/** Every stored row as text. */
async function rows(from: Db): Promise<string[]> {
  const all = sql.join(TABLES.map((t) => sql`select ${t}::text || ' ' || t::text as line from ${sql.identifier(t)} t`), sql` union all `);
  return ((await from.execute(all)) as unknown as { rows: Array<{ line: string }> }).rows.map((r) => r.line);
}

/** The in-memory escrow or ledger as it is now, and the way back to it. */
function keep(fake: object): () => void {
  const own = fake as Record<string, unknown>;
  const copy = (v: unknown) => (v instanceof Map ? new Map(v) : v instanceof Set ? new Set(v) : Array.isArray(v) ? [...(v as unknown[])] : v);
  const was = Object.keys(own).map((k) => [k, copy(own[k])] as const);
  const states = [...escrow.escrows].map(([id, s]) => [id, structuredClone(s)] as const);
  return () => {
    for (const [k, v] of was) own[k] = k === "escrows" ? new Map(states) : v;
  };
}

interface Answer {
  status: number;
  text: string;
  events: string[];
  /** The rows it changed, as they were and as they are. */
  changes: string[];
}
class TakenBack extends Error {}

/** Asks, reads what that changed, and takes it back: rows, escrow and ledger are as before afterwards. */
async function ask(a: Ask, headers: Record<string, string> = {}): Promise<Answer> {
  const handler = (routes[a.to] as unknown as Record<string, Handler>)[a.method]!;
  const body = a.body === undefined ? undefined : typeof a.body === "string" ? a.body : JSON.stringify(a.body);
  const req = new Request(`https://proofwork.test/api/asked${a.query ?? ""}`, {
    method: a.method,
    headers: { "content-type": "application/json", origin: "https://proofwork.test", "x-forwarded-for": "203.0.113.7", ...headers },
    ...(body === undefined ? {} : { body }),
  });
  const back = [keep(escrow), keep(world.ledger as object)];
  const answer: Answer = { status: 0, text: "", events: [], changes: [] };
  let after: string[] = [];
  world.events.length = 0;
  try {
    await conn.transaction(async (tx) => {
      world.conn = tx;
      const res = await handler(req, { params: Promise.resolve({ id: a.id ?? "" }) });
      Object.assign(answer, { status: res.status, text: await res.text(), events: [...world.events] });
      // Postgres gives a transaction its id with the first write: without one there is nothing to compare.
      const { rows: [wrote] } = (await tx.execute(sql`select pg_current_xact_id_if_assigned() as id`)) as unknown as { rows: Array<{ id: string | null }> };
      if (wrote!.id !== null) after = await rows(tx as unknown as Db);
      throw new TakenBack();
    });
  } catch (e) {
    if (!(e instanceof TakenBack)) throw e;
  } finally {
    world.conn = conn;
    for (const undo of back) undo();
  }
  if (after.length > 0) {
    const before = await rows(conn);
    const [was, is] = [new Set(before), new Set(after)];
    answer.changes = [...before.filter((r) => !is.has(r)), ...after.filter((r) => !was.has(r))];
  }
  return answer;
}

const signIn = (token: string | undefined) => void (token === undefined ? world.jar.delete("pw_session") : world.jar.set("pw_session", token));
const signInAs = (c: Caller) => {
  signIn(encodeSession(keyOf(c)));
  world.author = xOf(CALLERS[c]);
};

/** Signs the caller in, after what the operator did to its wallet; the answer takes that back. */
async function become(c: Caller): Promise<() => Promise<unknown>> {
  signInAs(c);
  const pubkey = keyOf(c);
  if (c === "exfunder") {
    const [grant] = await conn.delete(schema.roleGrants).where(and(eq(schema.roleGrants.pubkey, pubkey), eq(schema.roleGrants.role, "funder"))).returning();
    return () => conn.insert(schema.roleGrants).values(grant!);
  }
  if (c.endsWith("!")) {
    const own = eq(schema.accounts.pubkey, pubkey);
    await conn.update(schema.accounts).set({ blockedAt: new Date(), blockedReason: "Reason of the block", blockedBy: wallet("ops") }).where(own);
    return () => conn.update(schema.accounts).set({ blockedAt: null, blockedReason: null, blockedBy: null }).where(own);
  }
  return async () => undefined;
}

// ---- what must hold for every answer ------------------------------------------------

/** Keys, the app's own ids, SQL and stacks: nothing a refusal may print. */
const INTERNAL = /\b[GSC][A-Z2-7]{55}\b|\b(cmp|sub|dec|pay|op|frq|sdr|sra|xln|acl)_\w|\bselect\b[^.]*\bfrom\b|insert into|node_modules|\.ts:\d/i;
/** What only the person it is about, and the operator, may read. */
const secretsOf = (person: string) => [`tg_of_${person}`, `City of ${person}`, xOf(person)];
const tells = (text: string, c: Caller): string[] =>
  CALLERS[c] === "ops" ? [] : [...PEOPLE.filter((p) => p !== CALLERS[c]).flatMap(secretsOf), "Team of applicant", "Plan of applicant", "Reason of outlaw"].filter((s) => new RegExp(`(?<![\\w-])${s}(?![\\w-])`).test(text));

function wrongWith(a: Ask, c: Caller, { status, text, events, changes }: Answer): string[] {
  const wrong: string[] = tells(text, c).map((s) => `tells "${s}"`);
  const [limits, calls] = [events.filter((e) => e.startsWith("limit ")), events.filter((e) => !e.startsWith("limit "))];
  if (events.length > 0 && !events[0]!.startsWith("limit ")) wrong.push(`${events[0]} before the limiter`);
  // Creating and listing campaigns ask for the role first, which is one read, so that refusal is not counted.
  if (limits.length === 0 && status !== 403 && a.to !== "auth/me") wrong.push("not counted by a limiter");
  // Counted per wallet, so nobody uses up another's tries. A new wallet costs nothing, so access requests count by address too, and posts by the wallet's own X account.
  const besides = ["limit access:ip:203.0.113.7", `limit submit:day:x:${xOf(CALLERS[c])}`];
  for (const l of limits) if (!l.includes(keyOf(c)) && !besides.includes(l)) wrong.push(`counted under ${l}`);
  if (status === 200) {
    // `review_time` is keyed by its decision, and `job_run` notes that X answered.
    for (const r of changes) if (!r.includes(a.about ?? keyOf(c)) && !/^(review_time|job_run) /.test(r)) wrong.push(`changed ${r}`);
    return wrong;
  }
  if (changes.length > 0) wrong.push(`refused with ${changes.length} rows changed`);
  for (const e of calls) if (SENDS.test(e)) wrong.push(`refused after ${e}`);
  // The owner's own blocked wallet is refused once what is already on chain was looked at. So is an owner whose funder
  // access was taken away: the escrow's balance says whether the wallet sent the fund it was given.
  const mayLook = c.endsWith("!") || (c === "exfunder" && calls.every((e) => e === "escrow.readOnChain"));
  if (status === 403 && calls.length > 0 && !mayLook) wrong.push(`refused after ${calls.join(", ")}`);
  const { message } = JSON.parse(text) as { message?: string };
  if (!message) wrong.push("says nothing");
  const shown = INTERNAL.exec(text);
  if (shown) wrong.push(`tells ${shown[0]}`);
  return wrong;
}

describe.each(EVERYBODY)("%s", (caller) => {
  it("may do what the table says, and a refusal changes, sends and tells nothing", async () => {
    const back = await become(caller);
    const got: Record<string, number> = {};
    const wrong: string[] = [];
    for (const [name, line] of Object.entries(TABLE)) {
      const a = line[0]();
      const answer = await ask(a);
      got[name] = answer.status;
      wrong.push(...wrongWith(a, caller, answer).map((w) => `${name}: ${w}`));
    }
    await back();
    expect(got).toEqual(Object.fromEntries(NAMES.map((name) => [name, expected(TABLE[name]!, caller)])));
    expect(wrong).toEqual([]);
  });

  it("sees the pages the table says, and nothing of anybody else's", async () => {
    const back = await become(caller);
    const got: Record<string, string> = {};
    const wrong: string[] = [];
    for (const [name, line] of Object.entries(PAGES)) {
      const { is: what, html } = await look(line);
      got[name] = what;
      wrong.push(...tells(html, caller).map((s) => `${name} tells "${s}"`));
    }
    await back();
    expect(got).toEqual(Object.fromEntries(Object.entries(PAGES).map(([name, [, may, otherwise]]) => [name, has(may, caller) ? "page" : (otherwise ?? "404")])));
    expect(wrong).toEqual([]);
  });
});

/** A cookie signed with the site's secret. */
const cookie = (payload: Record<string, unknown>) => {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
};
const now = () => ({ iat: Math.floor(Date.now() / 1000), iatMs: Date.now(), exp: Math.floor(Date.now() / 1000) + 3600 });

describe("a browser without a valid session", () => {
  it.each<[string, (pk: string) => string | undefined]>([
    ["no cookie", () => undefined],
    ["a cookie that is none of ours", () => "abc.def"],
    ["a cookie signed by somebody else", (pk) => `${encodeSession(pk).split(".")[0]}.${"A".repeat(43)}`],
    ["a cookie older than a day", (pk) => encodeSession(pk, Date.now() - 25 * 3_600_000)],
    ["a sign-in of the other network", (pk) => cookie({ pk, ...now(), net: "mainnet" })],
    ["a sign-in that names no network", (pk) => cookie({ pk, ...now() })],
    ["a sign-in from before its wallet signed out everywhere", (pk) => encodeSession(pk, Date.now() - 2 * 3_600_000)],
  ])("%s: does nothing, changes nothing, and is asked to connect the wallet", async (_, token) => {
    const wrong: string[] = [];
    for (const name of NAMES) {
      signIn(token(keyOf(doerOf(name))));
      const { status, text, events, changes } = await ask(TABLE[name]![0]());
      const said = name === "who am I" ? '200 {"pubkey":null,"roles":[]}' : '401 {"error":"UNAUTHENTICATED","message":"Your sign-in has ended. Connect your wallet again.","details":null}';
      if (`${status} ${text}` !== said || events.length + changes.length > 0) wrong.push(`${name}: ${status} ${text} ${events.join()} ${changes.length}`);
    }
    for (const [name, line] of Object.entries(PAGES)) {
      signIn(token(wallet(has(line[1], "ops") ? "ops" : "funder")));
      const { is: what, html } = await look(line);
      const shown = name === "the menu" ? "page" : (line[2]?.startsWith("-> ") ?? false) ? line[2] : "sign in";
      if (what !== shown || PEOPLE.some((p) => html.includes(`Name of ${p}`) || html.includes(`${wallet(p)}`))) wrong.push(`${name}: ${what}`);
    }
    expect(wrong).toEqual([]);
  });
});

/** What a click on a plain link leaves the browser with: a file and the page still there, or what comes in place of the page. */
async function follow(href: string): Promise<string> {
  const id = /^\/api\/campaigns\/([\w-]+)\//.exec(href)?.[1] ?? "";
  const to = href.replace(/^\/api\/|\?.*$/g, "").replace(`/${id}/`, "/[id]/") as Ask["to"];
  const req = new Request(`https://proofwork.test${href}`, { headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } });
  const res = await (routes[to] as unknown as Record<string, Handler>)["GET"]!(req, { params: Promise.resolve({ id }) });
  return res.headers.get("content-disposition")?.startsWith("attachment;") ? "a file" : (res.headers.get("location") ?? `${res.status} ${await res.text()}`);
}

describe("a link to a file", () => {
  it("leads back to the page it is on, which asks for the wallet, when the sign-in ended while that page was open", async () => {
    const [found, wrong] = [new Set<string>(), new Set<string>()];
    for (const caller of NOT_BLOCKED) {
      for (const [name, line] of Object.entries(PAGES)) {
        signInAs(caller);
        for (const [link, href] of (await look(line)).html.matchAll(/<a [^>]*href="(\/api\/[^"]+)"[^>]*>/g)) {
          found.add(href!.replace(/cmp_\w+/, "[id]").replace(/\?.*/, ""));
          signInAs(caller);
          const before = await follow(href!);
          signIn(undefined);
          const after = await follow(href!);
          if (before !== "a file" || after !== name.replace(/\?.*/, "")) wrong.add(`${name}: ${href} -> ${before}, then ${after}`);
          // A browser saves what answers a link with this attribute, and that is then the page asking for the wallet.
          if (/ download[ =>]/.test(link)) wrong.add(`${name}: ${href} saves whatever comes`);
        }
      }
    }
    expect([...wrong]).toEqual([]);
    expect([...found].sort()).toEqual(["/api/admin/metrics", "/api/admin/x-accounts", "/api/campaigns/[id]/review-log"]);
  });
});

describe("whoever may do it", () => {
  /** Every action by somebody it is open to, changed by `change`; what that answers and does. */
  async function each(names: readonly string[], change: (a: Ask, name: string) => Ask[], check: (answer: Answer, plain: Ask, name: string) => string | false | null, headers?: Record<string, string>): Promise<string[]> {
    const wrong: string[] = [];
    for (const name of names) {
      const doer = doerOf(name);
      signInAs(doer);
      const plain = TABLE[name]![0]();
      for (const a of change(plain, name)) {
        const answer = await ask(a, headers);
        const said = check(answer, plain, name);
        const sent = answer.status !== 200 && (answer.changes.length > 0 || answer.events.some((e) => SENDS.test(e)));
        if (said || sent) wrong.push(`${name}: ${said || "refused after it did something"} (${JSON.stringify(a.body)?.slice(0, 120)}, ${a.id}) -> ${answer.status} ${answer.text.slice(0, 160)}`);
      }
    }
    return wrong;
  }
  const WRITES = NAMES.filter((n) => TABLE[n]![0]().method !== "GET");
  /** What a page asks for with `sendJson`; the others are links that download a file and read only. */
  const LINKS = ["read the metrics", "read the X accounts", "read the review log", "read it as JSON"];

  it("on a page drawn for another wallet: nothing is done to the wallet signed in now", async () => {
    const REFUSED = "This page was opened with another wallet than the one signed in to this browser now. Reload it, then try again.";
    const check = ({ status, text, events }: Answer) => (status !== 409 || !text.includes(REFUSED) || events.length > 0) && "not refused";
    expect(await each(NAMES.filter((n) => !LINKS.includes(n)), (a) => [a], check, { "x-page-wallet": wallet("somebody else") })).toEqual([]);
  });

  it("with a body that is none: 400, before anything is counted or done", async () => {
    const BODIES = ["{", "null", "[]", '"x"', "7", '{"a":"\\u0000"}', "[".repeat(50_000), JSON.stringify({ a: "x".repeat(1_000_000) }).slice(0, -1)];
    const check = ({ status, text, events }: Answer) => (status !== 400 || !text.includes('"VALIDATION"') || events.length > 0) && "not refused";
    expect(await each(WRITES, (a) => BODIES.map((body) => ({ ...a, body })), check)).toEqual([]);
  });

  it("with a wrong value in any field: an answer, never a crash", async () => {
    const WRONG = [null, -1, "", " ", "x".repeat(100_000), "G".repeat(56), [], {}, [null]];
    const change = (a: Ask) => Object.keys(a.body as object).flatMap((field) => WRONG.map((v) => ({ ...a, body: { ...(a.body as object), [field]: v } })));
    expect(await each(WRITES, change, ({ status }) => status >= 500 && "crashed")).toEqual([]);
  });

  it("with fields that name somebody else, a role or money: they are not used", async () => {
    const victim = wallet("victim");
    const extra = {
      pubkey: victim, actor: { pubkey: victim }, funderPubkey: victim, contributorPubkey: victim, reviewerPubkey: victim, releaseSignerPubkey: victim, platformOps: victim, receiver: victim,
      role: "ops", roles: ["ops"], status: "paid", fundedAt: new Date(), closedAt: new Date(), campaignId: "cmp_other", id: "cmp_other", escrowContractId: "C_EVIL", amount: "1000000", xUserId: "1", postId: "1", txHash: HASH,
    };
    const check = ({ status, changes }: Answer, plain: Ask, name: string) =>
      changes.some((r) => /C_EVIL|1000000/.test(r) || r.includes(victim)) ? "used" : ![expected(TABLE[name]!, doerOf(name)), 400].includes(status) && "another answer";
    expect(await each(WRITES, (a) => [{ ...a, body: { ...extra, ...(a.body as object) } }], check)).toEqual([]);
  });

  it("with an id that does not exist, or is none: 404 or 400", async () => {
    const swap: Record<string, unknown> = { submissionId: "sub_nowhere", submissionIds: ["sub_nowhere"], winners: [{ submissionId: "sub_nowhere", place: 2 }], opId: "op_nowhere", requestId: "frq_nowhere", sealedReviewId: "sdr_nowhere", campaignSlug: "nowhere" };
    const change = (a: Ask): Ask[] => [
      ...(a.id === undefined ? [] : ["nowhere", "CMP_OPEN", "", "x".repeat(65), "a b", "../cmp_open", "cmp_open'--", "a\u0000"].map((id) => ({ ...a, id }))),
      ...Object.keys((a.body as object | undefined) ?? {}).flatMap((field) => (field in swap ? [{ ...a, body: { ...(a.body as object), [field]: swap[field] } }] : [])),
    ];
    // A release is built for those of the chosen posts that can be paid, so for an unknown one there is nothing to sign.
    const check = ({ status, text }: Answer) => status !== 404 && status !== 400 && text !== '{"ops":[]}' && "another answer";
    // Nothing here is open to anybody, so the answer is the refusal of the table.
    const closed = ["approve a sealed post", "decide a sealed post", "record its decision"];
    expect(await each(NAMES.filter((n) => !closed.includes(n)), change, check)).toEqual([]);
  });
});

describe("a wallet without a part in a campaign", () => {
  it("learns nothing from the refusal: one answer for all that are not public yet, and one for all that are", async () => {
    signInAs("stranger");
    for (const [name, line] of Object.entries(TABLE)) {
      const a = line[0]();
      if (!a.id?.startsWith("cmp_")) continue;
      for (const words of [["draft", "idle", "empty"], ["open", "ended", "posts", "done", "closed", "other"]]) {
        const heard = new Set<string>();
        for (const word of words) heard.add((await ask({ ...a, id: `cmp_${word}` })).text);
        expect([...heard], `${name}: ${words.join(", ")}`).toHaveLength(1);
      }
    }
  });
});

describe("the tables", () => {
  const under = (dir: string, file: string) => (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.split("/").pop() === file).map((f) => f.slice(0, -file.length - 1)).sort();

  it("name every route and every method of it", () => {
    const api = join(process.cwd(), "src/app/api");
    const exist = under(api, "route.ts").flatMap((dir) =>
      [...readFileSync(join(api, dir, "route.ts"), "utf8").matchAll(/^export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE)\b/gm)].map((m) => `${dir} ${m[1]}`),
    );
    const named = new Set([...Object.keys(ELSEWHERE), ...Object.values(TABLE).map(([a]) => `${a().to} ${a().method}`)]);
    expect(exist.length).toBeGreaterThan(20);
    expect(exist.filter((r) => !named.has(r))).toEqual([]);
    expect([...named].filter((r) => !exist.includes(r))).toEqual([]);
  });

  it("name every page of the workspace", () => {
    const pages = under(join(process.cwd(), "src/app/(workspace)"), "page.tsx");
    const address = (dir: string) => new RegExp(`^/${dir.replace(/\[\w+\]/g, "[\\w-]+")}(?![\\w/-])`);
    expect(pages.filter((dir) => !Object.keys(PAGES).some((name) => address(dir).test(name)))).toEqual([]);
  });
});
