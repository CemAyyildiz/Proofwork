import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRIENDBOT_ACCOUNT, withKvAliases } from "@/config/env";

describe("withKvAliases", () => {
  it("uses the Vercel KV REST pair when the Upstash pair is unset", () => {
    const out = withKvAliases({ KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "t" });
    expect(out.UPSTASH_REDIS_REST_URL).toBe("https://kv.example");
    expect(out.UPSTASH_REDIS_REST_TOKEN).toBe("t");
  });

  it("treats empty Upstash values as unset", () => {
    const out = withKvAliases({ UPSTASH_REDIS_REST_URL: " ", UPSTASH_REDIS_REST_TOKEN: "", KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "t" });
    expect(out.UPSTASH_REDIS_REST_URL).toBe("https://kv.example");
  });

  it("never mixes the two pairs once either Upstash value is set", () => {
    const src = { UPSTASH_REDIS_REST_URL: "https://up.example", KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "t" };
    expect(withKvAliases(src)).toBe(src);
  });
});

describe("publicFundingSources", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** The environment is parsed once per module instance, so each case loads its own. */
  async function withEnv(value: string | undefined): Promise<ReadonlySet<string>> {
    vi.resetModules();
    vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    vi.stubEnv("TW_API_KEY", "k".repeat(16));
    // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
    vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
    vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
    vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
    vi.stubEnv("SESSION_SECRET", "s".repeat(43));
    if (value !== undefined) vi.stubEnv("PUBLIC_FUNDING_SOURCES", value);
    return (await import("@/config/env")).publicFundingSources();
  }

  it("is Friendbot's testnet account alone when nothing is configured", async () => {
    expect([...(await withEnv(undefined))]).toEqual([FRIENDBOT_ACCOUNT]);
    expect([...(await withEnv("  "))]).toEqual([FRIENDBOT_ACCOUNT]);
  });

  it("adds the configured faucets to Friendbot, tolerating spaces and a trailing comma", async () => {
    const [a, b] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
    expect([...(await withEnv(` ${a}, ${b},`))]).toEqual([FRIENDBOT_ACCOUNT, a, b]);
  });

  it("refuses an entry that is not a Stellar public key instead of dropping it", async () => {
    const good = Keypair.random().publicKey();
    await expect(withEnv(`${good},not-a-key`)).rejects.toThrow(/PUBLIC_FUNDING_SOURCES.*must be a Stellar public key/s);
    // Right shape, wrong checksum.
    await expect(withEnv(`${good.slice(0, -1)}${good.endsWith("A") ? "B" : "A"}`)).rejects.toThrow(/PUBLIC_FUNDING_SOURCES/);
  });
});

