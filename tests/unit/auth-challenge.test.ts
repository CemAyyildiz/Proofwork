import { createHash, createHmac } from "node:crypto";
import { Account, FeeBumpTransaction, Keypair, Networks, Operation, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, authNonces } from "@/db/schema";
import { asOwner, makeTestDb } from "./db";

/**
 * Wallet login end to end: the nonce services on a real (in-process)
 * database, the challenge, verify and logout routes, and the session token.
 * Only the database and the cookie jar are swapped.
 */
const world = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  /** The options each cookie was last set with. */
  cookieOptions: new Map<string, unknown>(),
  conn: undefined as unknown,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
    set: (name: string, value: string, options?: unknown) => {
      // A browser drops a cookie set with no lifetime.
      if ((options as { maxAge?: number } | undefined)?.maxAge === 0) world.jar.delete(name);
      else world.jar.set(name, value);
      world.cookieOptions.set(name, options);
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

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test,https://other.proofwork.test");
});

const { challengeTransaction } = await import("@/domain/wallet-auth");
const { consumeChallenge, issueChallenge, recordSignIn } = await import("@/services/auth");
const { sessionRevoked } = await import("@/services/sessions");
const { decodeSession, encodeSession } = await import("@/lib/session");
const { limiters } = await import("@/lib/ratelimit");
const challengeRoute = await import("@/app/api/auth/challenge/route");
const verifyRoute = await import("@/app/api/auth/verify/route");
const logoutRoute = await import("@/app/api/auth/logout/route");
const appealRoute = await import("@/app/api/submissions/[id]/appeal/route");

const HOST = "proofwork.test";
const COOKIE = "pw_session";
/** What the wallet button shows when the proof does not hold, whatever is wrong with it. */
const UNPROVEN =
  "Proofwork could not verify this signature. Check that the account you picked is the one open in your wallet and try again, or connect another wallet.";

/** A wallet's SEP-53 signature over the exact text the server returned. */
function sign(kp: Keypair, message: string): string {
  return kp.sign(createHash("sha256").update("Stellar Signed Message:\n" + message, "utf8").digest()).toString("base64");
}

/** A same-site browser write: the Origin is the site the request goes to, unless one is given. */
function post(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, { method: "POST", headers: { "content-type": "application/json", origin: new URL(url).origin, ...headers }, body: JSON.stringify(body) });
}

let conn: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  world.cookieOptions = new Map();
});

afterEach(async () => {
  vi.useRealTimers();
  await close();
});

