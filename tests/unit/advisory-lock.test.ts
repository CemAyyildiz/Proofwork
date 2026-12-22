import { afterEach, describe, expect, it, vi } from "vitest";
import { advisoryLock, LOCK_HEARTBEAT_MS } from "@/db/advisory-lock";
import type { Db } from "@/db/client";
import { DB_SILENCE_MS } from "@/db/socket";

/** A connection that counts what is sent in its transaction and fails the transaction when told to. */
function fakeConn() {
  const state = { sent: 0, fail: (() => undefined) as (e: Error) => void };
  const conn = {
    transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      Promise.race([
        fn({ execute: async () => void (state.sent += 1) }),
        new Promise((_, reject) => {
          state.fail = reject;
        }),
      ]),
  };
  return { conn: conn as unknown as Db, state };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a lock held across network calls", () => {
  it("speaks on its connection more often than the silence limit cuts it", async () => {
    expect(LOCK_HEARTBEAT_MS * 2).toBeLessThan(DB_SILENCE_MS);
    vi.useFakeTimers();
    const { conn, state } = fakeConn();
    const run = advisoryLock(conn, "beat")(() => new Promise<string>((r) => setTimeout(() => r("sent"), 60_000)));
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(run).resolves.toBe("sent");
    // Two statements take the lock, then at least one every ten seconds.
    expect(state.sent).toBeGreaterThanOrEqual(2 + 5);
    const after = state.sent;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.sent).toBe(after);
  });

  it("waits for the work and returns its result when the lock's connection is lost meanwhile", async () => {
    const { conn, state } = fakeConn();
    let done: (v: string) => void = () => undefined;
    const run = advisoryLock(conn, "lost")(() => new Promise<string>((r) => (done = r)));
    await new Promise((r) => setTimeout(r, 10));
    state.fail(new Error("CONNECTION_CLOSED"));
    await new Promise((r) => setTimeout(r, 10));
    done("landed");
    await expect(run).resolves.toBe("landed");
  });

  it("passes on the work's own failure", async () => {
    const { conn } = fakeConn();
    await expect(advisoryLock(conn, "fails")(async () => Promise.reject(new Error("tx_failed")))).rejects.toThrow("tx_failed");
  });
});
