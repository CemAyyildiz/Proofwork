import { Account, Keypair, Networks, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { campaigns, escrowOps } from "@/db/schema";
import { horizonNumberRead, horizonTxLanded, horizonTxRead } from "@/escrow/horizon";
import { TrustlessWorkAdapter } from "@/escrow/trustless-work/adapter";
import { TrustlessWorkClient } from "@/escrow/trustless-work/client";
import { txHashOf, txNumber } from "@/lib/tx";
import { prepareOp, submitOp } from "@/services/escrow-ops";
import { makeTestDb } from "./db";
import { fakeFetch } from "./fake-fetch";

/**
 * A wallet's transaction can be taken into a ledger and fail there: the
 * contract or the token refuses what was still possible when it was built. The
 * network then keeps it as failed, uses up its sequence number, and will never
 * take it again. Horizon says so at once, so nothing has to be waited for.
 */
it("a step whose transaction failed on Stellar is prepared again at once", async () => {
  const { db: conn, close } = await makeTestDb();
  try {
    const funder = Keypair.random().publicKey();
    await conn.insert(campaigns).values({
      id: "cmp_1", slug: "camp-1", title: "Campaign", brief: "A brief long enough to pass validation.", rewardAmount: "10", budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: funder, disputeResolverPubkey: "G_DR",
    });

    /** The network: the funder's last used number, and the transactions Horizon has a record of. */
    let used = 41;
    const records = new Map<string, string>();
    const horizon = fakeFetch((url) => {
      if (url.includes(`/accounts/${funder}/transactions?`)) {
        const sent = [...records].reverse().map(([hash, xdr]) => ({ hash, successful: false, source_account: funder, source_account_sequence: txNumber(xdr).sequence }));
        return { status: 200, body: { _embedded: { records: sent } } };
      }
      const hash = /\/transactions\/([0-9a-f]{64})$/.exec(url)?.[1];
      if (hash === undefined) return { status: 200, body: { history_latest_ledger_closed_at: new Date().toISOString() } };
      const envelope = records.get(hash);
      return envelope ? { status: 200, body: { successful: false, envelope_xdr: envelope, created_at: new Date().toISOString() } } : { status: 404, body: {} };
    });
    const provider = fakeFetch((_url, init) => {
      const { signedXdr } = JSON.parse(String(init.body)) as { signedXdr: string };
      records.set(txHashOf(signedXdr), signedXdr);
      used += 1;
      return { status: 400, body: { message: "tx_failed" } };
    });
    const escrow = new TrustlessWorkAdapter({
      client: new TrustlessWorkClient("https://tw.test", "k".repeat(20), provider),
      usdcIssuer: Keypair.random().publicKey(),
      platformAdmin: Keypair.random(),
      platformOps: Keypair.random(),
      networkPassphrase: Networks.TESTNET,
      deployer: { contractId: StrKey.encodeContract(Buffer.alloc(32, 3)), wasmHash: "00".repeat(32) },
      chain: async () => {
        throw new Error("not read here");
      },
      txLanded: horizonTxLanded("https://horizon.test", { fetchImpl: horizon, retryMs: 1 }),
      txRead: horizonTxRead("https://horizon.test", horizon),
      numberRead: horizonNumberRead("https://horizon.test", horizon),
    });

    /** What the provider builds: the funder's next number, two minutes to live. */
    const build = async () => ({
      unsignedXdr: new TransactionBuilder(new Account(funder, String(used)), { fee: "100", networkPassphrase: Networks.TESTNET })
        .addOperation(Operation.manageData({ name: "step", value: String(used) }))
        .setTimeout(120)
        .build()
        .toXDR(),
    });
    const verify = async () => false;
    const prepare = () => prepareOp({ campaignId: "cmp_1", kind: "fund", keyParts: ["fund", "cmp_1"], build, verify, onConfirmed: async () => {} }, escrow, conn);

    const first = await prepare();
    await expect(submitOp({ campaignId: "cmp_1", opId: first.opId, signedXdr: first.unsignedXdr, expectedKind: "fund", verify }, escrow, conn)).rejects.toThrow();
    expect((await conn.select().from(escrowOps).where(eq(escrowOps.id, first.opId)))[0]).toMatchObject({ status: "failed" });

    // The funder fixes the cause and presses again. The first transaction is over: Horizon holds it as failed.
    await expect(prepare()).resolves.toMatchObject({ opId: first.opId });
  } finally {
    await close();
  }
});
