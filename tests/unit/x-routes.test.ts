import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, sessionRevocations, submissions, xAccountLinks, xAccounts } from "@/db/schema";
import { FakeX } from "@/x/fake";
import type { XPort } from "@/x/port";
import { makeTestDb } from "./db";

/** The browser's cookie jar, as `cookies()` from next/headers reads and writes it. */
interface SetCall {
  name: string;
  value: string;
  options: { httpOnly?: boolean; secure?: boolean; sameSite?: string; path?: string; maxAge?: number };
}
const world = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  sets: [] as SetCall[],
  conn: undefined as unknown,
  x: null as unknown,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
    set: (name: string, value: string, options: SetCall["options"] = {}) => {
      world.sets.push({ name, value, options });
      // A browser drops a cookie set with Max-Age=0.
      if (options.maxAge === 0) world.jar.delete(name);
      else world.jar.set(name, value);
    },
  }),
}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("@/x", () => ({ getX: () => world.x }));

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

const { GET: connect } = await import("@/app/api/x/connect/route");
const { GET: callback } = await import("@/app/api/x/callback/route");
const { POST: disconnect } = await import("@/app/api/x/disconnect/route");
const { encodeSession } = await import("@/lib/session");
const { connectPath } = await import("@/domain/x-connect");

const WALLET_A = Keypair.random().publicKey();
const WALLET_B = Keypair.random().publicKey();
const SLUG = "camp-1";
const ORIGIN = "https://proofwork.test";
// Recognisable stand-in, so a leak into a log line is easy to assert on.
const CODE = "code.sentinel.1";

