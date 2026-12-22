import { describe, expect, it } from "vitest";
import { checkCore, checkHealth, SWEEP_MAX_AGE_MS, type HealthProbes } from "@/services/health";

/** The checks of /api/health with every probe faked: one healthy deployment, then one fault at a time. */
const NOW = new Date("2026-12-10T12:00:00Z");
const ADMIN = `GADMIN${"A".repeat(50)}`;
const OPS = `GOPS${"B".repeat(52)}`;
const LEDGER = `GLEDGER${"C".repeat(49)}`;

function healthy(over: Partial<HealthProbes> = {}, minXlm = 10): HealthProbes {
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
    trustlessWork: async () => "ok",
    accounts: [
      { label: "platform-admin", pubkey: ADMIN, minXlm },
      { label: "platform-ops", pubkey: OPS, minXlm },
      { label: "decision-ledger", pubkey: LEDGER, minXlm },
    ],
    spendableXlm: async () => "120.5",
    lastSweep: async () => new Date(NOW.getTime() - 10 * 60_000),
    now: () => NOW,
    timeoutMs: 50,
    ...over,
  };
}

const find = async (p: HealthProbes, name: string) => (await checkHealth(p)).components.find((c) => c.name === name);
const statusOf = async (p: HealthProbes) => Object.fromEntries((await checkHealth(p)).components.map((c) => [c.name, c.status]));
const fail = async (): Promise<never> => {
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

  it("is down when a probe does not answer in time, and aborts its signal so the request stops", async () => {
    let seen: AbortSignal | undefined;
    const r = await checkHealth(
      healthy({
        horizon: (signal) => {
          seen = signal;
          return new Promise(() => undefined);
        },
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.components.find((c) => c.name === "horizon")).toEqual({ name: "horizon", status: "down", detail: "no answer within 50 ms" });
    expect(seen?.aborted).toBe(true);
  });

  it("counts a rate-limited Trustless Work as up", async () => {
    expect(await find(healthy({ trustlessWork: async () => "rate-limited" }), "trustless-work")).toEqual({ name: "trustless-work", status: "ok", detail: "rate limited" });
  });

  it("is down when the last sweep is 8 hours old or more, ok just under", async () => {
    const at = (ms: number) => healthy({ lastSweep: async () => new Date(NOW.getTime() - ms) });
    expect(SWEEP_MAX_AGE_MS).toBe(8 * 60 * 60_000);
    expect((await statusOf(at(SWEEP_MAX_AGE_MS)))["post-sweep"]).toBe("down");
    expect((await statusOf(at(9 * 3_600_000)))["post-sweep"]).toBe("down");
    // The gaps GitHub's schedule leaves between runs are not an outage.
    expect((await statusOf(at(3 * 3_600_000)))["post-sweep"]).toBe("ok");
    expect((await statusOf(at(SWEEP_MAX_AGE_MS - 1)))["post-sweep"]).toBe("ok");
  });

  it("reads a sweep stamped a little in the future as 0 minutes old", async () => {
    expect(await find(healthy({ lastSweep: async () => new Date(NOW.getTime() + 90_000) }), "post-sweep")).toEqual({
      name: "post-sweep",
      status: "ok",
      detail: "last finished 0 min ago",
    });
  });

  it("is down when the sweep has never finished", async () => {
    const r = await checkHealth(healthy({ lastSweep: async () => null }));
    expect(r.ok).toBe(false);
    expect(r.components.find((c) => c.name === "post-sweep")?.detail).toBe("has never finished");
  });

  it("is down when a server account is under its threshold or missing", async () => {
    const low = await checkHealth(healthy({ spendableXlm: async (k) => (k === OPS ? "9.9999999" : "500") }));
    expect(low.ok).toBe(false);
    expect(low.components.filter((c) => c.status === "down").map((c) => c.name)).toEqual(["balance:platform-ops"]);
    expect(low.components.find((c) => c.name === "balance:platform-ops")?.detail).toBe("GOPS…BBBB has 9.9999999 XLM free, threshold 10");

    expect((await checkHealth(healthy({ spendableXlm: async () => "10" }))).ok).toBe(true);

    const missing = await checkHealth(healthy({ spendableXlm: async (k) => (k === LEDGER ? null : "500") }));
    expect(missing.components.find((c) => c.name === "balance:decision-ledger")?.status).toBe("down");
  });

  it("holds each account to its own threshold", async () => {
    const p = healthy({
      accounts: [
        { label: "platform-admin", pubkey: ADMIN, minXlm: 5 },
        { label: "platform-ops", pubkey: OPS, minXlm: 200 },
        { label: "decision-ledger", pubkey: LEDGER, minXlm: 50 },
      ],
    });
    const s = await statusOf(p);
    expect([s["balance:platform-admin"], s["balance:platform-ops"], s["balance:decision-ledger"]]).toEqual(["ok", "down", "ok"]);
  });

  it("is down when the database is behind this build's migrations, ok when it is ahead", async () => {
    const behind = await checkHealth(healthy({ appliedMigration: async () => 1000 }));
    expect(behind.ok).toBe(false);
    expect(behind.components.find((c) => c.name === "schema")?.detail).toBe("database has 0021_post_hidden, this build expects 0022_job_run");
    expect(await find(healthy({ appliedMigration: async () => 3000 }), "schema")).toEqual({ name: "schema", status: "ok", detail: "database ahead of build" });
    expect((await find(healthy({ appliedMigration: async () => null }), "schema"))?.status).toBe("down");
  });

  it("skips Redis and the sweep where the deployment has none, without failing", async () => {
    const r = await checkHealth(healthy({ redis: null, lastSweep: null }));
    expect(r.ok).toBe(true);
    const s = await statusOf(healthy({ redis: null, lastSweep: null }));
    expect([s["redis"], s["post-sweep"]]).toEqual(["skipped", "skipped"]);
  });
});

describe("checkCore", () => {
  it("runs the database and schema checks and nothing else", async () => {
    let called = false;
    const touch = async (): Promise<never> => {
      called = true;
      throw new Error("must not be called");
    };
    const r = await checkCore(healthy({ horizon: touch, trustlessWork: touch, spendableXlm: touch, lastSweep: touch, redis: touch }));
    expect(r.ok).toBe(true);
    expect(r.components.map((c) => c.name)).toEqual(["database", "schema"]);
    expect(called).toBe(false);
  });

  it("is down with the database down or behind", async () => {
    expect((await checkCore(healthy({ database: fail }))).ok).toBe(false);
    expect((await checkCore(healthy({ appliedMigration: async () => 1000 }))).ok).toBe(false);
  });
});
