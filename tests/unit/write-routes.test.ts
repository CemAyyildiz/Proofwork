import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Every route handler that takes a write (POST, PUT, PATCH, DELETE) refuses a
 * cross-site request before it reads a session, a body or the database. The
 * routes are found on disk, so a new one is covered the day it is added.
 */
const world = vi.hoisted(() => ({ touched: [] as string[] }));

vi.mock("next/headers", () => ({
  cookies: async () => {
    world.touched.push("cookies");
    return { get: () => undefined, set: () => undefined, delete: () => undefined };
  },
}));
vi.mock("@/db/client", () => ({
  get db() {
    world.touched.push("db");
    throw new Error("the database must not be reached");
  },
}));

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

/**
 * Routes no browser calls, exempt by name. Each says why in its own comment.
 * POST /api/cron/posts: the scheduled workflow, authorized by a bearer secret.
 */
const EXEMPT = new Set(["cron/posts"]);
const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;

const API = fileURLToPath(new URL("../../src/app/api", import.meta.url));
const routes = readdirSync(API, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith("route.ts"))
  .map((f) => f.replace(/\/?route\.ts$/, ""))
  .sort();

type Handler = (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;

async function writeHandlers(): Promise<Array<{ route: string; method: string; handler: Handler }>> {
  const out: Array<{ route: string; method: string; handler: Handler }> = [];
  for (const route of routes) {
    const file = `${API}/${route}/route.ts`;
    const mod = (await import(/* @vite-ignore */ file)) as Record<string, unknown>;
    for (const method of WRITE_METHODS) {
      const handler = mod[method];
      if (typeof handler === "function") out.push({ route, method, handler: handler as Handler });
    }
  }
  return out;
}

const ctx = { params: Promise.resolve({ id: "cmp_1" }) };

describe("write routes", () => {
  it("are all found, and the exempt ones still exist", async () => {
    const all = await writeHandlers();
    expect(all.length).toBeGreaterThanOrEqual(18);
    for (const route of EXEMPT) expect(all.some((h) => h.route === route)).toBe(true);
  });

  it("refuse a cross-site request with 403 before touching the session or the database", async () => {
    const checked: string[] = [];
    for (const { route, method, handler } of await writeHandlers()) {
      if (EXEMPT.has(route)) continue;
      const attempts = [
        { "content-type": "application/json", origin: "https://evil.example" },
        { "content-type": "text/plain", origin: "https://proofwork.test" },
        { "content-type": "application/json" },
      ];
      for (const headers of attempts) {
        world.touched = [];
        const res = await handler(new Request(`https://proofwork.test/api/${route.replace("[id]", "cmp_1")}`, { method, headers, body: "{}" }), ctx);
        expect([`${method} ${route}`, res.status]).toEqual([`${method} ${route}`, 403]);
        expect(await res.json()).toMatchObject({ error: "FORBIDDEN", message: "cross-site request refused" });
        expect([`${method} ${route}`, world.touched]).toEqual([`${method} ${route}`, []]);
      }
      checked.push(`${method} ${route}`);
    }
    expect(checked).toEqual(
      expect.arrayContaining(["POST auth/challenge", "POST auth/verify", "POST auth/logout", "POST submissions", "DELETE admin/block", "PUT profile", "POST campaigns/[id]/payouts"]),
    );
  });
});