describe("login challenge", () => {
  it("binds the host, account, network and validity window, and is accepted once", async () => {
    const kp = Keypair.random();
    const { nonce, message } = await issueChallenge(kp.publicKey(), HOST, conn);
    expect(message).toContain(`${HOST} asks you to sign in to Proofwork`);
    expect(message).toContain(`account: ${kp.publicKey()}`);
    expect(message).toContain("network: Stellar testnet");
    expect(message).toContain(`nonce: ${nonce}`);
    expect(message).toMatch(/issued at: \S+Z\nexpires at: \S+Z$/);

    const input = { pubkey: kp.publicKey(), nonce, signature: sign(kp, message) };
    await expect(consumeChallenge(input, HOST, conn)).resolves.toEqual({ pubkey: kp.publicKey() });
    await expect(consumeChallenge(input, HOST, conn)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("one proof sent twice at the same moment signs in once", async () => {
    const kp = Keypair.random();
    const { nonce, message } = await issueChallenge(kp.publicKey(), HOST, conn);
    const input = { pubkey: kp.publicKey(), nonce, signature: sign(kp, message) };
    const both = await Promise.allSettled([consumeChallenge(input, HOST, conn), consumeChallenge(input, HOST, conn)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "UNAUTHENTICATED", message: expect.stringContaining("already used") } });
  });

  it("refuses a challenge past its expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const kp = Keypair.random();
    const { nonce, message } = await issueChallenge(kp.publicKey(), HOST, conn);
    vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1);
    await expect(consumeChallenge({ pubkey: kp.publicKey(), nonce, signature: sign(kp, message) }, HOST, conn)).rejects.toThrow("This sign-in request ran out: a wallet has 5 minutes to approve it. Press Connect wallet again.");
  });

  it("refuses another wallet's signature over the nonce", async () => {
    const [a, b] = [Keypair.random(), Keypair.random()];
    const { nonce, message } = await issueChallenge(a.publicKey(), HOST, conn);
    await expect(consumeChallenge({ pubkey: a.publicKey(), nonce, signature: sign(b, message) }, HOST, conn)).rejects.toThrow(UNPROVEN);
    // Nor can B claim A's nonce with its own key.
    await expect(consumeChallenge({ pubkey: b.publicKey(), nonce, signature: sign(b, message) }, HOST, conn)).rejects.toThrow("This sign-in request was already used. Press Connect wallet again.");
  });

  it("refuses a wallet that signs the bare text, without SEP-53's prefix, and says to use another one", async () => {
    const kp = Keypair.random();
    const { nonce, message } = await issueChallenge(kp.publicKey(), HOST, conn);
    const signature = kp.sign(createHash("sha256").update(message, "utf8").digest()).toString("base64");
    await expect(consumeChallenge({ pubkey: kp.publicKey(), nonce, signature }, HOST, conn)).rejects.toThrow(UNPROVEN);
  });

  it("refuses a signature collected for another site", async () => {
    const kp = Keypair.random();
    const { nonce, message } = await issueChallenge(kp.publicKey(), "other.proofwork.test", conn);
    await expect(consumeChallenge({ pubkey: kp.publicKey(), nonce, signature: sign(kp, message) }, HOST, conn)).rejects.toThrow(UNPROVEN);
  });

  it("takes the host from the request, through the real routes", async () => {
    const kp = Keypair.random();
    const res = await challengeRoute.POST(post(`https://${HOST}/api/auth/challenge`, { pubkey: kp.publicKey() }));
    expect(res.status).toBe(200);
    const { nonce, message } = (await res.json()) as { nonce: string; message: string };
    expect(message).toContain(`${HOST} asks you to sign in`);
    const body = { pubkey: kp.publicKey(), nonce, signature: sign(kp, message) };

    // Another of this deployment's hosts: the signed message names the first one.
    const elsewhere = await verifyRoute.POST(post("https://other.proofwork.test/api/auth/verify", body));
    expect(elsewhere.status).toBe(401);
    expect(world.jar.has(COOKIE)).toBe(false);
    // A host that is not this deployment's at all, from an allowed page: refused before the signature is read.
    const foreign = await verifyRoute.POST(post("https://other.example/api/auth/verify", body, { origin: `https://${HOST}` }));
    expect(foreign.status).toBe(400);
    expect(world.jar.has(COOKIE)).toBe(false);

    const ok = await verifyRoute.POST(post(`https://${HOST}/api/auth/verify`, body));
    expect(ok.status).toBe(200);
    expect(decodeSession(world.jar.get(COOKIE))?.pk).toBe(kp.publicKey());
    // A first sign-in: no profile row yet, so the client sends the wallet to the prompt.
    expect(await ok.json()).toEqual({ pubkey: kp.publicKey(), roles: [], needsProfile: true });
  });
});

