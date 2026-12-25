import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, submissions } from "@/db/schema";
import { canonicalJson, ledgerKey, type DecisionRecord } from "@/ledger/canonical";
import { makeTestDb } from "./db";

/** The public decision page: what it says is proven, what is not, and how two decisions on one post point at each other. */
const world = vi.hoisted(() => ({ conn: undefined as unknown }));
vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

const LEDGER = Keypair.random();
beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", LEDGER.secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
});

const { default: VerifyPage, generateMetadata } = await import("@/app/(public)/verify/[id]/page");
const { VerifyPlayground } = await import("@/components/landing/verify-playground");
const { SPIKE_RECORD } = await import("@/components/landing/evidence");

const REVIEWER = Keypair.random().publicKey();
const YES = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const NO = { ...YES, task_done: false, follows_brief: false, not_spam: false };
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

let conn: Db;
let close: () => Promise<void>;

async function addDecision(id: string, outcome: "PASS" | "FAIL", first: { id: string; hash: string } | null = null, columns: Partial<typeof decisions.$inferInsert> = {}): Promise<string> {
  const at = new Date(first ? "2026-12-13T10:00:00.000Z" : "2026-12-12T10:00:00.000Z");
  const record: DecisionRecord = {
    v: 2,
    rubric: "v2",
    submission: "abc123",
    campaign: "camp-1",
    reviewer: REVIEWER,
    outcome,
    reason: outcome === "PASS" ? "R00_PASS" : "R03_TASK",
    signals: outcome === "PASS" ? YES : NO,
    appealOf: first?.hash ?? null,
    decidedAt: at.toISOString(),
  };
  const json = canonicalJson(record);
  await conn.insert(decisions).values({
    id,
    submissionId: "sub_1",
    reviewerPubkey: REVIEWER,
    outcome,
    reasonCode: record.reason,
    signals: record.signals,
    note: "Did not show the product.",
    appealOf: first?.id ?? null,
    canonicalJson: json,
    decisionHash: sha(json),
    ledgerKey: ledgerKey("abc123", first !== null),
    txHash: (first ? "b" : "a").repeat(64),
    decidedAt: at,
    ...columns,
  });
  return sha(json);
}

const text = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|’/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");
const html = async (id: string) => renderToStaticMarkup((await VerifyPage({ params: Promise.resolve({ id }) })) as ReactElement);
const meta = (id: string) => generateMetadata({ params: Promise.resolve({ id }) });

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  await conn.insert(campaigns).values({
    id: "cmp_1",
    slug: "camp-1",
    title: "Launch week",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: new Date("2026-12-20T00:00:00Z"),
    funderPubkey: "G_FUNDER",
    disputeResolverPubkey: "G_DR",
  });
  await conn.insert(submissions).values({ id: "sub_1", shortId: "abc123", campaignId: "cmp_1", contributorPubkey: "G_C", workUrl: "https://x.com/deniz/status/1001", postId: "1001" });
});
afterEach(() => close());

describe("what /verify calls proven", () => {
  it("marks the note and the post link as kept by Proofwork, outside the hashed record", async () => {
    await addDecision("d1", "FAIL");
    const t = text(await html("d1"));
    expect(t).toContain("Reviewer's note · kept by Proofwork, not part of the hashed record");
    expect(t).toContain("Link kept by Proofwork, not part of the hashed record");
    expect(t).not.toContain("Reviewer's reason");
  });

  it("publishes the account decisions are sent from, in full", async () => {
    await addDecision("d1", "FAIL");
    const page = await html("d1");
    expect(text(page)).toContain(LEDGER.publicKey());
    expect(page).toContain(`/account/${LEDGER.publicKey()}`);
  });

  it("does not say on chain before the browser has read Stellar", async () => {
    await addDecision("d1", "FAIL");
    const t = text(await html("d1"));
    expect(t).not.toMatch(/● On Stellar/);
    expect(t).not.toMatch(/on[- ]chain/i);
    expect(t).not.toMatch(/from scratch/i);
    expect(t).not.toMatch(/Nothing is sent anywhere/i);
    expect(t).toContain("Read the transaction from Stellar");
  });

  it("raises no alarm when the page and the hashed record agree", async () => {
    await addDecision("d1", "FAIL");
    expect(text(await html("d1"))).not.toMatch(/differs from the hashed record/);
  });

  // Written wrong from the start: the database refuses to change a stored decision.
  it.each([
    [{ outcome: "PASS" as const }, "outcome"],
    [{ signals: YES, reviewerPubkey: "G_X", reasonCode: "R06_SPAM" as const, decidedAt: new Date(0) }, "reason, answers, reviewer, time"],
  ])("names %o", async (columns, named) => {
    await addDecision("d1", "FAIL", null, columns);
    expect(text(await html("d1"))).toContain(`This page differs from the hashed record in: ${named}.`);
  });
});

describe("a re-reviewed decision", () => {
  it("the first page says what the re-review did and links to it; the second links back", async () => {
    const hash = await addDecision("d1", "FAIL");
    expect(await html("d1")).not.toMatch(/re-review/i);
    await addDecision("d2", "PASS", { id: "d1", hash });
    const first = await html("d1");
    expect(text(first)).toContain("A re-review changed this to PASS");
    expect(first).toContain('href="/verify/d2"');
    const second = await html("d2");
    expect(text(second)).toContain("This is the re-review of an earlier decision, FAIL");
    expect(second).toContain('href="/verify/d1"');
    expect(text(second)).not.toMatch(/differs from the hashed record/);
  });

  it("says so when the re-review confirmed the first decision", async () => {
    const hash = await addDecision("d1", "FAIL");
    await addDecision("d2", "FAIL", { id: "d1", hash });
    expect(text(await html("d1"))).toContain("A re-review confirmed this FAIL");
  });

  it("notices a re-review that is not tied to the first record's hash", async () => {
    await addDecision("d1", "FAIL");
    await addDecision("d2", "PASS", { id: "d1", hash: "0".repeat(64) });
    expect(text(await html("d2"))).toMatch(/in: earlier decision\./);
  });
});

describe("the shared link of a decision", () => {
  it("names the outcome, the campaign and the day", async () => {
    const hash = await addDecision("d1", "FAIL");
    const first = await meta("d1");
    expect(first.title).toBe("FAIL · Launch week");
    expect(first.description).toMatch(/12 Dec 2026/);
    expect(first.openGraph).toMatchObject({ title: first.title, description: first.description });
    await addDecision("d2", "PASS", { id: "d1", hash });
    expect((await meta("d2")).title).toBe("PASS · Launch week");
    expect((await meta("d2")).title).not.toBe((await meta("d1")).title);
    expect((await meta("d1")).description).toMatch(/re-review changed it to PASS/);
  });

  it("stays general for an unknown decision and does not throw", async () => {
    expect((await meta("nope")).title).toBe("Decision record");
  });
});

describe("the check on the landing page", () => {
  it("does not call a value from Proofwork's database the memo on Stellar", () => {
    const t = text(renderToStaticMarkup(createElement(VerifyPlayground, { record: { canonicalJson: SPIKE_RECORD.canonicalJson, memoHash: SPIKE_RECORD.memoHash, txHash: SPIKE_RECORD.txHash, href: "#", accounts: [] } })));
    expect(t).not.toMatch(/Memo on Stellar/i);
    expect(t).not.toMatch(/on[- ]chain/i);
    expect(t).toMatch(/Recorded hash/);
  });
});
