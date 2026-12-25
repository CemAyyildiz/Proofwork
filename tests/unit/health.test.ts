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
    journal: [
      { when: 1000, tag: "0021_post_hidden" },
      { when: 2000, tag: "0022_job_run" },
    ],
    redis: async () => undefined,
    horizon: async () => undefined,
    sorobanRpc: async () => "ok",
    trustlessWork: async () => "ok",
    accounts: [
      { label: "platform-admin", pubkey: ADMIN, minXlm },
      { label: "platform-ops", pubkey: OPS, minXlm },
      { label: "decision-ledger", pubkey: LEDGER, minXlm },
    ],
    spendableXlm: async () => "120.5",
    lastSweep: async () => new Date(NOW.getTime() - 10 * 60_000),
    lastRefusal: async () => null,
    lastXAnswer: async () => null,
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
      "soroban-rpc",
      "trustless-work",
      "balance:platform-admin",
      "balance:platform-ops",
      "balance:decision-ledger",
      "post-sweep",
      "escrow-guard",
      "x",
    ]);
    expect(r.components.every((c) => c.status === "ok")).toBe(true);
  });

  it.each<[string, Partial<HealthProbes>, string]>([
    ["the database", { database: fail }, "database"],
    ["Redis", { redis: fail }, "redis"],
    ["Horizon", { horizon: fail }, "horizon"],
    ["the Soroban RPC", { sorobanRpc: fail }, "soroban-rpc"],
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
    expect(low.components.find((c) => c.name === "balance:platform-ops")?.detail).toBe(`${OPS} has 9.9999999 XLM free, threshold 10`);

    expect((await checkHealth(healthy({ spendableXlm: async () => "10" }))).ok).toBe(true);

    const missing = await checkHealth(healthy({ spendableXlm: async (k) => (k === LEDGER ? null : "500") }));
    expect(missing.components.find((c) => c.name === "balance:decision-ledger")).toEqual({ name: "balance:decision-ledger", status: "down", detail: `${LEDGER} does not exist on the network` });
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

  it("is down when the Soroban RPC serves another network, and says so", async () => {
    expect(await find(healthy({ sorobanRpc: async () => "other-network" }), "soroban-rpc")).toEqual({
      name: "soroban-rpc",
      status: "down",
      detail: "serves another network than this deployment",
    });
  });

  it("is down for a day after the guard refused a transaction built by Trustless Work, naming the step and the check", async () => {
    const at = (ms: number, summary: unknown = { op: "deploy", check: "wrong contract" }) => healthy({ lastRefusal: async () => ({ at: new Date(NOW.getTime() - ms), summary }) });
    const day = 24 * 3_600_000;
    expect(await find(at(35 * 60_000), "escrow-guard")).toEqual({ name: "escrow-guard", status: "down", detail: "refused a transaction 35 min ago: deploy, wrong contract" });
    expect((await checkHealth(at(day - 1))).ok).toBe(false);
    expect((await checkHealth(at(day))).ok).toBe(true);
    // A row whose summary is not the expected shape still counts: the refusal happened.
    expect(await find(at(60_000, {}), "escrow-guard")).toMatchObject({ status: "down", detail: "refused a transaction 1 min ago" });
    expect(await find(healthy(), "escrow-guard")).toEqual({ name: "escrow-guard", status: "ok", detail: "nothing refused in the last day" });
  });

  it("is down while X refuses the app's look-ups, from the last known answer and without asking X", async () => {
    const at = (summary: unknown) => healthy({ lastXAnswer: async () => ({ at: new Date(NOW.getTime() - 3 * 3_600_000), summary }) });
    const failedAt = new Date(NOW.getTime() - 12 * 60_000).toISOString();
    for (const status of [401, 402, 403]) {
      expect(await find(at({ answer: "found", failedAt, failure: `status ${status}` }), "x")).toEqual({
        name: "x",
        status: "down",
        detail: `X refused the last look-up 12 min ago (status ${status})`,
      });
    }
    // Busy or briefly away: the next look-up may work, and a sweep that keeps failing turns its own component down.
    for (const failure of ["status 429", "status 503", "unreachable", "body"]) {
      expect(await find(at({ answer: "found", failedAt, failure }), "x")).toEqual({ name: "x", status: "ok", detail: `no answer 12 min ago (${failure}), not a refusal` });
    }
    expect(await find(at({ answer: "found" }), "x")).toEqual({ name: "x", status: "ok", detail: "last answered 180 min ago" });
    expect(await find(healthy(), "x")).toEqual({ name: "x", status: "ok", detail: "no look-up recorded yet" });
    expect(await find(healthy({ lastXAnswer: null }), "x")).toEqual({ name: "x", status: "skipped", detail: "no X credentials set" });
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
    const r = await checkCore(healthy({ horizon: touch, sorobanRpc: touch, trustlessWork: touch, spendableXlm: touch, lastSweep: touch, lastRefusal: touch, lastXAnswer: touch, redis: touch }));
    expect(r.ok).toBe(true);
    expect(r.components.map((c) => c.name)).toEqual(["database", "schema"]);
    expect(called).toBe(false);
  });

  it("is down with the database down or behind", async () => {
    expect((await checkCore(healthy({ database: fail }))).ok).toBe(false);
    expect((await checkCore(healthy({ appliedMigration: async () => 1000 }))).ok).toBe(false);
  });
});
