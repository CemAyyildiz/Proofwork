import { Keypair } from "@stellar/stellar-sdk";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppError } from "@/lib/errors";
import { downloadErrorResponse, errorResponse, jsonRoute } from "@/lib/http";
import { enforce } from "@/lib/ratelimit";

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

/** Every request carries a query, which no log line may: a one-time code comes that way. */
const post = (body: string, headers: Record<string, string> = {}, method = "POST") =>
  new Request(`${ORIGIN}/api/x?code=one-time`, { method, headers: { "content-type": "application/json", origin: ORIGIN, ...headers }, body });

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
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ method: "POST", path: "/api/x", origin: "https://evil.example" });
    expect(lines.join()).not.toContain("one-time");
    vi.restoreAllMocks();
  });

  it("leaves GET alone: a navigation sends neither header", async () => {
    const res = await jsonRoute(z.object({}), async () => ({ ok: true }))(new Request(`${ORIGIN}/api/x`));
    expect(res.status).toBe(200);
  });
});

describe("what an answer of 500 or above leaves in the log", () => {
  const failing = (e: unknown) =>
    jsonRoute(z.object({}), async () => {
      throw e;
    });

  /** The answer to one failed write, and the lines it logged. */
  async function logged(e: unknown): Promise<{ status: number; lines: Record<string, unknown>[] }> {
    const lines: Record<string, unknown>[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((line) => {
      lines.push(JSON.parse(String(line)) as Record<string, unknown>);
      return true;
    });
    const res = await failing(e)(post("{}", { "x-vercel-id": "fra1::abcde-1" }));
    vi.restoreAllMocks();
    return { status: res.status, lines };
  }

  it("is one error line with the code, message, method, path and request id, details or not", async () => {
    const plain = await logged(new AppError("ESCROW", "the milestone on chain pays 5, not 10"));
    expect(plain.status).toBe(502);
    expect(plain.lines).toHaveLength(1);
    expect(plain.lines[0]).toMatchObject({ level: "error", code: "ESCROW", message: "the milestone on chain pays 5, not 10", method: "POST", path: "/api/x", requestId: "fra1::abcde-1" });

    const detailed = await logged(new AppError("ESCROW", "trustless work 500", { status: 500, body: "stack trace" }));
    expect(detailed.lines).toHaveLength(1);
    expect(detailed.lines[0]).toMatchObject({ level: "error", code: "ESCROW", path: "/api/x", details: { status: 500, body: "stack trace" } });
  });

  it("names the route of an unexpected error too", async () => {
    const { status, lines } = await logged(new Error("boom"));
    expect(status).toBe(500);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "error", code: "INTERNAL", err: "boom", method: "POST", path: "/api/x", requestId: "fra1::abcde-1" });
    expect(JSON.stringify(lines)).not.toContain("one-time");
  });

  it("leaves out the rate limiter's outage, which the limiter logs itself, but not a lock that never came free", async () => {
    expect((await logged(new AppError("UNAVAILABLE", "briefly unavailable"))).lines).toEqual([]);
    const busy = await logged(new AppError("UNAVAILABLE", "busy, try again in a minute", undefined, { cause: new Error("lock timeout") }));
    expect(busy.lines).toHaveLength(1);
    expect(busy.lines[0]).toMatchObject({ code: "UNAVAILABLE", cause: "lock timeout" });
  });

  it("is nothing for a refusal", async () => {
    expect((await logged(AppError.conflict("already closed"))).lines).toEqual([]);
  });
});

describe("the sentences a form prints as they are", () => {
  it("say what to do when the sign-in has ended", () => {
    expect(AppError.unauthenticated().message).toBe("Your sign-in has ended. Connect your wallet again.");
  });

  it("say to wait after too many tries", async () => {
    await expect(enforce({ name: "submit", limit: async () => ({ success: false }) }, "k")).rejects.toMatchObject({ code: "RATE_LIMITED", message: "Too many tries. Wait a few minutes and try again." });
  });

  it("say after a server fault that it may have gone through", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(((await errorResponse(new Error("boom")).json()) as { message: string }).message).toBe(
      "Proofwork hit an error. Reload the page to see whether it went through, then try again.",
    );
    vi.restoreAllMocks();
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
    // A step that is on chain already: which transaction did it, and for which milestone.
    const landed = { reason: "confirmed", txHash: "ab".repeat(32), milestoneIndex: 3 };
    expect(await details(new AppError("CONFLICT", "release already confirmed", landed))).toEqual(landed);
    // Only a step's own answers carry its transaction.
    expect(await details(new AppError("ESCROW", "not taken", { txHash: "ab".repeat(32), sent: false }))).toEqual({ sent: false });
    expect(await details(new AppError("FORBIDDEN", "this wallet is blocked", { reason: "blocked" }))).toEqual({ reason: "blocked" });
    expect(await details(new AppError("RATE_LIMITED", "too many requests", { retryAfter: 30, resetAt: 1, key: "pw:testnet:x" }))).toEqual({ retryAfter: 30, resetAt: 1 });
    expect(await details(AppError.notFound("campaign"))).toBeNull();
    vi.restoreAllMocks();
  });
});

/** A plain link to a file: what it answers instead takes the place of the page it was on. */
describe("a file that cannot be given", () => {
  const link = (accept: string) => new Request(`${ORIGIN}/api/admin/metrics`, { headers: { accept } });
  const inBrowser = "text/html,application/xhtml+xml,*/*;q=0.8";
  const refused = new AppError("RATE_LIMITED", "too many requests; try again in 40 seconds", { retryAfter: 40 });

  it("is a page with the reason and the way back, with the same status", async () => {
    const res = await downloadErrorResponse(refused, link(inBrowser), "/admin/metrics");
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("<p>Too many requests; try again in 40 seconds.</p>");
    expect(html).toContain('<a href="/admin/metrics">');
    expect(html).not.toMatch(/RATE_LIMITED|retryAfter/);
  });

  it("says no more about a fault than any other answer, and logs it the same way", async () => {
    const logged = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const res = await downloadErrorResponse(new Error("password=hunter2"), link(inBrowser), "/admin");
    const html = await res.text();
    const lines = logged.mock.calls.map(([line]) => String(line));
    logged.mockRestore();
    expect(res.status).toBe(500);
    expect(html).not.toContain("hunter2");
    expect(lines.filter((l) => l.includes("unhandled route error"))).toHaveLength(1);
  });

  it("prints a message as text, whatever is in it", async () => {
    const html = await (await downloadErrorResponse(AppError.conflict(`"<img src=x onerror=alert(1)>" & more`), link(inBrowser), "/review")).text();
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img");
  });

  it("is JSON for a request that asks for no page, and leads back when the sign-in ended", async () => {
    expect(await (await downloadErrorResponse(refused, link("*/*"), "/review")).json()).toMatchObject({ error: "RATE_LIMITED" });
    const ended = await downloadErrorResponse(new AppError("UNAUTHENTICATED", "sign in"), link(inBrowser), "/review");
    expect([ended.status, ended.headers.get("location")]).toEqual([307, "/review"]);
  });
});
