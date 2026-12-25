import { Keypair } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, escrowOps } from "@/db/schema";
import { makeTestDb } from "./db";

/** The public page of a campaign whose escrow never got its budget and never will: abandoned by the funder, or past its deadline. And of one whose budget may be there without a record. */
const world = vi.hoisted(() => ({ conn: undefined as unknown }));
vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({ get db() { return world.conn; } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  redirect: () => { throw new Error("NEXT_REDIRECT"); },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));
beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
});
const { default: CampaignPage } = await import("@/app/(public)/c/[slug]/page");

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY);
let conn: Db;
let close: () => Promise<void>;
beforeEach(async () => { ({ db: conn, close } = await makeTestDb()); world.conn = conn; });
afterEach(async () => close());
const plain = (el: ReactElement) => renderToStaticMarkup(el).replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1");
const view = async () => plain((await CampaignPage({ params: Promise.resolve({ slug: "launch" }), searchParams: Promise.resolve({}) })) as ReactElement);
async function page(over: Partial<typeof campaigns.$inferInsert>, fundSent = false): Promise<string> {
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: "launch", title: "Launch week", brief: "Post about the launch, with the link.", rewardAmount: "50", prizes: ["50", "30", "20"], budget: "100",
    deadlineAt: at(2), fundedAt: null, funderPubkey: Keypair.random().publicKey(), disputeResolverPubkey: "G_DR", ...over,
  });
  if (fundSent) await conn.insert(escrowOps).values({ id: "op_fund", campaignId: "cmp_1", kind: "fund", idempotencyKey: "k_fund", payload: {}, status: "submitted", error: "no answer" });
  return view();
}
const ESCROW = "C".padEnd(56, "A");

describe("a campaign abandoned before it was funded", () => {
  it("does not say that it still opens once it is funded", async () => {
    const text = await page({ escrowContractId: ESCROW, closedAt: at(-0.5) });
    expect(text).toContain("This campaign is closed.");
    for (const untrue of ["Not funded yet", "once funded", "not in escrow yet", "Opens when funded", "In escrow Not yet"]) expect.soft(text, untrue).not.toContain(untrue);
  });
});

describe("a draft whose deadline passed unfunded", () => {
  it("does not ask who submitted, or promise prizes from an escrow that was never funded", async () => {
    const text = await page({ deadlineAt: at(-1) });
    expect(text).toContain("never put in escrow");
    for (const untrue of ["In escrow Not yet", "Submitted a post here?", "Prizes go out once the funder picks the winners"]) expect.soft(text, untrue).not.toContain(untrue);
  });

  it("says that no escrow came before the deadline, where a draft with time left says not yet", async () => {
    const text = await page({ deadlineAt: at(-1) });
    expect(text).toContain("Never funded No escrow was ever deployed for this campaign.");
    expect(text).not.toContain("Not funded yet");

    await conn.update(campaigns).set({ deadlineAt: at(1) });
    const draft = await view();
    expect(draft).toContain("Not funded yet The funder has not deployed the escrow for this campaign.");
    expect(draft).not.toContain("Never funded");
  });
});

describe("a campaign whose fund was sent and is not recorded", () => {
  it.each([["before", at(2)], ["after", at(-1)]])("does not say %s its deadline that the budget is not in escrow: nobody knows yet", async (_when, deadlineAt) => {
    const text = await page({ escrowContractId: ESCROW, deadlineAt }, true);
    expect(text).toContain("100 USDC budget · sent to escrow, not recorded yet");
    for (const untrue of ["not in escrow yet", "never put in escrow", "never funded", "In escrow Not yet", "Funded Never"]) expect.soft(text, untrue).not.toContain(untrue);
  });
});
