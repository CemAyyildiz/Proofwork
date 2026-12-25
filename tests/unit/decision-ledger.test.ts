import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { Account, BadResponseError, Horizon, Keypair, Networks, NotFoundError, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decisionHash, ledgerValue, type DecisionRecord } from "@/ledger/canonical";
import {
  DECISION_FEE_STROOPS,
  DECISION_MIN_FREE_STROOPS,
  DECISION_TX_TIMEOUT_S,
  DecisionPendingError,
  DecisionRejectedError,
  ENVELOPE_EXPIRY_MARGIN_MS,
  freeXlmStroops,
  HorizonDecisionLedger,
} from "@/ledger/decision-ledger";

const ALL_PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };

const record: DecisionRecord = {
  v: 2,
  rubric: "v2",
  submission: "abc123",
  campaign: "camp-1",
  reviewer: "GREVIEWER",
  outcome: "PASS",
  reason: "R00_PASS",
  signals: ALL_PASS,
  appealOf: null,
  decidedAt: "2026-11-23T10:00:00.000Z",
};

/** The parts of Horizon.Server the ledger calls, answering from memory. */
class StubHorizon {
  readonly submitted: Transaction[] = [];
  loadAccountError: unknown = null;
  submitError: unknown = null;
  lookup: (hash: string) => Promise<{ successful: boolean }> = async () => {
    throw new NotFoundError("Not Found", { status: 404 });
  };
  /** When Horizon's newest ledger closed (ms); null: its answer does not say. */
  newestLedgerAt: number | null = Date.now();
  /** What a lookup asked, in order. */
  readonly calls: Array<"root" | "lookup"> = [];
  seq = 100n;
  /** What Horizon reports for the account besides its sequence. */
  xlm = "100.0000000";
  subentries = 0;

  async loadAccount(id: string): Promise<Account> {
    if (this.loadAccountError) throw this.loadAccountError;
    return Object.assign(new Account(id, String(this.seq)), {
      subentry_count: this.subentries,
      balances: [{ asset_type: "native", balance: this.xlm, selling_liabilities: "0.0000000" }],
    });
  }

  async submitTransaction(tx: Transaction): Promise<{ hash: string }> {
    this.submitted.push(tx);
    if (this.submitError) throw this.submitError;
    return { hash: tx.hash().toString("hex") };
  }

  async root(): Promise<{ history_latest_ledger_closed_at?: string }> {
    this.calls.push("root");
    return this.newestLedgerAt === null ? {} : { history_latest_ledger_closed_at: new Date(this.newestLedgerAt).toISOString() };
  }

  transactions() {
    return {
      transaction: (hash: string) => ({
        call: () => {
          this.calls.push("lookup");
          return this.lookup(hash);
        },
      }),
    };
  }
}

let horizon: StubHorizon;
let ledger: HorizonDecisionLedger;
const secret = Keypair.random().secret();

beforeEach(() => {
  horizon = new StubHorizon();
  ledger = new HorizonDecisionLedger({
    horizonUrl: "https://horizon.invalid",
    ledgerSecret: secret,
    networkPassphrase: Networks.TESTNET,
    server: horizon as unknown as Horizon.Server,
  });
});

/** An HTTP client error as the SDK passes it through: the body under `response.data`. */
function httpError(status: number, data: unknown): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}
const rejectedBody = (tx: string, ops: string[] = []) => ({ status: 400, title: "Transaction Failed", extras: { result_codes: { transaction: tx, operations: ops } } });

