import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { DB_SILENCE_MS, dbSocket } from "@/db/socket";

/**
 * A Postgres server that signs the client in and then never answers a query: what
 * the app saw on 2026-12-22 when the pooler in front of the database stalled.
 */
async function stallingServer(stalled: () => boolean = () => true): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    let started = false;
    s.on("data", () => {
      if (started) {
        // While stalled, every later message, the query included, goes unanswered.
        if (!stalled()) s.write(Buffer.concat([Buffer.from([0x43, 0, 0, 0, 13]), Buffer.from("SELECT 0\0"), Buffer.from([0x5a, 0, 0, 0, 5, 0x49])]));
        return;
      }
      started = true;
      const authOk = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]); // 'R' AuthenticationOk
      const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]); // 'Z' ReadyForQuery, idle
      s.write(Buffer.concat([authOk, ready]));
    });
    s.on("error", () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise((r) => server.close(() => r()));
    },
  };
}

const outcome = (p: Promise<unknown>, ms: number) =>
  Promise.race([
    p.then(
      () => "answered",
      (e: unknown) => `failed: ${e instanceof Error ? e.message : String(e)}`,
    ),
    new Promise<string>((r) => setTimeout(() => r("still waiting"), ms)),
  ]);

/** A one-connection client for `port`; with `silenceMs`, through the app's socket. */
function client(port: number, silenceMs?: number) {
  const options: postgres.Options<Record<string, never>> & { socket?: typeof dbSocket } = {
    host: "127.0.0.1",
    port,
    username: "u",
    database: "d",
    fetch_types: false,
    max: 1,
    connect_timeout: 10,
    ...(silenceMs === undefined ? {} : { socket: (o: { host: string[]; port: number[] }) => dbSocket(o, silenceMs) }),
  };
  const sql = postgres(options);
  cleanup.push(() => sql.end({ timeout: 0 }));
  return sql;
}

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup) await c();
  cleanup = [];
});

describe("the database socket", () => {
  it("allows more silence than an advisory lock wait and the role's statement timeout", () => {
    expect(DB_SILENCE_MS).toBeGreaterThan(30_000);
  });

  it("fails a query the server never answers, instead of leaving it waiting", async () => {
    const srv = await stallingServer();
    cleanup.push(srv.close);
    const sql = client(srv.port, 300);
    const result = await outcome(sql`select 1`, 3000);
    expect(result).toMatch(/^failed: /);
  });

  it("frees the pool, so the next query gets a fresh connection", async () => {
    const srv = await stallingServer();
    cleanup.push(srv.close);
    const sql = client(srv.port, 300);
    expect(await outcome(sql`select 1`, 3000)).toMatch(/^failed: /);
    // With one connection and no limit, this second query would queue behind the first forever.
    expect(await outcome(sql`select 2`, 3000)).toMatch(/^failed: /);
  });

  it("keeps its limit when every listener is removed, as postgres-js does before TLS", async () => {
    const srv = await stallingServer();
    cleanup.push(srv.close);
    const socket = dbSocket({ host: ["127.0.0.1"], port: [srv.port] }, 200);
    socket.removeAllListeners();
    const closed = new Promise((r) => socket.once("close", () => r("closed")));
    expect(await Promise.race([closed, new Promise((r) => setTimeout(() => r("still open"), 2000))])).toBe("closed");
  });

  it("answers a query sent the moment the cut one fails", async () => {
    let stalled = true;
    const real = await stallingServer(() => stalled);
    cleanup.push(real.close);
    const sql = client(real.port, 300);
    expect(await outcome(sql.unsafe("select 1"), 3000)).toMatch(/^failed: /);
    stalled = false;
    expect(await outcome(sql.unsafe("select 2"), 3000)).toBe("answered");
  });

  it("without it, the same stall leaves the query waiting", async () => {
    const srv = await stallingServer();
    cleanup.push(srv.close);
    const sql = client(srv.port);
    expect(await outcome(sql`select 1`, 1500)).toBe("still waiting");
  });
});