describe("login by a challenge transaction, for wallets that sign no message", () => {
  const read = (xdr: string, passphrase: string = Networks.TESTNET) => new Transaction(xdr, passphrase);
  /** The envelope a wallet gives back: the transaction it was shown, with its signature. */
  const signed = (xdr: string, kp: Keypair, passphrase?: string) => {
    const tx = read(xdr, passphrase);
    tx.sign(kp);
    return tx.toXDR();
  };
  /** The same challenge with something changed, signed by the right key. */
  const forged = (xdr: string, kp: Keypair, change: { name?: string; value?: string; sequence?: string; passphrase?: string; minTime?: number }) => {
    const tx = read(xdr);
    const op = tx.operations[0] as Operation.ManageData;
    const t = new TransactionBuilder(new Account(kp.publicKey(), change.sequence ?? "-1"), {
      fee: tx.fee,
      networkPassphrase: change.passphrase ?? Networks.TESTNET,
      timebounds: { minTime: change.minTime ?? tx.timeBounds!.minTime, maxTime: tx.timeBounds!.maxTime },
    })
      .addOperation(Operation.manageData({ name: change.name ?? op.name, value: change.value ?? op.value! }))
      .build();
    t.sign(kp);
    return t.toXDR();
  };

  it("is a transaction the network can never take: sequence 0, one data entry that names the site and carries the nonce", async () => {
    const kp = Keypair.random();
    const { nonce, transaction } = await issueChallenge(kp.publicKey(), HOST, conn);
    const tx = read(transaction);
    expect(tx.source).toBe(kp.publicKey());
    // Every account's sequence number is far above zero, and a transaction must carry the next one.
    expect(tx.sequence).toBe("0");
    expect(tx.fee).toBe("100");
    expect(tx.signatures).toHaveLength(0);
    expect(tx.operations).toEqual([expect.objectContaining({ type: "manageData", name: `${HOST} auth`, value: Buffer.from(nonce) })]);
    const [row] = await conn.select().from(authNonces);
    const expires = Math.floor(row!.expiresAt.getTime() / 1000);
    expect(tx.timeBounds).toEqual({ minTime: String(expires - 300), maxTime: String(expires) });
  });

  it("names a host too long for a data entry by its hash, so a preview can still be signed in to", () => {
    const at = { pubkey: Keypair.random().publicKey(), network: "Stellar testnet", nonce: "n".repeat(32), issuedAt: new Date(0), expiresAt: new Date(300_000) };
    const nameOn = (host: string) => (challengeTransaction({ ...at, host }, Networks.TESTNET).operations[0] as Operation.ManageData).name;
    const long = `${"a".repeat(60)}.vercel.app`;
    expect(nameOn("a".repeat(59))).toBe(`${"a".repeat(59)} auth`);
    expect(nameOn(long)).toMatch(/^[0-9a-f]{64}$/);
    expect(nameOn(long)).not.toBe(nameOn(`b${long.slice(1)}`));
  });

  it("signs the right key in, once", async () => {
    const kp = Keypair.random();
    const { nonce, transaction } = await issueChallenge(kp.publicKey(), HOST, conn);
    const input = { pubkey: kp.publicKey(), nonce, transaction: signed(transaction, kp) };
    await expect(consumeChallenge(input, HOST, conn)).resolves.toEqual({ pubkey: kp.publicKey() });
    await expect(consumeChallenge(input, HOST, conn)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("finds the wallet's signature beside another signer's", async () => {
    const kp = Keypair.random();
    const { nonce, transaction } = await issueChallenge(kp.publicKey(), HOST, conn);
    const both = signed(signed(transaction, Keypair.random()), kp);
    await expect(consumeChallenge({ pubkey: kp.publicKey(), nonce, transaction: both }, HOST, conn)).resolves.toEqual({ pubkey: kp.publicKey() });
  });

  it("is refused once expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const kp = Keypair.random();
    const { nonce, transaction } = await issueChallenge(kp.publicKey(), HOST, conn);
    vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1);
    await expect(consumeChallenge({ pubkey: kp.publicKey(), nonce, transaction: signed(transaction, kp) }, HOST, conn)).rejects.toThrow("This sign-in request ran out: a wallet has 5 minutes to approve it. Press Connect wallet again.");
  });

  it("refuses everything but this key's signature over this very transaction, with one answer", async () => {
    const kp = Keypair.random();
    const { nonce, transaction } = await issueChallenge(kp.publicKey(), HOST, conn);
    const elsewhere = await issueChallenge(kp.publicKey(), "other.proofwork.test", conn);
    const bump = TransactionBuilder.buildFeeBumpTransaction(kp, "200", read(signed(transaction, kp)), Networks.TESTNET);
    bump.sign(kp);
    expect(bump).toBeInstanceOf(FeeBumpTransaction);
    const attempts: Record<string, string> = {
      "another key": signed(transaction, Keypair.random()),
      "no signature": transaction,
      "another network": signed(transaction, kp, Networks.PUBLIC),
      "another host": forged(transaction, kp, { name: "evil.example auth" }),
      "another challenge": signed(elsewhere.transaction, kp),
      "another nonce": forged(transaction, kp, { value: "x".repeat(32) }),
      "a live sequence number": forged(transaction, kp, { sequence: "41" }),
      "another window": forged(transaction, kp, { minTime: 0 }),
      "a fee bump": bump.toXDR(),
      "garbage": "AAAA",
      "not base64": "%%%%",
      "empty": "",
    };
    for (const [what, xdr] of Object.entries(attempts)) {
      const refusal = await consumeChallenge({ pubkey: kp.publicKey(), nonce, transaction: xdr }, HOST, conn).catch((e: unknown) => e);
      expect(refusal, what).toMatchObject({ code: "UNAUTHENTICATED", message: UNPROVEN });
    }
    // None of them used the challenge up.
    await expect(consumeChallenge({ pubkey: kp.publicKey(), nonce, transaction: signed(transaction, kp) }, HOST, conn)).resolves.toEqual({ pubkey: kp.publicKey() });
  });

  it("refuses the challenge of one host on another", async () => {
    const kp = Keypair.random();
    const { nonce, transaction } = await issueChallenge(kp.publicKey(), "other.proofwork.test", conn);
    await expect(consumeChallenge({ pubkey: kp.publicKey(), nonce, transaction: signed(transaction, kp) }, HOST, conn)).rejects.toThrow(UNPROVEN);
  });

  it("goes through the real routes, which take one proof and no more than a challenge's size", async () => {
    const kp = Keypair.random();
    const res = await challengeRoute.POST(post(`https://${HOST}/api/auth/challenge`, { pubkey: kp.publicKey() }));
    const { nonce, message, transaction } = (await res.json()) as { nonce: string; message: string; transaction: string };
    const verify = (proof: object) => verifyRoute.POST(post(`https://${HOST}/api/auth/verify`, { pubkey: kp.publicKey(), nonce, ...proof }));
    const xdr = signed(transaction, kp);

    for (const refused of [{}, { signature: sign(kp, message), transaction: xdr }, { transaction: "A".repeat(4_000) }, { transaction: "" }]) {
      expect((await verify(refused)).status).toBe(400);
    }
    expect((await verify({ transaction: signed(transaction, Keypair.random()) })).status).toBe(401);
    expect(world.jar.has(COOKIE)).toBe(false);

    expect((await verify({ transaction: xdr })).status).toBe(200);
    expect(decodeSession(world.jar.get(COOKIE))?.pk).toBe(kp.publicKey());
    expect((await verify({ transaction: xdr })).status).toBe(401);
  });

  it("leaves room for an envelope with every signature a transaction can hold", async () => {
    const kp = Keypair.random();
    const { nonce, transaction } = await issueChallenge(kp.publicKey(), HOST, conn);
    const tx = read(transaction);
    for (let i = 0; i < 19; i++) tx.sign(Keypair.random());
    tx.sign(kp);
    const res = await verifyRoute.POST(post(`https://${HOST}/api/auth/verify`, { pubkey: kp.publicKey(), nonce, transaction: tx.toXDR() }));
    expect(res.status).toBe(200);
  });
});

describe("account registration", () => {
  /** Challenge and verify through the real routes; returns the verify response. */
  async function signInVia(kp: Keypair): Promise<Response> {
    const res = await challengeRoute.POST(post(`https://${HOST}/api/auth/challenge`, { pubkey: kp.publicKey() }));
    const { nonce, message } = (await res.json()) as { nonce: string; message: string };
    return verifyRoute.POST(post(`https://${HOST}/api/auth/verify`, { pubkey: kp.publicKey(), nonce, signature: sign(kp, message) }));
  }

  it("registers a wallet at its first sign-in and only moves last-seen on the next", async () => {
    const kp = Keypair.random();
    // A challenge that is never signed registers nothing.
    await challengeRoute.POST(post(`https://${HOST}/api/auth/challenge`, { pubkey: Keypair.random().publicKey() }));
    expect(await conn.select().from(accounts)).toEqual([]);

    expect((await signInVia(kp)).status).toBe(200);
    const [first] = await conn.select().from(accounts);
    expect(first?.pubkey).toBe(kp.publicKey());
    expect(first?.firstSeenAt?.getTime()).toBe(first?.lastSeenAt?.getTime());

    await new Promise((r) => setTimeout(r, 5));
    expect((await signInVia(kp)).status).toBe(200);
    const rows = await conn.select().from(accounts);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.firstSeenAt).toEqual(first?.firstSeenAt);
    expect(rows[0]?.lastSeenAt?.getTime()).toBeGreaterThan(first?.lastSeenAt?.getTime() ?? Infinity);
  });

  it("sets first = last on insert and moves only last afterwards", async () => {
    const pk = Keypair.random().publicKey();
    const t1 = new Date("2026-12-01T10:00:00Z");
    const t2 = new Date("2026-12-09T10:00:00Z");
    await recordSignIn(pk, conn, t1);
    await recordSignIn(pk, conn, t2);
    expect(await conn.select().from(accounts)).toEqual([{ pubkey: pk, firstSeenAt: t1, lastSeenAt: t2, blockedAt: null, blockedReason: null, blockedBy: null }]);
    await expect(recordSignIn("not-a-key", conn, t2)).rejects.toThrow();
  });

  it("fails the sign-in without a session cookie when the account cannot be written", async () => {
    await asOwner(conn, async () => void (await conn.execute(sql`drop table "account"`)));
    const res = await signInVia(Keypair.random());
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(world.jar.has(COOKIE)).toBe(false);
  });
});

