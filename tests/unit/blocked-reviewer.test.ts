import { Keypair } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, roleGrants, submissions } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * A block leaves a reviewer its role, so /review still opens with the whole
 * queue, while every decision it sends is refused. The page must say so before
 * the reviewer scores a post for nothing, as /campaigns does for a funder.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown }));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }),
}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }), usePathname: () => "/review" }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
});

const { default: ReviewPage } = await import("@/app/(workspace)/review/page");
const { default: FunderPage } = await import("@/app/(workspace)/campaigns/page");
const { decide } = await import("@/services/review");
const { encodeSession } = await import("@/lib/session");

const DAY = 86_400_000;
const REVIEWER = Keypair.random().publicKey();
const REASON = "Passed posts for a friend.";

let conn: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map([["pw_session", encodeSession(REVIEWER)]]);
  await conn.insert(roleGrants).values({ pubkey: REVIEWER, role: "reviewer" });
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: "launch", title: "Launch week", brief: "Post about the launch, with the link.", rewardAmount: "50", budget: "100",
    deadlineAt: new Date(Date.now() + 2 * DAY), fundedAt: new Date(Date.now() - DAY), funderPubkey: Keypair.random().publicKey(), disputeResolverPubkey: "G_DR",
  });
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: "G_C1", workUrl: "https://x.com/a/status/2064240374379446271", postId: "2064240374379446271" });
});
afterEach(async () => {
  await close();
});

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&rsquo;/g, "'").replace(/\s+/g, " ");
const reviewPage = async () => text(renderToStaticMarkup((await ReviewPage()) as ReactElement));
const funderPage = async () => text(renderToStaticMarkup((await FunderPage()) as ReactElement));
const block = () => conn.insert(accounts).values({ pubkey: REVIEWER, blockedAt: new Date(), blockedReason: REASON, blockedBy: "G_OPS" });

describe("/review for a blocked reviewer", () => {
  it("control: without a block the queue is there and nothing speaks of one", async () => {
    const page = await reviewPage();
    expect(page).toContain("Launch week");
    expect(page).not.toMatch(/blocked/i);
  });

  it("says that the wallet is blocked, and why, before a post is scored", async () => {
    await block();
    // What the server answers to the finished form, whatever it holds.
    await expect(decide({ submissionId: "sub_1" } as never, { pubkey: REVIEWER }, {} as never, conn)).rejects.toMatchObject({ code: "FORBIDDEN", message: "this wallet is blocked" });
    // The same wallet's Fund bounties page does say it.
    expect(await funderPage()).toContain(REASON);
    const page = await reviewPage();
    expect(page).toMatch(/blocked/i);
    expect(page).toContain(REASON);
  });
});
