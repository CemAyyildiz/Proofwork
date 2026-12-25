import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { eq, sql } from "drizzle-orm";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accessLog, campaigns, decisions, escrowOps, funderRequests, payouts, roleGrants, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import {
  accessOverview,
  adminNav,
  awaitingReturn,
  campaignsOverview,
  canManageCampaign,
  changeRole,
  decideRequest,
  funderAccessState,
  campaignsNav,
  openableCampaigns,
  latestFunderRequest,
  LOG_LIMIT,
  PENDING_LIMIT,
  requestFunderAccess,
  revokeFunder,
} from "@/services/access";
import { asOwner, makeTestDb } from "./db";
import { fakeFetch } from "./fake-fetch";
import { horizonAccount, horizonAccountsOnly } from "./funder-wallet";

const world = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  conn: undefined as unknown,
  escrow: null as unknown,
  platform: { admin: "", ops: "", ledger: "" },
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
  }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/admin",
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));
// X finds every post: these tests are not about the post re-check before a PASS or an approval.
vi.mock("@/x", () => ({ getX: () => ({ postAuthor: async () => ({ found: true, authorId: "x", latestId: null }) }) }));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("@/escrow", () => ({ getEscrow: () => world.escrow, getPlatformKeys: () => world.platform }));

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
});

const { POST: requestRoute } = await import("@/app/api/access/requests/route");
const { POST: adminRoute } = await import("@/app/api/admin/access/route");
const { POST: campaignsRoute } = await import("@/app/api/campaigns/route");
const { POST: escrowRoute } = await import("@/app/api/campaigns/[id]/escrow/route");
const { POST: payoutsRoute } = await import("@/app/api/campaigns/[id]/payouts/route");
const { GET: reviewLogRoute } = await import("@/app/api/campaigns/[id]/review-log/route");
const { POST: remainderRoute } = await import("@/app/api/campaigns/[id]/remainder/route");
const { default: AdminPage } = await import("@/app/(workspace)/admin/page");
const { default: CampaignsPage } = await import("@/app/(workspace)/campaigns/page");
const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: WorkspaceLayout } = await import("@/app/(workspace)/layout");
const { default: PublicLayout } = await import("@/app/(public)/layout");
const { encodeSession } = await import("@/lib/session");
const { rolesFor } = await import("@/services/auth");
const { STALE_SUBMITTED_MS } = await import("@/services/escrow-ops");
const { confirmClose, confirmReleaseOp } = await import("@/services/payout");

const ORIGIN = "https://proofwork.test";
const REQUEST = { team: "Lumen Labs", note: "A two-week campaign for our testnet launch, about 20 contributors." };

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;
/** Fresh keys per test, so the in-memory rate limiter starts empty for each. */
let OPS: string;
let TEAM: string;
let OTHER: string;
let ip = 0;
let clientIp: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  escrow = new FakeEscrow();
  world.escrow = escrow;
  world.platform = { admin: Keypair.random().publicKey(), ops: Keypair.random().publicKey(), ledger: Keypair.random().publicKey() };
  OPS = Keypair.random().publicKey();
  TEAM = Keypair.random().publicKey();
  OTHER = Keypair.random().publicKey();
  clientIp = `203.0.113.${++ip}`;
  // Deploy and fund read the funder's wallet on Horizon first; here every wallet can fund what these tests create.
  // Nothing else here may reach the network: any other request fails the test that made it.
  vi.stubGlobal("fetch", horizonAccountsOnly(() => ({ status: 200, body: horizonAccount("1000.0000000") })));
  // The one-time bootstrap: the operator's wallet gets `ops` from the script.
  await changeRole({ pubkey: OPS, role: "ops", action: "grant" }, { via: "script" }, conn);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await close();
});

const ops = () => ({ pubkey: OPS });
const team = () => ({ pubkey: TEAM });

async function logRows() {
  // Without the bootstrap entry written in beforeEach.
  return (await conn.select().from(accessLog)).filter((e) => !(e.pubkey === OPS && e.role === "ops"));
}

async function grantsOf(pubkey: string) {
  return (await conn.select().from(roleGrants).where(eq(roleGrants.pubkey, pubkey))).map((g) => g.role).sort();
}

/** From here on every insert into the access log is refused by the database, as a failed write would be. */
async function breakLog(): Promise<void> {
  await asOwner(conn, async () => {
    await conn.execute(sql.raw(`CREATE FUNCTION refuse_log() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'log write refused'; END $$`));
    await conn.execute(sql.raw(`CREATE TRIGGER refuse_log BEFORE INSERT ON "access_log" FOR EACH ROW EXECUTE FUNCTION refuse_log()`));
  });
}

/** TEAM requested and was approved by OPS. */
async function approved(): Promise<string> {
  const r = await requestFunderAccess(REQUEST, team(), conn);
  await decideRequest({ requestId: r.id, decision: "approve" }, ops(), conn);
  return r.id;
}

/**
 * The access log orders by time, then by a random id, so a grant and a revoke
 * written in the same millisecond can sort either way. Tests that revoke right
 * after granting move the earlier entries back a second first.
 */
async function backdateLog(pubkey: string): Promise<void> {
  await asOwner(conn, async () => void (await conn.update(accessLog).set({ at: new Date(Date.now() - 1_000) }).where(eq(accessLog.pubkey, pubkey))));
}

/** A draft of TEAM's, `cmp_1`. */
const draftOfTeam = () =>
  conn.insert(campaigns).values({ id: "cmp_1", slug: "one", title: "One", brief: "b", rewardAmount: "5", budget: "50", deadlineAt: new Date(), funderPubkey: TEAM, disputeResolverPubkey: OTHER });

describe("requestFunderAccess", () => {
  it("stores a pending request the wallet and the operator can both see", async () => {
    const r = await requestFunderAccess(REQUEST, team(), conn);
    expect(r).toMatchObject({ pubkey: TEAM, team: REQUEST.team, note: REQUEST.note, status: "pending", decidedAt: null, decidedBy: null });
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ id: r.id, status: "pending" });
    expect((await accessOverview(ops(), conn)).pending.map((p) => p.id)).toEqual([r.id]);
    expect(await grantsOf(TEAM)).toEqual([]);
    expect(await logRows()).toEqual([]);
  });

  it("refuses a second request while one is pending", async () => {
    await requestFunderAccess(REQUEST, team(), conn);
    await expect(requestFunderAccess(REQUEST, team(), conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await conn.select().from(funderRequests)).toHaveLength(1);
  });

  it("stores one request when the same wallet posts twice at once", async () => {
    const results = await Promise.allSettled([requestFunderAccess(REQUEST, team(), conn), requestFunderAccess(REQUEST, team(), conn)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
    expect(await conn.select().from(funderRequests)).toHaveLength(1);
  });

  it("refuses a wallet that already has funder access", async () => {
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    await expect(requestFunderAccess(REQUEST, team(), conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await conn.select().from(funderRequests)).toHaveLength(0);
  });

  it("has the one-pending rule in the database itself", async () => {
    await conn.insert(funderRequests).values({ id: "frq_a", pubkey: TEAM, team: "A", note: "n" });
    await expect(conn.insert(funderRequests).values({ id: "frq_b", pubkey: TEAM, team: "B", note: "n" })).rejects.toThrow();
    await expect(conn.insert(funderRequests).values({ id: "frq_c", pubkey: OTHER, team: "C", note: "n" })).resolves.toBeDefined();
  });
});

describe("decideRequest", () => {
  it("approve: marks the request, grants funder and writes one grant entry naming the ops wallet", async () => {
    const id = await approved();
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ id, status: "approved", decidedBy: OPS, decidedAt: expect.any(Date) });
    expect(await grantsOf(TEAM)).toEqual(["funder"]);
    const log = await logRows();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ pubkey: TEAM, role: "funder", action: "grant", actorPubkey: OPS, via: "admin", campaignId: null, requestId: id, at: expect.any(Date) });
    expect((await accessOverview(ops(), conn)).funders).toEqual([{ pubkey: TEAM, team: REQUEST.team, grantedAt: expect.any(Date) }]);
  });

  it("reject: marks the request, grants nothing, writes no entry, and the wallet may ask again", async () => {
    const r = await requestFunderAccess(REQUEST, team(), conn);
    await decideRequest({ requestId: r.id, decision: "reject" }, ops(), conn);
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ id: r.id, status: "rejected", decidedBy: OPS });
    expect(await grantsOf(TEAM)).toEqual([]);
    expect(await logRows()).toEqual([]);

    const again = await requestFunderAccess({ ...REQUEST, note: "Second try, with more detail." }, team(), conn);
    expect(again.status).toBe("pending");
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ id: again.id });
  });

  it.each(["approve", "reject"] as const)("refuses to %s a request that is already approved; nothing changes", async (decision) => {
    const id = await approved();
    await expect(decideRequest({ requestId: id, decision }, ops(), conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ status: "approved" });
    expect(await grantsOf(TEAM)).toEqual(["funder"]);
    expect(await logRows()).toHaveLength(1);
  });

  it("refuses to approve a rejected request", async () => {
    const r = await requestFunderAccess(REQUEST, team(), conn);
    await decideRequest({ requestId: r.id, decision: "reject" }, ops(), conn);
    await expect(decideRequest({ requestId: r.id, decision: "approve" }, ops(), conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await grantsOf(TEAM)).toEqual([]);
    expect(await logRows()).toEqual([]);
  });

  it("two approvals at once: one wins, one grant, one entry", async () => {
    const r = await requestFunderAccess(REQUEST, team(), conn);
    const decide = () => decideRequest({ requestId: r.id, decision: "approve" }, ops(), conn);
    const results = await Promise.allSettled([decide(), decide()]);
    expect(results.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await grantsOf(TEAM)).toEqual(["funder"]);
    expect(await logRows()).toHaveLength(1);
  });

  it("an unknown request is NOT_FOUND", async () => {
    await requestFunderAccess(REQUEST, team(), conn);
    await expect(decideRequest({ requestId: "frq_missing", decision: "approve" }, ops(), conn)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("approving a wallet the script already made a funder approves the request and writes no second entry", async () => {
    const r = await requestFunderAccess(REQUEST, team(), conn);
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    await decideRequest({ requestId: r.id, decision: "approve" }, ops(), conn);
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ status: "approved" });
    expect((await logRows()).map((e) => e.via)).toEqual(["script"]);
  });
});

