import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { sealFor } from "@/components/hash-check";
import { readDecisionTx } from "@/components/onchain-read";
import { SPIKE_RECORD } from "@/components/landing/evidence";
import { NETWORKS } from "@/config/network";
import { checkOnChain, entryOf, onchainWords, type OnchainExpected, type OnchainRead } from "@/domain/onchain-check";
import { canonicalJson, decisionHash, ledgerKey, ledgerValue, type DecisionRecord } from "@/ledger/canonical";

/**
 * The check a visitor's browser makes against Stellar itself. Nothing here
 * reaches the network: Horizon's answers are written out by hand, in the
 * shape its /transactions endpoints return.
 */
const LEDGER = "GCWGOELY7A55VZHJFRZBKR7ZMKURNYPUF2K3KL37ESBB2P7MJTZNCCC3";
const OTHER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const TX = "ab".repeat(32);
const RECORD: DecisionRecord = {
  v: 2,
  rubric: "v2",
  submission: "abc123",
  campaign: "camp-1",
  reviewer: OTHER,
  outcome: "PASS",
  reason: "R00_PASS",
  signals: { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true },
  appealOf: null,
  decidedAt: "2026-12-12T10:00:00.000Z",
};
const JSON_TEXT = canonicalJson(RECORD);
const HASH = decisionHash(RECORD).toString("hex");
const PASSPHRASE = NETWORKS.mainnet.passphrase;
const b64 = (s: string | Buffer) => Buffer.from(s as string).toString("base64");

const expected: OnchainExpected = { txHash: TX, canonicalJson: JSON_TEXT, hash: HASH, accounts: [LEDGER], networkPassphrase: PASSPHRASE };

const transaction = { hash: TX, successful: true, memo_type: "hash", memo: b64(decisionHash(RECORD)), source_account: LEDGER, created_at: "2026-12-12T10:00:05Z" };
const set = { type: "manage_data", source_account: LEDGER, name: "pw:abc123", value: b64(ledgerValue(RECORD)) };
const remove = { type: "manage_data", source_account: LEDGER, name: "pw:abc123", value: "" };
const root = { network_passphrase: PASSPHRASE };

type Body = { root?: unknown; transaction?: unknown; operations?: unknown[]; status?: number };
/** A Horizon that answers with these bodies; `status` applies to the transaction. */
function horizon(b: Body = {}) {
  return vi.fn(async (url: string) => {
    const body = url.endsWith("/operations?limit=50")
      ? { _embedded: { records: b.operations ?? [set, remove] } }
      : url.includes("/transactions/")
        ? (b.transaction ?? transaction)
        : (b.root ?? root);
    const status = url.includes("/transactions/") ? (b.status ?? 200) : 200;
    return new Response(JSON.stringify(body), { status });
  });
}
const check = async (b: Body = {}, e: OnchainExpected = expected) => checkOnChain(e, await readDecisionTx("https://horizon.test", e.txHash, horizon(b)));

describe("the entry a record should have on Stellar", () => {
  it("is the key and value the ledger writer produces, for both record versions and a re-review", () => {
    expect(entryOf(JSON_TEXT, HASH)).toEqual({ key: ledgerKey("abc123", false), value: ledgerValue(RECORD).toString("utf8") });
    const again: DecisionRecord = { ...RECORD, appealOf: HASH };
    expect(entryOf(canonicalJson(again), decisionHash(again).toString("hex"))).toEqual({ key: ledgerKey("abc123", true), value: ledgerValue(again).toString("utf8") });
    expect(entryOf(SPIKE_RECORD.canonicalJson, SPIKE_RECORD.memoHash)).toEqual({ key: SPIKE_RECORD.ledgerKey, value: "v1|PASS|R00_PASS|6a72919fdfbd4426" });
  });

  it("is null for text that is not a decision record", () => {
    expect(entryOf("{}", HASH)).toBeNull();
    expect(entryOf("not json", HASH)).toBeNull();
  });
});