let conn: Db;
let close: () => Promise<void>;
let x: FakeX;
let ip = 0;
let clientIp: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  world.sets = [];
  x = new FakeX();
  x.approveAs("111");
  world.x = x;
  // A fresh address per test, so the in-memory rate limiter starts empty.
  clientIp = `203.0.113.${++ip}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

function signIn(wallet: string): void {
  world.jar.set("pw_session", encodeSession(wallet));
}

const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const COMPUTER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Safari/537.36";

function get(handler: (req: Request) => Promise<Response>, pathAndQuery: string, userAgent = COMPUTER): Promise<Response> {
  return handler(new Request(`${ORIGIN}${pathAndQuery}`, { headers: { "x-forwarded-for": clientIp, "user-agent": userAgent } }));
}

/** Follows the connect redirect the way X would on approval: back to the callback with the same state. */
async function startAndApprove(query = `slug=${SLUG}`): Promise<string> {
  const res = await get(connect, `/api/x/connect?${query}`);
  const state = new URL(res.headers.get("location") ?? "").searchParams.get("state") ?? "";
  return `/api/x/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(CODE)}`;
}

// What a failing database says; it quotes request data, so none of it may reach a log line.
const BROKEN = "failed query sentinel";

/** A database whose every call throws, the way a lost connection does. */
function brokenDb(): Db {
  return new Proxy({} as Db, {
    get() {
      throw new Error(`${BROKEN} ${WALLET_A} ${CODE}`);
    },
  });
}

function captureLogs(): () => string {
  const lines: string[] = [];
  const keep = (chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(keep);
  vi.spyOn(process.stderr, "write").mockImplementation(keep);
  return () => lines.join("");
}

describe("GET /api/x/connect", () => {
  it("redirects a signed-in wallet to X and sets the flow cookie for the X routes only", async () => {
    signIn(WALLET_A);
    const res = await get(connect, `/api/x/connect?slug=${SLUG}`);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toMatch(/^https:\/\/x\.test\/authorize\?state=/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(world.sets).toHaveLength(1);
    expect(world.sets[0]).toMatchObject({ name: "pw_x_flow", options: { httpOnly: true, sameSite: "lax", path: "/api/x" } });
    expect(world.sets[0]?.options.maxAge).toBeGreaterThan(0);
  });

  it("returns to the campaign page with a sign-in message without a wallet session", async () => {
    const res = await get(connect, `/api/x/connect?slug=${SLUG}`);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=signin#submit`);
    expect(world.sets).toEqual([]);
  });

  it("treats a session revoked by logout as signed out", async () => {
    signIn(WALLET_A);
    await conn.insert(sessionRevocations).values({ pubkey: WALLET_A, revokedBefore: new Date(Date.now() + 60_000) });
    const res = await get(connect, `/api/x/connect?slug=${SLUG}`);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=signin#submit`);
  });

  it("starts for the wallet the page showed, and not for another one that has signed in to this browser since", async () => {
    signIn(WALLET_A);
    expect((await get(connect, connectPath(SLUG, WALLET_A))).headers.get("location")).toMatch(/^https:\/\/x\.test\/authorize/);
    world.jar.clear();
    world.sets = [];
    signIn(WALLET_B);
    for (const [from, back] of [
      [connectPath(SLUG, WALLET_A), `/c/${SLUG}?x=other_wallet#submit`],
      [connectPath("profile", WALLET_A), "/profile?tab=settings&section=connections&x=other_wallet"],
      [connectPath("welcome", WALLET_A, `/c/${SLUG}#submit`), `/welcome?step=x&x=other_wallet&next=${encodeURIComponent(`/c/${SLUG}#submit`)}`],
    ] as const) {
      expect((await get(connect, from)).headers.get("location")).toBe(back);
    }
    expect(world.sets).toHaveLength(0);
  });

  it("does not send a blocked wallet to X to allow what is refused afterwards: it goes back at once, with the reason", async () => {
    signIn(WALLET_A);
    await conn.insert(accounts).values({ pubkey: WALLET_A, blockedAt: new Date(), blockedReason: "spam ring", blockedBy: "G_OPS" });
    expect((await get(connect, `/api/x/connect?slug=${SLUG}`)).headers.get("location")).toBe(`/c/${SLUG}?x=blocked#submit`);
    expect((await get(connect, connectPath("profile", WALLET_A))).headers.get("location")).toBe("/profile?tab=settings&section=connections&x=blocked");
    expect(world.sets).toHaveLength(0);
  });

  it("does not redirect to X when X is not configured", async () => {
    world.x = null satisfies XPort | null;
    signIn(WALLET_A);
    const res = await get(connect, `/api/x/connect?slug=${SLUG}`);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=unavailable#submit`);
    expect(world.sets).toEqual([]);
  });

  it.each(["", "?slug=", "?slug=https://evil.test", "?slug=a/b", "?slug=//evil.test", "?next=/c/camp-1"])(
    "goes to the campaign list, never to X or the named target, for %j",
    async (query) => {
      signIn(WALLET_A);
      const logs = captureLogs();
      const res = await get(connect, `/api/x/connect${query}`);
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("/explore?x=retry");
      expect(world.sets).toEqual([]);
      expect(logs()).toContain("x connect without a campaign slug");
      expect(logs()).not.toContain("evil");
    },
  );

  it("logs where a flow that goes to X started and on what device, without the wallet or the campaign", async () => {
    signIn(WALLET_A);
    const logs = captureLogs();
    await get(connect, `/api/x/connect?slug=${SLUG}`, PHONE);
    await get(connect, "/api/x/connect?slug=welcome");
    const lines = logs().trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([
      { t: expect.any(String), level: "info", msg: "x connect started", from: "campaign", device: "phone" },
      { t: expect.any(String), level: "info", msg: "x connect started", from: "welcome", device: "computer" },
    ]);
  });

  it("redirects back with x_failed when something breaks, and logs no request data", async () => {
    signIn(WALLET_A);
    world.conn = brokenDb();
    const logs = captureLogs();
    const res = await get(connect, `/api/x/connect?slug=${SLUG}`);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=x_failed#submit`);
    expect(world.sets).toEqual([]);
    const lines = logs().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ level: "error", msg: "x route failed", route: "connect", error: "Error" });
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ level: "info", msg: "x connect ended", from: "campaign", outcome: "x_failed" });
    for (const leak of [BROKEN, WALLET_A, SLUG]) expect(logs()).not.toContain(leak);
  });

  it("is rate limited per address and wallet", async () => {
    signIn(WALLET_A);
    for (let i = 0; i < 10; i++) {
      const res = await get(connect, `/api/x/connect?slug=${SLUG}`);
      expect(res.headers.get("location")).toMatch(/^https:\/\/x\.test\//);
    }
    const res = await get(connect, `/api/x/connect?slug=${SLUG}`);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=rate_limited#submit`);
  });
});

