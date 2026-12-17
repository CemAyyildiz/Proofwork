import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeError, log } from "@/lib/logger";

/** What the logger wrote, from both streams. */
function capture(): () => string {
  const out: string[] = [];
  const grab = (chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(grab);
  vi.spyOn(process.stderr, "write").mockImplementation(grab);
  return () => out.join("");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logger redaction", () => {
  it("never writes a Stellar secret seed or an api_key value, at any level or depth", () => {
    const seed = Keypair.random().secret();
    const written = capture();
    log.info("escrow call", { detail: `signed with ${seed}`, nested: { query: "https://tw.example/x?api_key=abc" } });
    log.error("escrow failed", { err: `bad key ${seed}`, list: ["api_key=abc"] });
    const text = written();
    expect(text).not.toContain(seed);
    expect(text).not.toContain("api_key=abc");
    expect(text).not.toMatch(/=abc\b/);
    expect(text.match(/\[redacted\]/g)).toHaveLength(4);
  });

  it("leaves a public key and ordinary fields as they are", () => {
    const pubkey = Keypair.random().publicKey();
    const written = capture();
    log.info("login", { pubkey, count: 3 });
    const line = JSON.parse(written()) as Record<string, unknown>;
    expect(line).toMatchObject({ level: "info", msg: "login", pubkey, count: 3 });
  });

  it("never writes a bearer token or the password of a connection string", () => {
    const written = capture();
    log.error("call failed", { header: "Authorization: Bearer abcDEF123456789.xyz", err: "connect ECONNREFUSED postgresql://app_user:hunter2pass@db.example.com:5432/proofwork" });
    const text = written();
    expect(text).not.toContain("abcDEF123456789");
    expect(text).not.toContain("hunter2pass");
    expect(text).not.toContain("app_user");
    // The host stays: it is what says which database failed.
    expect(text).toContain("db.example.com:5432/proofwork");
  });
});

describe("describeError", () => {
  it("drops a failed query's parameter values and keeps the statement and the database's own error", () => {
    const cause = Object.assign(new Error('duplicate key value violates unique constraint "profile_pkey"'), { code: "23505" });
    const e = new Error('Failed query: insert into "profile" ("pubkey", "telegram", "city") values ($1, $2, $3)\nparams: GABC,my_private_handle,Izmir', { cause });
    const text = describeError(e);
    expect(text).toBe('Failed query: insert into "profile" ("pubkey", "telegram", "city") values ($1, $2, $3): duplicate key value violates unique constraint "profile_pkey" [23505]');
    expect(text).not.toContain("my_private_handle");
  });

  it("leaves any other error's message as it is", () => {
    expect(describeError(new Error("fetch failed"))).toBe("fetch failed");
    expect(describeError("plain")).toBe("plain");
  });
});