describe("checkOnChain", () => {
  it("matches a successful transaction with this memo, entry and sender on this network", async () => {
    expect(await check()).toEqual({ kind: "match", source: LEDGER, at: "2026-12-12T10:00:05Z" });
  });

  it("matches a decision from before the entry was removed in the same transaction", async () => {
    expect((await check({ operations: [set] })).kind).toBe("match");
  });

  it("names another memo", async () => {
    const r = await check({ transaction: { ...transaction, memo: b64(Buffer.alloc(32, 1)) } });
    expect(r).toMatchObject({ kind: "mismatch", problems: [expect.stringMatching(/memo/i)] });
    expect((await check({ transaction: { ...transaction, memo_type: "text", memo: HASH } })).kind).toBe("mismatch");
    expect((await check({ transaction: { ...transaction, memo_type: "none", memo: undefined } })).kind).toBe("mismatch");
  });

  it("names another sender, of the transaction or of the entry", async () => {
    const r = await check({ transaction: { ...transaction, source_account: OTHER } });
    expect(r).toMatchObject({ kind: "mismatch" });
    expect(JSON.stringify(r)).toContain(OTHER);
    expect((await check({ operations: [{ ...set, source_account: OTHER }, remove] })).kind).toBe("mismatch");
  });

  it("names a failed transaction", async () => {
    expect(await check({ transaction: { ...transaction, successful: false } })).toMatchObject({ kind: "mismatch", problems: [expect.stringMatching(/failed/i)] });
  });

  it("names a missing entry, another value and another key", async () => {
    expect((await check({ operations: [] })).kind).toBe("mismatch");
    expect((await check({ operations: [remove] })).kind).toBe("mismatch");
    expect((await check({ operations: [{ ...set, value: b64("v2|FAIL|R06_SPAM|0000000000000000") }] })).kind).toBe("mismatch");
    expect((await check({ operations: [{ ...set, name: "pw:other" }] })).kind).toBe("mismatch");
    // A second set of the same key would leave a reader with two answers.
    expect((await check({ operations: [set, { ...set, value: b64("v2|FAIL|R06_SPAM|0000000000000000") }] })).kind).toBe("mismatch");
  });

  it("names another network and another transaction", async () => {
    expect((await check({ root: { network_passphrase: NETWORKS.testnet.passphrase } })).kind).toBe("mismatch");
    expect((await check({ transaction: { ...transaction, hash: "cd".repeat(32) } })).kind).toBe("mismatch");
  });

  it("does not call it on chain when there is no published address to compare the sender with", async () => {
    const r = await check({}, { ...expected, accounts: [] });
    expect(r).toEqual({ kind: "sender-unknown", source: LEDGER, at: "2026-12-12T10:00:05Z" });
    expect(onchainWords(r).title).not.toMatch(/on chain/i);
  });

  it("tells no answer from a transaction Horizon does not have", async () => {
    const down: OnchainRead = await readDecisionTx("https://horizon.test", TX, async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(checkOnChain(expected, down)).toEqual({ kind: "no-answer" });
    expect((await check({ status: 503 })).kind).toBe("no-answer");
    expect((await check({ transaction: { nonsense: true } })).kind).toBe("no-answer");
    expect((await check({ status: 404 })).kind).toBe("not-found");
  });

  it("asks only the Horizon it was given, for this transaction", async () => {
    const h = horizon();
    await readDecisionTx("https://horizon.test", TX, h);
    expect(h.mock.calls.map((c) => c[0]).sort()).toEqual([`https://horizon.test/`, `https://horizon.test/transactions/${TX}`, `https://horizon.test/transactions/${TX}/operations?limit=50`]);
  });
});

describe("what the seal says", () => {
  it("says on chain only after Stellar answered and everything matched", () => {
    const at = "2026-12-12T10:00:05Z";
    const match = { kind: "match", source: LEDGER, at } as const;
    expect(sealFor(HASH, HASH, match)).toEqual({ tone: "pass", title: "On chain: Stellar carries this record" });
    expect(sealFor(HASH, HASH, { kind: "no-answer" })).toEqual({ tone: "pass", title: "Matches the recorded hash" });
    expect(sealFor(HASH, HASH, { kind: "not-found" })).toEqual({ tone: "pass", title: "Matches the recorded hash" });
    expect(sealFor(HASH, HASH, null)).toEqual({ tone: "pass", title: "Matches the recorded hash" });
    expect(sealFor(HASH, HASH, { kind: "mismatch", problems: ["x"] })).toEqual({ tone: "fail", title: "Stellar does not carry this record" });
    expect(sealFor(`${HASH.slice(0, -1)}x`, HASH, match)).toEqual({ tone: "fail", title: "Does not match the recorded hash" });
  });

  it("says that Horizon did not answer, and that the local check still stands", () => {
    expect(onchainWords({ kind: "no-answer" }).detail).toMatch(/did not answer/);
    expect(onchainWords({ kind: "no-answer" }).detail).toMatch(/hash above/);
  });
});