describe("GET /api/x/callback", () => {
  it("binds the session wallet and returns to the campaign page as connected", async () => {
    signIn(WALLET_A);
    const res = await get(callback, await startAndApprove());
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=connected#submit`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await conn.select().from(xAccounts)).toMatchObject([{ pubkey: WALLET_A, xUserId: "111" }]);
  });

  it("spends the flow cookie: the same callback opened again binds nothing and does not call X", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove();
    await get(callback, url);
    expect(world.jar.has("pw_x_flow")).toBe(false);
    expect(world.sets.at(-1)).toMatchObject({ name: "pw_x_flow", value: "", options: { path: "/api/x", maxAge: 0 } });

    // The page shows the connection from the database, so this outcome says nothing there.
    const again = await get(callback, url);
    expect(again.headers.get("location")).toBe(`/c/${SLUG}?x=elsewhere#submit`);
    expect(x.identified).toHaveLength(1);
    expect(await conn.select().from(xAccounts)).toHaveLength(1);
  });

  it("says sign in on the campaign list when neither a flow cookie nor a session arrives", async () => {
    const res = await get(callback, `/api/x/callback?state=abc&code=${encodeURIComponent(CODE)}`);
    expect(res.headers.get("location")).toBe("/explore?x=signin");
    expect(x.identified).toEqual([]);
  });

  it("treats a session revoked by logout as signed out", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove();
    await conn.insert(sessionRevocations).values({ pubkey: WALLET_A, revokedBefore: new Date(Date.now() + 60_000) });
    const res = await get(callback, url);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=signin#submit`);
    expect(x.identified).toEqual([]);
    expect(await conn.select().from(xAccounts)).toHaveLength(0);
  });

  it("redirects with x_failed when something breaks after the cookie is cleared, and logs no request data", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove();
    const state = new URL(`${ORIGIN}${url}`).searchParams.get("state") ?? "";
    world.conn = brokenDb();
    const logs = captureLogs();
    const res = await get(callback, url);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=x_failed#submit`);
    expect(world.jar.has("pw_x_flow")).toBe(false);
    expect(x.identified).toEqual([]);

    const lines = logs().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ level: "error", msg: "x route failed", route: "callback", error: "Error" });
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ level: "info", msg: "x connect ended", from: "campaign", outcome: "x_failed" });
    for (const leak of [BROKEN, CODE, state, WALLET_A]) expect(logs()).not.toContain(leak);

    // The same failure with no flow cookie still finds the campaign in the signed state, and without one names none.
    expect((await get(callback, url)).headers.get("location")).toBe(`/c/${SLUG}?x=x_failed#submit`);
    expect((await get(callback, "/api/x/callback?state=nope&code=nope")).headers.get("location")).toBe("/explore?x=x_failed");
  });

  it("spends the flow cookie on a failed attempt too", async () => {
    signIn(WALLET_A);
    x.failNext();
    const url = await startAndApprove();
    const first = await get(callback, url);
    expect(first.headers.get("location")).toBe(`/c/${SLUG}?x=x_failed#submit`);
    x.approveAs("111");
    await get(callback, url);
    expect(x.identified).toHaveLength(1);
    expect(await conn.select().from(xAccounts)).toHaveLength(0);
  });

  it("returns as cancelled when the contributor denied on X", async () => {
    signIn(WALLET_A);
    const approved = new URL(`${ORIGIN}${await startAndApprove()}`);
    const res = await get(callback, `/api/x/callback?state=${encodeURIComponent(approved.searchParams.get("state") ?? "")}&error=access_denied`);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=cancelled#submit`);
    expect(x.identified).toEqual([]);
    expect(await conn.select().from(xAccounts)).toHaveLength(0);
  });

  it("binds nothing when another wallet is signed in by the time X sends the contributor back", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove();
    signIn(WALLET_B);
    const res = await get(callback, url);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=retry#submit`);
    expect(x.identified).toEqual([]);
    expect(await conn.select().from(xAccounts)).toHaveLength(0);
  });

  it("binds nothing without a wallet session and asks to sign in", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove();
    world.jar.delete("pw_session");
    const res = await get(callback, url);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=signin#submit`);
    expect(x.identified).toEqual([]);
    expect(await conn.select().from(xAccounts)).toHaveLength(0);
  });

  it("refuses a query that fails the schema as bad state", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove();
    const res = await get(callback, `${url}&error=${"e".repeat(101)}`);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=retry#submit`);
    expect(x.identified).toEqual([]);
  });

  it("logs no code, state or flow cookie when X fails", async () => {
    signIn(WALLET_A);
    x.failNext();
    const url = await startAndApprove();
    const flowCookie = world.jar.get("pw_x_flow") ?? "";
    const state = new URL(`${ORIGIN}${url}`).searchParams.get("state") ?? "";
    const logs = captureLogs();
    await get(callback, url);
    const text = logs();
    expect(text).toContain('"msg":"x connect ended"');
    expect(text).toContain("x did not identify the account");
    for (const leak of [CODE, state, flowCookie]) expect(text).not.toContain(leak);
  });

  it("is rate limited, and still returns to the campaign the cookie names", async () => {
    signIn(WALLET_A);
    for (let i = 0; i < 10; i++) await get(callback, "/api/x/callback?state=nope&code=nope");
    const url = await startAndApprove();
    const res = await get(callback, url);
    expect(res.headers.get("location")).toBe(`/c/${SLUG}?x=rate_limited#submit`);
    expect(x.identified).toEqual([]);
    expect(world.jar.has("pw_x_flow")).toBe(false);
  });
});