describe("funderLimits", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** The environment is parsed once per module instance, so each case loads its own. */
  async function withLimits(values: { campaigns?: string; budget?: string }) {
    vi.resetModules();
    // A value stubbed by an earlier call in the same test must not carry over.
    vi.unstubAllEnvs();
    vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    vi.stubEnv("TW_API_KEY", "k".repeat(16));
    // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
    vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
    vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
    vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
    vi.stubEnv("SESSION_SECRET", "s".repeat(43));
    if (values.campaigns !== undefined) vi.stubEnv("FUNDER_MAX_OPEN_CAMPAIGNS", values.campaigns);
    if (values.budget !== undefined) vi.stubEnv("FUNDER_MAX_OPEN_BUDGET", values.budget);
    return (await import("@/config/env")).funderLimits();
  }

  it("defaults to 2 open campaigns and 100 USDC when unset, or left empty as in .env.example", async () => {
    expect(await withLimits({})).toEqual({ maxOpenCampaigns: 2, maxOpenBudget: "100" });
    expect(await withLimits({ campaigns: "", budget: " " })).toEqual({ maxOpenCampaigns: 2, maxOpenBudget: "100" });
  });

  it("takes both values from the environment", async () => {
    expect(await withLimits({ campaigns: "5", budget: "2500" })).toEqual({ maxOpenCampaigns: 5, maxOpenBudget: "2500" });
    expect(await withLimits({ campaigns: " 1 ", budget: " 0.5 " })).toEqual({ maxOpenCampaigns: 1, maxOpenBudget: "0.5" });
    expect(await withLimits({ budget: "75" })).toEqual({ maxOpenCampaigns: 2, maxOpenBudget: "75" });
  });

  it("keeps the budget as a decimal string, without trailing zeros", async () => {
    expect((await withLimits({ budget: "100.5000000" })).maxOpenBudget).toBe("100.5");
    expect((await withLimits({ budget: "0.0000001" })).maxOpenBudget).toBe("0.0000001");
    expect((await withLimits({ budget: "9007199254740993.0000001" })).maxOpenBudget).toBe("9007199254740993.0000001");
  });

  it.each(["0", "-1", "1.5", "2e1", "two", "+2", "10000", "0x2"])("refuses %s as the number of open campaigns", async (campaigns) => {
    await expect(withLimits({ campaigns })).rejects.toThrow(/FUNDER_MAX_OPEN_CAMPAIGNS: must be a whole number from 1 to 9999/);
  });

  it.each(["0", "0.0", "-5", "1e2", "100 USDC", "1,5", ".5", "0.00000001"])("refuses %s as the open budget", async (budget) => {
    await expect(withLimits({ budget })).rejects.toThrow(/FUNDER_MAX_OPEN_BUDGET: must be a positive USDC amount with at most 7 decimals/);
  });
});

