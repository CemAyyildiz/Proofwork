import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { oneQueryPerConnection } from "@/db/socket";

const msg = (type: string, body: Buffer = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const ready = (inTransaction: boolean) => msg("Z", Buffer.from(inTransaction ? "T" : "I"));

/**
 * A Postgres server that answers every query with no rows, a little late, and counts
 * the queries that start while an earlier one on the same connection is unanswered:
 * the overlap a transaction-mode pooler cannot carry.
 */
async function server() {
  const seen = { overlaps: 0, texts: [] as string[][] };
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((s) => {
    sockets.add(s);
    const texts: string[] = [];
    seen.texts.push(texts);
    let buf = Buffer.alloc(0);
    let started = false;
    let open = 0;
    let inTransaction = false;
    const track = (text: string) => {
      texts.push(text.replace(/[^ -~]/g, " ").trim());
      if (text.includes("begin")) inTransaction = true;
      if (text.includes("commit") || text.includes("rollback")) inTransaction = false;
    };
    let replies = Promise.resolve();
    const reply = (b: Buffer, done = false) => {
      replies = replies.then(async () => {
        await new Promise((r) => setTimeout(r, 10));
        if (done) open -= 1;
        s.write(b);
      });
    };
    s.on("error", () => undefined);
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (!started) {
        const len = buf.readInt32BE(0);
        if (buf.length < len) return;
        buf = buf.subarray(len);
        started = true;
        s.write(Buffer.concat([msg("R", Buffer.alloc(4)), ready(false)]));
      }
      while (buf.length >= 5 && buf.length >= buf.readInt32BE(1) + 1) {
        const type = String.fromCharCode(buf[0]!);
        const end = buf.readInt32BE(1) + 1;
        const body = buf.subarray(5, end);
        buf = buf.subarray(end);
        if (type === "Q") {
          if (open > 0) seen.overlaps += 1;
          open += 1;
          track(body.toString());
          reply(Buffer.concat([msg("C", Buffer.from("SELECT 0\0")), ready(inTransaction)]), true);
        } else if (type === "P") {
          track(body.toString());
          if (open > 0) seen.overlaps += 1;
          open += 1;
          reply(msg("1"));
          // One text parameter when the statement has one, none otherwise.
          const params = body.includes("$1") ? Buffer.from([0, 1, 0, 0, 0, 25]) : Buffer.from([0, 0]);
          reply(msg("t", params));
        } else if (type === "D") reply(msg("n"));
        else if (type === "B") reply(msg("2"));
        else if (type === "E") reply(msg("C", Buffer.from("SELECT 0\0")));
        else if (type === "S") reply(ready(inTransaction), true);
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return {
    seen,
    port: (srv.address() as net.AddressInfo).port,
    /** Drops every connection, as a pooler or a network does. */
    drop: () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
    },
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((r) => srv.close(() => r()));
    },
  };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** Queries as drizzle sends them, more at once than the two connections, with a transaction among them. */
async function burst(wrap: (sql: postgres.Sql) => postgres.Sql) {
  const srv = await server();
  cleanup.push(srv.close);
  const sql = wrap(postgres({ host: "127.0.0.1", port: srv.port, username: "u", database: "d", fetch_types: false, prepare: false, max: 2 }));
  cleanup.push(() => sql.end({ timeout: 0 }));
  await sql.unsafe("select 0");
  const all = await Promise.all([
    sql.unsafe("select 1"),
    sql.unsafe("select 2"),
    sql.unsafe("select $1::text", ["a"]),
    sql.begin(async (tx) => {
      await tx.unsafe("select 3");
      await tx.unsafe("select $1::text", ["b"]);
    }),
    sql.unsafe("select 4"),
    sql.unsafe("select $1::text", ["c"]),
  ]);
  return { answered: all.length, overlaps: srv.seen.overlaps };
}

describe("queries on one database connection", () => {
  it("never overlap, and a transaction still gets its connection", async () => {
    expect(await burst(oneQueryPerConnection)).toEqual({ answered: 6, overlaps: 0 });
  });

  it("overlap with postgres-js's default", async () => {
    expect((await burst((sql) => sql)).overlaps).toBeGreaterThan(0);
  });
});

describe("a connection lost inside a transaction (patches/postgres)", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const open = (port: number) => {
    const sql = oneQueryPerConnection(postgres({ host: "127.0.0.1", port, username: "u", database: "d", fetch_types: false, prepare: false, max: 1 }));
    cleanup.push(() => sql.end({ timeout: 0 }));
    return sql;
  };

  it("fails the transaction and leaves the pool usable, with nothing thrown outside a promise", async () => {
    const srv = await server();
    cleanup.push(srv.close);
    const sql = open(srv.port);
    const tx = sql.begin(async (t) => {
      await t.unsafe("select 1");
      srv.drop();
      await wait(30);
    });
    await expect(tx).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
    // The callback ends now; before the patch its commit was written to a null socket, which threw and broke the pool's slot.
    await wait(60);
    await expect(sql.unsafe("select 2")).resolves.toEqual([]);
  });

  it("never sends its late statements or commit on the connection the next transaction got", async () => {
    const srv = await server();
    cleanup.push(srv.close);
    const sql = open(srv.port);
    let late: unknown;
    const lost = sql.begin(async (t) => {
      await t.unsafe("select 1");
      srv.drop();
      await wait(100);
      await t.unsafe("insert late").catch((e: unknown) => (late = e));
    });
    lost.catch(() => undefined);
    await wait(20);
    await sql.begin(async (t) => {
      await t.unsafe("insert mine");
      await wait(200);
      await t.unsafe("insert mine too");
    });
    await expect(lost).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
    expect(late).toMatchObject({ code: "CONNECTION_CLOSED" });
    expect(srv.seen.texts[1]).toEqual(["begin", "insert mine", "insert mine too", "commit"]);
  });
});