describe("revokeFunder", () => {
  it("removes the role and writes one revoke entry; the wallet may ask again", async () => {
    await approved();
    expect(await revokeFunder(TEAM, ops(), conn)).toEqual({ changed: true });
    expect(await grantsOf(TEAM)).toEqual([]);
    const log = await logRows();
    expect(log.map((e) => e.action).sort()).toEqual(["grant", "revoke"]);
    expect(log.find((e) => e.action === "revoke")).toMatchObject({ pubkey: TEAM, role: "funder", actorPubkey: OPS, via: "admin", requestId: null });
    expect((await accessOverview(ops(), conn)).funders).toEqual([]);

    await expect(requestFunderAccess(REQUEST, team(), conn)).resolves.toMatchObject({ status: "pending" });
  });

  it("revoking a wallet without funder access changes nothing and writes no entry", async () => {
    expect(await revokeFunder(TEAM, ops(), conn)).toEqual({ changed: false });
    expect(await logRows()).toEqual([]);
  });
});

describe("ops only", () => {
  it("refuses every read and mutation from a wallet without ops, and changes nothing", async () => {
    const r = await requestFunderAccess(REQUEST, team(), conn);
    await changeRole({ pubkey: OTHER, role: "funder", action: "grant" }, { via: "script" }, conn);
    const before = await conn.select().from(accessLog);
    // A funder, a reviewer and the requester itself are all not the operator.
    await changeRole({ pubkey: TEAM, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    for (const pubkey of [OTHER, TEAM]) {
      await expect(accessOverview({ pubkey }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(decideRequest({ requestId: r.id, decision: "approve" }, { pubkey }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(decideRequest({ requestId: r.id, decision: "reject" }, { pubkey }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(revokeFunder(OTHER, { pubkey }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(changeRole({ pubkey, role: "ops", action: "grant" }, { via: "admin", pubkey }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ status: "pending", decidedBy: null });
    expect(await grantsOf(OTHER)).toEqual(["funder"]);
    expect(await grantsOf(TEAM)).toEqual(["reviewer"]);
    expect(await conn.select().from(accessLog)).toHaveLength(before.length + 1);
  });

  it("an ops grant scoped to one campaign is not the operator", async () => {
    await conn.insert(campaigns).values({
      id: "cmp_1",
      slug: "camp-1",
      title: "Campaign",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "10",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      funderPubkey: OTHER,
      disputeResolverPubkey: "G_DR",
    });
    await changeRole({ pubkey: OTHER, role: "ops", action: "grant", campaignId: "cmp_1" }, { via: "script" }, conn);
    await expect(accessOverview({ pubkey: OTHER }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("changeRole", () => {
  it("script grant and revoke touch only the named role and are logged as coming from the script", async () => {
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    await changeRole({ pubkey: TEAM, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    expect(await grantsOf(TEAM)).toEqual(["funder", "reviewer"]);

    expect(await changeRole({ pubkey: TEAM, role: "reviewer", action: "revoke" }, { via: "script" }, conn)).toBe(true);
    expect(await grantsOf(TEAM)).toEqual(["funder"]);
    const log = await logRows();
    expect(log).toHaveLength(3);
    for (const e of log) expect(e).toMatchObject({ pubkey: TEAM, via: "script", actorPubkey: null, requestId: null });
    expect(log.map((e) => `${e.action} ${e.role}`).sort()).toEqual(["grant funder", "grant reviewer", "revoke reviewer"]);
  });

  it("granting a role already held, or revoking one not held, changes nothing and writes no entry", async () => {
    expect(await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn)).toBe(true);
    expect(await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn)).toBe(false);
    expect(await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "admin", pubkey: OPS }, conn)).toBe(false);
    expect(await changeRole({ pubkey: TEAM, role: "reviewer", action: "revoke" }, { via: "script" }, conn)).toBe(false);
    expect(await changeRole({ pubkey: OTHER, role: "funder", action: "revoke" }, { via: "admin", pubkey: OPS }, conn)).toBe(false);
    expect(await grantsOf(TEAM)).toEqual(["funder"]);
    expect(await logRows()).toHaveLength(1);
  });

  it("two grants at once write one entry", async () => {
    const grant = () => changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    expect((await Promise.all([grant(), grant()])).sort()).toEqual([false, true]);
    expect(await logRows()).toHaveLength(1);
  });

  it("a grant whose log entry cannot be written is not kept", async () => {
    await breakLog();
    await expect(changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn)).rejects.toThrow();
    expect(await grantsOf(TEAM)).toEqual([]);
    expect(await logRows()).toEqual([]);
  });

  it("a revocation whose log entry cannot be written is not kept", async () => {
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    await breakLog();
    await expect(changeRole({ pubkey: TEAM, role: "funder", action: "revoke" }, { via: "script" }, conn)).rejects.toThrow();
    await expect(revokeFunder(TEAM, ops(), conn)).rejects.toThrow();
    expect(await grantsOf(TEAM)).toEqual(["funder"]);
    expect(await logRows()).toHaveLength(1);
  });

  it("an approval whose grant cannot be logged leaves the request pending and grants nothing", async () => {
    const r = await requestFunderAccess(REQUEST, team(), conn);
    await breakLog();
    await expect(decideRequest({ requestId: r.id, decision: "approve" }, ops(), conn)).rejects.toThrow();
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ status: "pending", decidedAt: null, decidedBy: null });
    expect(await grantsOf(TEAM)).toEqual([]);
    expect(await logRows()).toEqual([]);
  });

  it("a grant that fails writes no entry", async () => {
    // The grant names a campaign that does not exist, so its own insert is refused.
    await expect(changeRole({ pubkey: TEAM, role: "funder", action: "grant", campaignId: "cmp_missing" }, { via: "script" }, conn)).rejects.toThrow();
    expect(await grantsOf(TEAM)).toEqual([]);
    expect(await logRows()).toEqual([]);
  });
});

describe("accessOverview", () => {
  it("lists what is still to be answered, each funder's last approved team, and who let a reviewer review everywhere", async () => {
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    await approved();
    await decideRequest({ requestId: (await requestFunderAccess(REQUEST, { pubkey: OTHER }, conn)).id, decision: "reject" }, ops(), conn);
    // Asked again after losing the role, was refused, and got it back from the script: the approved name stays.
    await conn.insert(funderRequests).values({ id: "frq_later", pubkey: TEAM, team: "Refused name", note: "n", status: "rejected", createdAt: at(1), decidedAt: at(2), decidedBy: OPS });
    await changeRole({ pubkey: TEAM, role: "reviewer", action: "grant" }, { via: "admin", pubkey: OPS }, conn);
    // Later entries of the same wallet that are about something else.
    await draftOfTeam();
    await conn.insert(accessLog).values([
      { id: "acl_funder", pubkey: TEAM, role: "funder", action: "grant", via: "script", at: at(1) },
      { id: "acl_one_campaign", pubkey: TEAM, role: "reviewer", action: "grant", via: "script", campaignId: "cmp_1", at: at(2) },
    ]);
    const view = await accessOverview(ops(), conn);
    expect(view).toMatchObject({ pending: [], pendingTotal: 0 });
    expect(view.funders).toEqual([{ pubkey: TEAM, team: REQUEST.team, grantedAt: expect.any(Date) }]);
    expect(view.reviewers).toEqual([{ pubkey: TEAM, grantedBy: OPS, grantedAt: expect.any(Date) }]);
  });
});

describe("accessOverview bounds", () => {
  it("reads the oldest pending requests up to the limit and says when more are waiting", async () => {
    const base = Date.UTC(2026, 9, 1);
    await conn.insert(funderRequests).values(
      Array.from({ length: PENDING_LIMIT + 1 }, (_, i) => ({ id: `frq_${i}`, pubkey: `G_REQ_${i}`, team: `Team ${i}`, note: "n", createdAt: new Date(base + i * 1000) })),
    );
    const view = await accessOverview(ops(), conn);
    expect(view.pending).toHaveLength(PENDING_LIMIT);
    expect(view.pendingCut).toBe(true);
    expect(view.pending[0]?.id).toBe("frq_0");
    expect(view.pending.at(-1)?.id).toBe(`frq_${PENDING_LIMIT - 1}`);

    signIn(OPS);
    const html = await render(AdminPage({ searchParams: Promise.resolve({}) }));
    expect(html).toMatch(new RegExp(`Showing the (<!-- -->)?${PENDING_LIMIT}(<!-- -->)? oldest pending requests`));
    expect(html).not.toContain("newest entries");

    // The rest is a page further, however many arrive ahead of it.
    expect(html).toContain('href="/admin?requests=2#access-heading"');
    expect(html).not.toContain(`>Team ${PENDING_LIMIT}<`);
    const second = await render(AdminPage({ searchParams: Promise.resolve({ requests: "2" }) }));
    expect(second).toContain(`>Team ${PENDING_LIMIT}<`);
    expect(second).not.toContain(">Team 0<");
    expect(second).toContain('href="/admin#access-heading"');
    expect(second).not.toContain("requests=3");
    // A page that is not there, or not a number, is the first one.
    for (const requests of ["9", "0", "-1", "x", ["2", "2"]]) {
      expect(await render(AdminPage({ searchParams: Promise.resolve({ requests }) }))).toContain(">Team 0<");
    }
  });

  it("reads the newest log entries up to the limit and says when older ones exist", async () => {
    const base = Date.now() + 60_000;
    await conn.insert(accessLog).values(
      Array.from({ length: LOG_LIMIT + 1 }, (_, i) => ({ id: `acl_${i}`, pubkey: `G_W_${i}`, role: "funder" as const, action: "grant" as const, via: "script" as const, at: new Date(base + i * 1000) })),
    );
    const view = await accessOverview(ops(), conn);
    expect(view.log).toHaveLength(LOG_LIMIT);
    expect(view.logCut).toBe(true);
    expect(view.log[0]?.id).toBe(`acl_${LOG_LIMIT}`);
    // Cut at the old end: the first inserted row and the bootstrap grant before it.
    expect(view.log.at(-1)?.id).toBe("acl_1");

    signIn(OPS);
    const html = await render(AdminPage({ searchParams: Promise.resolve({}) }));
    expect(html).toMatch(new RegExp(`Showing the (<!-- -->)?${LOG_LIMIT}(<!-- -->)? newest entries`));
    expect(html).not.toContain("oldest pending requests");
  });

  it("says nothing was cut when both lists fit", async () => {
    await requestFunderAccess(REQUEST, team(), conn);
    expect(await accessOverview(ops(), conn)).toMatchObject({ pendingCut: false, logCut: false });
  });
});

describe("funderAccessState", () => {
  const stateOf = async (pubkey: string) => (await funderAccessState(pubkey, conn)).state;

  it("is none for a wallet that never asked and never held the role", async () => {
    expect(await stateOf(TEAM)).toBe("none");
  });

  it("is removed for a funder granted with the script and then revoked, with no request at all", async () => {
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    await backdateLog(TEAM);
    await revokeFunder(TEAM, ops(), conn);
    expect(await funderAccessState(TEAM, conn)).toEqual({ state: "removed", request: null });
  });

  it("is removed after an approval is revoked, pending once the wallet asks again, rejected once that is refused", async () => {
    await approved();
    await revokeFunder(TEAM, ops(), conn);
    expect(await stateOf(TEAM)).toBe("removed");
    const again = await requestFunderAccess(REQUEST, team(), conn);
    expect(await stateOf(TEAM)).toBe("pending");
    await decideRequest({ requestId: again.id, decision: "reject" }, ops(), conn);
    expect(await stateOf(TEAM)).toBe("rejected");
  });

  it("is removed when the revocation is newer than an old rejection", async () => {
    const r = await requestFunderAccess(REQUEST, team(), conn);
    await decideRequest({ requestId: r.id, decision: "reject" }, ops(), conn);
    await conn.update(funderRequests).set({ decidedAt: new Date(Date.now() - 60_000) }).where(eq(funderRequests.id, r.id));
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    await backdateLog(TEAM);
    await changeRole({ pubkey: TEAM, role: "funder", action: "revoke" }, { via: "script" }, conn);
    expect(await stateOf(TEAM)).toBe("removed");
  });

  it("ignores other roles and campaign-scoped entries", async () => {
    await changeRole({ pubkey: TEAM, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    await changeRole({ pubkey: TEAM, role: "reviewer", action: "revoke" }, { via: "script" }, conn);
    expect(await stateOf(TEAM)).toBe("none");
    await draftOfTeam();
    await conn.insert(accessLog).values({ id: "acl_scoped", pubkey: TEAM, role: "funder", action: "revoke", via: "script", campaignId: "cmp_1" });
    expect(await stateOf(TEAM)).toBe("none");
  });
});

describe("canManageCampaign", () => {
  const owner = "G_OWNER";
  const funded = { funderPubkey: owner, fundedAt: new Date() };
  const draft = { funderPubkey: owner, fundedAt: null };

  it("the owner with the funder role manages a campaign at any stage", () => {
    const actor = { pubkey: owner, roles: new Set(["funder"] as const) };
    expect(canManageCampaign(draft, actor)).toBe(true);
    expect(canManageCampaign(funded, actor)).toBe(true);
  });

  it("the owner without the role keeps a funded campaign and loses an unfunded one", () => {
    const actor = { pubkey: owner, roles: new Set<"funder">() };
    expect(canManageCampaign(funded, actor)).toBe(true);
    expect(canManageCampaign(draft, actor)).toBe(false);
  });

  it("another wallet never manages it, whatever roles it holds", () => {
    const actor = { pubkey: "G_ELSE", roles: new Set(["funder", "reviewer", "ops"] as const) };
    expect(canManageCampaign(funded, actor)).toBe(false);
    expect(canManageCampaign(draft, actor)).toBe(false);
  });

  it.each([
    ["a deploy that was only prepared", null, "intent", {}, false],
    ["a deploy that was sent", null, "submitted", {}, true],
    ["a deploy that was sent and failed", null, "failed", {}, true],
    ["a deploy prepared again after one that was sent", null, "intent", { earlier: [{ unsignedHash: "a", maxTime: 1 }] }, true],
    ["a deploy prepared twice and never sent", null, "intent", { earlier: [{ unsignedHash: "a", maxTime: 1, handed: true }] }, false],
    ["a deploy prepared again and again, sent once", null, "intent", { earlier: [{ unsignedHash: "b", maxTime: 1, handed: true }, { unsignedHash: "a", maxTime: 1 }] }, true],
    ["an escrow that was never funded", "C_ONE", "confirmed", {}, true],
  ] as const)("the owner without the role opens an unfunded one once its deploy was sent, the page and the menu alike: %s", async (_, escrowContractId, status, payload, opens) => {
    const actor = { pubkey: TEAM, roles: new Set<"funder">() };
    await draftOfTeam();
    await conn.update(campaigns).set({ escrowContractId });
    await conn.insert(escrowOps).values({ id: "op_1", campaignId: "cmp_1", kind: "deploy", idempotencyKey: "k1", payload, status });
    const mine = await conn.select().from(campaigns);
    expect(await openableCampaigns(mine, actor, conn)).toEqual(opens ? mine : []);
    expect(await campaignsNav(actor, conn)).toBe(opens ? "manage" : "request");
    const stranger = { pubkey: OTHER, roles: new Set(["funder"] as const) };
    expect(await openableCampaigns(mine, stranger, conn)).toEqual([]);
  });
});

function signIn(wallet: string): string {
  const token = encodeSession(wallet);
  world.jar.set("pw_session", token);
  return token;
}

function post(path: string, body: unknown): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": clientIp },
    body: JSON.stringify(body),
  });
}

const sendRequest = (body: unknown = REQUEST) => requestRoute(post("/api/access/requests", body));
const sendAdmin = (body: unknown) => adminRoute(post("/api/admin/access", body));
const forCampaign = (id: string) => ({ params: Promise.resolve({ id }) });

function campaignBody(title = "Launch week") {
  return {
    title,
    brief: "Post about the testnet launch and tag the project account.",
    prizes: ["10"],
    budget: "100",
    deadlineAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    disputeResolverPubkey: Keypair.random().publicKey(),
  };
}

async function pendingId(): Promise<string> {
  const id = (await latestFunderRequest(TEAM, conn))?.id;
  if (!id) throw new Error("no request stored");
  return id;
}

describe("POST /api/access/requests", () => {
  it("answers 401 without a session and stores nothing", async () => {
    expect((await sendRequest()).status).toBe(401);
    expect(await conn.select().from(funderRequests)).toHaveLength(0);
  });

  it("stores a pending request for the session wallet", async () => {
    signIn(TEAM);
    const res = await sendRequest();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "pending" });
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ pubkey: TEAM, team: REQUEST.team, status: "pending" });
  });

  it("takes the wallet from the session, never from the body", async () => {
    signIn(TEAM);
    expect((await sendRequest({ ...REQUEST, pubkey: OTHER, status: "approved", email: "someone@example.org" })).status).toBe(200);
    const rows = await conn.select().from(funderRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pubkey: TEAM, status: "pending" });
    expect(JSON.stringify(rows)).not.toContain("example.org");
  });

  it.each([
    ["no team", { note: REQUEST.note }],
    ["a one-letter team", { team: "a", note: REQUEST.note }],
    ["a team name over 80 characters", { team: "t".repeat(81), note: REQUEST.note }],
    ["an empty note", { team: REQUEST.team, note: "   " }],
    ["a note over 500 characters", { team: REQUEST.team, note: "n".repeat(501) }],
    ["a non-string team", { team: 42, note: REQUEST.note }],
  ])("answers 400 for %s", async (_name, body) => {
    signIn(TEAM);
    const res = await sendRequest(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "VALIDATION" });
    expect(await conn.select().from(funderRequests)).toHaveLength(0);
  });

  it("answers 409 for a second request and for a wallet that is already a funder", async () => {
    signIn(TEAM);
    expect((await sendRequest()).status).toBe(200);
    const second = await sendRequest();
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: "CONFLICT" });

    await changeRole({ pubkey: OTHER, role: "funder", action: "grant" }, { via: "script" }, conn);
    signIn(OTHER);
    expect((await sendRequest()).status).toBe(409);
  });

  it("is rate limited: the 6th request in an hour from one wallet answers 429", async () => {
    signIn(TEAM);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await sendRequest()).status);
    expect(statuses).toEqual([200, 409, 409, 409, 409, 429]);
  });

  it("the wallet's own limit holds when it changes address", async () => {
    signIn(TEAM);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      clientIp = `198.51.100.${++ip}`;
      statuses.push((await sendRequest()).status);
    }
    expect(statuses[5]).toBe(429);
  });
});