describe("the decision transaction", () => {
  it("carries memo hash = decisionHash(record), one manage_data pw:<id> with the v2 value, and the fee policy", async () => {
    const before = Math.floor(Date.now() / 1000);
    const signed = await ledger.sign(record);
    await ledger.submit(signed);

    expect(horizon.submitted).toHaveLength(1);
    const tx = horizon.submitted[0] as Transaction;
    expect(tx.hash().toString("hex")).toBe(signed.txHash);
    expect(tx.toEnvelope().toXDR("base64")).toBe(signed.envelopeXdr);
    expect(tx.memo.type).toBe("hash");
    expect(Buffer.from(tx.memo.value as Buffer).equals(decisionHash(record))).toBe(true);
    // Set, then removed in the same transaction: the record stays in the transaction, no entry stays on the account.
    expect(tx.operations).toHaveLength(2);
    const [op, removal] = tx.operations;
    expect(op).toMatchObject({ type: "manageData", name: "pw:abc123" });
    const value = op?.type === "manageData" ? op.value : undefined;
    expect(value?.toString("utf8")).toBe(ledgerValue(record).toString("utf8"));
    expect(value?.toString("utf8")).toMatch(/^v2\|PASS\|R00_PASS\|[0-9a-f]{16}$/);
    expect(removal).toMatchObject({ type: "manageData", name: "pw:abc123" });
    expect(removal?.type === "manageData" ? removal.value : "kept").toBeUndefined();
    expect(tx.fee).toBe(String(Number(DECISION_FEE_STROOPS) * 2));
    expect(tx.source).toBe(ledger.publicKey);
    const maxTime = Number(tx.timeBounds?.maxTime);
    expect(maxTime).toBeGreaterThanOrEqual(before + DECISION_TX_TIMEOUT_S);
    expect(maxTime).toBeLessThanOrEqual(before + DECISION_TX_TIMEOUT_S + 5);
    expect(signed.expiresAt.getTime()).toBe(maxTime * 1000);
  });

  it("keys a re-review pw:<id>:a1", async () => {
    const signed = await ledger.sign({ ...record, appealOf: "ab".repeat(32), outcome: "FAIL", reason: "R06_SPAM", signals: { ...ALL_PASS, not_spam: false, task_done: false, content_original: false } });
    const tx = TransactionBuilder.fromXDR(signed.envelopeXdr, Networks.TESTNET) as Transaction;
    expect(tx.operations[0]).toMatchObject({ type: "manageData", name: "pw:abc123:a1" });
    expect(tx.operations[1]).toMatchObject({ type: "manageData", name: "pw:abc123:a1" });
  });

  it("signing sends nothing, and the same envelope is what gets sent", async () => {
    const signed = await ledger.sign(record);
    expect(horizon.submitted).toEqual([]);
    await ledger.submit(signed);
    await ledger.submit(signed);
    expect(horizon.submitted.map((t) => t.hash().toString("hex"))).toEqual([signed.txHash, signed.txHash]);
  });
});

describe("the ledger account's free XLM", () => {
  it("is the balance less (2 + subentries + sponsoring − sponsored) reserves and selling liabilities", () => {
    const balances = [{ asset_type: "native", balance: "10.0000000", selling_liabilities: "1.0000000" }];
    expect(freeXlmStroops({ subentry_count: 3, num_sponsoring: 1, num_sponsored: 2, balances })).toBe(10n * 10_000_000n - 10_000_000n - 4n * 5_000_000n);
    expect(freeXlmStroops({ balances })).toBeNull();
  });

  it("below one reserve plus the fee, the decision is refused before anything is signed or sent", async () => {
    // 2 base reserves locked by an account with no subentries; 0.5 XLM free is short by the fee.
    horizon.xlm = "1.5000000";
    await expect(ledger.sign(record)).rejects.toMatchObject({ code: "LEDGER", message: expect.stringContaining("top it up") });
    expect(horizon.submitted).toEqual([]);
    horizon.xlm = "1.5200000";
    await expect(ledger.sign(record)).resolves.toMatchObject({ txHash: expect.any(String) });
    expect(DECISION_MIN_FREE_STROOPS).toBe(5_020_000n);
  });

  it("an account already at many old entries pays their reserves first", async () => {
    horizon.xlm = "100.0000000";
    horizon.subentries = 197; // 199 reserves = 99.5 XLM locked, 0.5 XLM free: short by the fee
    await expect(ledger.sign(record)).rejects.toMatchObject({ code: "LEDGER" });
  });
});

