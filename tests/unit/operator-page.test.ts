import { Keypair } from "@stellar/stellar-sdk";
import { and, eq } from "drizzle-orm";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accessLog, campaigns, funderRequests, payouts, profiles, roleGrants, submissions, xAccountLinks } from "@/db/schema";
import { makeTestDb } from "./db";

/** What the operator sees and can do on /admin beyond the funder part (access.test.ts), and the counts beside Admin and Review. */

const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown }));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/admin",
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));
vi.mock("@/x", () => ({ getX: () => ({ postAuthor: async () => ({ found: true, authorId: "x", latestId: null }) }) }));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
});

const { accessOverview, campaignsOverview, changeRole, PENDING_LIMIT } = await import("@/services/access");
const { blockedWallets, blockWallet } = await import("@/services/moderation");
const { reviewQueue } = await import("@/services/review");
const { navCounts } = await import("@/services/waiting");
const { POST: adminRoute } = await import("@/app/api/admin/access/route");
const { default: AdminPage } = await import("@/app/(workspace)/admin/page");
const { default: WorkspaceLayout } = await import("@/app/(workspace)/layout");
const { AccessRequestForm } = await import("@/components/access-request-form");
const { encodeSession } = await import("@/lib/session");

const ORIGIN = "https://proofwork.test";
const wallet = () => Keypair.random().publicKey();
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
/** One section of the page, by its id. */
const section = (html: string, id: string) => html.slice(html.indexOf(`aria-labelledby="${id}-heading"`)).split('<section class="space-y-5" aria-labelledby')[0] ?? "";

let conn: Db;
let close: () => Promise<void>;
let OPS: string;
let REVIEWER: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  OPS = wallet();
  REVIEWER = wallet();
  await changeRole({ pubkey: OPS, role: "ops", action: "grant" }, { via: "script" }, conn);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

const signIn = (pubkey: string) => world.jar.set("pw_session", encodeSession(pubkey));
const send = (body: unknown, origin = ORIGIN) =>
  adminRoute(new Request(`${ORIGIN}/api/admin/access`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) }));
const holds = async (pubkey: string, role: "reviewer" | "ops" | "funder") =>
  (await conn.select().from(roleGrants).where(and(eq(roleGrants.pubkey, pubkey), eq(roleGrants.role, role)))).length > 0;
const admin = async (requests?: string) => renderToStaticMarkup((await AdminPage({ searchParams: Promise.resolve(requests === undefined ? {} : { requests }) })) as ReactElement);

async function campaign(id: string, over: Partial<typeof campaigns.$inferInsert> = {}): Promise<void> {
  await conn.insert(campaigns).values({
    id,
    slug: id,
    title: `Campaign ${id}`,
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "50",
    deadlineAt: new Date(Date.now() + 86_400_000),
    fundedAt: new Date(Date.now() - 86_400_000),
    escrowContractId: `C_${id}`,
    funderPubkey: wallet(),
    disputeResolverPubkey: wallet(),
    ...over,
  });
}

let n = 0;
async function entry(campaignId: string, over: Partial<typeof submissions.$inferInsert> = {}): Promise<string> {
  n += 1;
  const id = over.id ?? `sub_${n}`;
  await conn.insert(submissions).values({ shortId: `short${n}`, campaignId, contributorPubkey: wallet(), workUrl: `https://x.com/a/status/${n}`, ...over, id });
  return id;
}

const request = (id: string, pubkey: string, at = new Date()) => conn.insert(funderRequests).values({ id, pubkey, team: `Team ${id}`, note: "A launch week.", createdAt: at });

