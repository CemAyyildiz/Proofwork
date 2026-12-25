import { Keypair } from "@stellar/stellar-sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, payouts, submissions } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * Disconnecting X is refused in more cases than "in review or awaiting payout":
 * also for a failed post whose one re-review was not asked, and for a passed
 * post that got no place, both until the funder closes the campaign. The
 * refusal and the texts that announce it must name those cases, so that the
 * person knows why, and what ends it. A blocked wallet cannot disconnect at
 * all, which /data leaves out of "How to erase it".
 */
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
});

const { bindXAccount, unbindXAccount } = await import("@/services/x-account");
const { mySubmissions } = await import("@/services/my-submissions");
const { submissionStateLabel } = await import("@/domain/submission-state");
const { XAccountSection } = await import("@/components/x-account-section");
const { default: DataPage } = await import("@/app/(public)/data/page");

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY);
const ME = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const H = "a".repeat(64);

let conn: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  await conn.insert(campaigns).values({
    id: "cmp_1",
    slug: "contest",
    title: "Contest",
    brief: "Post about the launch, with the link.",
    rewardAmount: "50",
    prizes: ["50"],
    budget: "50",
    deadlineAt: at(-1),
    fundedAt: at(-3),
    funderPubkey: "G_FUNDER",
    disputeResolverPubkey: "G_DR",
  });
  await bindXAccount(ME, "111", conn);
});
afterEach(async () => {
  await close();
});

async function submission(id: string, pubkey: string, status: "pending" | "decided" | "rejected", outcome: "PASS" | "FAIL" | null) {
  const post = `20642403743794462${id.length}${id.charCodeAt(0)}`;
  await conn.insert(submissions).values({ id, shortId: id, campaignId: "cmp_1", contributorPubkey: pubkey, workUrl: `https://x.com/a/status/${post}`, postId: post, xUserId: pubkey === ME ? "111" : "222", status });
  if (outcome === null) return;
  await conn.insert(decisions).values({
    id: `dec_${id}`, submissionId: id, reviewerPubkey: "G_REV", outcome, reasonCode: outcome === "PASS" ? "R00_PASS" : "R03_TASK",
    signals: {}, note: "note", canonicalJson: "{}", decisionHash: `h_${id}`, ledgerKey: `pw:${id}`, txHash: H,
  });
}

/** The message a refused disconnect answers with, which the settings page shows as it is. */
const refusal = () => unbindXAccount({ pubkey: ME }, conn).then(() => "disconnected", (e: Error) => e.message);
/** The word My submissions has for the same post. */
const label = async () => submissionStateLabel((await mySubmissions(ME, conn)).map((r) => r.state)[0] ?? { kind: "in-review" });

describe("why X cannot be disconnected", () => {
  it("control: a post in review is called that", async () => {
    await submission("a", ME, "pending", null);
    expect(await label()).toBe("In review");
    expect(await refusal()).toMatch(/in review/i);
  });

  it("a failed post is named as one whose re-review is still open", async () => {
    await submission("a", ME, "rejected", "FAIL");
    expect(await label()).toBe("Not passed");
    const message = await refusal();
    expect(message).not.toBe("disconnected");
    expect(message).toMatch(/re-review/i);
  });

  it("a passed post that was not selected is told that the campaign has to close first", async () => {
    await submission("a", ME, "decided", "PASS");
    await submission("b", OTHER, "decided", "PASS");
    await conn.insert(payouts).values({ id: "pay_1", submissionId: "b", milestoneIndex: 1, amount: "50", place: 1, status: "approved" });
    expect(await label()).toBe("Not selected");
    const message = await refusal();
    expect(message).not.toBe("disconnected");
    expect(message).toMatch(/clos/i);
  });

  it("Settings and /data name the case of a failed post too", async () => {
    const settings = renderToStaticMarkup(createElement(XAccountSection, { wallet: "G_ME", connectedSince: "24 December 2026", available: true, notice: null }));
    expect.soft(settings).toMatch(/in review/i);
    expect.soft(settings).toMatch(/re-review/i);
    const data = renderToStaticMarkup(await DataPage());
    const row = data.slice(data.indexOf("X account numeric ID"), data.indexOf("The connection history stays."));
    expect.soft(row).toMatch(/in review/i);
    expect.soft(row).toMatch(/re-review/i);
  });

  it("/data says that a blocked wallet cannot erase its X account", async () => {
    await conn.insert(accounts).values({ pubkey: ME, blockedAt: new Date(), blockedReason: "spam ring", blockedBy: "G_OPS" });
    expect(await refusal()).toMatch(/blocked/i);
    const data = renderToStaticMarkup(await DataPage());
    const row = data.slice(data.indexOf("X account numeric ID"), data.indexOf("The connection history stays."));
    expect(row).toMatch(/blocked/i);
  });
});
