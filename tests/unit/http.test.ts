import { Keypair } from "@stellar/stellar-sdk";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppError } from "@/lib/errors";
import { errorResponse, jsonRoute } from "@/lib/http";

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
});

const ORIGIN = "https://proofwork.test";

const post = (body: string, headers: Record<string, string> = {}, method = "POST") =>
  new Request(`${ORIGIN}/api/x`, { method, headers: { "content-type": "application/json", origin: ORIGIN, ...headers }, body });

describe("jsonRoute", () => {
  it("answers 400 for a body that is not JSON", async () => {
    const route = jsonRoute(z.object({}), async () => ({ ok: true }));
    const res = await route(post("{not json"));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "VALIDATION", message: "malformed JSON" });
  });

  it.each(['{"v":"a\\u0000b"}', '{"v":{"deep":["\\u0000"]}}'])("answers 400 for a NUL character, which Postgres cannot store: %s", async (body) => {
    const handler = vi.fn(async () => ({ ok: true }));
    const res = await jsonRoute(z.object({ v: z.unknown() }), handler)(post(body));
    expect(res.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
    // The same six characters as plain text are fine.
    expect((await jsonRoute(z.object({ v: z.unknown() }), handler)(post('{"v":"\\\\u0000"}'))).status).toBe(200);
  });

  it("answers 500, not 400, when the handler itself throws a SyntaxError", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const route = jsonRoute(z.object({}), async () => {
      JSON.parse("{broken");
      return { ok: true };
    });
    const res = await route(post("{}"));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: "INTERNAL" });
    vi.restoreAllMocks();
  });
});

describe("cross-site write check", () => {
  it.each([
    ["the site's own origin", {}],
    ["a JSON content type with a charset", { "content-type": "application/json; charset=utf-8" }],
    ["http://localhost on any port outside production", { origin: "http://localhost:3001" }],
  ])("lets a write through from %s", async (_name, headers) => {
    const handler = vi.fn(async () => ({ ok: true }));
    const res = await jsonRoute(z.object({}), handler)(post("{}", headers));
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([
    ["another site's origin", { origin: "https://evil.example" }],
    ["a sibling subdomain", { origin: "https://evil.proofwork.test" }],
    ["the opaque origin of a sandboxed page", { origin: "null" }],
    ["the network's other site", { origin: "https://proofwork.online" }],
    ["a form-encoded body", { "content-type": "application/x-www-form-urlencoded" }],
    ["a text/plain body", { "content-type": "text/plain" }],
    ["a multipart body", { "content-type": "multipart/form-data; boundary=x" }],
    ["a JSON-like content type", { "content-type": "application/json-patch+json" }],
  ])("refuses a write with %s: 403 before the handler runs", async (_name, headers) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const handler = vi.fn(async () => ({ ok: true }));
    const res = await jsonRoute(z.object({}), handler)(post("{}", headers));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "FORBIDDEN", message: "cross-site request refused" });
    expect(handler).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("refuses a write without an Origin or a content type", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const handler = vi.fn(async () => ({ ok: true }));
    const route = jsonRoute(z.object({}), handler);
    expect((await route(new Request(`${ORIGIN}/api/x`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }))).status).toBe(403);
    expect((await route(new Request(`${ORIGIN}/api/x`, { method: "POST", headers: { origin: ORIGIN }, body: "{}" }))).status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it.each(["PUT", "PATCH", "DELETE"])("checks %s like POST", async (method) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const route = jsonRoute(z.object({}), async () => ({ ok: true }));
    expect((await route(post("{}", {}, method))).status).toBe(200);
    expect((await route(post("{}", { origin: "https://evil.example" }, method))).status).toBe(403);
    vi.restoreAllMocks();
  });

  it("logs refusals from one address at most 60 times in ten minutes, and refuses past that the same way", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
    const route = jsonRoute(z.object({}), async () => ({ ok: true }));
    const statuses: number[] = [];
    for (let i = 0; i < 65; i++) statuses.push((await route(post("{}", { origin: "https://evil.example", "x-forwarded-for": "203.0.113.77" }))).status);
    expect(statuses).toEqual(Array<number>(65).fill(403));
    expect(lines.filter((l) => l.includes("cross-site request refused"))).toHaveLength(60);
    vi.restoreAllMocks();
  });

  it("leaves GET alone: a navigation sends neither header", async () => {
    const res = await jsonRoute(z.object({}), async () => ({ ok: true }))(new Request(`${ORIGIN}/api/x`));
    expect(res.status).toBe(200);
  });
});

describe("errorResponse", () => {
  async function details(e: AppError): Promise<unknown> {
    return ((await errorResponse(e).json()) as { details: unknown }).details;
  }

  it("never returns a provider's status, body or sample, and logs them instead", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
    const tw = new AppError("ESCROW", "trustless work 500 on /escrow/x", { path: "/escrow/x", status: 500, body: "<html>stack trace</html>" });
    const res = errorResponse(tw);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "ESCROW", message: "trustless work 500 on /escrow/x", details: null });
    expect(lines.join("")).toContain("stack trace");

    expect(await details(new AppError("ESCROW", "drifted", { issues: [{ path: ["x"], message: "m", input: "secret" }], sample: "{...}" }))).toBeNull();
    expect(await details(new AppError("LEDGER", "could not load", { account: "GABC" }))).toBeNull();
    expect(await details(new AppError("X", "x posts request failed", { step: "posts", reason: "status", status: 503 }))).toBeNull();
    expect(await details(new AppError("INTERNAL", "boom", { query: "select" }))).toBeNull();
    vi.restoreAllMocks();
  });

  it("keeps the details the pages read: field issues, caps, missing items, conflict and block reasons", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await details(AppError.validation("invalid request", { issues: [{ path: ["prizes", 0], message: "bad", code: "custom", input: "x" }] }))).toEqual({
      issues: [{ path: ["prizes", 0], message: "bad" }],
    });
    const caps = [{ cap: "open_budget", limit: "100", used: "90" }];
    // A path key that is neither a string nor an index is kept, as a string.
    expect(await details(AppError.validation("invalid request", { issues: [{ path: [Symbol("k"), 1], message: "bad" }] }))).toEqual({
      issues: [{ path: ["Symbol(k)", 1], message: "bad" }],
    });
    expect(await details(new AppError("CONFLICT", "open-budget limit exceeded", { caps }))).toEqual({ caps });
    expect(await details(new AppError("CONFLICT", "not ready", { missing: ["trustline"] }))).toEqual({ missing: ["trustline"] });
    expect(await details(new AppError("CONFLICT", "taken", { reason: "x_taken" }))).toEqual({ reason: "x_taken" });
    expect(await details(new AppError("CONFLICT", "landed, unknown contract", { txHash: "ab".repeat(32) }))).toBeNull();
    expect(await details(new AppError("FORBIDDEN", "this wallet is blocked", { reason: "blocked" }))).toEqual({ reason: "blocked" });
    expect(await details(new AppError("RATE_LIMITED", "too many requests", { retryAfter: 30, resetAt: 1, key: "pw:testnet:x" }))).toEqual({ retryAfter: 30, resetAt: 1 });
    expect(await details(AppError.notFound("campaign"))).toBeNull();
    vi.restoreAllMocks();
  });
});