describe("reviewers on /admin", () => {
  it("an operator grants the role, the wallet's queue opens, the operator revokes it; both are in the access log", async () => {
    await campaign("cmp_1");
    await entry("cmp_1");
    signIn(OPS);
    expect(await (await send({ action: "grant_reviewer", pubkey: REVIEWER })).json()).toEqual({ changed: true });
    signIn(REVIEWER);
    expect((await navCounts({ pubkey: REVIEWER, roles: new Set(["reviewer"]) }, conn)).review).toBe(1);
    expect(await holds(REVIEWER, "reviewer")).toBe(true);

    signIn(OPS);
    const { reviewers } = await accessOverview({ pubkey: OPS }, conn);
    expect(reviewers).toEqual([{ pubkey: REVIEWER, grantedAt: expect.any(Date), grantedBy: OPS }]);

    expect(await (await send({ action: "revoke_reviewer", pubkey: REVIEWER })).json()).toEqual({ changed: true });
    expect(await holds(REVIEWER, "reviewer")).toBe(false);
    const log = await conn.select().from(accessLog).where(eq(accessLog.pubkey, REVIEWER)).orderBy(accessLog.at);
    expect(log.map((e) => [e.role, e.action, e.via, e.actorPubkey])).toEqual([
      ["reviewer", "grant", "admin", OPS],
      ["reviewer", "revoke", "admin", OPS],
    ]);
    expect((await accessOverview({ pubkey: OPS }, conn)).reviewers).toEqual([]);
  });

  it("lists each reviewer with the date and who granted it, and leaves out a role for one campaign", async () => {
    const SCRIPTED = wallet();
    await changeRole({ pubkey: SCRIPTED, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    await campaign("cmp_1");
    await changeRole({ pubkey: wallet(), role: "reviewer", action: "grant", campaignId: "cmp_1" }, { via: "script" }, conn);
    expect((await accessOverview({ pubkey: OPS }, conn)).reviewers).toEqual([{ pubkey: SCRIPTED, grantedAt: expect.any(Date), grantedBy: null }]);

    signIn(OPS);
    const html = section(await admin(), "reviewers");
    expect(html).toContain(SCRIPTED);
    expect(text(html)).toContain("granted with the script");
    expect(text(html)).toContain("Grant reviewer role");
    expect(text(html)).toContain("Revoke");
  });

  it("says so when the wallet already has the role, or never had it", async () => {
    signIn(OPS);
    await send({ action: "grant_reviewer", pubkey: REVIEWER });
    const again = await send({ action: "grant_reviewer", pubkey: REVIEWER });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ message: "this wallet already has the reviewer role" });
    expect(await (await send({ action: "revoke_reviewer", pubkey: wallet() })).json()).toEqual({ changed: false });
  });

  it("refuses a wallet without ops, another origin, a blocked wallet and an address that is none", async () => {
    signIn(REVIEWER);
    expect((await send({ action: "grant_reviewer", pubkey: REVIEWER })).status).toBe(403);
    signIn(OPS);
    expect((await send({ action: "grant_reviewer", pubkey: REVIEWER }, "https://evil.test")).status).toBe(403);
    expect((await send({ action: "grant_reviewer", pubkey: "x" })).status).toBe(400);
    await blockWallet({ pubkey: REVIEWER, reason: "spam" }, { pubkey: OPS }, conn);
    expect((await send({ action: "grant_reviewer", pubkey: REVIEWER })).status).toBe(403);
    expect(await holds(REVIEWER, "reviewer")).toBe(false);
  });

  it("the ops role can be changed with the script only", async () => {
    for (const action of ["grant", "revoke"] as const) {
      await expect(changeRole({ pubkey: REVIEWER, role: "ops", action }, { via: "admin", pubkey: OPS }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    signIn(OPS);
    for (const action of ["grant_ops", "revoke_ops", "grant"]) expect((await send({ action, pubkey: REVIEWER })).status).toBe(400);
    expect(await holds(OPS, "ops")).toBe(true);
    expect(await holds(REVIEWER, "ops")).toBe(false);
  });
});

describe("pending requests on /admin", () => {
  it("show the Telegram name the wallet saved in its profile", async () => {
    const [NAMED, UNNAMED] = [wallet(), wallet()];
    await conn.insert(profiles).values({ pubkey: NAMED, telegram: "lumen_labs" });
    await request("frq_1", NAMED);
    await request("frq_2", UNNAMED);
    signIn(OPS);
    const html = text(section(await admin(), "access"));
    expect(html).toContain("Telegram @lumen_labs");
    expect(html.match(/Telegram/g)).toHaveLength(1);
  });

  it("the newest are one click away, newest first, however many wait", async () => {
    const base = Date.UTC(2026, 9, 1);
    await conn
      .insert(funderRequests)
      .values(Array.from({ length: PENDING_LIMIT + 5 }, (_, i) => ({ id: `frq_${i}`, pubkey: `G_REQ_${i}`, team: `Team ${i}.`, note: "n", createdAt: new Date(base + i * 1000) })));
    signIn(OPS);
    expect(await admin()).toContain('href="/admin?requests=newest#access-heading"');
    const html = await admin("newest");
    const teams = [...html.matchAll(/>(Team \d+\.)</g)].map((m) => m[1]);
    expect(teams).toHaveLength(PENDING_LIMIT);
    expect(teams.slice(0, 2)).toEqual([`Team ${PENDING_LIMIT + 4}.`, `Team ${PENDING_LIMIT + 3}.`]);
    expect(text(html)).toContain(`Showing the ${PENDING_LIMIT} newest pending requests.`);
    expect(html).toContain('href="/admin#access-heading"');
  });
});

describe("the figures at the top of /admin", () => {
  /** The label under each figure, in the order of the page. */
  const labels = (html: string) => [...html.matchAll(/>((?:campaign|funder|requests? waiting|remainders? to return)s?)<\/(?:p|dt)>/g)].map((m) => m[1]);

  it.each([
    ["without a request waiting", 0, ["campaign", "remainders to return", "funder"], ["campaigns", "remainders to return", "funders"]],
    ["with one", 1, ["request waiting", "remainders to return", "campaign", "funder"], ["request waiting", "remainders to return", "campaigns", "funders"]],
  ])("%s, name one campaign and one funder as one", async (_, waiting, one, two) => {
    signIn(OPS);
    if (waiting) await request("frq_1", wallet());
    await campaign("cmp_1");
    await changeRole({ pubkey: wallet(), role: "funder", action: "grant" }, { via: "script" }, conn);
    expect(labels(await admin())).toEqual(one);
    await campaign("cmp_2");
    await changeRole({ pubkey: wallet(), role: "funder", action: "grant" }, { via: "script" }, conn);
    expect(labels(await admin())).toEqual(two);
  });
});

describe("campaigns on /admin", () => {
  it("each row opens the campaign's page and names the step with its count", async () => {
    await campaign("cmp_1");
    await entry("cmp_1");
    await entry("cmp_1");
    signIn(OPS);
    const html = section(await admin(), "campaigns");
    expect(html).toMatch(/<a href="\/c\/cmp_1"[^>]*>Campaign cmp_1<\/a>/);
    expect(text(html)).toContain("Reviewer Review 2");
  });

  it("names an unfunded campaign whose funder lost funder access, and says what such a wallet can still do", async () => {
    await campaign("cmp_1", { fundedAt: null });
    signIn(OPS);
    const html = await admin();
    expect(text(section(html, "campaigns"))).toContain("No funder access");
    expect(text(section(html, "access"))).toContain("It keeps final approval, release and close on campaigns it already funded, and can give up one it never funded.");
  });

  it("names the prize winners whose wallet the funder created", async () => {
    const FUNDER = wallet();
    const [LINKED, OTHER, WAITING] = [wallet(), wallet(), wallet()];
    await campaign("cmp_1", { funderPubkey: FUNDER });
    await campaign("cmp_2");
    for (const [pubkey, fundingSource] of [[LINKED, FUNDER], [OTHER, wallet()]] as const) {
      const id = await entry("cmp_1", { contributorPubkey: pubkey, fundingSource, status: "paid" });
      await conn.insert(payouts).values({ id: `pay_${id}`, submissionId: id, amount: "5", status: "released" });
    }
    // Created by the funder too, but without a prize.
    await entry("cmp_1", { contributorPubkey: WAITING, fundingSource: FUNDER });

    const winners = async (publicSources?: ReadonlySet<string>) =>
      Object.fromEntries((await campaignsOverview({ pubkey: OPS }, conn, new Date(), publicSources)).map((r) => [r.campaign.id, r.funderCreatedWinners]));
    expect(await winners()).toEqual({ cmp_1: [LINKED], cmp_2: [] });
    expect(await winners(new Set([FUNDER]))).toEqual({ cmp_1: [], cmp_2: [] });

    signIn(OPS);
    const html = section(await admin(), "campaigns");
    expect(text(html)).toContain("1 prize winner&#x27;s wallet was created by the funder:");
    expect(html).toContain(LINKED);
    expect(html).not.toContain(OTHER);
  });
});

describe("a blocked funder on /admin", () => {
  it("names its campaigns that still hold a budget and what the block does to them", async () => {
    const FUNDER = wallet();
    await campaign("open", { funderPubkey: FUNDER });
    await campaign("closed", { funderPubkey: FUNDER, closedAt: new Date() });
    await campaign("draft", { funderPubkey: FUNDER, fundedAt: null });
    const CONTRIBUTOR = wallet();
    await blockWallet({ pubkey: FUNDER, reason: "phishing brief" }, { pubkey: OPS }, conn);
    await blockWallet({ pubkey: CONTRIBUTOR, reason: "spam" }, { pubkey: OPS }, conn);
    const { wallets } = await blockedWallets({ pubkey: OPS }, conn);
    expect(Object.fromEntries(wallets.map((w) => [w.pubkey, w.campaigns]))).toEqual({ [FUNDER]: [{ slug: "open", title: "Campaign open" }], [CONTRIBUTOR]: [] });

    signIn(OPS);
    const html = section(await admin(), "blocked");
    expect(html).toContain('href="/c/open"');
    expect(html).not.toContain("Campaign closed");
    const said = text(html);
    expect(said).toContain("takes no new posts and can give no new prizes while this wallet is blocked");
    expect(said).toContain("can still release prizes already approved and close it. The dispute resolver then returns the rest of the budget to the funder, on this page.");
    expect(said.match(/Funds /g)).toHaveLength(1);
    // Before the block, too: the form's section says it.
    expect(said).toContain("Its open campaigns take no new posts");
  });

  it("links the X accounts a blocked wallet has or had: whoever asks why theirs cannot be connected is found there", async () => {
    const [THIEF, OTHER] = [wallet(), wallet()];
    const links = [
      { id: "xln_1", pubkey: THIEF, xUserId: "111", linkedAt: new Date(1_000), unlinkedAt: new Date(2_000) },
      { id: "xln_2", pubkey: THIEF, xUserId: "222", linkedAt: new Date(3_000), unlinkedAt: new Date(4_000) },
      { id: "xln_3", pubkey: THIEF, xUserId: "111", linkedAt: new Date(5_000) },
      { id: "xln_4", pubkey: OTHER, xUserId: "333", linkedAt: new Date(6_000) },
    ];
    await conn.insert(xAccountLinks).values(links);
    const NONE = wallet();
    for (const pubkey of [THIEF, NONE]) await blockWallet({ pubkey, reason: "spam ring" }, { pubkey: OPS }, conn);
    const { wallets } = await blockedWallets({ pubkey: OPS }, conn);
    expect(Object.fromEntries(wallets.map((w) => [w.pubkey, w.xUserIds]))).toEqual({ [THIEF]: ["111", "222"], [NONE]: [] });

    signIn(OPS);
    const html = section(await admin(), "blocked");
    expect(html.match(/href="https:\/\/x\.com\/i\/user\/\d+"/g)).toEqual(['href="https://x.com/i/user/111"', 'href="https://x.com/i/user/222"']);
    expect(text(html).match(/Has or had X accounts?/g)).toEqual(["Has or had X accounts"]);
  });

  it("marks its running campaigns in the table, whoever their step waits on", async () => {
    const FUNDER = wallet();
    await campaign("review", { funderPubkey: FUNDER });
    await entry("review");
    await campaign("idle", { funderPubkey: FUNDER });
    await campaign("draft", { funderPubkey: FUNDER, fundedAt: null });
    await campaign("closed", { funderPubkey: FUNDER, closedAt: new Date() });
    await campaign("other");
    await campaign("late", { fundedAt: null, deadlineAt: new Date(Date.now() - 86_400_000) });
    await blockWallet({ pubkey: FUNDER, reason: "phishing brief" }, { pubkey: OPS }, conn);

    signIn(OPS);
    const table = section(await admin(), "campaigns");
    const row = (id: string) => text(table.split("<tr").find((r) => r.includes(`>Campaign ${id}</a>`)) ?? "");
    expect(row("review")).toContain("Open Funder blocked");
    expect(row("review")).toContain("Reviewer Review 1");
    // Nobody has a step to take, and the row says why.
    expect(row("idle")).toContain("Funder blocked");
    expect(row("idle")).toContain("On hold");
    expect(row("draft")).toContain("On hold");
    expect(row("late")).toContain("Deadline passed");
    // The block changes nothing for a closed campaign, nor for anybody else's.
    expect(row("closed")).not.toContain("Funder blocked");
    expect(row("other")).not.toContain("Funder blocked");
  });
});

describe("the counts beside Review and Admin", () => {
  const ALL = new Set(["reviewer", "ops"] as const);

  it("count the posts this reviewer can decide, as the queue has them, and the pending requests", async () => {
    await campaign("cmp_1");
    await campaign("mine", { funderPubkey: REVIEWER });
    await campaign("closed", { closedAt: new Date() });
    await entry("cmp_1");
    await entry("cmp_1", { status: "appealed" });
    await entry("cmp_1", { status: "decided" });
    await entry("cmp_1", { postRemovedAt: new Date() });
    await entry("mine");
    await entry("closed");
    // Not its to decide either: it settles one, entered one, and the third is reviewed sealed.
    await campaign("settles", { disputeResolverPubkey: REVIEWER });
    await entry("settles");
    await campaign("entered");
    await entry("entered");
    await entry("entered", { contributorPubkey: REVIEWER, status: "decided" });
    await campaign("sealed", { founderSealedReview: true });
    await entry("sealed");
    await request("frq_1", wallet());
    expect(await navCounts({ pubkey: REVIEWER, roles: ALL }, conn)).toEqual({ review: 2, admin: 1 });
    expect(await reviewQueue({ pubkey: REVIEWER }, conn, new Set())).toHaveLength(2);
    // An entry it took back leaves it no part in that campaign.
    await conn.update(submissions).set({ withdrawnAt: new Date() }).where(eq(submissions.contributorPubkey, REVIEWER));
    expect((await navCounts({ pubkey: REVIEWER, roles: ALL }, conn)).review).toBe(3);
  });

  it("are read only for a wallet that holds the role", async () => {
    await campaign("cmp_1");
    await entry("cmp_1");
    await request("frq_1", wallet());
    const read = vi.spyOn(conn, "select");
    expect(await navCounts({ pubkey: REVIEWER, roles: new Set(["funder"]) }, conn)).toEqual({ review: null, admin: null });
    expect(read).not.toHaveBeenCalled();
    expect(await navCounts({ pubkey: REVIEWER, roles: new Set(["ops"]) }, conn)).toEqual({ review: null, admin: 1 });
  });

  it("never fail the page: unreadable counts are left out", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(conn, "select").mockImplementation(() => {
      throw new Error("connection lost");
    });
    expect(await navCounts({ pubkey: REVIEWER, roles: ALL }, conn)).toEqual({ review: null, admin: null });
  });

  it("stand beside the items on every workspace page, and not at zero", async () => {
    await changeRole({ pubkey: OPS, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    await campaign("cmp_1");
    await entry("cmp_1");
    await entry("cmp_1");
    signIn(OPS);
    const layout = async () => text(renderToStaticMarkup((await WorkspaceLayout({ children: null })) as ReactElement));
    const html = await layout();
    // The rail and the phone menu.
    expect(html.match(/Review 2 waiting/g)).toHaveLength(2);
    expect(html).not.toMatch(/Admin \d+ waiting/);
    await request("frq_1", wallet());
    expect((await layout()).match(/Admin 1 waiting/g)).toHaveLength(2);
  });
});

describe("the request form", () => {
  it("says where the answer appears and that the operator sees the saved Telegram name", () => {
    expect(text(renderToStaticMarkup(createElement(AccessRequestForm)))).toContain("The operator answers on this page and also sees the Telegram name in your settings, if you saved one.");
  });
});