describe("connect from the profile page", () => {
  it("returns to the profile with the outcome", async () => {
    signIn(WALLET_A);
    const res = await get(connect, "/api/x/connect?slug=profile");
    const state = new URL(res.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const back = await get(callback, `/api/x/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(CODE)}`);
    expect(back.headers.get("location")).toBe("/profile?tab=settings&section=connections&x=connected");
    expect(await conn.select().from(xAccounts)).toMatchObject([{ pubkey: WALLET_A, xUserId: "111" }]);
  });

  it("returns to the profile when it cannot start", async () => {
    const res = await get(connect, "/api/x/connect?slug=profile");
    expect(res.headers.get("location")).toBe("/profile?tab=settings&section=connections&x=signin");
  });

  it("returns to the welcome flow's X step when it started there", async () => {
    const res = await get(connect, "/api/x/connect?slug=welcome");
    expect(res.headers.get("location")).toBe("/welcome?step=x&x=signin");
  });
});

describe("connect from the welcome flow, opened from a campaign", () => {
  const NEXT = `/c/${SLUG}?ref=x#submit`;
  const START = `slug=welcome&next=${encodeURIComponent(NEXT)}`;
  const backTo = (outcome: string, next = NEXT) => `/welcome?step=x&x=${outcome}&next=${encodeURIComponent(next)}`;

  it("keeps where the visitor was going through every way back", async () => {
    // Not signed in: the flow never leaves.
    expect((await get(connect, `/api/x/connect?${START}`)).headers.get("location")).toBe(backTo("signin"));
    signIn(WALLET_A);
    const denied = new URL(`${ORIGIN}${await startAndApprove(START)}`).searchParams.get("state") ?? "";
    expect((await get(callback, `/api/x/callback?state=${encodeURIComponent(denied)}&error=access_denied`)).headers.get("location")).toBe(backTo("cancelled"));
    x.failNext();
    expect((await get(callback, await startAndApprove(START))).headers.get("location")).toBe(backTo("x_failed"));
    x.approveAs("111");
    expect((await get(callback, await startAndApprove(START))).headers.get("location")).toBe(backTo("connected"));
  });

  it("still names the campaign when X comes back in another browser", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove(START);
    world.jar.clear();
    expect((await get(callback, url)).headers.get("location")).toBe(backTo("elsewhere", `/c/${SLUG}#submit`));
  });

  it.each(["https://evil.test/", "//evil.test", "/\\evil.test", `/c/${"a".repeat(500)}`, ""])("drops a next that leads off the site or is too long: %j", async (next) => {
    signIn(WALLET_A);
    const res = await get(callback, await startAndApprove(`slug=welcome&next=${encodeURIComponent(next)}`));
    expect(res.headers.get("location")).toBe("/welcome?step=x&x=connected");
  });
});