describe("POST /api/access/requests from one address", () => {
  it("is rate limited by address alone: a fresh wallet per request stops at the 21st in an hour", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      signIn(Keypair.random().publicKey());
      statuses.push((await sendRequest()).status);
    }
    expect(statuses.slice(0, 20)).toEqual(Array<number>(20).fill(200));
    expect(statuses[20]).toBe(429);
    expect(await conn.select().from(funderRequests)).toHaveLength(20);
  });
});

describe("POST /api/admin/access", () => {
  it("is rate limited per session wallet: the 61st call in ten minutes answers 429", async () => {
    signIn(TEAM);
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await sendAdmin({ action: "revoke", pubkey: OTHER })).status);
    expect(statuses.slice(0, 60)).toEqual(Array<number>(60).fill(403));
    expect(statuses[60]).toBe(429);
    // The operator's own count is separate.
    signIn(OPS);
    expect((await sendAdmin({ action: "revoke", pubkey: OTHER })).status).toBe(200);
  });

  it("refuses a wallet without ops with a valid body: 403, nothing changes, no entry", async () => {
    signIn(TEAM);
    await sendRequest();
    const requestId = await pendingId();
    await changeRole({ pubkey: OTHER, role: "funder", action: "grant" }, { via: "script" }, conn);
    const before = await conn.select().from(accessLog);

    for (const wallet of [TEAM, OTHER]) {
      signIn(wallet);
      for (const body of [{ action: "approve", requestId }, { action: "reject", requestId }, { action: "revoke", pubkey: OTHER }]) {
        const res = await sendAdmin(body);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: "FORBIDDEN" });
      }
    }
    expect(await latestFunderRequest(TEAM, conn)).toMatchObject({ status: "pending" });
    expect(await grantsOf(TEAM)).toEqual([]);
    expect(await grantsOf(OTHER)).toEqual(["funder"]);
    expect(await conn.select().from(accessLog)).toEqual(before);
  });

  it("answers 401 without a session", async () => {
    expect((await sendAdmin({ action: "revoke", pubkey: OTHER })).status).toBe(401);
  });

  it.each([
    ["an unknown action", { action: "grant", pubkey: "x" }],
    ["a revoke without a valid wallet key", { action: "revoke", pubkey: "GABC" }],
    ["an approve without a request id", { action: "approve" }],
    ["a request id that is not an id", { action: "approve", requestId: "a b;c" }],
  ])("answers 400 for %s", async (_name, body) => {
    signIn(OPS);
    expect((await sendAdmin(body)).status).toBe(400);
  });

  it("approve, decide twice, revoke: 200, 409, 200, with one entry per change", async () => {
    signIn(TEAM);
    await sendRequest();
    const requestId = await pendingId();
    signIn(OPS);
    const res = await sendAdmin({ action: "approve", requestId });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: requestId, status: "approved" });
    for (const action of ["approve", "reject"]) {
      const twice = await sendAdmin({ action, requestId });
      expect(twice.status).toBe(409);
      expect(await twice.json()).toMatchObject({ error: "CONFLICT" });
    }
    expect(await logRows()).toHaveLength(1);

    const revoke = await sendAdmin({ action: "revoke", pubkey: TEAM });
    expect(revoke.status).toBe(200);
    expect(await revoke.json()).toEqual({ changed: true });
    expect(await (await sendAdmin({ action: "revoke", pubkey: TEAM })).json()).toEqual({ changed: false });
    expect((await logRows()).map((e) => e.action).sort()).toEqual(["grant", "revoke"]);
  });

  it("reject: 200, no role, no entry", async () => {
    signIn(TEAM);
    await sendRequest();
    signIn(OPS);
    const res = await sendAdmin({ action: "reject", requestId: await pendingId() });
    expect(await res.json()).toMatchObject({ status: "rejected" });
    expect(await grantsOf(TEAM)).toEqual([]);
    expect(await logRows()).toEqual([]);
  });
});

