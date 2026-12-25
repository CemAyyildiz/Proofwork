import { Keypair } from "@stellar/stellar-sdk";
import { createElement, type ReactElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Db } from "@/db/client";
import { makeTestDb } from "./db";
import { hosts, screen, tap, textOf } from "./drive";

/**
 * Somebody with two wallets. A page is open for the first one; in another tab
 * they sign out and sign in with the second. The tabs share the cookie, so
 * what the first tab sends, still drawn for the first wallet, reaches the
 * server as the second one. It must not be done to the second wallet.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, sent: [] as Request[], whileSigning: () => {} }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
    set: (name: string, value: string, options?: { maxAge?: number }) => void (options?.maxAge === 0 ? world.jar.delete(name) : world.jar.set(name, value)),
  }),
}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }), usePathname: () => "/profile" }));
vi.mock("next/link", () => ({ default: (p: { children?: unknown }) => p.children ?? null }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => true, signTransaction: async () => (world.whileSigning(), "signed"), WalletCancelled: class extends Error {} }));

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
const { pageWallet } = await import("@/lib/page-wallet");
const { signedOut } = await import("@/lib/signed-out");
const { recordSignIn } = await import("@/services/auth");
const { sessionRevoked } = await import("@/services/sessions");
const { getOwnProfile, saveProfile } = await import("@/services/profile");
const { bindXAccount, xAccountFor } = await import("@/services/x-account");
const { jsonRoute } = await import("@/lib/http");
const routes: Record<string, (req: Request) => Promise<Response>> = {
  "/api/profile": (await import("@/app/api/profile/route")).PUT,
  "/api/profile/erase": (await import("@/app/api/profile/erase/route")).POST,
  "/api/x/disconnect": (await import("@/app/api/x/disconnect/route")).POST,
  "/api/me/export": (await import("@/app/api/me/export/route")).GET,
  "/api/auth/logout": (await import("@/app/api/auth/logout/route")).POST,
  // Stands for the route of the money steps: only a request that passes the checks of `jsonRoute` gets to it.
  "/api/campaigns/cmp_1/escrow": jsonRoute(z.looseObject({}), async () => ({ opId: "op_1", unsignedXdr: "xdr" })),
};
const { WalletButton } = await import("@/components/wallet-button");
const { ProfileForm } = await import("@/components/profile-form");
const { DataSection } = await import("@/components/settings-panels");
const { XAccountSection } = await import("@/components/x-account-section");
const { NameStep } = await import("@/components/welcome/welcome-client");
const { SignedOut } = await import("@/components/signed-out");
const { EscrowActions } = await import("@/components/escrow-actions");

const REFUSED = "This page was opened with another wallet than the one signed in to this browser now. Reload it, then try again.";
const EMPTY = { bio: "", telegram: "", country: "", city: "" };

let conn: Db;
let close: () => Promise<void>;
let first: string;
let second: string;
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.sent = [];
  [first, second] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  await recordSignIn(second);
  await saveProfile({ displayName: "Bea", bio: "Funds small bounties." }, { pubkey: second });
  await bindXAccount(second, "4242", conn);
  // The other tab has signed in with the second wallet since.
  world.jar = new Map([["pw_session", encodeSession(second, Date.now() - 1000)]]);
  pageWallet.set(null);
  vi.stubGlobal("window", { location: { assign: () => undefined } });
  vi.stubGlobal("document", { getElementById: () => null });
  vi.stubGlobal("FormData", class { get = (k: string) => (k === "displayName" ? "Ada" : ""); });
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
    const req = new Request(`https://proofwork.test${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), origin: "https://proofwork.test" } });
    world.sent.push(req);
    return routes[path]!(req);
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await close();
});

/** The first wallet's page: its header, and one section below it. */
function open(section: () => ReactElement): ReturnType<typeof screen> {
  const draw = screen(() => [createElement(WalletButton, { pubkey: first }), section()], { effects: true });
  draw();
  return draw;
}
const alert = (draw: ReturnType<typeof screen>) => hosts(draw()).filter((h) => h.props["role"] === "alert").map((h) => textOf(h.children)).join(" ");
const send = (draw: ReturnType<typeof screen>) => (hosts(draw()).find((h) => h.type === "form")!.props["onSubmit"] as (e: unknown) => void)({ preventDefault: () => undefined, currentTarget: {} });