describe("session token", () => {
  const pk = Keypair.random().publicKey();

  it("is refused once expired", () => {
    const issued = Date.now() - 25 * 60 * 60 * 1000;
    const token = encodeSession(pk, issued);
    expect(decodeSession(token, issued + 1000)?.pk).toBe(pk);
    expect(decodeSession(token)).toBeNull();
  });

  it("is refused when only the wallet in it was changed, under its old signature or one of no key", () => {
    const [body, sig] = encodeSession(pk).split(".") as [string, string];
    // Everything else stays as this server wrote it, so nothing but the signature can refuse it.
    const real = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as object;
    const other = Buffer.from(JSON.stringify({ ...real, pk: Keypair.random().publicKey() })).toString("base64url");
    expect(decodeSession(`${body}.${sig}`)?.pk).toBe(pk);
    expect(decodeSession(`${other}.${sig}`)).toBeNull();
    expect(decodeSession(`${other}.${"A".repeat(sig.length)}`)).toBeNull();
    expect(decodeSession(`${other}.`)).toBeNull();
    expect(decodeSession(other)).toBeNull();
  });

  it("no longer opens a protected route after logout", async () => {
    const kp = Keypair.random();
    // Issued a second ago: logout revokes tokens issued before it.
    const token = encodeSession(kp.publicKey(), Date.now() - 1000);
    world.jar.set(COOKIE, token);
    const appeal = () => appealRoute.POST(post(`https://${HOST}/api/submissions/sub_none/appeal`, {}), { params: Promise.resolve({ id: "sub_none" }) });

    // Signed in: past authentication, to a submission that does not exist.
    expect((await appeal()).status).toBe(404);

    const out = await logoutRoute.POST(post(`https://${HOST}/api/auth/logout`, {}));
    expect(out.status).toBe(200);
    expect(world.jar.has(COOKIE)).toBe(false);

    // The old token, replayed.
    world.jar.set(COOKIE, token);
    expect((await appeal()).status).toBe(401);
  });
});

