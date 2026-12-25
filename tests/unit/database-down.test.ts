import { Keypair } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every query fails, or never answers, for a visitor who carries a session
 * cookie: what does not need the database still renders, as it does for a
 * visitor without one, and never says there is nothing where nothing was read.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), silent: false }));

/** A query that is never answered, however it is built up: every call and property leads back to it, and awaiting it never ends. */
const unanswered = vi.hoisted((): unknown => {
  const query: unknown = new Proxy(() => undefined, { get: (_t, key) => (key === "then" ? () => undefined : query), apply: () => query });
  return query;
});

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined }));
vi.mock("@/db/client", () => ({
  db: new Proxy(
    {},
    {
      get: () => () => {
        if (world.silent) return unanswered;
        throw new Error("connection refused");
      },
    },
  ),
}));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
});

const { default: PublicLayout } = await import("@/app/(public)/layout");
const { default: HomePage } = await import("@/app/(public)/page");
const { encodeSession } = await import("@/lib/session");

beforeEach(() => {
  world.jar = new Map([["pw_session", encodeSession(Keypair.random().publicKey())]]);
  world.silent = false;
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOT_READ = "Bounties could not be read just now.";

/** What the page says about bounties when it could not read them: the truth, and the way to the full list. */
function expectHonestLanding(html: string) {
  expect(html).toContain("Find a bounty");
  expect(html).toContain(NOT_READ);
  expect(html).toContain('href="/explore"');
  expect(html).not.toMatch(/No bounty is live yet|0 open|Open now|The first payout lands here/);
}

/** `page`, once every wait of up to `ms` in it has run out. */
async function after(ms: number, page: () => Promise<unknown>): Promise<string> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let html: string | undefined;
  void page().then((tree) => (html = renderToStaticMarkup(tree as ReactElement)));
  await vi.advanceTimersByTimeAsync(ms);
  if (html === undefined) throw new Error(`still waiting after ${ms} ms`);
  return html;
}

describe("a database that cannot be read", () => {
  it("leaves the public pages their frame, shown as to a visitor", async () => {
    const html = renderToStaticMarkup((await PublicLayout({ children: createElement("p", null, "page body") })) as ReactElement);
    expect(html).toContain("page body");
    expect(html).not.toContain('href="/review"');
  });

  it("leaves the landing page", async () => {
    expectHonestLanding(renderToStaticMarkup((await HomePage()) as ReactElement));
  });
});

describe("a database that never answers", () => {
  beforeEach(() => {
    world.silent = true;
  });

  it("holds the landing page back for 4 seconds at most", async () => {
    expectHonestLanding(await after(4_000, HomePage));
  });

  it("holds the frame of a public page back for 3 seconds at most, shown as to a visitor", async () => {
    const html = await after(3_000, () => PublicLayout({ children: createElement("p", null, "page body") }));
    expect(html).toContain("page body");
    expect(html).not.toContain('href="/review"');
  });
});
