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
 * test uses fresh wallets and X accounts so its counts start at zero.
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
  canBePaid: async () => true,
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
const accessRoute = await import("@/app/api/access/requests/route");
const sealedRoute = await import("@/app/api/sealed-reviews/route");
const remainderRoute = await import("@/app/api/campaigns/[id]/remainder/route");
const { lastJobRuns } = await import("@/services/job-run");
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
let xUserId = 100;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  world.xCalls = 0;
  wallet = Keypair.random().publicKey();
  world.jar.set("pw_session", encodeSession(wallet));
  xUserId += 1;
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

/** Connects the test's X account to `pubkey`, and only to it. */
async function connectX(pubkey = wallet, id = xUserId): Promise<void> {
  await conn.delete(xAccounts);
  await conn.insert(xAccounts).values({ pubkey, xUserId: String(id) });
}

async function openCampaign(): Promise<void> {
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
}

describe("write route limits", () => {
  it("submissions: the 6th from one wallet in ten minutes answers 429 before X is asked, whatever its address", async () => {
    await openCampaign();
    await connectX();
    const body = { campaignSlug: "camp-1", workUrl: "https://x.com/deniz/status/1234567890" };
    // A new address each time: only the per-wallet count can stop the sixth.
    const got = await statuses(6, (i) => submissionsRoute.POST(post("/api/submissions", body, `192.0.2.${10 + i}`)));
    expect(got).toEqual([404, 404, 404, 404, 404, 429]);
    expect(world.xCalls).toBe(5);
  });

  it("submissions: the 21st from one wallet in a day answers 429 before X is asked, however slowly they come", async () => {
    await openCampaign();
    await connectX();
    const body = { campaignSlug: "camp-1", workUrl: "https://x.com/deniz/status/1234567890" };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const got: number[] = [];
      for (let i = 0; i < 20; i++) {
        got.push((await submissionsRoute.POST(post("/api/submissions", body, `192.0.2.${10 + i}`))).status);
        vi.setSystemTime(Date.now() + 5 * 60_000);
      }
      expect(got).toEqual(Array<number>(20).fill(404));
      const refused = await submissionsRoute.POST(post("/api/submissions", body, "192.0.2.99"));
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({ message: "This wallet tried to submit 20 times in the last 24 hours, the most it can. Try again tomorrow." });
      expect(world.xCalls).toBe(20);
    } finally {
      vi.useRealTimers();
    }
  });

  it("submissions: the day's 20 tries stay with the X account when it moves to another wallet", async () => {
    await openCampaign();
    const send = () => submissionsRoute.POST(post("/api/submissions", { campaignSlug: "camp-1", workUrl: "https://x.com/deniz/status/1234567890" }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const got: number[] = [];
      for (let i = 0; i < 20; i++) {
        // The next wallet after every fifth try, so that no wallet comes near a limit of its own.
        if (i % 5 === 0) {
          wallet = Keypair.random().publicKey();
          world.jar.set("pw_session", encodeSession(wallet));
          await connectX();
        }
        got.push((await send()).status);
        vi.setSystemTime(Date.now() + 60_000);
      }
      expect(got).toEqual(Array<number>(20).fill(404));

      const next = Keypair.random().publicKey();
      world.jar.set("pw_session", encodeSession(next));
      await connectX(next);
      const refused = await send();
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({ message: "This X account tried to submit 20 times in the last 24 hours, the most it can. Try again tomorrow." });
      expect(world.xCalls).toBe(20);

      // The wallet itself has its tries left: with an X account of its own it goes on.
      await connectX(next, ++xUserId);
      expect((await send()).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("submissions: X's answers are recorded for the health check", async () => {
    await openCampaign();
    await connectX();
    await submissionsRoute.POST(post("/api/submissions", { campaignSlug: "camp-1", workUrl: "https://x.com/deniz/status/1234567890" }));
    const seen = (await lastJobRuns(conn)).get("x-lookup")?.summary;
    expect(seen).toMatchObject({ answer: "not_found" });
    expect(seen).not.toHaveProperty("failure");
  });

  it("appeal: the 4th from one wallet in an hour answers 429, whatever its address", async () => {
    const got = await statuses(4, (i) => appealRoute.POST(post("/api/submissions/sub_none/appeal", {}, `192.0.2.${20 + i}`), forId("sub_none")));
    expect(got).toEqual([404, 404, 404, 429]);
  });

  const askAccess = (ip: string) => accessRoute.POST(post("/api/access/requests", { team: "Team", note: "A campaign." }, ip));
  it.each<[string, number, (i: number) => Promise<Response>]>([
    ["a re-review, from one wallet", 3, () => appealRoute.POST(post("/api/submissions/sub_none/appeal", {}), forId("sub_none"))],
    ["funder access, from one wallet", 5, (i) => askAccess(`192.0.2.${30 + i}`)],
    // A fresh wallet each time: only the count per address can stop it.
    ["funder access, from one address", 20, () => (world.jar.set("pw_session", encodeSession(Keypair.random().publicKey())), askAccess("192.0.2.60"))],
  ])("%s: the answer past an hourly limit says to wait an hour, and an hour is enough", async (_what, limit, send) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await statuses(limit, send)).not.toContain(429);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      const refused = await send(limit);
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({ message: "Too many tries. Wait an hour and try again." });
      vi.setSystemTime(Date.now() + 60 * 60_000 + 1);
      expect((await send(limit + 1)).status).not.toBe(429);
    } finally {
      vi.useRealTimers();
    }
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

describe("routes with an id in their path", () => {
  it("take only an id of the shape the app issues", async () => {
    for (const bad of ["a/b", "x".repeat(65), "sub 1", "sub_1;drop"]) {
      const res = await appealRoute.POST(post("/api/submissions/x/appeal", {}), forId(bad));
      expect([bad, res.status]).toEqual([bad, 400]);
      expect(await res.json()).toMatchObject({ error: "VALIDATION", details: { issues: [{ path: ["id"] }] } });
    }
  });
});

describe("sealed-review routes", () => {
  const prepare = () => post("/api/sealed-reviews", { action: "prepare", submissionId: "sub_1" });

  it("answer 404 when the flag is off, signed in or not", async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    stubEnv(false);
    try {
      const off = await import("@/app/api/sealed-reviews/route");
      expect((await off.POST(prepare())).status).toBe(404);
      world.jar.clear();
      expect((await off.POST(prepare())).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
      stubEnv(true);
      vi.resetModules();
    }
  });

  it("answer 401 signed out when the flag is on", async () => {
    world.jar.clear();
    expect((await sealedRoute.POST(prepare())).status).toBe(401);
  });

  it("serve no round over GET: whose post it is stays behind the pages of the two who judge it", () => {
    expect(sealedRoute).not.toHaveProperty("GET");
  });
});