describe("in a tab that still shows the first wallet, while the browser is signed in with the second", () => {
  it.each([
    ["saving the profile", () => createElement(ProfileForm, { pubkey: first, saved: true, countries: [], initial: { displayName: "Ada", ...EMPTY } }), send],
    ["saving the name on /welcome", () => createElement(NameStep, { pubkey: first, next: "/", asked: false, xConnected: false, initial: { displayName: "Ada", ...EMPTY } }), send],
    ["erasing the profile", () => createElement(DataSection, { erased: false }), (draw: ReturnType<typeof screen>) => (tap(draw(), "Erase profile"), tap(draw(), "Erase profile fields"))],
    ["disconnecting X", () => createElement(XAccountSection, { wallet: first, connectedSince: "1 Dec", available: true, notice: null }), (draw: ReturnType<typeof screen>) => (tap(draw(), "Disconnect"), tap(draw(), "Disconnect X"))],
    ["downloading the data", () => createElement(DataSection, { erased: false }), (draw: ReturnType<typeof screen>) => tap(draw(), "Download your data")],
  ])("%s is refused, and says why", async (_what, section, act) => {
    const draw = open(section);
    act(draw);
    await vi.waitFor(() => expect(alert(draw)).toBe(REFUSED));
    expect(await getOwnProfile(second)).toMatchObject({ displayName: "Bea", bio: "Funds small bounties." });
    expect(await xAccountFor(second)).not.toBeNull();
  });

  it("saving is refused as well when the first wallet's sign-in had ended before and was renewed on the page itself", async () => {
    // The header stays when the page below it changes.
    let below = createElement(SignedOut, { key: "out" }) as ReactElement;
    const draw = open(() => below);
    // What a finished sign-in does (src/wallet/kit.ts, `login`), and the page that follows it.
    signedOut.set(false);
    below = createElement(ProfileForm, { key: "form", pubkey: first, saved: true, countries: [], initial: { displayName: "Ada", ...EMPTY } });
    send(draw);
    await vi.waitFor(() => expect(alert(draw)).toBe(REFUSED));
    expect(await getOwnProfile(second)).toMatchObject({ displayName: "Bea", bio: "Funds small bounties." });
  });

  it("a step that was being signed when the other tab signed in was not sent, and the page says so", async () => {
    world.jar.set("pw_session", encodeSession(first));
    world.whileSigning = () => void world.jar.set("pw_session", encodeSession(second));
    const draw = open(() => createElement(EscrowActions, { campaignId: "cmp_1", funderPubkey: first, stage: "deployed" }));
    tap(draw(), "2 · Fund budget");
    await vi.waitFor(() => expect(alert(draw)).toBe(`${REFUSED} Nothing was sent.`));
  });

  it("the same page, reloaded for the second wallet, saves", async () => {
    const draw = screen(() => [createElement(WalletButton, { pubkey: second }), createElement(ProfileForm, { pubkey: second, saved: true, countries: [], initial: { displayName: "Ada", ...EMPTY } })], { effects: true });
    draw();
    send(draw);
    await vi.waitFor(async () => expect((await getOwnProfile(second))?.displayName).toBe("Ada"));
  });

  it("signing out signs this browser out, but does not end the second wallet's other sign-ins, nor claim that it ended the first's", async () => {
    open(() => createElement(DataSection, { erased: false }));
    const { fetchOrSay } = await import("@/lib/send-json");
    const res = await fetchOrSay("/api/auth/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(await res.json()).toEqual({ ok: true, everywhere: false });
    expect(world.jar.size).toBe(0);
    expect(await sessionRevoked(second, new Date(Date.now() - 3_600_000), conn)).toBe(false);
  });
});

describe("a page that shows no wallet", () => {
  it("names none, so a script or a page without a header is not refused", async () => {
    const { sendJson } = await import("@/lib/send-json");
    await sendJson("/api/profile", { displayName: "Cem", ...EMPTY }, { method: "PUT" });
    expect(world.sent[0]!.headers.has("x-page-wallet")).toBe(false);
    expect((await getOwnProfile(second))?.displayName).toBe("Cem");
  });

  it("names none after the header has lost its wallet either: the page a menu link brings below it is the second wallet's", async () => {
    let shown: string | null = first;
    const draw = screen(() => [createElement(WalletButton, { pubkey: shown }), createElement(ProfileForm, { pubkey: second, saved: true, countries: [], initial: { displayName: "Ada", ...EMPTY } })], { effects: true });
    draw();
    shown = null;
    draw();
    send(draw);
    await vi.waitFor(async () => expect((await getOwnProfile(second))?.displayName).toBe("Ada"));
  });
});