describe("login hosts", () => {
  it("gives no challenge and accepts no signature for a host outside the deployment's", async () => {
    const kp = Keypair.random();
    await expect(issueChallenge(kp.publicKey(), "evil.example", conn)).rejects.toMatchObject({ code: "VALIDATION" });
    const { nonce, message } = await issueChallenge(kp.publicKey(), HOST, conn);
    await expect(consumeChallenge({ pubkey: kp.publicKey(), nonce, signature: sign(kp, message) }, "evil.example", conn)).rejects.toMatchObject({ code: "VALIDATION" });
    // The nonce was not spent by the refused attempt.
    await expect(consumeChallenge({ pubkey: kp.publicKey(), nonce, signature: sign(kp, message) }, HOST, conn)).resolves.toEqual({ pubkey: kp.publicKey() });
  });

  it("answers 400 to a challenge asked for under another Host, and stores no nonce", async () => {
    const res = await challengeRoute.POST(post("https://evil.example/api/auth/challenge", { pubkey: Keypair.random().publicKey() }, { origin: `https://${HOST}` }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "VALIDATION" });
    expect(await conn.select().from(authNonces)).toEqual([]);
  });

  it("accepts http://localhost on any port outside production", async () => {
    const kp = Keypair.random();
    const res = await challengeRoute.POST(post("http://localhost:4123/api/auth/challenge", { pubkey: kp.publicKey() }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { message: string }).message).toContain("localhost:4123 asks you to sign in");
  });

  it("refuses a cross-site login: another site's Origin, no Origin, or a form content type", async () => {
    const pubkey = Keypair.random().publicKey();
    const url = `https://${HOST}/api/auth/challenge`;
    const refused = [
      await challengeRoute.POST(post(url, { pubkey }, { origin: "https://evil.example" })),
      await challengeRoute.POST(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pubkey }) })),
      await challengeRoute.POST(post(url, { pubkey }, { "content-type": "text/plain" })),
    ];
    for (const res of refused) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "FORBIDDEN", message: "cross-site request refused" });
    }
    expect(await conn.select().from(authNonces)).toEqual([]);
  });
});

