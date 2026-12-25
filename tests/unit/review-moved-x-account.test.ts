import { Keypair } from "@stellar/stellar-sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ReviewCard } from "@/components/review-card";
import { emptyDraft, type ReviewItem } from "@/components/review-state";
import { campaigns, submissions } from "@/db/schema";
import { reviewQueue } from "@/services/review";
import { bindXAccount, unbindXAccount } from "@/services/x-account";
import { makeTestDb } from "./db";

vi.mock("server-only", () => ({}));

/**
 * The guide of the first question is open on every card and says what the app
 * has already checked. An X account may move from one wallet to another, and
 * then a note on the same card says so: the guide must not contradict it.
 */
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

const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("the card of a post whose X account was on another wallet before", () => {
  it("does not say that the X account is linked to no other wallet", async () => {
    const { db: conn, close } = await makeTestDb();
    try {
      const [first, second] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
      await conn.insert(campaigns).values({
        id: "cmp_1",
        slug: "camp-1",
        title: "Campaign",
        brief: "A brief long enough to pass validation.",
        rewardAmount: "10",
        prizes: ["10"],
        budget: "10",
        deadlineAt: new Date(Date.now() + 86_400_000),
        funderPubkey: "GFUNDER",
        disputeResolverPubkey: "GDISPUTE",
        escrowContractId: "C_1",
        fundedAt: new Date(),
      });
      // The person disconnects X on the first wallet, connects it to the second and enters with that one.
      await bindXAccount(first, "4242", conn);
      await unbindXAccount({ pubkey: first }, conn);
      await bindXAccount(second, "4242", conn);
      await conn.insert(submissions).values({ id: "sub_1", shortId: "s1aaaaaa", campaignId: "cmp_1", contributorPubkey: second, workUrl: "https://x.com/a/status/1841200000000000001", postId: "1841200000000000001", xUserId: "4242" });

      const queue = await reviewQueue({ pubkey: Keypair.random().publicKey() }, conn);
      const item = JSON.parse(JSON.stringify(queue[0])) as ReviewItem;
      const card = text(
        renderToStaticMarkup(
          createElement(ReviewCard, { item, draft: emptyDraft(), now: Date.now(), busy: false, error: null, onSignal: () => undefined, onDraft: () => undefined, onRecord: () => undefined }),
        ),
      );
      expect(card).toContain("This X account has been connected to 1 other wallet.");
      expect(card).toContain("Signal 1 · Account genuine");
      expect(card).toContain("no other wallet is connected to it now");
    } finally {
      await close();
    }
  });
});
