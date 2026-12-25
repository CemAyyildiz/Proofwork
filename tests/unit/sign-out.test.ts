import { Keypair } from "@stellar/stellar-sdk";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { makeTestDb } from "./db";
import { buttons, hosts, screen, tap, textOf } from "./drive";

/**
 * Signing out, from the header and from Settings, through the real wallet
 * layer and the real route. The route takes this browser's cookie before
 * anything that can fail, so from then on this browser is signed out; what may
 * be left is a sign-in on another device, and "Sign out on all devices"
 * promises to end those. When it could not, it says so.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, went: [] as string[], refreshed: 0, letGo: 0 }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
    // A browser drops a cookie set with no lifetime.
    set: (name: string, value: string, options?: { maxAge?: number }) => void (options?.maxAge === 0 ? world.jar.delete(name) : world.jar.set(name, value)),
  }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: (to: string) => void world.went.push(to), refresh: () => void world.refreshed++ }), usePathname: () => "/profile" }));
vi.mock("next/link", () => ({ default: (p: { children?: unknown }) => p.children ?? null }));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("@creit.tech/stellar-wallets-kit/sdk", () => ({ StellarWalletsKit: { init: () => undefined, disconnect: async () => void world.letGo++, selectedModule: { productId: "varial" } } }));
vi.mock("@creit.tech/stellar-wallets-kit/state", () => ({ selectedModuleId: { value: "varial" }, wcSessionPaths: { value: [] }, allowedWallets: { value: [] } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/varial", async () => ({ VARIAL_ID: "varial", VarialModule: (await import("./fake-wallets")).SilentWallet }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", async () => ({ xBullModule: (await import("./fake-wallets")).SilentWallet }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hana", async () => ({ HanaModule: (await import("./fake-wallets")).SilentWallet }));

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

const { encodeSession } = await import("@/lib/session");
const { signedOut } = await import("@/lib/signed-out");
const { sessionRevoked } = await import("@/services/sessions");
const logoutRoute = await import("@/app/api/auth/logout/route");
const { WalletButton } = await import("@/components/wallet-button");
const { SessionsSection } = await import("@/components/settings-panels");

const HOUR_MS = 3_600_000;
const COOKIE = "pw_session";
const down = new Proxy({}, { get: () => () => { throw new Error("connection refused"); } });

let conn: Db;
let close: () => Promise<void>;
let wallet: string;
/** Every request from another address, so the limiter starts empty for each. */
let address = 0;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  wallet = Keypair.random().publicKey();
  Object.assign(world, { conn, jar: new Map([[COOKIE, encodeSession(wallet, Date.now() - 1000)]]), went: [], refreshed: 0, letGo: 0 });
  signedOut.set(false);
  const ip = `203.0.113.${++address}`;
  vi.stubGlobal("fetch", (path: string, init: RequestInit) =>
    logoutRoute.POST(new Request(`https://proofwork.test${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), origin: "https://proofwork.test", "x-forwarded-for": ip } })),
  );
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await close();
});

/** The settings page under its header, as the visitor sees both. */
const page = () => screen(() => [createElement(WalletButton, { pubkey: wallet }), createElement(SessionsSection)]);
const alert = (drawn: ReturnType<ReturnType<typeof page>>) => hosts(drawn).filter((h) => h.props["role"] === "alert").map((h) => textOf(h.children).replace("×", "")).join(" ");
const settled = async (draw: ReturnType<typeof page>) => vi.waitFor(() => expect(textOf(draw())).not.toMatch(/Signing out…|Disconnecting…/));
/** The phone that was lost: signed in eight hours ago. */
const phoneIsOut = () => sessionRevoked(wallet, new Date(Date.now() - 8 * HOUR_MS), conn);

const LEFT = "This browser is signed out, but your other devices may still be signed in. Connect your wallet again and sign out on all devices once more.";

describe("sign out on all devices", () => {
  async function pressed() {
    const draw = page();
    tap(draw(), "Sign out on all devices");
    await vi.waitFor(() => expect(world.went.length > 0 || alert(draw()) !== "").toBe(true));
    return draw;
  }

  it("ends every sign-in of the wallet, then leaves the page", async () => {
    const draw = await pressed();
    expect(world.went).toEqual(["/"]);
    expect(alert(draw())).toBe("");
    expect(world.jar.has(COOKIE)).toBe(false);
    expect(await phoneIsOut()).toBe(true);
    expect(world.letGo).toBe(1);
  });

  it.each([
    ["ran out", () => encodeSession(wallet, Date.now() - 25 * HOUR_MS)],
    ["is gone", () => null],
  ])("in a tab whose own sign-in %s, says that the other devices are still signed in, and stays", async (_how, token) => {
    const cookie = token();
    world.jar = new Map(cookie ? [[COOKIE, cookie]] : []);
    const draw = await pressed();
    expect(alert(draw())).toBe("Your sign-in in this browser was already over, so your other devices were not signed out. Connect your wallet again and press this once more.");
    expect(world.went).toEqual([]);
    expect(buttons(draw())).toContain("Connect wallet");
    expect(await phoneIsOut()).toBe(false);
  });

  it("while the database is down: this browser is out, the others may not be, and it says both", async () => {
    world.conn = down;
    const draw = await pressed();
    expect(alert(draw())).toBe(LEFT);
    expect(world.jar.has(COOKIE)).toBe(false);
    expect(buttons(draw())).toContain("Connect wallet");
    // Pressed again without connecting, it does not claim more than the first time.
    world.conn = conn;
    tap(draw(), "Sign out on all devices");
    await vi.waitFor(() => expect(alert(draw())).toMatch(/was already over/));
    expect(await phoneIsOut()).toBe(false);
  });
});

describe("the header's Disconnect", () => {
  async function pressed() {
    const draw = page();
    tap(draw(), `Wallet ${wallet}`);
    tap(draw(), "Disconnect");
    await settled(draw);
    await vi.waitFor(() => expect(world.refreshed > 0 || alert(draw()) !== "").toBe(true));
    return draw;
  }

  it("signs out here and on the other devices", async () => {
    const draw = await pressed();
    expect(alert(draw())).toBe("");
    expect(world.refreshed).toBe(1);
    expect(await phoneIsOut()).toBe(true);
    expect(world.letGo).toBe(1);
  });

  it("has nothing to add when this browser's sign-in was over already", async () => {
    world.jar.clear();
    const draw = await pressed();
    expect(alert(draw())).toBe("");
    expect(world.letGo).toBe(1);
  });

  it("while the database is down: the header no longer shows the wallet as signed in, and the wallet is let go", async () => {
    world.conn = down;
    const draw = await pressed();
    expect(alert(draw())).toBe(LEFT);
    expect(buttons(draw())).toContain("Connect wallet");
    expect(buttons(draw())).not.toContain(`Wallet ${wallet}`);
    expect(world.letGo).toBe(1);
  });

  it.each([
    ["no answer came", async () => { throw new TypeError("Load failed"); }, "Proofwork did not answer. Check your connection."],
    ["the host answered with its own error page", async () => new Response("<html>Gateway Timeout</html>", { status: 504 }), "Proofwork could not answer (504), so this browser may still be signed in. Try again."],
  ])("when %s, this browser may still be signed in: the header stays, and so does the wallet", async (_what, fetched, said) => {
    vi.stubGlobal("fetch", fetched);
    const draw = await pressed();
    expect(alert(draw())).toBe(said);
    expect(buttons(draw())).toContain(`Wallet ${wallet}`);
    expect(world.letGo).toBe(0);
  });
});