/** Challenge and verify through the real routes from one client address. */
async function signIn(kp: Keypair, ip = "203.0.113.1"): Promise<Response> {
  const res = await challengeRoute.POST(post(`https://${HOST}/api/auth/challenge`, { pubkey: kp.publicKey() }, { "x-forwarded-for": ip }));
  const { nonce, message } = (await res.json()) as { nonce: string; message: string };
  return verifyRoute.POST(post(`https://${HOST}/api/auth/verify`, { pubkey: kp.publicKey(), nonce, signature: sign(kp, message) }, { "x-forwarded-for": ip }));
}

describe("session cookie", () => {
  it("is httpOnly, SameSite=Lax, for the whole site, and not Secure outside production", async () => {
    expect((await signIn(Keypair.random(), "203.0.113.10")).status).toBe(200);
    expect(world.cookieOptions.get(COOKIE)).toEqual({ httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: 86_400 });
  });

  it("is Secure in production", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    // Production needs Upstash for rate limits (tested in ratelimit.test.ts); this test is about the cookie.
    vi.doMock("@/lib/ratelimit", () => ({ enforce: async () => undefined, limiters: {} }));
    try {
      const challenge = await import("@/app/api/auth/challenge/route");
      const verify = await import("@/app/api/auth/verify/route");
      const kp = Keypair.random();
      const res = await challenge.POST(post(`https://${HOST}/api/auth/challenge`, { pubkey: kp.publicKey() }));
      const { nonce, message } = (await res.json()) as { nonce: string; message: string };
      const ok = await verify.POST(post(`https://${HOST}/api/auth/verify`, { pubkey: kp.publicKey(), nonce, signature: sign(kp, message) }));
      expect(ok.status).toBe(200);
      // In production the name carries __Host-, which a browser honours only with Secure, Path=/ and no Domain.
      expect(world.cookieOptions.get("__Host-pw_session")).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 86_400 });
    } finally {
      vi.doUnmock("@/lib/ratelimit");
      vi.stubEnv("NODE_ENV", "test");
      vi.resetModules();
    }
  });
});

describe("a verify request that is not a real challenge answer", () => {
  it("is a 400 when the nonce holds a NUL byte, which Postgres cannot store", async () => {
    const body = { pubkey: Keypair.random().publicKey(), nonce: `${"a".repeat(20)}\u0000`, signature: "A".repeat(88) };
    const res = await verifyRoute.POST(post(`https://${HOST}/api/auth/verify`, body, { "x-forwarded-for": "203.0.113.30" }));
    expect(res.status).toBe(400);
  });
});

