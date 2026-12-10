import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, xAccounts } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * The per-wallet and per-address limits of the write routes, through their
 * real handlers with a signed session cookie, and the sealed-review routes'
 * flag and sign-in gates. Only the database, X, Horizon reads and the escrow
 * provider are swapped. The limiter is the in-memory development one; each
 * test uses fresh wallets so its counts start at zero.
 */
const world = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  conn: undefined as unknown,
  xCalls: 0,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
    set: (name: string, value: string) => {
      world.jar.set(name, value);
    },
    delete: (name: string) => {
      world.jar.delete(name);
    },
  }),
}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
// X finds no post: a submission that gets as far as X answers 404, and every lookup is counted.
vi.mock("@/x", () => ({
  getX: () => ({
    postAuthor: async () => {
      world.xCalls++;
      return { found: false, hidden: false };
    },
  }),
}));
vi.mock("@/wallet/onboarding", async (original) => ({
  ...(await original<typeof import("@/wallet/onboarding")>()),
  hasUsdcTrustline: async () => true,
  readFundingSource: async () => null,
}));
vi.mock("@/escrow", () => ({
  getEscrow: () => new Proxy({}, { get: () => () => Promise.reject(new Error("escrow must not be reached")) }),
  getLedger: () => null,
}));

const SEALED_ADMIN = Keypair.random().publicKey();

function stubEnv(sealed: boolean): void {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
  vi.stubEnv("SEALED_DUAL_REVIEW_ENABLED", sealed ? "true" : "false");
  vi.stubEnv("SEALED_REVIEW_ADMIN_PUBKEY", SEALED_ADMIN);
}

beforeAll(() => {
  stubEnv(true);
});

const { encodeSession } = await import("@/lib/session");
const submissionsRoute = await import("@/app/api/submissions/route");
const appealRoute = await import("@/app/api/submissions/[id]/appeal/route");
const sealedRoute = await import("@/app/api/sealed-reviews/route");
const sealedIdRoute = await import("@/app/api/sealed-reviews/[id]/route");
const remainderRoute = await import("@/app/api/campaigns/[id]/remainder/route");
const blockRoute = await import("@/app/api/admin/block/route");

const ORIGIN = "https://proofwork.test";

function post(path: string, body: unknown, ip = "192.0.2.1", method = "POST"): Request {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
}

const forId = (id: string) => ({ params: Promise.resolve({ id }) });

let conn: Db;
let close: () => Promise<void>;
let wallet: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  world.xCalls = 0;
  wallet = Keypair.random().publicKey();
  world.jar.set("pw_session", encodeSession(wallet));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

/** Calls `send` n times, one after the other, and returns the statuses. */
async function statuses(n: number, send: (i: number) => Promise<Response>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await send(i)).status);
  return out;
}

