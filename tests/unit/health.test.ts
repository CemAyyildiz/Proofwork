import { describe, expect, it } from "vitest";
import { checkHealth, SWEEP_MAX_AGE_MS, type HealthProbes } from "@/services/health";

/** The checks of /api/health with every probe faked: one healthy deployment, then one fault at a time. */
const NOW = new Date("2026-12-10T12:00:00Z");
const ADMIN = `GADMIN${"A".repeat(50)}`;
const OPS = `GOPS${"B".repeat(52)}`;
const LEDGER = `GLEDGER${"C".repeat(49)}`;

function healthy(over: Partial<HealthProbes> = {}): HealthProbes {
  return {
    database: async () => undefined,
    appliedMigration: async () => 2000,
    expectedMigration: { when: 2000, tag: "0022_job_run" },
    migrationTags: new Map([
      [1000, "0021_post_hidden"],
      [2000, "0022_job_run"],
    ]),
    redis: async () => undefined,
    horizon: async () => undefined,
    trustlessWork: async () => undefined,
    accounts: [
      { label: "platform-admin", pubkey: ADMIN },
      { label: "platform-ops", pubkey: OPS },
      { label: "decision-ledger", pubkey: LEDGER },
    ],
    spendableXlm: async () => "120.5",
    minXlm: 20,
    lastSweep: async () => new Date(NOW.getTime() - 10 * 60_000),
    now: () => NOW,
    timeoutMs: 50,
    ...over,
  };
}

const statusOf = async (p: HealthProbes) => Object.fromEntries((await checkHealth(p)).components.map((c) => [c.name, c.status]));
const fail = async () => {
  throw new Error("connect ECONNREFUSED horizon.example:443");
};

describe("checkHealth", () => {
  it("is ok with every component up, and names each one", async () => {
    const r = await checkHealth(healthy());
    expect(r.ok).toBe(true);
    expect(r.checkedAt).toBe(NOW.toISOString());
    expect(r.components.map((c) => c.name)).toEqual([
      "database",
      "schema",
      "redis",
      "horizon",
      "trustless-work",
      "balance:platform-admin",
      "balance:platform-ops",
      "balance:decision-ledger",
      "post-sweep",
    ]);
    expect(r.components.every((c) => c.status === "ok")).toBe(true);
  });

  it.each<[string, Partial<HealthProbes>, string]>([
    ["the database", { database: fail }, "database"],
    ["Redis", { redis: fail }, "redis"],
    ["Horizon", { horizon: fail }, "horizon"],
    ["Trustless Work", { trustlessWork: fail }, "trustless-work"],
    ["the schema read", { appliedMigration: fail }, "schema"],
    ["the sweep read", { lastSweep: fail }, "post-sweep"],
  ])("is down when %s fails, and keeps the provider's error out of the detail", async (_label, over, name) => {
    const r = await checkHealth(healthy(over));
    expect(r.ok).toBe(false);
    const c = r.components.find((x) => x.name === name);
    expect(c?.status).toBe("down");
    expect(c?.detail).not.toMatch(/ECONNREFUSED|example/);
    expect(r.components.filter((x) => x.status === "down")).toHaveLength(1);
  });

  it("is down when a probe does not answer in time", async () => {
    const r = await checkHealth(healthy({ horizon: () => new Promise(() => undefined) }));
    expect(r.ok).toBe(false);
    expect(r.components.find((c) => c.name === "horizon")).toEqual({ name: "horizon", status: "down", detail: "no answer within 50 ms" });
  });

  it("is down when the last sweep is 45 minutes old or more, ok just under", async () => {
    const at = (ms: number) => healthy({ lastSweep: async () => new Date(NOW.getTime() - ms) });
    expect((await statusOf(at(SWEEP_MAX_AGE_MS)))["post-sweep"]).toBe("down");
    expect((await statusOf(at(3 * 3_600_000)))["post-sweep"]).toBe("down");
    expect((await statusOf(at(SWEEP_MAX_AGE_MS - 1)))["post-sweep"]).toBe("ok");
  });

  it("is down when the sweep has never finished", async () => {
    const r = await checkHealth(healthy({ lastSweep: async () => null }));
    expect(r.ok).toBe(false);
    expect(r.components.find((c) => c.name === "post-sweep")?.detail).toBe("has never finished");
  });

  it("is down when a server account is under the threshold or missing", async () => {
    const low = await checkHealth(healthy({ spendableXlm: async (k) => (k === OPS ? "19.9999999" : "500") }));
    expect(low.ok).toBe(false);
    expect(low.components.filter((c) => c.status === "down").map((c) => c.name)).toEqual(["balance:platform-ops"]);
    expect(low.components.find((c) => c.name === "balance:platform-ops")?.detail).toBe("GOPS…BBBB has 19.9999999 XLM free, threshold 20");

    const exact = await checkHealth(healthy({ spendableXlm: async () => "20" }));
    expect(exact.ok).toBe(true);

    const missing = await checkHealth(healthy({ spendableXlm: async (k) => (k === LEDGER ? null : "500") }));
    expect(missing.components.find((c) => c.name === "balance:decision-ledger")?.status).toBe("down");
  });

  it("takes the threshold from the probes", async () => {
    expect((await checkHealth(healthy({ minXlm: 200 }))).ok).toBe(false);
  });

  it("is down when the database is behind or ahead of this build's migrations", async () => {
    const behind = await checkHealth(healthy({ appliedMigration: async () => 1000 }));
    expect(behind.ok).toBe(false);
    expect(behind.components.find((c) => c.name === "schema")?.detail).toBe("database has 0021_post_hidden, this build expects 0022_job_run");
    const ahead = await checkHealth(healthy({ appliedMigration: async () => 3000 }));
    expect(ahead.components.find((c) => c.name === "schema")?.status).toBe("down");
    const empty = await checkHealth(healthy({ appliedMigration: async () => null }));
    expect(empty.components.find((c) => c.name === "schema")?.status).toBe("down");
  });

  it("skips Redis and the sweep where the deployment has none, without failing", async () => {
    const r = await checkHealth(healthy({ redis: null, lastSweep: null }));
    expect(r.ok).toBe(true);
    const s = await statusOf(healthy({ redis: null, lastSweep: null }));
    expect([s["redis"], s["post-sweep"]]).toEqual(["skipped", "skipped"]);
  });
});
