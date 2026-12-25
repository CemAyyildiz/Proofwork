import { isValidElement, type ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buttons, elements, hosts, screen, textOf } from "./drive";

/**
 * The first welcome step when the sign-in has ended under the open page. This
 * page has no header with a wallet button, so the step itself has to offer one
 * where it says that the wallet must be connected again.
 */
const world = vi.hoisted(() => ({ wallet: "GDXGQ7VJ2Y6XJ3KZ5L4M8N2P7R9S3T6U1W4X8Y2Z5A7B9C3D6EQR4F2A" }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }), usePathname: () => "/welcome" }));
vi.mock("next/link", () => ({ default: (p: { children?: unknown }) => p.children ?? null }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => ({ pubkey: world.wallet, roles: new Set() }) }));
vi.mock("@/services/profile", () => ({ getOwnProfile: async () => null }));
vi.mock("@/db/client", () => ({ db: null }));
vi.mock("@/services/moderation", () => ({ blockState: async () => null }));
vi.mock("@/services/x-account", () => ({ xAccountFor: async () => null }));
vi.mock("@/config/env", () => ({ env: {}, xConfig: () => null }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => true, WalletCancelled: class extends Error {} }));

const { default: WelcomePage } = await import("@/app/welcome/page");
const { NameStep } = await import("@/components/welcome/welcome-client");
const { signedOut } = await import("@/lib/signed-out");
const open = () => WelcomePage({ searchParams: Promise.resolve({ step: "name" }) });

beforeEach(() => {
  signedOut.set(false);
  vi.stubGlobal("fetch", async () => Response.json({ error: "UNAUTHENTICATED", message: "Your sign-in has ended. Connect your wallet again.", details: null }, { status: 401 }));
});
afterEach(() => vi.unstubAllGlobals());

it("offers the wallet button beside the reason, keeps what was typed, and drops both once signed in", async () => {
  const page = await open();
  const draw = screen(() => page, { effects: true });
  const field = () => hosts(draw()).find((h) => h.type === "input")!;
  (field().props["onChange"] as (e: unknown) => void)({ target: { value: "Ada" } });
  expect(buttons(draw())).not.toContain("Connect wallet");

  (hosts(draw()).find((h) => h.type === "form")!.props["onSubmit"] as (e: unknown) => void)({ preventDefault: () => undefined });
  await vi.waitFor(() => expect(buttons(draw())).toContain("Connect wallet"));
  expect(textOf(draw())).toContain("Your sign-in has ended. Connect your wallet again.");
  expect(field().props["value"]).toBe("Ada");

  // What a finished sign-in does (src/wallet/kit.ts, `login`).
  signedOut.set(false);
  expect(buttons(draw())).not.toContain("Connect wallet");
  expect(textOf(draw())).not.toContain("Your sign-in has ended");
  expect(field().props["value"]).toBe("Ada");
});

it("starts over with the other wallet's name when another one signs in", async () => {
  const step = (page: unknown) => {
    const found: ReactElement[] = [];
    const walk = (n: unknown): void => {
      if (Array.isArray(n)) return n.forEach(walk);
      if (!isValidElement(n)) return;
      if (n.type === NameStep) found.push(n);
      Object.values(n.props as object).forEach(walk);
    };
    walk(page);
    return found[0]!;
  };
  const before = step(await open());
  world.wallet = "GCDSL5MRXQ44BWITRLP23BUUKH3OA4ITCLYAMNDDASH4BGONXKWY2NX5";
  expect(step(await open()).key).not.toBe(before.key);
  expect(elements(await open()).length).toBeGreaterThan(0);
});