describe("X comes back in a browser that did not start the flow", () => {
  /** What X opens, in a browser with no cookie of ours. */
  async function elsewhere(query: string, params = ""): Promise<Response> {
    signIn(WALLET_A);
    const state = new URL(`${ORIGIN}${await startAndApprove(query)}`).searchParams.get("state") ?? "";
    world.jar.clear();
    return get(callback, `/api/x/callback?state=${encodeURIComponent(state)}${params || `&code=${CODE}`}`);
  }

  it.each([
    [`slug=${SLUG}`, `/c/${SLUG}?x=elsewhere#submit`],
    ["slug=welcome", "/welcome?step=x&x=elsewhere"],
    ["slug=profile", "/profile?tab=settings&section=connections&x=elsewhere"],
  ])("returns to where the flow started, saying so: %s", async (query, location) => {
    expect((await elsewhere(query)).headers.get("location")).toBe(location);
    expect((await elsewhere(query, "&error=access_denied")).headers.get("location")).toBe(location);
    expect(x.identified).toEqual([]);
  });

  it("the state alone binds nothing, not even for the wallet that started, signed in there too", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove();
    world.jar.clear();
    for (const wallet of [WALLET_A, WALLET_B]) {
      signIn(wallet);
      expect((await get(callback, url)).headers.get("location")).toBe(`/c/${SLUG}?x=elsewhere#submit`);
    }
    expect(x.identified).toEqual([]);
    expect(await conn.select().from(xAccounts)).toHaveLength(0);
  });

  it("takes no return target this server did not sign", async () => {
    signIn(WALLET_A);
    const state = new URL(`${ORIGIN}${await startAndApprove()}`).searchParams.get("state") ?? "";
    world.jar.clear();
    const [random = "", , sig = ""] = state.split(".");
    for (const forged of ["abc", `${random}.other-campaign.${sig}`, `${random}.${SLUG}`, `x${state}`, `${random}.${SLUG}.${sig}.${sig}`, `..${sig}`]) {
      expect([forged, (await get(callback, `/api/x/callback?state=${encodeURIComponent(forged)}&code=${CODE}`)).headers.get("location")]).toEqual([forged, "/explore?x=signin"]);
    }
  });

  it("answers everyone behind one address: a visit that reaches neither X nor the database is not counted", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove();
    world.jar.clear();
    for (let i = 0; i < 12; i++) expect((await get(callback, url)).headers.get("location")).toBe(`/c/${SLUG}?x=elsewhere#submit`);
  });

  it("logs the ending with where it started and the device, and nothing that names the person", async () => {
    signIn(WALLET_A);
    const url = await startAndApprove();
    const state = new URL(`${ORIGIN}${url}`).searchParams.get("state") ?? "";
    world.jar.clear();
    const logs = captureLogs();
    await get(callback, url, PHONE);
    const lines = logs().trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toEqual({ t: expect.any(String), level: "info", msg: "x connect ended", from: "campaign", outcome: "elsewhere", device: "phone" });
    for (const leak of [CODE, state, WALLET_A, SLUG]) expect(lines[0]).not.toContain(leak);
  });
});

describe("POST /api/x/disconnect", () => {
  function post(body = "{}"): Promise<Response> {
    return disconnect(
      new Request(`${ORIGIN}/api/x/disconnect`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": clientIp }, body }),
    );
  }

  async function bind(wallet: string): Promise<void> {
    signIn(wallet);
    await get(callback, await startAndApprove());
  }

  it("disconnects the session wallet and closes its history row", async () => {
    await bind(WALLET_A);
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await conn.select().from(xAccounts)).toEqual([]);
    const links = await conn.select().from(xAccountLinks);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ pubkey: WALLET_A, xUserId: "111" });
    expect(links[0]?.unlinkedAt).toBeInstanceOf(Date);
  });

  it("answers 401 without a session and changes nothing", async () => {
    await bind(WALLET_A);
    world.jar.delete("pw_session");
    const res = await post();
    expect(res.status).toBe(401);
    expect(await conn.select().from(xAccounts)).toHaveLength(1);
  });

  it("answers 409 when the wallet has no X account", async () => {
    signIn(WALLET_A);
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "CONFLICT", message: "no X account connected" });
  });

  it("answers 409 naming the campaign while a submission is in flight", async () => {
    await bind(WALLET_A);
    await conn.insert(campaigns).values({
      id: "cmp_1",
      slug: SLUG,
      title: "Spring launch",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "5",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      fundedAt: new Date(),
      funderPubkey: "G_FUNDER",
      disputeResolverPubkey: "G_DR",
    });
    await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: WALLET_A, workUrl: "https://x.com/a/status/1", postId: "1", xUserId: "111" });
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ message: "Your post in Spring launch is in review. You can disconnect X once that campaign is closed" });
    expect(await conn.select().from(xAccounts)).toHaveLength(1);
  });

  it("only ever disconnects the session wallet: the body cannot name another", async () => {
    await bind(WALLET_B);
    signIn(WALLET_A);
    const res = await post(JSON.stringify({ pubkey: WALLET_B }));
    expect(res.status).toBe(400);
    expect(await conn.select().from(xAccounts)).toMatchObject([{ pubkey: WALLET_B }]);
  });

  it("refuses malformed JSON", async () => {
    signIn(WALLET_A);
    expect((await post("{")).status).toBe(400);
  });

  it("lets another wallet connect the X account once it is disconnected", async () => {
    await bind(WALLET_A);
    expect((await post()).status).toBe(200);
    await bind(WALLET_B);
    expect(await conn.select().from(xAccounts)).toMatchObject([{ pubkey: WALLET_B, xUserId: "111" }]);
    expect((await conn.select().from(xAccountLinks)).map((l) => [l.pubkey, l.unlinkedAt === null])).toEqual([
      [WALLET_A, false],
      [WALLET_B, true],
    ]);
  });

  it("is rate limited per address and wallet", async () => {
    signIn(WALLET_A);
    for (let i = 0; i < 10; i++) expect((await post()).status).toBe(409);
    expect((await post()).status).toBe(429);
  });
});
