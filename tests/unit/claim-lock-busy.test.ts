import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerOf, MoneyCallError } from "@/components/money-call";
import type { Db } from "@/db/client";
import { campaigns, escrowOps } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { errorResponse } from "@/lib/http";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { confirmClose, prepareClose } from "@/services/payout";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * A signed step is claimed under an advisory lock before it is sent. When that
 * lock is not free in time nothing was sent, and the page must hear so:
 * otherwise it warns that the transaction may be on chain.
 */
const FUNDER = "G_FUNDER";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const CAMPAIGN = "cmp_w";

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  await conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "contest-1",
    title: "Contest",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "100",
    prizes: ["100"],
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: FUNDER,
    disputeResolverPubkey: "G_DR",
  });
});
afterEach(async () => close());

const signed = (op: { opId: string; unsignedXdr: string }) => ({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr });
const deploy = async () => signed(await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn));
const fund = async () => signed(await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn));

/** The same database, whose advisory lock another request holds past `lock_timeout`. */
const lockHeld = (): Db =>
  new Proxy(conn, {
    get(t, prop) {
      if (prop === "transaction") return async () => Promise.reject(new Error("query failed", { cause: Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }) }));
      const value = Reflect.get(t, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(t) : value;
    },
  });

/** What the page makes of the refusal, as the route answers it. */
async function answered(call: Promise<unknown>): Promise<{ status: number; answer: string }> {
  const e = await call.then(() => null, (x: unknown) => x);
  const res = errorResponse(e, new Request("https://app.test/api/campaigns/x/escrow", { method: "POST" }));
  const body = (await res.json()) as { message: string; details?: Record<string, unknown> };
  return { status: res.status, answer: answerOf(new MoneyCallError(body.message, res.status, body.details ?? {})) };
}

describe("a signed step that could not be claimed because its lock was busy", () => {
  it.each([
    ["deploy", async () => {
      const op = await deploy();
      return () => confirmDeploy(op, actor, escrow, LIMITS, lockHeld());
    }],
    ["fund", async () => {
      await confirmDeploy(await deploy(), actor, escrow, LIMITS, conn);
      const op = await fund();
      return () => confirmFund(op, actor, escrow, LIMITS, lockHeld());
    }],
    ["close", async () => {
      await confirmDeploy(await deploy(), actor, escrow, LIMITS, conn);
      await confirmFund(await fund(), actor, escrow, LIMITS, conn);
      const op = signed(await prepareClose(CAMPAIGN, actor, escrow, conn));
      return () => confirmClose(op, actor, escrow, lockHeld());
    }],
  ])("is said not to have been sent: %s", async (_step, ready) => {
    const press = await ready();
    const sent = escrow.submits;
    expect(await answered(press())).toEqual({ status: 503, answer: "not-sent" });
    expect(escrow.submits).toBe(sent);
    expect(await conn.select().from(escrowOps).where(eq(escrowOps.status, "submitted"))).toEqual([]);
  });
});