describe("xConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const CALLBACK = "https://proofwork.test/api/x/callback";

  const APP_TOKEN = "app.bearer.1%3D";

  type XValues = { id?: string; pass?: string; redirect?: string; bearer?: string };

  /** The environment is parsed once per module instance, so each case loads its own. */
  function stubX(values: XValues): void {
    vi.resetModules();
    vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    vi.stubEnv("TW_API_KEY", "k".repeat(16));
    // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
    vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
    vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
    vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
    vi.stubEnv("SESSION_SECRET", "s".repeat(43));
    if (values.id !== undefined) vi.stubEnv("X_CLIENT_ID", values.id);
    if (values.pass !== undefined) vi.stubEnv("X_CLIENT_SECRET", values.pass);
    if (values.redirect !== undefined) vi.stubEnv("X_REDIRECT_URI", values.redirect);
    if (values.bearer !== undefined) vi.stubEnv("X_BEARER_TOKEN", values.bearer);
  }

  async function withX(values: XValues) {
    stubX(values);
    return (await import("@/config/env")).xConfig();
  }

  /** The composition root, as the routes get it. */
  async function getXWith(values: XValues) {
    stubX(values);
    return (await import("@/x")).getX();
  }

  it("is null when no X value is set, or all are left empty as in .env.example", async () => {
    expect(await withX({})).toBeNull();
    expect(await withX({ id: "", pass: " ", redirect: "", bearer: "" })).toBeNull();
  });

  it("returns the four values when all are set", async () => {
    expect(await withX({ id: "client-1", pass: "pass-1", redirect: CALLBACK, bearer: APP_TOKEN })).toEqual({
      clientId: "client-1",
      clientSecret: "pass-1",
      redirectUri: CALLBACK,
      bearerToken: APP_TOKEN,
    });
  });

  it.each([
    ["only the client ID", { id: "client-1" }],
    ["only the bearer token", { bearer: APP_TOKEN }],
    ["no client secret", { id: "client-1", redirect: CALLBACK, bearer: APP_TOKEN }],
    ["no redirect URI", { id: "client-1", pass: "pass-1", bearer: APP_TOKEN }],
    ["no client ID", { pass: "pass-1", redirect: CALLBACK, bearer: APP_TOKEN }],
    // Sign in with X alone would connect accounts no submission could be checked against.
    ["no bearer token", { id: "client-1", pass: "pass-1", redirect: CALLBACK }],
  ])("refuses a partial set: %s", async (_label, values) => {
    await expect(withX(values)).rejects.toThrow(/X_CLIENT_ID, X_CLIENT_SECRET, X_REDIRECT_URI and X_BEARER_TOKEN together/);
  });

  it.each([
    ["a space", "Bearer app.bearer.1"],
    ["a line break", "app.bearer.1\n"],
    ["a character outside ASCII", "app.bearer.\u00e9"],
  ])("refuses a bearer token with %s", async (_label, bearer) => {
    await expect(withX({ id: "client-1", pass: "pass-1", redirect: CALLBACK, bearer })).rejects.toThrow(/X_BEARER_TOKEN/);
  });

  it.each([
    ["not a URL", "not a url"],
    ["another path", "https://proofwork.test/callback"],
    ["a trailing slash", `${CALLBACK}/`],
    ["plain http on a public host", "http://proofwork.test/api/x/callback"],
    ["http on a host that only starts with localhost", "http://localhost.evil.test/api/x/callback"],
    ["another scheme", "ftp://proofwork.test/api/x/callback"],
    ["a query", `${CALLBACK}?next=1`],
    ["an empty query", `${CALLBACK}?`],
    ["a fragment", `${CALLBACK}#frag`],
    ["an empty fragment", `${CALLBACK}#`],
    ["a user name", "https://user@proofwork.test/api/x/callback"],
    ["a user name and password", "https://user:pass@proofwork.test/api/x/callback"],
  ])("refuses a redirect URI with %s", async (_label, redirect) => {
    await expect(withX({ id: "client-1", pass: "pass-1", redirect, bearer: APP_TOKEN })).rejects.toThrow(/X_REDIRECT_URI/);
  });

  it.each(["http://localhost:3000/api/x/callback", "http://127.0.0.1:3000/api/x/callback", "https://proofwork.test:8443/api/x/callback"])(
    "accepts %s",
    async (redirect) => {
      expect((await withX({ id: "client-1", pass: "pass-1", redirect, bearer: APP_TOKEN }))?.redirectUri).toBe(redirect);
    },
  );

  it("wires no adapter when no X value is set", async () => {
    expect(await getXWith({})).toBeNull();
  });

  it("wires an adapter that sends the browser to X with the configured client and callback", async () => {
    const x = await getXWith({ id: "client-1", pass: "pass-1", redirect: CALLBACK, bearer: APP_TOKEN });
    const url = new URL(x?.authorizeUrl({ state: "state-1", codeChallenge: "challenge-1" }) ?? "");
    expect(url.origin).toBe("https://x.com");
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(url.toString()).not.toContain("pass-1");
    expect(url.toString()).not.toContain(APP_TOKEN);
  });
});

describe("server key guards", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Loads a fresh env module on testnet with the given seeds and extra values, and reads one value to trigger the parse. */
  async function load(seeds: { admin: string; ops: string; ledger: string }, extra: Record<string, string> = {}): Promise<string> {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    vi.stubEnv("TW_API_KEY", "k".repeat(16));
    vi.stubEnv("PLATFORM_ADMIN_SECRET", seeds.admin);
    vi.stubEnv("PLATFORM_OPS_SECRET", seeds.ops);
    vi.stubEnv("DECISION_LEDGER_SECRET", seeds.ledger);
    vi.stubEnv("SESSION_SECRET", "s".repeat(43));
    for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
    return (await import("@/config/env")).env.STELLAR_NETWORK;
  }

  const fresh = () => ({ admin: Keypair.random().secret(), ops: Keypair.random().secret(), ledger: Keypair.random().secret() });

  it("loads with three distinct seeds", async () => {
    expect(await load(fresh())).toBe("testnet");
  });

  it("refuses the same seed for two server keys", async () => {
    const seeds = fresh();
    await expect(load({ ...seeds, ledger: seeds.admin })).rejects.toThrow("server signing keys must be distinct");
  });

  it("refuses sealed dual review enabled without its admin wallet", async () => {
    await expect(load(fresh(), { SEALED_DUAL_REVIEW_ENABLED: "true" })).rejects.toThrow("SEALED_REVIEW_ADMIN_PUBKEY is required");
  });

  it("refuses a sealed-review admin that is one of the server keys", async () => {
    const seeds = fresh();
    const ops = Keypair.fromSecret(seeds.ops).publicKey();
    await expect(load(seeds, { SEALED_DUAL_REVIEW_ENABLED: "true", SEALED_REVIEW_ADMIN_PUBKEY: ops })).rejects.toThrow("must be an external wallet");
  });
});

