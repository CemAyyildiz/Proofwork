import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { payouts } from "@/db/schema";
import type { BeforeSend } from "@/escrow/port";
import { TrustlessWorkAdapter } from "@/escrow/trustless-work/adapter";
import { TrustlessWorkClient } from "@/escrow/trustless-work/client";
import { txHashOf, txMaxTime } from "@/lib/tx";
import { contestOnNet, said, type Contest } from "./contest-on-net";
import { fakeFetch, type FakeReply } from "./fake-fetch";

/**
 * Giving a place takes three transactions: the prize is put on the escrow,
 * marked delivered, and approved. When the second or the third does not go
 * through, the first has landed and the place is given for good. The funder
 * must read that and press again, whatever Trustless Work answered: a status
 * FAILED, an HTTP error or nothing at all, when the step is sent or already
 * when it is built.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  await c.press("fund");
  await c.passed(1);
});
afterEach(() => c.leave());

const REFUSED = (status: number): FakeReply => ({ status, body: { message: "refused" }, headers: { "retry-after": "0" } });
/** What Trustless Work answers; null: the connection breaks. */
const SENT: Record<string, FakeReply | null> = { "a status FAILED": { status: 201, body: { status: "FAILED", message: "tx_failed" } }, "HTTP 400": REFUSED(400), "HTTP 429": REFUSED(429), "HTTP 503": REFUSED(503), nothing: null };
const BUILT: Record<string, FakeReply | null> = { "HTTP 400": REFUSED(400), "HTTP 429": REFUSED(429), "HTTP 503": REFUSED(503), nothing: null };
const STEPS = ["markDelivered", "approveMilestones"] as const;
const client = (reply: FakeReply | null) =>
  new TrustlessWorkClient("https://tw.test", "k".repeat(20), fakeFetch(() => {
    if (reply === null) throw new TypeError("fetch failed");
    return reply;
  }));
const cases = (answers: object) => Object.keys(answers).flatMap((answer) => STEPS.map((step) => ({ answer, step })));

/** What the app's own adapter throws when `send-transaction` answers `reply`. */
async function sentAndRefused(reply: FakeReply | null, xdr: string): Promise<never> {
  const adapter = new TrustlessWorkAdapter({
    client: client(reply), usdcIssuer: Keypair.random().publicKey(), platformAdmin: Keypair.random(), platformOps: Keypair.random(), networkPassphrase: Networks.TESTNET,
    deployer: { contractId: "C".padEnd(56, "A"), wasmHash: "00".repeat(32) }, chain: async () => { throw new Error("not read here"); },
  } as unknown as ConstructorParameters<typeof TrustlessWorkAdapter>[0]);
  await adapter.submit(xdr);
  throw new Error("the refusal was not noticed");
}
const envelope = () =>
  new TransactionBuilder(new Account(Keypair.random().publicKey(), "7"), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 120 } })
    .addOperation(Operation.manageData({ name: "step", value: "x" })).build().toXDR();

/** The prize is on the escrow and its place is given; the answer has to say so. */
async function readsWhatToDo(answer: string): Promise<void> {
  expect((await c.net.getEscrow(await c.contractId())).milestones).toHaveLength(2);
  expect(await c.conn.select().from(payouts)).toHaveLength(1);
  expect.soft(answer).not.toMatch(/nothing was changed/);
  expect(answer).toMatch(/is on the escrow, .*[Pp]ress again to go on from there$/);
}

describe("a prize that is on the escrow when the next step of its approval does not go through", () => {
  it.each(cases(SENT))("$step is sent and answered with $answer", async ({ answer, step }) => {
    vi.spyOn(c.net, step as "approveMilestones").mockImplementationOnce(async (...args: unknown[]) => {
      const xdr = envelope();
      await (args[2] as BeforeSend)(txHashOf(xdr), txMaxTime(xdr));
      return sentAndRefused(SENT[answer]!, xdr);
    });
    await readsWhatToDo(await said(c.approve(1)));
  });

  // 400: its own node does not show the new milestone yet. 429: ten prizes are 21 transactions, and all funders share 50 requests a minute.
  it.each(cases(BUILT))("$step is not even built: $answer", async ({ answer, step }) => {
    vi.spyOn(c.net, step as "approveMilestones").mockImplementationOnce(async () => {
      const at = { contractId: "C_1", milestoneIndex: "1" };
      const tw = client(BUILT[answer]!);
      if (step === "markDelivered") await tw.changeMilestoneStatus({ ...at, serviceProvider: "G_OPS", newStatus: "completed", newEvidence: "x" });
      else await tw.approveMilestone({ ...at, approver: "G_OPS" });
      throw new Error("the refusal was not noticed");
    });
    await readsWhatToDo(await said(c.approve(1)));
  });
});