describe("serializing sign and submit", () => {
  it("runs the work inside the lock it was given, one call at a time", async () => {
    const order: string[] = [];
    const locked = new HorizonDecisionLedger({
      horizonUrl: "https://horizon.invalid",
      ledgerSecret: secret,
      networkPassphrase: Networks.TESTNET,
      server: horizon as unknown as Horizon.Server,
      lock: async (fn) => {
        order.push("lock");
        try {
          return await fn();
        } finally {
          order.push("unlock");
        }
      },
    });
    await locked.commit(record);
    expect(order).toEqual(["lock", "unlock"]);
    expect(horizon.submitted).toHaveLength(1);
  });

  it("without a lock given, two commits in this process never overlap", async () => {
    let inside = 0;
    let most = 0;
    const submit = horizon.submitTransaction.bind(horizon);
    horizon.submitTransaction = async (tx: Transaction) => {
      inside++;
      most = Math.max(most, inside);
      await new Promise((r) => setTimeout(r, 5));
      inside--;
      return submit(tx);
    };
    await Promise.all([ledger.commit(record), ledger.commit({ ...record, submission: "def456" })]);
    expect(most).toBe(1);
  });
});

describe("a Horizon that takes the connection and never answers", () => {
  let silent: Server;
  let url: string;
  const open = new Set<Socket>();
  beforeEach(async () => {
    silent = createServer((socket) => open.add(socket.on("error", () => undefined)));
    await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
    url = `https://127.0.0.1:${(silent.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    for (const socket of open) socket.destroy();
    open.clear();
    silent.close();
  });
  const slow = (readTimeoutMs?: number) => {
    const opts = { horizonUrl: url, ledgerSecret: secret, networkPassphrase: Networks.TESTNET, ...(readTimeoutMs === undefined ? {} : { readTimeoutMs }) };
    return new HorizonDecisionLedger(opts);
  };

  it("frees the lock after the read's time limit, so the next decision gets its turn", async () => {
    const l = slow(150);
    const first = l.serialize(() => l.sign(record));
    const second = l.serialize(async () => "its turn");
    await expect(first).rejects.toMatchObject({ code: "LEDGER", message: "Stellar did not answer, so nothing was recorded. Try again in a minute" });
    await expect(second).resolves.toBe("its turn");
  }, 3_000);

  it("leaves a lookup pending, never lost", async () => {
    const past = new Date(Date.now() - ENVELOPE_EXPIRY_MARGIN_MS - 1000);
    await expect(slow(150).status({ txHash: "a".repeat(64), expiresAt: past })).rejects.toBeInstanceOf(DecisionPendingError);
  }, 3_000);

  it("waits ten seconds for a read unless told otherwise", () => {
    const { server } = slow() as unknown as { server: Horizon.Server };
    expect(server.httpClient.defaults.timeout).toBe(10_000);
  });
});

describe("loading the ledger account", () => {
  it("says the account is missing only on a 404", async () => {
    horizon.loadAccountError = new NotFoundError("Not Found", { status: 404 });
    await expect(ledger.sign(record)).rejects.toMatchObject({ code: "LEDGER", message: expect.stringContaining("does not exist on this network") });
  });

  it("any other failure is Stellar not answering, which a reviewer can wait out", async () => {
    horizon.loadAccountError = httpError(503, { status: 503, title: "Service Unavailable" });
    await expect(ledger.sign(record)).rejects.toMatchObject({ code: "LEDGER", message: "Stellar did not answer, so nothing was recorded. Try again in a minute" });
  });
});

describe("classifying a failed submission", () => {
  it.each([
    ["tx_bad_seq as an HTTP client error", httpError(400, rejectedBody("tx_bad_seq"))],
    ["tx_insufficient_fee as an HTTP client error", httpError(400, rejectedBody("tx_insufficient_fee"))],
    ["tx_bad_auth as BadResponseError", new BadResponseError("Transaction submission failed", rejectedBody("tx_bad_auth"))],
    ["an operation error", httpError(400, rejectedBody("tx_failed", ["op_low_reserve"]))],
  ])("%s is a definitive rejection", async (_name, error) => {
    const signed = await ledger.sign(record);
    horizon.submitError = error;
    await expect(ledger.submit(signed)).rejects.toBeInstanceOf(DecisionRejectedError);
  });

  it("marks tx_bad_seq, and only it, as a sequence refusal", async () => {
    const signed = await ledger.sign(record);
    horizon.submitError = httpError(400, rejectedBody("tx_bad_seq"));
    await expect(ledger.submit(signed)).rejects.toMatchObject({ badSeq: true });
    horizon.submitError = httpError(400, rejectedBody("tx_bad_auth"));
    await expect(ledger.submit(signed)).rejects.toMatchObject({ badSeq: false });
  });

  it.each([
    ["a 504 timeout", httpError(504, { status: 504, title: "Timeout" })],
    ["a 503", httpError(503, { status: 503, title: "Service Unavailable" })],
    ["a lost connection", new Error("socket hang up")],
    ["a 400 without result codes", httpError(400, { status: 400, title: "Bad Request" })],
  ])("%s leaves the outcome unknown", async (_name, error) => {
    const signed = await ledger.sign(record);
    horizon.submitError = error;
    await expect(ledger.submit(signed)).rejects.toBeInstanceOf(DecisionPendingError);
  });
});

describe("looking a transaction up", () => {
  const T0 = Date.parse("2026-12-24T12:00:00Z");
  /** Sent, valid until T0. */
  const sent = { txHash: "aa", expiresAt: new Date(T0) };
  const GONE = T0 + ENVELOPE_EXPIRY_MARGIN_MS;
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: T0 - 1000 }));
  afterEach(() => void vi.useRealTimers());

  it("on chain, it says how it went, however late it is asked", async () => {
    vi.setSystemTime(GONE + 3_600_000);
    horizon.lookup = async () => ({ successful: true });
    expect(await ledger.status(sent)).toBe("success");
    horizon.lookup = async () => ({ successful: false });
    expect(await ledger.status(sent)).toBe("failed");
  });

  it("unknown to Horizon, it is open while it may land, and Horizon's own place is not asked for", async () => {
    expect(await ledger.status(sent)).toBe("open");
    vi.setSystemTime(GONE);
    expect(await ledger.status(sent)).toBe("open");
    expect(horizon.calls).toEqual(["lookup", "lookup"]);
  });

  it("past its time it is lost only once Horizon has a ledger that closed after it, read before the lookup", async () => {
    vi.setSystemTime(GONE + 3_600_000);
    // An hour later by this server's clock, and Horizon stopped before the end: the transaction may sit in a ledger it lacks.
    horizon.newestLedgerAt = GONE;
    expect(await ledger.status(sent)).toBe("open");
    horizon.newestLedgerAt = GONE + 5_000;
    expect(await ledger.status(sent)).toBe("lost");
    expect(horizon.calls).toEqual(["root", "lookup", "root", "lookup"]);
  });

  it("an answer without a closing time never makes it lost", async () => {
    vi.setSystemTime(GONE + 3_600_000);
    horizon.newestLedgerAt = null;
    expect(await ledger.status(sent)).toBe("open");
  });

  it("a lookup Horizon cannot answer is pending, never lost", async () => {
    horizon.lookup = async () => {
      throw httpError(503, { status: 503 });
    };
    await expect(ledger.status(sent)).rejects.toBeInstanceOf(DecisionPendingError);
    vi.setSystemTime(GONE + 3_600_000);
    await expect(ledger.status(sent)).rejects.toBeInstanceOf(DecisionPendingError);
  });
});
