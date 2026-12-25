import { describe, expect, it } from "vitest";
import { MIN_ADMIN_XLM, MIN_SERVER_XLM, preflight, type PreflightInput } from "@/domain/preflight";

const KEYS = { admin: "GADMIN00000000000000", ops: "GOPS0000000000000000", ledger: "GLEDGER0000000000000" };

const RESOLVER = "GRESOLVER00000000000";
const ROLES = { platformAdmin: KEYS.admin, platformOps: KEYS.ops, approver: KEYS.ops, disputeResolver: RESOLVER };

function input(over: Partial<PreflightInput> = {}): PreflightInput {
  return {
    network: "mainnet",
    serverAccounts: KEYS,
    resolver: RESOLVER,
    xConfigured: true,
    rateLimitConfigured: true,
    limits: { maxOpenCampaigns: 2, maxOpenBudget: "100" },
    publicFundingSources: ["GEXCHANGE00000000000"],
    spendableXlm: async () => "5",
    hasUsdcTrustline: async () => true,
    ownKeyWeight: async () => ({ weight: 1, needed: 1 }),
    trustlessWork: async () => undefined,
    sorobanRpc: async () => "ok",
    sorobanRpcIsPublicDefault: false,
    appliedMigration: async () => 2000,
    journal: [
      { when: 1000, tag: "0021_post_hidden" },
      { when: 2000, tag: "0022_job_run" },
    ],
    campaignCount: async () => 0,
    openEscrows: async () => [],
    escrowRoles: async () => ROLES,
    ...over,
  };
}

const failed = async (over: Partial<PreflightInput>) => (await preflight(input(over))).filter((l) => !l.ok).map((l) => l.text);