/** TEAM, signed in with one session throughout, is approved by OPS and creates a campaign. */
async function approvedWithCampaign(): Promise<{ token: string; id: string; slug: string }> {
  const token = signIn(TEAM);
  expect((await sendRequest()).status).toBe(200);
  const refused = await campaignsRoute(post("/api/campaigns", campaignBody()));
  expect(refused.status).toBe(403);

  signIn(OPS);
  expect((await sendAdmin({ action: "approve", requestId: await pendingId() })).status).toBe(200);

  // The cookie the wallet got before it was approved, unchanged.
  world.jar.set("pw_session", token);
  const res = await campaignsRoute(post("/api/campaigns", campaignBody()));
  expect(res.status).toBe(200);
  const { id, slug } = (await res.json()) as { id: string; slug: string };
  return { token, id, slug };
}

async function escrowStep(id: string, kind: "deploy" | "fund"): Promise<void> {
  const prepared = await escrowRoute(post(`/api/campaigns/${id}/escrow`, { action: "prepare", kind }), forCampaign(id));
  expect(prepared.status).toBe(200);
  const { opId, unsignedXdr } = (await prepared.json()) as { opId: string; unsignedXdr: string };
  const submitted = await escrowRoute(post(`/api/campaigns/${id}/escrow`, { action: "submit", kind, opId, signedXdr: unsignedXdr }), forCampaign(id));
  expect(submitted.status).toBe(200);
}

async function revokeTeam(token: string): Promise<void> {
  signIn(OPS);
  expect((await sendAdmin({ action: "revoke", pubkey: TEAM })).status).toBe(200);
  world.jar.set("pw_session", token);
}

const escrowCall = (id: string, body: unknown) => escrowRoute(post(`/api/campaigns/${id}/escrow`, body), forCampaign(id));
const payoutsCall = (id: string, body: unknown) => payoutsRoute(post(`/api/campaigns/${id}/payouts`, body), forCampaign(id));

/** One rubric-passed submission on the campaign, waiting for the funder's approval. */
async function passedSubmission(campaignId: string): Promise<string> {
  const contributor = Keypair.random().publicKey();
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId, contributorPubkey: contributor, workUrl: "https://x.com/a/status/1", status: "decided" });
  await conn.insert(decisions).values({
    id: "dec_1",
    submissionId: "sub_1",
    reviewerPubkey: OTHER,
    outcome: "PASS",
    reasonCode: "R00_PASS",
    signals: {},
    note: "",
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: "pw:s1",
  });
  // A winner campaign's places are given after its deadline: move it into the past.
  await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, campaignId));
  return contributor;
}

async function prepared(id: string, kind: "release" | "close"): Promise<{ opId: string; unsignedXdr: string }> {
  const res = await payoutsCall(id, kind === "release" ? { action: "prepare", kind, submissionIds: ["sub_1"] } : { action: "prepare", kind });
  expect(res.status).toBe(200);
  const op = ((await res.json()) as { ops: Array<{ opId: string; unsignedXdr: string }> }).ops[0];
  if (!op) throw new Error(`no ${kind} prepared`);
  return op;
}

async function campaignRow(id: string) {
  const c = (await conn.select().from(campaigns).where(eq(campaigns.id, id)))[0];
  if (!c) throw new Error("campaign missing");
  return c;
}

async function opRow(opId: string) {
  const op = (await conn.select().from(escrowOps).where(eq(escrowOps.id, opId)))[0];
  if (!op) throw new Error("op missing");
  return op;
}