describe("signing out", () => {
  const logout = (route: { POST: typeof logoutRoute.POST }, ip: string) => route.POST(post(`https://${HOST}/api/auth/logout`, {}, { "x-forwarded-for": ip }));

  it("clears the cookie with the attributes it was set with", async () => {
    world.jar.set(COOKIE, encodeSession(Keypair.random().publicKey()));
    expect((await logout(logoutRoute, "203.0.113.31")).status).toBe(200);
    expect(world.cookieOptions.get(COOKIE)).toEqual({ httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: 0 });
    expect(world.jar.has(COOKIE)).toBe(false);
  });

  it("in production clears it with Secure, without which a browser keeps a __Host- cookie", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    vi.doMock("@/lib/ratelimit", () => ({ enforce: async () => undefined, limiters: {} }));
    try {
      expect((await logout(await import("@/app/api/auth/logout/route"), "203.0.113.35")).status).toBe(200);
      expect(world.cookieOptions.get("__Host-pw_session")).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
    } finally {
      vi.doUnmock("@/lib/ratelimit");
      vi.stubEnv("NODE_ENV", "test");
      vi.resetModules();
    }
  });

  it("with an already signed-out token does not end the sessions opened since", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const kp = Keypair.random();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    const old = encodeSession(kp.publicKey());
    world.jar.set(COOKIE, old);
    vi.setSystemTime(new Date("2026-12-10T12:00:01.000Z"));
    expect((await logout(logoutRoute, "203.0.113.32")).status).toBe(200);
    vi.setSystemTime(new Date("2026-12-10T12:00:02.000Z"));
    const fresh = encodeSession(kp.publicKey());
    vi.setSystemTime(new Date("2026-12-10T12:00:03.000Z"));
    world.jar.set(COOKIE, old);
    expect((await logout(logoutRoute, "203.0.113.32")).status).toBe(200);
    expect(world.jar.has(COOKIE)).toBe(false);
    const s = decodeSession(fresh);
    expect(s).not.toBeNull();
    expect(await sessionRevoked(kp.publicKey(), new Date(s!.iatMs!), conn)).toBe(false);
  });

  it.each([
    ["UNAVAILABLE", 200, true],
    ["RATE_LIMITED", 429, false],
  ] as const)("when the limiter answers %s: status %i, cookie cleared", async (code, status, revoked) => {
    vi.resetModules();
    vi.doMock("@/lib/ratelimit", async () => {
      const { AppError } = await import("@/lib/errors");
      return { limiters: {}, enforce: async () => { throw new AppError(code, "no"); } };
    });
    try {
      const kp = Keypair.random();
      const issued = Date.now() - 1000;
      world.jar.set(COOKIE, encodeSession(kp.publicKey(), issued));
      expect((await logout(await import("@/app/api/auth/logout/route"), "203.0.113.33")).status).toBe(status);
      expect(world.jar.has(COOKIE)).toBe(false);
      expect(await sessionRevoked(kp.publicKey(), new Date(issued), conn)).toBe(revoked);
    } finally {
      vi.doUnmock("@/lib/ratelimit");
      vi.resetModules();
    }
  });
});

describe("signing out while the database is down", () => {
  it("answers an error, but this browser is signed out", async () => {
    const kp = Keypair.random();
    world.jar.set(COOKIE, encodeSession(kp.publicKey(), Date.now() - 1000));
    world.conn = new Proxy({}, { get: () => () => { throw new Error("connection refused"); } });
    const res = await logoutRoute.POST(post(`https://${HOST}/api/auth/logout`, {}, { "x-forwarded-for": "203.0.113.34" }));
    expect(res.status).toBe(503);
    expect(world.jar.has(COOKIE)).toBe(false);
  });
});

describe("logout and the next sign-in", () => {
  const appeal = () => appealRoute.POST(post(`https://${HOST}/api/submissions/sub_none/appeal`, {}), { params: Promise.resolve({ id: "sub_none" }) });

  /** A token in the form written before issue times were kept in milliseconds: `iat` in whole seconds. */
  function legacyToken(pk: string, issuedMs: number): string {
    const body = Buffer.from(JSON.stringify({ pk, iat: Math.floor(issuedMs / 1000), exp: Math.floor(issuedMs / 1000) + 86_400, net: "testnet" })).toString("base64url");
    return `${body}.${createHmac("sha256", "s".repeat(43)).update(body).digest("base64url")}`;
  }

  it("keeps a sign-in made in the same second as a logout", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const kp = Keypair.random();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.100Z"));
    expect((await signIn(kp, "203.0.113.20")).status).toBe(200);
    vi.setSystemTime(new Date("2026-12-10T12:00:00.400Z"));
    expect((await logoutRoute.POST(post(`https://${HOST}/api/auth/logout`, {}))).status).toBe(200);
    vi.setSystemTime(new Date("2026-12-10T12:00:00.700Z"));
    expect((await signIn(kp, "203.0.113.20")).status).toBe(200);
    // Past authentication, to a submission that does not exist.
    expect((await appeal()).status).toBe(404);
  });

  it("still refuses a token issued earlier in the same second as the logout", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const kp = Keypair.random();
    vi.setSystemTime(new Date("2026-12-10T12:00:01.100Z"));
    const token = encodeSession(kp.publicKey());
    world.jar.set(COOKIE, token);
    vi.setSystemTime(new Date("2026-12-10T12:00:01.400Z"));
    expect((await logoutRoute.POST(post(`https://${HOST}/api/auth/logout`, {}))).status).toBe(200);
    world.jar.set(COOKIE, token);
    expect((await appeal()).status).toBe(401);
  });

  it("reads a token without iatMs as before: valid until a logout, revoked by one in its own second too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const kp = Keypair.random();
    vi.setSystemTime(new Date("2026-12-10T12:00:05.200Z"));
    const legacy = legacyToken(kp.publicKey(), Date.now());
    expect(decodeSession(legacy)?.pk).toBe(kp.publicKey());
    world.jar.set(COOKIE, legacy);
    expect((await appeal()).status).toBe(404);

    // A logout later in the same second: the strict compare of tokens issued before iatMs existed.
    vi.setSystemTime(new Date("2026-12-10T12:00:05.900Z"));
    expect((await logoutRoute.POST(post(`https://${HOST}/api/auth/logout`, {}))).status).toBe(200);
    world.jar.set(COOKIE, legacy);
    expect((await appeal()).status).toBe(401);
  });

  it("keeps iat and exp in seconds, so a build from before iatMs reads new tokens right", () => {
    const now = Date.parse("2026-12-10T12:00:05.678Z");
    const [body] = encodeSession(Keypair.random().publicKey(), now).split(".");
    const payload = JSON.parse(Buffer.from(body ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    expect(payload).toMatchObject({ iat: 1_796_904_005, iatMs: now, exp: 1_796_904_005 + 86_400 });
  });
});

