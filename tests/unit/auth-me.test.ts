import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrentUser } from "@/lib/current-user";

/** GET /api/auth/me: who the session belongs to, for a client that holds only the cookie. */
const h = vi.hoisted(() => ({ user: null as CurrentUser | null, fail: null as Error | null }));
vi.mock("@/lib/current-user", () => ({
  currentUser: async () => {
    if (h.fail) throw h.fail;
    return h.user;
  },
}));

const { GET } = await import("@/app/api/auth/me/route");
const ask = async () => {
  const res = await GET(new Request("http://localhost/api/auth/me"));
  return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as unknown };
};

beforeEach(() => {
  h.user = null;
  h.fail = null;
});

describe("GET /api/auth/me", () => {
  it("answers the wallet and its roles", async () => {
    h.user = { pubkey: "G_ME", roles: new Set(["reviewer", "ops"]) };
    expect(await ask()).toMatchObject({ status: 200, body: { pubkey: "G_ME", roles: ["reviewer", "ops"] } });
  });

  it("signed out is an answer, not an error", async () => {
    expect(await ask()).toMatchObject({ status: 200, body: { pubkey: null, roles: [] } });
  });

  it("a session that cannot be checked is an error, never signed out", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.fail = new Error("connection refused: postgres://user@host");
    const { status, body } = await ask();
    expect(status).toBe(500);
    expect(JSON.stringify(body)).not.toContain("postgres");
  });
});