describe("preflight", () => {
  it("fails when the platform admin cannot hold USDC, which Trustless Work requires to deploy", async () => {
    const texts = await failed({ hasUsdcTrustline: async (pubkey) => pubkey !== KEYS.admin });
    expect(texts).toEqual([expect.stringMatching(new RegExp(`platform admin ${KEYS.admin} has no USDC trustline`))]);
    const unread = await failed({
      hasUsdcTrustline: async () => {
        throw new Error("horizon 503");
      },
    });
    expect(unread).toEqual([expect.stringMatching(/trustline could not be read: horizon 503/)]);
  });

  it("passes when every account exists, the key is accepted and the database is current", async () => {
    const lines = await preflight(input());
    expect(lines.every((l) => l.ok && !l.warn)).toBe(true);
    expect(lines.map((l) => l.text)).toEqual(expect.arrayContaining(["database holds 0 campaign(s)", "public funding sources: 1 configured"]));
    expect(lines.at(-1)?.text).toMatch(/2 open campaigns and 100 USDC.*real USDC/);
  });

  it("reports every failure, not only the first", async () => {
    const texts = await failed({
      spendableXlm: async (pubkey) => (pubkey === KEYS.admin ? null : pubkey === KEYS.ops ? String(MIN_SERVER_XLM - 1) : "5"),
      trustlessWork: async () => {
        throw new Error("Trustless Work refused the request (error 401)");
      },
      xConfigured: false,
      rateLimitConfigured: false,
      appliedMigration: async () => 1000,
    });
    expect(texts).toHaveLength(6);
    expect(texts[0]).toMatch(/platform admin .* does not exist/);
    expect(texts[1]).toMatch(/platform ops .* has 1 XLM free and needs at least 2/);
    expect(texts[2]).toBe("Trustless Work check failed: Trustless Work refused the request (error 401)");
    expect(texts[3]).toMatch(/X credentials are not set/);
    expect(texts[4]).toMatch(/rate limiting/);
    expect(texts[5]).toMatch(/database has 0021_post_hidden, this build expects 0022_job_run: run pnpm db:migrate/);
  });

  it("refuses a resolver that is missing or is one of the server keys", async () => {
    expect((await failed({ resolver: undefined }))[0]).toMatch(/DEFAULT_DISPUTE_RESOLVER_PUBKEY is not set/);
    expect((await failed({ resolver: KEYS.ops }))[0]).toMatch(/never reaches the server/);
  });

  it("says so when Horizon or the database cannot be read, and names each account in full: the operator has to find it", async () => {
    const lines = await preflight(
      input({
        spendableXlm: async () => {
          throw new Error("Horizon answered 503");
        },
        appliedMigration: async () => {
          throw new Error("connect ECONNREFUSED");
        },
      }),
    );
    const bad = lines.filter((l) => !l.ok).map((l) => l.text);
    expect(bad).toHaveLength(5);
    expect(bad[0]).toMatch(/could not be read: Horizon answered 503/);
    expect(bad[4]).toMatch(/database could not be read/);
    for (const k of [...Object.values(KEYS), RESOLVER]) expect(bad.some((text) => text.includes(k))).toBe(true);
  });

  const warned = async (over: Partial<PreflightInput>) => (await preflight(input(over))).filter((l) => l.warn).map((l) => l.text);

  it("warns on mainnet about a database that already holds campaigns and about no exchange funding sources", async () => {
    const texts = await warned({ campaignCount: async () => 3, publicFundingSources: [] });
    expect(texts).toHaveLength(2);
    expect(texts[0]).toMatch(/already holds 3 campaign\(s\).*not a reused testnet one/);
    expect(texts[1]).toMatch(/PUBLIC_FUNDING_SOURCES is empty/);
    // A warning is not a failure: the run still passes.
    expect(await failed({ campaignCount: async () => 3, publicFundingSources: [] })).toEqual([]);
  });

  it("does not warn on testnet, where an existing database and Friendbot alone are normal", async () => {
    expect(await warned({ network: "testnet", campaignCount: async () => 3, publicFundingSources: [] })).toEqual([]);
  });

  it("fails when campaigns cannot be counted", async () => {
    const texts = await failed({
      campaignCount: async () => {
        throw new Error("relation does not exist");
      },
    });
    expect(texts).toEqual(["campaigns could not be counted: relation does not exist"]);
  });

  it("checks the dispute resolver exists on chain with XLM for its fee", async () => {
    const texts = await failed({ spendableXlm: async (pubkey) => (pubkey === "GRESOLVER00000000000" ? null : "5") });
    expect(texts).toEqual([expect.stringMatching(new RegExp(`^dispute resolver ${RESOLVER} does not exist`))]);
  });

  it("asks more of the platform admin, whose bid for ten winners in one approval is about 1.5 XLM", async () => {
    expect(MIN_ADMIN_XLM).toBe(5);
    expect(await failed({ spendableXlm: async (pubkey) => (pubkey === KEYS.admin ? "4.9" : "2") })).toEqual([expect.stringMatching(new RegExp(`^platform admin ${KEYS.admin} has 4.9 XLM free and needs at least 5`))]);
    expect(await failed({ spendableXlm: async (pubkey) => (pubkey === KEYS.admin ? "5" : "2") })).toEqual([]);
  });

  it("fails an account whose one key cannot sign alone: the app and the resolver sign with nothing else", async () => {
    const texts = await failed({ ownKeyWeight: async (pubkey) => (pubkey === RESOLVER ? { weight: 10, needed: 20 } : { weight: 1, needed: 1 }) });
    expect(texts).toEqual([expect.stringMatching(new RegExp(`^dispute resolver ${RESOLVER} cannot sign alone: its own key counts 10 and a transaction needs 20`))]);
    expect(await failed({ ownKeyWeight: async (pubkey) => (pubkey === KEYS.ops ? { weight: 0, needed: 1 } : { weight: 1, needed: 1 }) })).toEqual([
      expect.stringMatching(/^platform ops .* cannot sign alone/),
    ]);
  });

  it("fails when the Soroban RPC is down or serves another network", async () => {
    const down = await failed({
      sorobanRpc: async () => {
        throw new Error("Soroban RPC getHealth answered 503");
      },
    });
    expect(down).toEqual([expect.stringMatching(/^Soroban RPC: Soroban RPC getHealth answered 503.*fund, approve, release or close/)]);
    expect(await failed({ sorobanRpc: async () => "other-network" })).toEqual([expect.stringMatching(/SOROBAN_RPC_URL serves another network than mainnet/)]);
  });

  it("warns on mainnet, and only there, while the escrow reads rest on the public default RPC", async () => {
    expect(await warned({ sorobanRpcIsPublicDefault: true })).toEqual([expect.stringMatching(/SOROBAN_RPC_URL is the public default/)]);
    expect(await warned({ sorobanRpcIsPublicDefault: true, network: "testnet" })).toEqual([]);
  });

  it("names each unclosed campaign whose escrow is on other keys than the configured ones", async () => {
    const over: Partial<PreflightInput> = {
      openEscrows: async () => [
        { slug: "builder-day", contractId: "C_OLD" },
        { slug: "launch-week", contractId: "C_NOW" },
        { slug: "lost", contractId: "C_GONE" },
      ],
      escrowRoles: async (id) => {
        if (id === "C_GONE") throw new Error("escrow state not found on chain");
        return id === "C_OLD" ? { ...ROLES, platformAdmin: "GOLDADMIN", platformOps: "GOLDOPS", approver: "GOLDOPS" } : ROLES;
      },
    };
    const texts = await warned(over);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toMatch(/^campaign builder-day is on other platform admin and platform ops keys than the configured ones.*put the old keys back until it is closed/);
    expect(texts[1]).toMatch(/^campaign lost: its escrow could not be read/);
    expect(await failed(over)).toEqual([]);
    expect(await warned({ openEscrows: async () => [{ slug: "a", contractId: "C" }], escrowRoles: async () => ({ ...ROLES, disputeResolver: "GOTHER" }) })).toEqual([
      expect.stringMatching(/^campaign a names another dispute resolver/),
    ]);
  });

  it("says when every open escrow is on the configured keys", async () => {
    const lines = await preflight(input({ openEscrows: async () => [{ slug: "a", contractId: "C" }] }));
    expect(lines.map((l) => l.text)).toContain("1 unclosed campaign(s), all on the configured keys");
  });
});