describe("login rate limits", () => {
  const challengeFrom = (ip: string, pubkey: string) => challengeRoute.POST(post(`https://${HOST}/api/auth/challenge`, { pubkey }, { "x-forwarded-for": ip }));

  it("challenge: the 11th for one address and wallet in ten minutes answers 429", async () => {
    const pubkey = Keypair.random().publicKey();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await challengeFrom("198.51.100.1", pubkey)).status);
    expect(statuses).toEqual([...Array<number>(10).fill(200), 429]);
    // Another address asking for the same wallet has its own count.
    expect((await challengeFrom("198.51.100.2", pubkey)).status).toBe(200);
  });

  it("a room behind one address can sign in: 100 wallets, three tries each; the 301st challenge answers 429", async () => {
    const wallets = Array.from({ length: 100 }, () => Keypair.random().publicKey());
    const statuses: number[] = [];
    for (let i = 0; i < 300; i++) statuses.push((await challengeFrom("198.51.100.3", wallets[i % 100] as string)).status);
    expect(statuses.filter((s) => s !== 200)).toEqual([]);
    expect((await challengeFrom("198.51.100.3", Keypair.random().publicKey())).status).toBe(429);
  });

  it.each(["challenge", "verify"] as const)("%s: past the address's limit the per-wallet counter is not asked, so a flood of fresh keys costs the limiter's store nothing", async (step) => {
    const asked: string[] = [];
    const wallet = vi.spyOn(limiters.auth, "limit").mockImplementation(async (key) => (asked.push(key), { success: true }));
    const address = vi.spyOn(limiters.loginIp, "limit").mockImplementation(async () => ({ success: false }));
    try {
      const pubkey = Keypair.random().publicKey();
      const res =
        step === "challenge"
          ? await challengeFrom("198.51.100.6", pubkey)
          : await verifyRoute.POST(post(`https://${HOST}/api/auth/verify`, { pubkey, nonce: "n".repeat(32), signature: "s".repeat(88) }, { "x-forwarded-for": "198.51.100.6" }));
      expect(res.status).toBe(429);
      expect(asked).toEqual([]);
    } finally {
      wallet.mockRestore();
      address.mockRestore();
    }
  });

  it("verify: the 11th attempt for one address and wallet answers 429 and reads no challenge", async () => {
    const pubkey = Keypair.random().publicKey();
    const attempt = () =>
      verifyRoute.POST(post(`https://${HOST}/api/auth/verify`, { pubkey, nonce: "n".repeat(32), signature: "s".repeat(88) }, { "x-forwarded-for": "198.51.100.4" }));
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await attempt()).status);
    expect(statuses).toEqual([...Array<number>(10).fill(401), 429]);
    expect(world.jar.has(COOKIE)).toBe(false);
  });

  it("logout: the 61st from one address answers 429", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await logoutRoute.POST(post(`https://${HOST}/api/auth/logout`, {}, { "x-forwarded-for": "198.51.100.5" }))).status);
    expect(statuses.slice(0, 60)).toEqual(Array<number>(60).fill(200));
    expect(statuses[60]).toBe(429);
  });
});