describe("allowed origins", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** The environment is parsed once per module instance, so each case loads its own. */
  async function load(over: Record<string, string>) {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "testnet");
    vi.stubEnv("TW_API_KEY", "k".repeat(16));
    vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
    vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
    vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
    vi.stubEnv("SESSION_SECRET", "s".repeat(43));
    for (const [k, v] of Object.entries(over)) vi.stubEnv(k, v);
    const mod = await import("@/config/env");
    return { origins: mod.allowedOrigins(), isAllowedOrigin: mod.isAllowedOrigin, isAllowedHost: mod.isAllowedHost };
  }

  it("is the network's own site, plus APP_HOSTS", async () => {
    expect((await load({})).origins).toEqual(["https://testnet.proofwork.online"]);
    const extra = await load({ APP_HOSTS: " https://preview.example.com, http://localhost:3000," });
    expect(extra.origins).toEqual(["https://testnet.proofwork.online", "https://preview.example.com", "http://localhost:3000"]);
    expect(extra.isAllowedHost("preview.example.com")).toBe(true);
    expect(extra.isAllowedHost("example.com")).toBe(false);
  });

  it("on mainnet is proofwork.online, never the testnet site", async () => {
    const mainnet = await load({
      STELLAR_NETWORK: "mainnet",
      NEXT_PUBLIC_STELLAR_NETWORK: "mainnet",
      DEFAULT_DISPUTE_RESOLVER_PUBKEY: Keypair.random().publicKey(),
      NODE_ENV: "production",
    });
    expect(mainnet.origins).toEqual(["https://proofwork.online"]);
    expect(mainnet.isAllowedOrigin("https://proofwork.online")).toBe(true);
    expect(mainnet.isAllowedOrigin("https://testnet.proofwork.online")).toBe(false);
    expect(mainnet.isAllowedOrigin("https://www.proofwork.online")).toBe(false);
    expect(mainnet.isAllowedHost("proofwork.online")).toBe(true);
    expect(mainnet.isAllowedHost("testnet.proofwork.online")).toBe(false);
  });

  it("accepts http://localhost on any port outside production only", async () => {
    const dev = await load({ NODE_ENV: "development" });
    expect(dev.isAllowedOrigin("http://localhost:3000")).toBe(true);
    expect(dev.isAllowedOrigin("http://localhost")).toBe(true);
    expect(dev.isAllowedHost("localhost:51234")).toBe(true);
    expect(dev.isAllowedOrigin("http://localhost.evil.example")).toBe(false);
    expect(dev.isAllowedOrigin("https://localhost:3000")).toBe(false);
    expect(dev.isAllowedOrigin("http://127.0.0.1:3000")).toBe(true);
    expect(dev.isAllowedOrigin("http://[::1]:3000")).toBe(true);
    expect(dev.isAllowedHost("127.0.0.1:3000")).toBe(true);
    expect(dev.isAllowedHost("[::1]:3000")).toBe(true);
    expect(dev.isAllowedOrigin("http://127.0.0.2:3000")).toBe(false);
    const prod = await load({ NODE_ENV: "production" });
    expect(prod.isAllowedOrigin("http://localhost:3000")).toBe(false);
    expect(prod.isAllowedHost("localhost:3000")).toBe(false);
    expect(prod.isAllowedOrigin("http://127.0.0.1:3000")).toBe(false);
    expect(prod.isAllowedOrigin("http://[::1]:3000")).toBe(false);
  });

  it("adds a Vercel preview's own deployment and branch URLs, on previews only", async () => {
    const vercel = { VERCEL_URL: "proofwork-abc123.vercel.app", VERCEL_BRANCH_URL: "proofwork-git-my-branch.vercel.app", NODE_ENV: "production" };
    const preview = await load({ ...vercel, VERCEL_ENV: "preview" });
    expect(preview.origins).toEqual(["https://testnet.proofwork.online", "https://proofwork-abc123.vercel.app", "https://proofwork-git-my-branch.vercel.app"]);
    expect(preview.isAllowedHost("proofwork-git-my-branch.vercel.app")).toBe(true);
    expect((await load({ ...vercel, VERCEL_ENV: "production" })).origins).toEqual(["https://testnet.proofwork.online"]);
    await expect(load({ ...vercel, VERCEL_ENV: "preview", VERCEL_URL: "https://proofwork-abc123.vercel.app" })).rejects.toThrow(/VERCEL_URL/);
  });

  it.each(["preview.example.com", "https://preview.example.com/", "https://preview.example.com/path", "http://preview.example.com", "https://Preview.example.com"])(
    "refuses APP_HOSTS entry %s instead of dropping it",
    async (entry) => {
      await expect(load({ APP_HOSTS: `https://ok.example.com,${entry}` })).rejects.toThrow(/APP_HOSTS/);
    },
  );
});

