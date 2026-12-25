import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { jobRuns } from "@/db/schema";
import { AppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import { lastJobRuns } from "@/services/job-run";
import { recorded } from "@/services/x-lookup";
import { makeTestDb } from "./db";

/** What the row says, as `/api/health` gets it; null before the first look-up. */
const last = async () => (await lastJobRuns(conn)).get("x-lookup")?.summary ?? null;
const T0 = new Date("2026-12-24T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const FOUND = { answer: "found", reads: 1 } as const;
const down = (details: Record<string, unknown>) => async () => {
  throw new AppError("X", "x post request failed", { step: "post", ...details });
};

let conn: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

const ask = (reads: number, now: Date) => recorded(conn, async () => "answer", () => ({ answer: "found", reads }), now);

describe("the last look-up X answered", () => {
  it("is null before the first one", async () => {
    expect(await last()).toBeNull();
  });

  it("tells when X answered and what, and hands the answer through", async () => {
    await expect(recorded(conn, async () => 42, () => ({ answer: "not_found", reads: 1 }), T0)).resolves.toBe(42);
    expect(await last()).toEqual({ day: "2026-12-24", reads: 1, answeredAt: T0.toISOString(), answer: "not_found" });
  });

  it("keeps the last answer beside a later failure, with the reason alone, and forgets the failure on the next answer", async () => {
    await recorded(conn, async () => 1, () => FOUND, T0);
    await expect(recorded(conn, down({ reason: "status", status: 402 }), () => FOUND, at(60_000))).rejects.toMatchObject({ code: "X" });
    expect(await last()).toEqual({ day: "2026-12-24", reads: 1, answeredAt: T0.toISOString(), answer: "found", failedAt: at(60_000).toISOString(), failure: "status 402" });
    await recorded(conn, async () => 1, () => FOUND, at(120_000));
    expect(await last()).toEqual({ day: "2026-12-24", reads: 2, answeredAt: at(120_000).toISOString(), answer: "found" });
  });

  it("a failure before any answer has no answer to show", async () => {
    await expect(recorded(conn, down({ reason: "unreachable" }), () => FOUND, T0)).rejects.toMatchObject({ code: "X" });
    expect(await last()).toEqual({ failedAt: T0.toISOString(), failure: "unreachable" });
  });

  it("does not count an ID that was never sent to X as a failure of X", async () => {
    await expect(recorded(conn, down({ reason: "id" }), () => FOUND, T0)).rejects.toMatchObject({ code: "X" });
    expect(await last()).toBeNull();
  });

  it("leaves the sweep's own heartbeat alone", async () => {
    const [before] = await conn.select().from(jobRuns).where(eq(jobRuns.name, "post-sweep"));
    await recorded(conn, async () => 1, () => FOUND, T0);
    expect(await conn.select().from(jobRuns).where(eq(jobRuns.name, "post-sweep"))).toEqual([before]);
  });

  it("never fails a look-up because its record could not be written", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const broken = new Proxy({} as Db, {
      get() {
        throw new Error("connection lost");
      },
    });
    await expect(recorded(broken, async () => 42, () => FOUND, T0)).resolves.toBe(42);
    await expect(recorded(broken, down({ reason: "unreachable" }), () => FOUND, T0)).rejects.toMatchObject({ code: "X" });
    expect(warn).toHaveBeenCalledWith("x look-up not recorded", { err: "connection lost" });
  });
});

describe("the day's count of post reads", () => {
  it("warns once at each round threshold it passes, and never refuses", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    await ask(99, T0);
    expect(warn).not.toHaveBeenCalled();
    await ask(1, at(1));
    expect(warn).toHaveBeenCalledExactlyOnceWith("x post reads today", { day: "2026-12-24", passed: 100, reads: 100 });
    await ask(1, at(2));
    await ask(1_000, at(3));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith("x post reads today", { day: "2026-12-24", passed: 1_000, reads: 1_101 });
  });

  it("starts over the next day, and a failure in between does not reset it", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    await ask(60, T0);
    await recorded(conn, down({ reason: "unreachable" }), () => FOUND, at(1)).catch(() => undefined);
    await ask(60, at(2));
    expect(warn).toHaveBeenCalledTimes(1);
    await ask(60, at(24 * 3_600_000));
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