describe("write route limits", () => {
  it("submissions: the 6th from one wallet in ten minutes answers 429 before X is asked, whatever its address", async () => {
    await conn.insert(campaigns).values({
      id: "cmp_1",
      slug: "camp-1",
      title: "Campaign",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "5",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      fundedAt: new Date(),
      funderPubkey: Keypair.random().publicKey(),
      disputeResolverPubkey: Keypair.random().publicKey(),
    });
    await conn.insert(xAccounts).values({ pubkey: wallet, xUserId: "111" });
    const body = { campaignSlug: "camp-1", workUrl: "https://x.com/deniz/status/1234567890" };
    // A new address each time: only the per-wallet count can stop the sixth.
    const got = await statuses(6, (i) => submissionsRoute.POST(post("/api/submissions", body, `192.0.2.${10 + i}`)));
    expect(got).toEqual([404, 404, 404, 404, 404, 429]);
    expect(world.xCalls).toBe(5);
  });

  it("appeal: the 4th from one wallet in an hour answers 429, whatever its address", async () => {
    const got = await statuses(4, (i) => appealRoute.POST(post("/api/submissions/sub_none/appeal", {}, `192.0.2.${20 + i}`), forId("sub_none")));
    expect(got).toEqual([404, 404, 404, 429]);
  });

  it("sealed reviews: the 121st action from one wallet in ten minutes answers 429", async () => {
    const body = { action: "commit", sealedReviewId: "sdr_none", txHash: "a".repeat(64) };
    const got = await statuses(121, () => sealedRoute.POST(post("/api/sealed-reviews", body)));
    expect(new Set(got.slice(0, 120)).size).toBe(1);
    expect(got[0]).not.toBe(429);
    expect(got[120]).toBe(429);
  });

  it("remainder: the 61st from one wallet in ten minutes answers 429 without reaching the escrow", async () => {
    const got = await statuses(61, () => remainderRoute.POST(post("/api/campaigns/cmp_none/remainder", { action: "prepare" }), forId("cmp_none")));
    expect(got.slice(0, 60)).toEqual(Array<number>(60).fill(404));
    expect(got[60]).toBe(429);
  });

  it("admin block: the 61st from one wallet in ten minutes answers 429, POST and DELETE counted together", async () => {
    const target = Keypair.random().publicKey();
    const got = await statuses(61, (i) =>
      blockRoute[i % 2 === 0 ? "POST" : "DELETE"](post("/api/admin/block", i % 2 === 0 ? { pubkey: target, reason: "spam ring" } : { pubkey: target }, "192.0.2.1", i % 2 === 0 ? "POST" : "DELETE")),
    );
    // Not an ops wallet: refused by the service each time, and still counted.
    expect(got.slice(0, 60)).toEqual(Array<number>(60).fill(403));
    expect(got[60]).toBe(429);
  });
});

describe("sealed-review routes", () => {
  it("answer 404 to every method when the flag is off, signed in or not", async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    stubEnv(false);
    try {
      const list = await import("@/app/api/sealed-reviews/route");
      const one = await import("@/app/api/sealed-reviews/[id]/route");
      expect((await list.GET(new Request(`${ORIGIN}/api/sealed-reviews`))).status).toBe(404);
      expect((await list.POST(post("/api/sealed-reviews", { action: "prepare", submissionId: "sub_1" }))).status).toBe(404);
      expect((await one.GET(new Request(`${ORIGIN}/api/sealed-reviews/sdr_1`), forId("sdr_1"))).status).toBe(404);
      world.jar.clear();
      expect((await list.GET(new Request(`${ORIGIN}/api/sealed-reviews`))).status).toBe(404);
      expect((await one.GET(new Request(`${ORIGIN}/api/sealed-reviews/sdr_1`), forId("sdr_1"))).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
      stubEnv(true);
      vi.resetModules();
    }
  });

  it("answer 401 signed out when the flag is on", async () => {
    world.jar.clear();
    expect((await sealedRoute.GET(new Request(`${ORIGIN}/api/sealed-reviews`))).status).toBe(401);
    expect((await sealedRoute.POST(post("/api/sealed-reviews", { action: "prepare", submissionId: "sub_1" }))).status).toBe(401);
    expect((await sealedIdRoute.GET(new Request(`${ORIGIN}/api/sealed-reviews/sdr_1`), forId("sdr_1"))).status).toBe(401);
  });

  it("[id] takes only an id of the shape the app issues", async () => {
    for (const bad of ["a/b", "x".repeat(65), "sdr 1", "sdr_1;drop"]) {
      const res = await sealedIdRoute.GET(new Request(`${ORIGIN}/api/sealed-reviews/x`), forId(bad));
      expect([bad, res.status]).toEqual([bad, 400]);
      expect(await res.json()).toMatchObject({ error: "VALIDATION", details: { issues: [{ path: ["id"] }] } });
    }
    // A well-formed id goes on to the service.
    expect((await sealedIdRoute.GET(new Request(`${ORIGIN}/api/sealed-reviews/sdr_none`), forId("sdr_none"))).status).not.toBe(400);
  });
});