describe("healthMinXlm", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  type Mins = { admin: number; ops: number; ledger: number };

  async function withMin(values: Record<string, string>): Promise<Mins> {
    vi.resetModules();
    vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    vi.stubEnv("TW_API_KEY", "k".repeat(16));
    vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
    vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
    vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
    vi.stubEnv("SESSION_SECRET", "s".repeat(43));
    for (const name of ["HEALTH_MIN_XLM", "HEALTH_MIN_XLM_ADMIN", "HEALTH_MIN_XLM_OPS", "HEALTH_MIN_XLM_LEDGER"]) vi.stubEnv(name, values[name] ?? "");
    return (await import("@/config/env")).healthMinXlm();
  }

  it("is 10 XLM for every account unless set", async () => {
    expect(await withMin({})).toEqual({ admin: 10, ops: 10, ledger: 10 });
    expect(await withMin({ HEALTH_MIN_XLM: " " })).toEqual({ admin: 10, ops: 10, ledger: 10 });
  });

  it("takes a whole or decimal amount for all, and a per-account value over it", async () => {
    expect(await withMin({ HEALTH_MIN_XLM: "50" })).toEqual({ admin: 50, ops: 50, ledger: 50 });
    expect(await withMin({ HEALTH_MIN_XLM: "2.5", HEALTH_MIN_XLM_OPS: "0" })).toEqual({ admin: 2.5, ops: 0, ledger: 2.5 });
    expect(await withMin({ HEALTH_MIN_XLM_ADMIN: "30", HEALTH_MIN_XLM_LEDGER: "5" })).toEqual({ admin: 30, ops: 10, ledger: 5 });
  });

  it.each(["-1", "1e3", "abc", "20 XLM", "1.12345678"])("refuses %s", async (value) => {
    await expect(withMin({ HEALTH_MIN_XLM: value })).rejects.toThrow(/HEALTH_MIN_XLM/);
    await expect(withMin({ HEALTH_MIN_XLM_LEDGER: value })).rejects.toThrow(/HEALTH_MIN_XLM_LEDGER/);
  });
});