async function render(page: Promise<unknown>): Promise<string> {
  return renderToStaticMarkup((await page) as ReactElement);
}
const words = (html: string) => html.replace(/<(style|svg)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

describe("an approved wallet", () => {
  it("creates a campaign with the session it had before approval", async () => {
    const { id } = await approvedWithCampaign();
    const rows = await conn.select().from(campaigns).where(eq(campaigns.id, id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ funderPubkey: TEAM, title: "Launch week" });
    expect([...(await rolesFor(TEAM, null, conn))]).toEqual(["funder"]);
  });
});

describe("a funder whose sign-in ended", () => {
  it("is asked to connect the wallet on its own campaign, not told that nothing is there", async () => {
    const { slug } = await approvedWithCampaign();
    // A sign-in lasts a day, a campaign weeks.
    world.jar.delete("pw_session");
    const html = await render(CampaignPage({ params: Promise.resolve({ slug }) }));
    expect(html).toContain("Connect your Stellar wallet to continue.");
    // The same answer for a slug that is not there: nothing about a campaign is said to a visitor.
    expect(await render(CampaignPage({ params: Promise.resolve({ slug: "no-such-campaign" }) }))).toBe(html);
    signIn(OTHER);
    await expect(CampaignPage({ params: Promise.resolve({ slug }) })).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(CampaignPage({ params: Promise.resolve({ slug: "no-such-campaign" }) })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

describe("a revoked funder", () => {
  it("cannot create a campaign, or deploy or fund an escrow", async () => {
    const { token, id } = await approvedWithCampaign();
    const draft = (await (await campaignsRoute(post("/api/campaigns", campaignBody("Second")))).json()) as { id: string };
    await escrowStep(id, "deploy");
    await revokeTeam(token);

    const create = await campaignsRoute(post("/api/campaigns", campaignBody("Third")));
    expect(create.status).toBe(403);
    expect(await create.json()).toMatchObject({ error: "FORBIDDEN" });
    expect(await conn.select().from(campaigns)).toHaveLength(2);

    for (const [campaign, kind] of [[draft.id, "deploy"], [id, "fund"]] as const) {
      const res = await escrowCall(campaign, { action: "prepare", kind });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ message: "requires funder role" });
    }
    // A deploy that is recorded is not built again, for its owner as for anybody.
    expect(await (await escrowCall(id, { action: "prepare", kind: "deploy" })).json()).toMatchObject({ error: "CONFLICT", message: "escrow already deployed" });
    expect(await conn.select().from(escrowOps)).toHaveLength(1);
    expect((await campaignRow(id)).fundedAt).toBeNull();
  });

  it("gets a not-found page for a draft it never deployed", async () => {
    const { token, slug } = await approvedWithCampaign();
    await revokeTeam(token);
    await expect(CampaignPage({ params: Promise.resolve({ slug }) })).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("still opens its funded campaign, approves, releases, closes and reads the review log", async () => {
    const { token, id, slug } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    const contributor = await passedSubmission(id);
    await revokeTeam(token);
    expect(await grantsOf(TEAM)).toEqual([]);

    const html = await render(CampaignPage({ params: Promise.resolve({ slug }) }));
    expect(html).toContain("Submissions and payouts");
    const list = await render(CampaignsPage());
    expect(list).toContain(`href="/campaigns/${slug}"`);
    expect(list).toContain("Campaigns you funded");
    expect(list).not.toContain("New campaign");

    const approve = await payoutsCall(id, { action: "approve", winners: [{ submissionId: "sub_1", place: 1 }] });
    expect(approve.status).toBe(200);
    expect((await conn.select().from(payouts))[0]).toMatchObject({ submissionId: "sub_1", status: "approved" });

    for (const kind of ["release", "close"] as const) {
      const op = await prepared(id, kind);
      const submitted = await payoutsCall(id, { action: "submit", kind, opId: op.opId, signedXdr: op.unsignedXdr });
      expect(submitted.status).toBe(200);
    }
    expect((await conn.select().from(payouts))[0]).toMatchObject({ status: "released" });
    const c = (await conn.select().from(campaigns).where(eq(campaigns.id, id)))[0];
    expect(c?.closedAt).toBeInstanceOf(Date);

    const logRes = await reviewLogRoute(new Request(`${ORIGIN}/api/campaigns/${id}/review-log?format=json`), forCampaign(id));
    expect(logRes.status).toBe(200);
    expect(await logRes.json()).toEqual([expect.objectContaining({ decision_id: "dec_1", contributor_pubkey: contributor })]);
  });

  it("cannot approve or release on a campaign it deployed but never funded, and nobody else can close it", async () => {
    const { token, id } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    await revokeTeam(token);

    for (const body of [{ action: "prepare", kind: "release", submissionIds: ["sub_1"] }, { action: "approve", submissionIds: ["sub_1"] }]) {
      const res = await payoutsCall(id, body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "FORBIDDEN", message: "requires funder role" });
    }
    await changeRole({ pubkey: OTHER, role: "funder", action: "grant" }, { via: "script" }, conn);
    signIn(OTHER);
    expect((await payoutsCall(id, { action: "prepare", kind: "close" })).status).toBe(403);
    expect((await escrowCall(id, { action: "abandon" })).status).toBe(403);
    expect((await campaignRow(id)).closedAt).toBeNull();
    expect(escrow.submits).toBe(1);
  });

  it("gives up a campaign it deployed but never funded: its page says why it cannot go on and offers just that", async () => {
    const { token, id, slug } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    await revokeTeam(token);

    const page = words(await render(CampaignPage({ params: Promise.resolve({ slug }) })));
    expect(page).toContain("This wallet no longer has funder access, so deploy and fund are not offered; you can abandon it instead.");
    expect(page).toContain("Next step No funder access");
    expect(page).toContain("Abandon this campaign instead");
    for (const gone of ["2 · Fund budget", "Before you fund", "Share it once"]) expect.soft(page, gone).not.toContain(gone);
    const list = words(await render(CampaignsPage()));
    expect(list).toContain("Your campaigns This wallet no longer has funder access. You can still approve payouts, release them and close these campaigns. One that was never funded can be abandoned on its page.");
    expect(list).toContain("Next: No funder access");
    expect(list).not.toContain("Campaigns you funded");

    const res = await escrowCall(id, { action: "abandon" });
    expect(res.status).toBe(200);
    expect((await campaignRow(id)).closedAt).toBeInstanceOf(Date);
    expect(escrow.submits).toBe(1);
    // Nothing is left to abandon there.
    expect(words(await render(CampaignsPage()))).not.toContain("can be abandoned");
  });

  it("closes a campaign it never funded to get back the money in its escrow, as its page offers", async () => {
    const { token, id, slug } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    escrow.escrows.get((await campaignRow(id)).escrowContractId ?? "")!.balance = "5";
    await revokeTeam(token);

    const page = await render(CampaignPage({ params: Promise.resolve({ slug }) }));
    expect(words(page)).toContain("This escrow holds 5 USDC although the campaign was never funded. To get the money back, close it");
    expect(page).toMatch(/<button(?![^>]*\sdisabled="")[^>]*>(?:(?!<\/button>).)*Close campaign/);
    const op = await prepared(id, "close");
    expect((await payoutsCall(id, { action: "submit", kind: "close", opId: op.opId, signedXdr: op.unsignedXdr })).status).toBe(200);
    expect((await campaignRow(id)).closedAt).toBeInstanceOf(Date);
  });

  it("can reconcile a fund it submitted before the revocation, and the campaign becomes funded", async () => {
    const { token, id } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    const res = await escrowCall(id, { action: "prepare", kind: "fund" });
    const { opId, unsignedXdr } = (await res.json()) as { opId: string; unsignedXdr: string };
    // The transaction lands, but the server never records the answer: the op stays `submitted`.
    await escrow.submit(unsignedXdr);
    await conn.update(escrowOps).set({ status: "submitted", updatedAt: new Date(Date.now() - STALE_SUBMITTED_MS - 1000) }).where(eq(escrowOps.id, opId));
    await revokeTeam(token);
    expect((await campaignRow(id)).fundedAt).toBeNull();

    // The budget may be in the escrow already: the owner still finds the campaign, to have the fund recorded.
    const { slug } = await campaignRow(id);
    expect(await campaignsNav({ pubkey: TEAM, roles: new Set() }, conn)).toBe("manage");
    expect(await render(CampaignsPage())).toContain(`href="/campaigns/${slug}"`);
    const page = words(await render(CampaignPage({ params: Promise.resolve({ slug }) })));
    expect(page).toContain("2 · Fund budget");
    expect(page).not.toContain("Before you fund");

    // Another wallet gets nowhere on the fund path.
    signIn(OTHER);
    expect((await escrowCall(id, { action: "prepare", kind: "fund" })).status).toBe(403);
    world.jar.set("pw_session", token);

    const reconciled = await escrowCall(id, { action: "prepare", kind: "fund" });
    expect(reconciled.status).toBe(409);
    expect(await reconciled.json()).toMatchObject({ error: "CONFLICT", message: expect.stringContaining("fund already confirmed") });
    expect((await opRow(opId)).status).toBe("confirmed");
    expect((await campaignRow(id)).fundedAt).toBeInstanceOf(Date);
    expect(escrow.submits).toBe(2);

    // Funded now, so the campaign is the owner's to pay out and close.
    const html = await render(CampaignPage({ params: Promise.resolve({ slug: (await campaignRow(id)).slug }) }));
    expect(html).toContain("Submissions and payouts");
    expect((await payoutsCall(id, { action: "prepare", kind: "release", submissionIds: ["sub_1"] })).status).toBe(200);
  });

  it("cannot send a fund that was prepared but never submitted", async () => {
    const { token, id } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    const res = await escrowCall(id, { action: "prepare", kind: "fund" });
    const { opId, unsignedXdr } = (await res.json()) as { opId: string; unsignedXdr: string };
    await revokeTeam(token);

    expect((await escrowCall(id, { action: "prepare", kind: "fund" })).status).toBe(403);
    expect((await escrowCall(id, { action: "submit", kind: "fund", opId, signedXdr: unsignedXdr })).status).toBe(403);
    expect((await opRow(opId)).status).toBe("intent");
    expect((await campaignRow(id)).fundedAt).toBeNull();
    expect(escrow.submits).toBe(1);
  });

  it("cannot put new money in after a fund that failed without landing", async () => {
    const { token, id } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    const res = await escrowCall(id, { action: "prepare", kind: "fund" });
    const { opId, unsignedXdr } = (await res.json()) as { opId: string; unsignedXdr: string };
    await conn.update(escrowOps).set({ status: "failed", error: "send-transaction timed out" }).where(eq(escrowOps.id, opId));
    await revokeTeam(token);

    // The chain is asked, and shows nothing. Asking again stays open, since the first one may still land. The wallet gets no other to sign.
    for (let i = 0; i < 2; i++) {
      const refused = await escrowCall(id, { action: "prepare", kind: "fund" });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        error: "FORBIDDEN",
        message: "the fund transaction sent earlier has not gone through, and a new one needs funder access, which this wallet no longer has",
      });
      expect((await opRow(opId)).status).toBe("failed");
    }
    expect((await escrowCall(id, { action: "submit", kind: "fund", opId, signedXdr: unsignedXdr })).status).toBe(403);
    expect((await campaignRow(id)).fundedAt).toBeNull();
    expect(escrow.submits).toBe(1);
    const contractId = (await campaignRow(id)).escrowContractId;
    expect(contractId).not.toBeNull();
    expect((await escrow.getEscrow(contractId ?? "")).balance).toBe("0");
  });

  it.each([
    ["landed", true],
    ["did not land", false],
  ])("has a deploy it sent before the revocation looked up, and signs no other: one that %s", async (_, landed) => {
    const { token, id, slug } = await approvedWithCampaign();
    const res = await escrowCall(id, { action: "prepare", kind: "deploy" });
    const { opId, unsignedXdr } = (await res.json()) as { opId: string; unsignedXdr: string };
    if (landed) await escrow.submit(unsignedXdr);
    await conn.update(escrowOps).set({ status: "submitted", updatedAt: new Date(Date.now() - STALE_SUBMITTED_MS - 1000) }).where(eq(escrowOps.id, opId));
    await revokeTeam(token);
    const page = () => render(CampaignPage({ params: Promise.resolve({ slug }) }));
    expect(words(await page())).toContain("1 · Deploy escrow");
    // Without an escrow there is nothing to abandon yet.
    expect(words(await render(CampaignsPage()))).not.toContain("can be abandoned");

    const press = async () => {
      const looked = await escrowCall(id, { action: "prepare", kind: "deploy" });
      expect(looked.status).toBe(landed ? 409 : 403);
      expect(await looked.json()).toMatchObject({ message: expect.stringContaining(landed ? "deploy already confirmed" : "the deploy transaction sent earlier has not gone through, and a new one needs funder access") });
    };
    await press();
    if (!landed) {
      // It can still land, so the button that looks it up stays until it no longer can.
      expect(words(await page())).toContain("1 · Deploy escrow");
      await conn.update(escrowOps).set({ payload: sql`${escrowOps.payload} || '{"maxTime": 1}'::jsonb` }).where(eq(escrowOps.id, opId));
      await press();
    }
    const after = words(await page());
    expect(after).toContain(`This wallet no longer has funder access, so deploy and fund are not offered${landed ? "; you can abandon it instead" : ""}.`);
    expect(after).not.toContain("1 · Deploy escrow");
  });

  it("only the owner can submit a release or a close the owner prepared", async () => {
    const { token, id } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    await passedSubmission(id);
    expect((await payoutsCall(id, { action: "approve", winners: [{ submissionId: "sub_1", place: 1 }] })).status).toBe(200);
    await changeRole({ pubkey: OTHER, role: "funder", action: "grant" }, { via: "script" }, conn);

    const release = await prepared(id, "release");
    signIn(OTHER);
    const stolenRelease = await payoutsCall(id, { action: "submit", kind: "release", opId: release.opId, signedXdr: release.unsignedXdr });
    expect(stolenRelease.status).toBe(403);
    // The service refuses on its own too, whatever the route let through.
    await expect(
      confirmReleaseOp({ campaignId: id, opId: release.opId, signedXdr: release.unsignedXdr }, { pubkey: OTHER }, escrow, conn),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await conn.select().from(payouts))[0]).toMatchObject({ status: "approved", releaseTxHash: null });
    expect((await opRow(release.opId)).status).toBe("intent");

    world.jar.set("pw_session", token);
    expect((await payoutsCall(id, { action: "submit", kind: "release", opId: release.opId, signedXdr: release.unsignedXdr })).status).toBe(200);
    const close = await prepared(id, "close");
    signIn(OTHER);
    const stolenClose = await payoutsCall(id, { action: "submit", kind: "close", opId: close.opId, signedXdr: close.unsignedXdr });
    expect(stolenClose.status).toBe(403);
    await expect(confirmClose({ campaignId: id, opId: close.opId, signedXdr: close.unsignedXdr }, { pubkey: OTHER }, escrow, conn)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect((await campaignRow(id)).closedAt).toBeNull();
    expect((await opRow(close.opId)).status).toBe("intent");
  });

  it("a release prepare names its selection: none, an empty one or more than 50 is refused", async () => {
    const { id } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    await passedSubmission(id);
    expect((await payoutsCall(id, { action: "approve", winners: [{ submissionId: "sub_1", place: 1 }] })).status).toBe(200);
    const tooMany = Array.from({ length: 51 }, (_, i) => `sub_${i}`);
    for (const body of [
      { action: "prepare", kind: "release" },
      { action: "prepare", kind: "release", submissionIds: [] },
      { action: "prepare", kind: "release", submissionIds: tooMany },
    ]) {
      expect((await payoutsCall(id, body)).status).toBe(400);
    }
    expect(await conn.select().from(escrowOps).where(eq(escrowOps.kind, "release"))).toHaveLength(0);
    // A selection that names only another submission builds nothing.
    const other = await payoutsCall(id, { action: "prepare", kind: "release", submissionIds: ["sub_other"] });
    expect(other.status).toBe(200);
    expect(await other.json()).toEqual({ ops: [] });
    expect(await conn.select().from(escrowOps).where(eq(escrowOps.kind, "release"))).toHaveLength(0);
  });

  it("another wallet gains nothing from the payouts route no longer asking for the role", async () => {
    const { id } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    await changeRole({ pubkey: OTHER, role: "funder", action: "grant" }, { via: "script" }, conn);
    signIn(OTHER);
    for (const body of [
      { action: "approve", submissionIds: ["sub_1"] },
      { action: "prepare", kind: "release", submissionIds: ["sub_1"] },
      { action: "prepare", kind: "close" },
    ]) {
      const res = await payoutsRoute(post(`/api/campaigns/${id}/payouts`, body), forCampaign(id));
      expect(res.status).toBe(403);
    }
    world.jar.clear();
    const signedOut = await payoutsRoute(post(`/api/campaigns/${id}/payouts`, { action: "prepare", kind: "close" }), forCampaign(id));
    expect(signedOut.status).toBe(401);
  });
});

describe("campaigns page without the funder role", () => {
  it("shows the request form to a wallet that never asked", async () => {
    signIn(TEAM);
    const html = await render(CampaignsPage());
    expect(html).toContain("Request funder access");
    expect(html).toMatch(/<input[^>]*name="team"/);
    expect(html).toMatch(/<textarea[^>]*name="note"/);
    expect(html).not.toContain("New campaign");
  });

  it("asks for a team name and a note and no contact detail", async () => {
    signIn(TEAM);
    const html = await render(CampaignsPage());
    const fields = [...html.matchAll(/<(?:input|textarea|select)[^>]*\bname="([^"]+)"/g)].map((m) => m[1]);
    expect(fields).toEqual(["team", "note"]);
    expect(html).not.toMatch(/type="(email|tel)"/);
  });

  it("shows a pending request as pending, without the form", async () => {
    signIn(TEAM);
    await sendRequest();
    const html = await render(CampaignsPage());
    expect(html).toContain("Pending");
    expect(html).toContain(REQUEST.team);
    expect(html).not.toMatch(/<input[^>]*name="team"/);
  });

  it("shows a rejected request with the form to ask again", async () => {
    const r = await requestFunderAccess(REQUEST, team(), conn);
    await decideRequest({ requestId: r.id, decision: "reject" }, ops(), conn);
    signIn(TEAM);
    const html = await render(CampaignsPage());
    expect(html).toContain("Request not approved");
    expect(html).toMatch(/<input[^>]*name="team"/);
  });

  it("tells a revoked wallet its access was removed and lets it ask again", async () => {
    await approved();
    await revokeFunder(TEAM, ops(), conn);
    signIn(TEAM);
    const html = await render(CampaignsPage());
    expect(html).toContain("Funder access removed");
    expect(html).toMatch(/<input[^>]*name="team"/);
    expect(html).not.toContain("Campaigns you funded");
  });

  it("shows the campaign list and New campaign once approved", async () => {
    await approved();
    signIn(TEAM);
    const html = await render(CampaignsPage());
    expect(html).toContain("New campaign");
    expect(html).not.toMatch(/<input[^>]*name="team"/);
  });

  it("shows a reviewer the request form and a link to the review queue instead of sending it away", async () => {
    await changeRole({ pubkey: TEAM, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    signIn(TEAM);
    const html = await render(CampaignsPage());
    expect(html).toContain("Request funder access");
    expect(html).toMatch(/<input[^>]*name="team"/);
    expect(html).toMatch(/<a href="\/review"[^>]*>Open the review queue/);

    await sendRequest();
    const pending = await render(CampaignsPage());
    expect(pending).toContain("Funder access requested");
    expect(pending).toMatch(/<a href="\/review"/);
  });

  it("shows no review link to a wallet that is not a reviewer", async () => {
    signIn(TEAM);
    expect(await render(CampaignsPage())).not.toContain('href="/review"');
  });

  it("shows a reviewer that lost funder access its funded campaign, the removal and the review link", async () => {
    const { token, id, slug } = await approvedWithCampaign();
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    await changeRole({ pubkey: TEAM, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    await revokeTeam(token);
    const html = await render(CampaignsPage());
    expect(html).toContain("Campaigns you funded");
    expect(html).toContain(`href="/campaigns/${slug}"`);
    expect(html).toContain("Funder access removed");
    expect(html).toMatch(/<a href="\/review"[^>]*>Open the review queue/);
    expect(html).not.toContain("New campaign");
  });

  it("tells a funder granted with the script and then revoked that its access was removed", async () => {
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    await backdateLog(TEAM);
    await changeRole({ pubkey: TEAM, role: "funder", action: "revoke" }, { via: "script" }, conn);
    signIn(TEAM);
    const html = await render(CampaignsPage());
    expect(html).toContain("Funder access removed");
    expect(html).not.toContain("Request funder access</h2>");
    expect(html).toMatch(/<input[^>]*name="team"/);
  });
});

describe("admin page", () => {
  it("is a not-found page for a signed-in wallet without ops", async () => {
    await changeRole({ pubkey: OTHER, role: "funder", action: "grant" }, { via: "script" }, conn);
    await changeRole({ pubkey: OTHER, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    for (const wallet of [TEAM, OTHER]) {
      signIn(wallet);
      await expect(AdminPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");
    }
  });

  it("asks a visitor without a session to connect, and shows nothing else", async () => {
    await requestFunderAccess(REQUEST, team(), conn);
    const html = await render(AdminPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Connect your Stellar wallet");
    expect(html).not.toContain(REQUEST.team);
    expect(html).not.toContain("Access log");
  });

  it("lists pending requests with approve and reject, and current funders with revoke", async () => {
    await requestFunderAccess(REQUEST, team(), conn);
    await changeRole({ pubkey: OTHER, role: "funder", action: "grant" }, { via: "script" }, conn);
    signIn(OPS);
    const html = await render(AdminPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain(REQUEST.team);
    expect(html).toContain(REQUEST.note);
    expect(html).toContain(`title="${TEAM}"`);
    expect(html).toMatch(/<button[^>]*>.*?Approve.*?<\/button>/);
    expect(html).toMatch(/<button[^>]*>.*?Reject.*?<\/button>/);
    expect(html).toMatch(/<button[^>]*>.*?Revoke.*?<\/button>/);
    expect(html).toContain("granted with the script");
  });

  it("shows the campaign an entry was scoped to, and nothing extra for a global one", async () => {
    await conn.insert(campaigns).values({
      id: "cmp_scope",
      slug: "camp-scope",
      title: "Campaign",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "10",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      funderPubkey: OTHER,
      disputeResolverPubkey: "G_DR",
    });
    await changeRole({ pubkey: TEAM, role: "reviewer", action: "grant", campaignId: "cmp_scope" }, { via: "script" }, conn);
    signIn(OPS);
    const html = await render(AdminPage({ searchParams: Promise.resolve({}) }));
    expect(html).toMatch(/<td[^>]*>reviewer<span[^>]*> · campaign (<!-- -->)?cmp_scope<\/span><\/td>/);
    expect(html).toMatch(/<td[^>]*>ops<\/td>/);
    expect(html.match(/· campaign/g)).toHaveLength(1);
  });

  it("shows every log entry, newest first, with wallet, role, action, who acted and when", async () => {
    // PGlite's clock ticks in milliseconds, so entries written back to back could share a timestamp.
    const tick = () => new Promise((resolve) => setTimeout(resolve, 3));
    await tick();
    await changeRole({ pubkey: OTHER, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    await tick();
    await approved();
    await tick();
    await revokeFunder(TEAM, ops(), conn);
    signIn(OPS);
    const html = await render(AdminPage({ searchParams: Promise.resolve({}) }));

    const logTable = html.slice(html.indexOf("Access log"));
    const rows = [...logTable.matchAll(/<tr class="border-t border-line">(.*?)<\/tr>/g)].map((m) => m[1] ?? "");
    // Newest first: the revoke, the approval's grant, the script's reviewer grant, the bootstrap ops grant.
    expect(rows).toHaveLength(4);
    const cells = (row: string) => [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => m[1] ?? "");
    const [revoke, grant, reviewer, bootstrap] = rows.map(cells);

    expect(revoke?.[0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);
    expect(revoke?.[1]).toContain(`title="${TEAM}"`);
    expect(revoke?.[2]).toBe("funder");
    expect(revoke?.[3]).toContain("revoke");
    expect(revoke?.[4]).toContain(`title="${OPS}"`);

    expect(grant?.[1]).toContain(`title="${TEAM}"`);
    expect(grant?.[2]).toBe("funder");
    expect(grant?.[3]).toContain("grant");
    expect(grant?.[4]).toContain(`title="${OPS}"`);

    expect(reviewer?.[1]).toContain(`title="${OTHER}"`);
    expect(reviewer?.[2]).toBe("reviewer");
    expect(reviewer?.[3]).toContain("grant");
    expect(reviewer?.[4]).toBe("script");

    expect(bootstrap?.[1]).toContain(`title="${OPS}"`);
    expect(bootstrap?.[2]).toBe("ops");
    expect(bootstrap?.[4]).toBe("script");
  });
});

describe("workspace nav", () => {
  async function shell(): Promise<string> {
    return render(WorkspaceLayout({ children: createElement("p", null, "page body") }));
  }

  const campaignsItem = (html: string) => html.match(/<a href="\/campaigns"[^>]*>(?:<span[^>]*>.*?<\/span>)?([^<]+)<\/a>/)?.[1];

  it("links every signed-in wallet to /campaigns: Run a campaign without the role, Campaigns with it", async () => {
    expect(campaignsItem(await shell())).toBeUndefined();
    signIn(TEAM);
    expect(campaignsItem(await shell())).toBe("Run a campaign");
    await changeRole({ pubkey: TEAM, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    expect(campaignsItem(await shell())).toBe("Run a campaign");
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    expect(campaignsItem(await shell())).toBe("Campaigns");
  });

  it("keeps Campaigns for a revoked funder that owns a campaign with an escrow, and not for one with a draft alone", async () => {
    const { token, id } = await approvedWithCampaign();
    await revokeTeam(token);
    expect(campaignsItem(await shell())).toBe("Run a campaign");
    await conn.update(campaigns).set({ escrowContractId: "C_ONE" }).where(eq(campaigns.id, id));
    expect(campaignsItem(await shell())).toBe("Campaigns");
    // Someone else's campaign does not count.
    signIn(OTHER);
    expect(campaignsItem(await shell())).toBe("Run a campaign");
  });

  it("shows Admin to the ops wallet only", async () => {
    signIn(OPS);
    expect(await shell()).toContain('href="/admin"');
    await changeRole({ pubkey: OTHER, role: "funder", action: "grant" }, { via: "script" }, conn);
    await changeRole({ pubkey: OTHER, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    signIn(OTHER);
    expect(await shell()).not.toContain('href="/admin"');
    world.jar.clear();
    expect(await shell()).not.toContain('href="/admin"');
  });
});

const remainderCall = (id: string, body: unknown) => remainderRoute(post(`/api/campaigns/${id}/remainder`, body), forCampaign(id));

/** TEAM's campaign with `resolver` as its dispute resolver, deployed, funded with 100 USDC and closed by TEAM through the routes. */
async function closedCampaign(resolver: string): Promise<{ id: string; slug: string; contractId: string }> {
  const { id, slug } = await approvedWithCampaign();
  await conn.update(campaigns).set({ disputeResolverPubkey: resolver }).where(eq(campaigns.id, id));
  await escrowStep(id, "deploy");
  await escrowStep(id, "fund");
  // A funded winner campaign closes after its deadline.
  await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, id));
  const op = await prepared(id, "close");
  expect((await payoutsCall(id, { action: "submit", kind: "close", opId: op.opId, signedXdr: op.unsignedXdr })).status).toBe(200);
  const contractId = (await campaignRow(id)).escrowContractId;
  if (!contractId) throw new Error("no escrow");
  return { id, slug, contractId };
}

const withdrawOps = async () => (await conn.select().from(escrowOps)).filter((o) => o.kind === "withdraw_remaining");

describe("POST /api/campaigns/[id]/remainder", () => {
  beforeEach(() => {
    // Horizon as the return reads it: a transaction exists once the fake escrow applied it.
    vi.stubGlobal(
      "fetch",
      fakeFetch((url) => {
        const tx = /\/transactions\/([0-9a-f]{64})$/.exec(url)?.[1];
        if (tx) return escrow.landed.has(tx) ? { status: 200, body: { successful: true } } : { status: 404, body: {} };
        if (/^https:\/\/[^/]+\/accounts\/G[A-Z2-7]{55}$/.test(url)) return { status: 200, body: horizonAccount("1000.0000000") };
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
  });

  it("answers 400 for a campaign id that is not an id, before anything is read", async () => {
    signIn(Keypair.random().publicKey());
    const read = vi.spyOn(escrow, "readOnChain");
    for (const id of ["a b", "x".repeat(65), "../admin"]) {
      const res = await remainderCall(id, { action: "prepare" });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "VALIDATION" });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("the campaign's resolver returns the remainder: prepare names the amount and the funder, submit records the tx", async () => {
    const RESOLVER = Keypair.random().publicKey();
    const { id, contractId } = await closedCampaign(RESOLVER);
    signIn(RESOLVER);
    const res = await remainderCall(id, { action: "prepare" });
    expect(res.status).toBe(200);
    const op = (await res.json()) as { opId: string; unsignedXdr: string; amount: string; funder: string };
    expect(op).toMatchObject({ amount: "100", funder: TEAM });

    const submitted = await remainderCall(id, { action: "submit", opId: op.opId, signedXdr: op.unsignedXdr });
    expect(submitted.status).toBe(200);
    const { txHash } = (await submitted.json()) as { txHash: string };
    expect((await campaignRow(id)).remainderTxHash).toBe(txHash);
    expect((await escrow.getEscrow(contractId)).balance).toBe("0");
  });

  it("builds the one distribution itself: receivers in the body are ignored", async () => {
    const RESOLVER = Keypair.random().publicKey();
    const { id, contractId } = await closedCampaign(RESOLVER);
    const withdraw = vi.spyOn(escrow, "buildWithdrawRemaining");
    signIn(RESOLVER);
    const res = await remainderCall(id, { action: "prepare", distributions: [{ address: RESOLVER, amount: "100" }], funder: OTHER });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ funder: TEAM, amount: "100" });
    expect(withdraw).toHaveBeenCalledWith(contractId, RESOLVER, [{ address: TEAM, amount: "100" }]);
  });

  it("answers 403 to every other wallet, the funder and the operator included, and builds nothing", async () => {
    const { id } = await closedCampaign(Keypair.random().publicKey());
    const withdraw = vi.spyOn(escrow, "buildWithdrawRemaining");
    for (const wallet of [TEAM, OPS, OTHER]) {
      signIn(wallet);
      const res = await remainderCall(id, { action: "prepare" });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "FORBIDDEN" });
    }
    expect(withdraw).not.toHaveBeenCalled();
    expect(await withdrawOps()).toEqual([]);
  });

  it("answers 401 without a session and 400 for a malformed body", async () => {
    const RESOLVER = Keypair.random().publicKey();
    const { id } = await closedCampaign(RESOLVER);
    world.jar.clear();
    expect((await remainderCall(id, { action: "prepare" })).status).toBe(401);
    signIn(RESOLVER);
    for (const body of [{ action: "sweep" }, { action: "submit" }, { action: "submit", opId: "op_1" }, { action: "submit", opId: "", signedXdr: "x" }]) {
      expect((await remainderCall(id, body)).status).toBe(400);
    }
    expect(await withdrawOps()).toEqual([]);
  });

  it("answers 409 with the reason for a campaign that is not closed", async () => {
    const RESOLVER = Keypair.random().publicKey();
    const { id } = await approvedWithCampaign();
    await conn.update(campaigns).set({ disputeResolverPubkey: RESOLVER }).where(eq(campaigns.id, id));
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    signIn(RESOLVER);
    const res = await remainderCall(id, { action: "prepare" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "CONFLICT", message: expect.stringMatching(/not closed in the app/) });
    expect(await withdrawOps()).toEqual([]);
  });

  it("is rate limited per session wallet: the 61st call in ten minutes answers 429", async () => {
    const { id } = await closedCampaign(Keypair.random().publicKey());
    signIn(OTHER);
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await remainderCall(id, { action: "prepare" })).status);
    expect(statuses.slice(0, 60)).toEqual(Array<number>(60).fill(403));
    expect(statuses[60]).toBe(429);
  });
});

/** A campaign row in a given state, without an escrow behind it: enough for the lists, which read only the database. */
async function seedCampaign(id: string, over: Partial<typeof campaigns.$inferInsert>): Promise<void> {
  await conn.insert(campaigns).values({
    id,
    slug: `slug-${id}`,
    title: `Campaign ${id}`,
    brief: "A brief long enough to pass validation.",
    rewardAmount: "10",
    budget: "100",
    deadlineAt: new Date(Date.now() - 86_400_000),
    funderPubkey: TEAM,
    disputeResolverPubkey: OTHER,
    ...over,
  });
}

/** One campaign per stage that matters here. OTHER resolves all but `c_else`. */
async function seedStages(): Promise<void> {
  const day = 86_400_000;
  const at = (n: number) => new Date(Date.now() - n * day);
  await seedCampaign("c_await", { escrowContractId: "C_AWAIT", fundedAt: at(9), closedAt: at(1), createdAt: at(10) });
  await seedCampaign("c_settled", { escrowContractId: "C_SETTLED", fundedAt: at(8), closedAt: at(2), remainderTxHash: "b".repeat(64), createdAt: at(9) });
  await seedCampaign("c_abandoned", { escrowContractId: "C_ABANDONED", closedAt: at(3), createdAt: at(8) });
  await seedCampaign("c_open", { escrowContractId: "C_OPEN", fundedAt: at(2), deadlineAt: new Date(Date.now() + day), createdAt: at(7) });
  await seedCampaign("c_draft", { deadlineAt: new Date(Date.now() + day), createdAt: at(6) });
  await seedCampaign("c_else", { escrowContractId: "C_ELSE", fundedAt: at(5), closedAt: at(1), disputeResolverPubkey: Keypair.random().publicKey(), createdAt: at(5) });
}

describe("campaignsOverview and awaitingReturn", () => {
  it("lists every campaign with its stage and whose step it waits on, for the operator only", async () => {
    await seedStages();
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    for (const pubkey of [TEAM, OTHER]) await expect(campaignsOverview({ pubkey }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const rows = await campaignsOverview(ops(), conn);
    expect(rows.map((r) => [r.campaign.id, r.stage, r.step.owner])).toEqual([
      ["c_else", "closed_awaiting_return", "resolver"],
      ["c_draft", "draft", "funder"],
      ["c_open", "open", "contributors"],
      ["c_abandoned", "abandoned", null],
      ["c_settled", "settled", null],
      ["c_await", "closed_awaiting_return", "resolver"],
    ]);
  });

  it("names no step of a funder without the role on a campaign that is not funded, and every other step as before", async () => {
    await seedStages();
    await seedCampaign("c_deployed", { escrowContractId: "C_DEPLOYED", deadlineAt: new Date(Date.now() + 86_400_000) });
    const steps = async () => Object.fromEntries((await campaignsOverview(ops(), conn)).map((r) => [r.campaign.id, r.step.kind]));
    expect(await steps()).toEqual({ c_deployed: "revoked", c_draft: "revoked", c_open: "share", c_else: "remainder", c_await: "remainder", c_settled: "done", c_abandoned: "done" });
    // Another role does not let it start one.
    await conn.insert(roleGrants).values({ pubkey: TEAM, role: "reviewer" });
    expect(await steps()).toMatchObject({ c_deployed: "revoked", c_draft: "revoked" });
    // A role for one campaign counts for that one.
    await conn.insert(roleGrants).values({ pubkey: TEAM, role: "funder", campaignId: "c_draft" });
    expect(await steps()).toMatchObject({ c_deployed: "revoked", c_draft: "deploy" });
    await changeRole({ pubkey: TEAM, role: "funder", action: "grant" }, { via: "script" }, conn);
    expect(await steps()).toMatchObject({ c_deployed: "fund", c_draft: "deploy" });
  });

  it("gives a wallet only the funded, closed, unreturned campaigns it is the resolver of; no role needed", async () => {
    await seedStages();
    expect((await awaitingReturn({ pubkey: OTHER }, conn)).map((c) => c.id)).toEqual(["c_await"]);
    expect(await awaitingReturn({ pubkey: TEAM }, conn)).toEqual([]);
    // Never funded, but closed on chain: somebody's money is in its escrow.
    await conn.insert(escrowOps).values({ id: "op_close", campaignId: "c_abandoned", kind: "dispute", idempotencyKey: "k_close", payload: {}, status: "submitted" });
    expect((await awaitingReturn({ pubkey: OTHER }, conn)).map((c) => c.id)).toEqual(["c_await"]);
    await conn.update(escrowOps).set({ status: "confirmed" }).where(eq(escrowOps.id, "op_close"));
    expect((await awaitingReturn({ pubkey: OTHER }, conn)).map((c) => c.id)).toEqual(["c_abandoned", "c_await"]);
    expect(await awaitingReturn(ops(), conn)).toEqual([]);
  });

  it("leaves out a closed campaign whose payouts used the whole budget: nothing to return", async () => {
    const day = 86_400_000;
    await seedCampaign("c_paid", { escrowContractId: "C_PAID", fundedAt: new Date(Date.now() - 3 * day), closedAt: new Date(Date.now() - day), budget: "20" });
    await seedCampaign("c_part", { escrowContractId: "C_PART", fundedAt: new Date(Date.now() - 3 * day), closedAt: new Date(Date.now() - 2 * day), budget: "20" });
    const release = async (campaignId: string, n: number) => {
      await conn.insert(submissions).values({ id: `s_${campaignId}_${n}`, shortId: `sh${campaignId}${n}`, campaignId, contributorPubkey: `G_C${n}`, workUrl: `https://x.com/u/status/${campaignId.length}${n}`, status: "paid" });
      await conn.insert(payouts).values({ id: `p_${campaignId}_${n}`, submissionId: `s_${campaignId}_${n}`, amount: "10", status: "released", releaseTxHash: Buffer.from(`${campaignId}:${n}`).toString("hex").padEnd(64, "0"), releasedAt: new Date() });
    };
    await release("c_paid", 1);
    await release("c_paid", 2);
    await release("c_part", 3);
    expect((await awaitingReturn({ pubkey: OTHER }, conn)).map((c) => c.id)).toEqual(["c_part"]);
    const stages = new Map((await campaignsOverview(ops(), conn)).map((r) => [r.campaign.id, r.stage]));
    expect(stages.get("c_paid")).toBe("settled");
    expect(stages.get("c_part")).toBe("closed_awaiting_return");
  });

  it("shows Admin in the nav to the operator and to a wallet with a return waiting on it", async () => {
    await seedStages();
    const none = new Set<never>();
    expect(await adminNav({ pubkey: OPS, roles: new Set(["ops"] as const) }, conn)).toBe(true);
    expect(await adminNav({ pubkey: OTHER, roles: none }, conn)).toBe(true);
    expect(await adminNav({ pubkey: TEAM, roles: new Set(["funder", "reviewer"] as const) }, conn)).toBe(false);
    await conn.update(campaigns).set({ remainderTxHash: "c".repeat(64) }).where(eq(campaigns.id, "c_await"));
    expect(await adminNav({ pubkey: OTHER, roles: none }, conn)).toBe(false);
  });
});

describe("admin page campaigns and returns", () => {
  async function shell(): Promise<string> {
    return render(WorkspaceLayout({ children: createElement("p", null, "page body") }));
  }
  async function publicBar(): Promise<string> {
    return render(PublicLayout({ children: createElement("p", null, "page body") }));
  }

  it("shows the operator every campaign: title, funder, stage, deadline and whose step it waits on", async () => {
    await seedStages();
    signIn(OPS);
    const html = await render(AdminPage({ searchParams: Promise.resolve({}) }));
    const table = html.slice(html.indexOf('id="campaigns-heading"'), html.indexOf('id="access-heading"'));
    const rows = [...table.matchAll(/<tr class="border-t border-line">(.*?)<\/tr>/g)].map((m) => m[1] ?? "");
    expect(rows).toHaveLength(6);
    const awaiting = rows.find((r) => r.includes("Campaign c_await")) ?? "";
    expect(awaiting).toContain(`title="${TEAM}"`);
    expect(awaiting).toContain("Closed, awaiting return");
    expect(awaiting).toContain("Resolver");
    expect(awaiting).toContain(`title="${OTHER}"`);
    expect(awaiting).toMatch(/\d+ [A-Z][a-z]{2} · \d{2}:\d{2} UTC/);
    expect(rows.find((r) => r.includes("Campaign c_settled"))).toMatch(/Settled.*—/);
    expect(rows.find((r) => r.includes("Campaign c_draft"))).toMatch(/Draft.*Funder/);
    expect(html).toContain("Access log");
    expect(html).not.toContain("Awaiting your return");
    // The step is named in the row; the button to do it is the resolver's.
    expect(awaiting).toContain("Return remainder");
    expect(html).not.toContain("Return remainder</span></button>");
    expect(await shell()).toContain('href="/admin/metrics"');
    expect(await publicBar()).toContain('href="/admin/metrics"');
  });

  it("shows a resolver-only wallet just the campaigns awaiting its return, with Return remainder, and the nav links it there", async () => {
    await seedStages();
    signIn(OTHER);
    const html = await render(AdminPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Awaiting your return");
    expect(html).toContain("Campaign c_await");
    expect(html).toMatch(/<button[^>]*>.*?Return remainder.*?<\/button>/);
    expect(html.match(/Return remainder<\/span><\/button>/g)).toHaveLength(1);
    for (const hidden of ["Campaign c_settled", "Campaign c_else", 'aria-label="Campaigns"', "Funder access", "Access log", "Pending requests"]) {
      expect(html).not.toContain(hidden);
    }
    expect(await shell()).toContain('href="/admin"');
    expect(await publicBar()).toContain('href="/admin"');
    // Metrics is ops only: it would be a 404 for this wallet.
    expect(await shell()).not.toContain('href="/admin/metrics"');
    expect(await publicBar()).not.toContain('href="/admin/metrics"');
  });

  it("is a not-found page for a resolver whose campaigns are all returned, and the nav drops the link", async () => {
    await seedStages();
    await conn.update(campaigns).set({ remainderTxHash: "c".repeat(64) }).where(eq(campaigns.id, "c_await"));
    signIn(OTHER);
    await expect(AdminPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(await shell()).not.toContain('href="/admin"');
    expect(await publicBar()).not.toContain('href="/admin"');
  });

  it("shows an operator that is also a resolver both its returns and the operator sections", async () => {
    await seedStages();
    await conn.update(campaigns).set({ disputeResolverPubkey: OPS }).where(eq(campaigns.id, "c_await"));
    signIn(OPS);
    const html = await render(AdminPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Awaiting your return");
    expect(html).toContain('id="campaigns-heading"');
    expect(html).toContain("Access log");
  });

  it("links the campaign page's next step to Admin only when the viewer is the resolver", async () => {
    await seedCampaign("c_self", { escrowContractId: "C_SELF", fundedAt: new Date(Date.now() - 86_400_000), closedAt: new Date(), disputeResolverPubkey: TEAM });
    await seedCampaign("c_other", { escrowContractId: "C_OTHER", fundedAt: new Date(Date.now() - 86_400_000), closedAt: new Date() });
    signIn(TEAM);
    const self = await render(CampaignPage({ params: Promise.resolve({ slug: "slug-c_self" }) }));
    expect(self).toMatch(/<a href="\/admin"[^>]*>Return the remainder from Admin →<\/a>/);
    const other = await render(CampaignPage({ params: Promise.resolve({ slug: "slug-c_other" }) }));
    expect(other).toContain("Return remainder");
    expect(other).not.toContain('href="/admin"');
  });
});

describe("where roles are written", () => {
  const ROOT = fileURLToPath(new URL("../..", import.meta.url));

  function sources(dir: string): string[] {
    return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return sources(path);
      return /\.(ts|tsx|mts|mjs|js)$/.test(e.name) ? [path] : [];
    });
  }

  function filesMatching(pattern: RegExp): string[] {
    return [...sources("src"), ...sources("scripts")]
      .filter((f) => pattern.test(readFileSync(join(ROOT, f), "utf8")))
      .map((f) => f.split(sep).join("/"))
      .sort();
  }

  it("only the role-change function inserts into or deletes from role_grant", () => {
    expect(filesMatching(/\.(insert|delete|update)\(\s*(schema\.)?roleGrants\s*\)/)).toEqual(["src/services/access.ts"]);
    expect(filesMatching(/(insert\s+into|delete\s+from|update|truncate(\s+table)?)\s+"?role_grant\b/i)).toEqual([]);
    const access = readFileSync(join(ROOT, "src/services/access.ts"), "utf8");
    expect(access.match(/\.(insert|delete|update)\(\s*roleGrants\s*\)/g)).toHaveLength(2);
    expect(access.slice(access.indexOf("export async function changeRole"), access.indexOf("export const funderRequestSchema"))).toMatch(
      /insert\(roleGrants\)[\s\S]*delete\(roleGrants\)/,
    );
  });

  it("no code updates or deletes an access-log entry, and only the role-change and block functions write one", () => {
    expect(filesMatching(/\.(update|delete)\(\s*(schema\.)?accessLog\s*\)/)).toEqual([]);
    expect(filesMatching(/(delete\s+from|update|truncate(\s+table)?)\s+"?access_log\b/i)).toEqual([]);
    expect(filesMatching(/\.insert\(\s*(schema\.)?accessLog\s*\)/)).toEqual(["src/services/access.ts", "src/services/moderation.ts"]);
  });
});
