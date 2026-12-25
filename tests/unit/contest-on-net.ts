import { eq } from "drizzle-orm";
import { vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, submissions } from "@/db/schema";
import { txHashOf } from "@/lib/tx";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { confirmRemainderReturn, prepareRemainderReturn } from "@/services/remainder-op";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";
import { Net } from "./walk-net";

/**
 * One contest of 100 USDC with prizes of 60 and 40, saved on the network of
 * `walk-net.ts`, and the buttons of its money: `prepare` is what a press asks
 * for, `confirm` what the page does with the signature, `press` both.
 *
 * It runs on a fake clock, so a test puts it away with `leave()`.
 */
export const FUNDER = "G_FUNDER";
export const RESOLVER = "G_DR";
export const CAMPAIGN = "cmp_w";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const funder = { pubkey: FUNDER };
const resolver = { pubkey: RESOLVER };
/** X finds every post: these tests are not about the look at X. */
const live: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });

export type Step = "deploy" | "fund" | "release" | "close" | "return";
type Handed = { opId: string; unsignedXdr: string };

export interface Contest {
  conn: Db;
  net: Net;
  campaign(): Promise<typeof campaigns.$inferSelect>;
  contractId(): Promise<string>;
  prepare(step: Step): Promise<Handed>;
  confirm(step: Step, op: Handed): Promise<unknown>;
  press(step: Step): Promise<unknown>;
  /** Post number `n` is in and has passed; the deadline is over. */
  passed(n?: number): Promise<void>;
  /** Gives post number `n` the place of the same number. */
  approve(n?: number): Promise<unknown>;
  leave(): Promise<void>;
}

export async function contestOnNet(): Promise<Contest> {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { db: conn, close } = await makeTestDb();
  const net = new Net();
  await conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "contest-1",
    title: "Contest",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "60",
    prizes: ["60", "40"],
    budget: "100",
    deadlineAt: new Date(Date.now() + 30 * 86_400_000),
    funderPubkey: FUNDER,
    disputeResolverPubkey: RESOLVER,
  });

  const campaign = async () => (await conn.select().from(campaigns))[0]!;
  const prepare = async (step: Step): Promise<Handed> => {
    switch (step) {
      case "deploy":
        return prepareDeploy(CAMPAIGN, actor, net, openGate(), conn);
      case "fund":
        return prepareFund(CAMPAIGN, actor, net, openGate(), conn);
      case "release": {
        const approved = await conn.select({ id: submissions.id }).from(submissions);
        return (await prepareReleaseOp(CAMPAIGN, approved.map((s) => s.id), funder, net, conn))[0]!;
      }
      case "close":
        return prepareClose(CAMPAIGN, funder, net, conn);
      case "return":
        return prepareRemainderReturn(CAMPAIGN, resolver, net, conn);
    }
  };
  const confirm = async (step: Step, op: Handed): Promise<unknown> => {
    const signed = { campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr };
    switch (step) {
      case "deploy":
        return confirmDeploy(signed, actor, net, LIMITS, conn);
      case "fund":
        return confirmFund(signed, actor, net, LIMITS, conn);
      case "release":
        return confirmReleaseOp(signed, funder, net, conn);
      case "close":
        return confirmClose(signed, funder, net, conn);
      case "return":
        return confirmRemainderReturn(signed, resolver, net, conn);
    }
  };
  return {
    conn,
    net,
    campaign,
    contractId: async () => (await campaign()).escrowContractId!,
    prepare,
    confirm,
    press: async (step) => confirm(step, await prepare(step)),
    async passed(n = 1) {
      await conn.insert(submissions).values({ id: `sub_${n}`, shortId: `s${n}`, campaignId: CAMPAIGN, contributorPubkey: `G_C${n}`, workUrl: `https://x.com/a/status/${n}`, status: "decided" });
      await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: `sub_${n}`, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:s${n}` });
      await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
    },
    approve: (n = 1) => approveWinners(CAMPAIGN, [{ submissionId: `sub_${n}`, place: n }], funder, net, conn, live),
    async leave() {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await close();
    },
  };
}

/** The hash of a transaction as it was handed to the wallet. */
export const hashOf = (op: { unsignedXdr: string }): string => txHashOf(op.unsignedXdr);

/** What the page is told: the words of the refusal, or `done`. */
export const said = (press: Promise<unknown>): Promise<string> => press.then(() => "done", (e: Error) => e.message);
