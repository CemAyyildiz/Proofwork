import {
  Horizon,
  Keypair,
  Memo,
  NetworkError,
  NotFoundError,
  Operation,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";
import { z } from "zod";
import { oneAtATime, type Serialize } from "@/db/advisory-lock";
import { fromStroops, toStroops } from "@/escrow/amount";
import { AppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import { canonicalJson, decisionHash, ledgerKey, ledgerValue, type DecisionRecord } from "./canonical";

/**
 * Writes one classic Stellar transaction per decision from the decision
 * ledger account (AD-5):
 *   - manage_data  key = pw:<shortId>[:a1]   value = "v2|PASS|R00_PASS|<hash8>" (v1 for records scored under rubric v1)
 *   - manage_data  the same key, no value: the entry is removed again
 *   - memo_hash    = sha256(canonical decision JSON)
 *
 * The transaction hash is the decision's on-chain reference. The memo lets
 * anyone verify the stored record was not altered after the fact; /verify
 * checks the memo, and the key and value stay readable in the transaction's
 * operations. Removing the entry in the same transaction keeps the account
 * from gaining a subentry per decision: each one locks a base reserve, and an
 * account holds at most 1000. Records written before this, whose entry stays
 * on the account, verify exactly as before, by their memo.
 *
 * Two decisions must not be signed from the same sequence number, so sign and
 * submit run inside `serialize`. The app passes the Postgres advisory lock
 * `decision-ledger` (`advisoryLock`, wired in src/escrow/index.ts), which
 * holds across its server instances. A ledger built without `lock` (a
 * script) serializes only within its own process and can race the app, so
 * scripts commit on testnet only (scripts/escrow-spike.ts refuses mainnet).
 *
 * Signing and submitting are separate steps so the caller can store the
 * signed envelope and its hash before anything reaches the network. A
 * submission whose answer is lost can then be looked up by that hash, and
 * resent unchanged, instead of being rebuilt into a second, different
 * transaction under the same key.
 */

/** A decision transaction, signed and not yet known to be on chain. */
export interface SignedDecision {
  /** Hex hash of the signed transaction: its on-chain reference once it lands. */
  txHash: string;
  /** Base64 transaction envelope, exactly as signed. */
  envelopeXdr: string;
  /** The envelope's maxTime: after this no ledger will accept it. */
  expiresAt: Date;
}

/**
 * What became of a signed transaction. `open`: it may still land, or it may
 * sit in a ledger Horizon has not taken in yet. `lost`: it is in no ledger
 * and never will be.
 */
export type DecisionTxStatus = "success" | "failed" | "open" | "lost";

/**
 * How long after an envelope's maxTime Horizon's newest ledger must have
 * closed before a transaction it does not know counts as lost. The network
 * takes no transaction after its maxTime; the minute is for a Horizon whose
 * servers are not all equally far.
 */
export const ENVELOPE_EXPIRY_MARGIN_MS = 60_000;

export interface DecisionLedger {
  /**
   * Runs `fn` holding the ledger account's lock: no other decision is signed
   * or sent meanwhile, so `fn` can sign and submit without a sequence race.
   */
  serialize<T>(fn: () => Promise<T>): Promise<T>;
  /** Builds and signs the record's transaction. Nothing is sent. Refuses (LEDGER) when the account cannot pay for it. */
  sign(record: DecisionRecord): Promise<SignedDecision>;
  /**
   * Sends a signed envelope. Resolves once it is in a ledger. Throws
   * `DecisionRejectedError` when the network refused it for good and
   * `DecisionPendingError` when the outcome is not known.
   */
  submit(signed: SignedDecision): Promise<void>;
  /** Looks a signed transaction up. Throws `DecisionPendingError` when the network cannot answer. */
  status(signed: Pick<SignedDecision, "txHash" | "expiresAt">): Promise<DecisionTxStatus>;
}

/** The network refused the transaction; it is not on chain and will not be. */
export class DecisionRejectedError extends AppError {
  /** Refused as tx_bad_seq: its sequence number was used by another transaction; a fresh account load fixes that. */
  readonly badSeq: boolean;
  constructor(detail: string, cause?: unknown, opts: { badSeq?: boolean } = {}) {
    super("LEDGER", `decision commit rejected: ${detail}`, undefined, { cause });
    this.badSeq = opts.badSeq ?? false;
  }
}

/**
 * The transaction was sent but whether it landed is not known (timeout,
 * server error, lost connection). It may still be applied, so nothing is
 * rebuilt or freed: a later call looks its hash up and finishes it.
 */
export class DecisionPendingError extends AppError {
  constructor(cause?: unknown) {
    super("LEDGER", "the decision was sent but the network has not confirmed it yet; try again in two minutes", undefined, { cause });
  }
}

/**
 * Maximum fee bid per operation of a decision transaction, in stroops (0.001
 * XLM; the transaction has two). A classic fee is a ceiling, not a price:
 * outside surge pricing the network charges its minimum (100 stroops per
 * operation) whatever the bid. A fixed bid of 100x the minimum keeps
 * decisions landing through moderate surges without an extra fee lookup per
 * decision, and bounds the worst case at 0.002 XLM. A bid of BASE_FEE would
 * be dropped in any surge, leaving the decision waiting on a retry.
 */
export const DECISION_FEE_STROOPS = "10000";

/** Operations in a decision transaction: set the entry, remove it. */
const DECISION_OPS = 2;

/** One base reserve (0.5 XLM), in stroops. */
const BASE_RESERVE_STROOPS = 5_000_000n;

/**
 * Free XLM a decision needs on the ledger account, in stroops: the reserve its
 * data entry holds while the transaction applies, and the largest fee it can
 * be charged. Below this the network would refuse it (op_low_reserve,
 * tx_insufficient_balance), so `sign` refuses first with a LEDGER error.
 */
export const DECISION_MIN_FREE_STROOPS = BASE_RESERVE_STROOPS + BigInt(DECISION_FEE_STROOPS) * BigInt(DECISION_OPS);

const horizonAmount = z.string().regex(/^\d+(\.\d{1,7})?$/);
const ledgerAccountSchema = z.object({
  subentry_count: z.number().int().nonnegative(),
  num_sponsoring: z.number().int().nonnegative().optional(),
  num_sponsored: z.number().int().nonnegative().optional(),
  balances: z.array(z.object({ asset_type: z.string(), balance: horizonAmount, selling_liabilities: horizonAmount.optional() })),
});

/**
 * XLM the account can spend, in stroops: its balance less the minimum balance
 * ((2 + subentries + sponsoring − sponsored) base reserves) and what open
 * offers hold. Null when the Horizon body is not an account it can read.
 */
export function freeXlmStroops(account: unknown): bigint | null {
  const parsed = ledgerAccountSchema.safeParse(account);
  if (!parsed.success) return null;
  const a = parsed.data;
  const native = a.balances.find((b) => b.asset_type === "native");
  if (!native) return null;
  const entries = 2n + BigInt(a.subentry_count) + BigInt(a.num_sponsoring ?? 0) - BigInt(a.num_sponsored ?? 0);
  return toStroops(native.balance) - toStroops(native.selling_liabilities ?? "0") - entries * BASE_RESERVE_STROOPS;
}


/**
 * How long one read of the ledger account or of a transaction may take. The
 * SDK sets no limit of its own, and a decision reads while it holds the lock
 * that every other decision waits for. A submit keeps the SDK's 60 seconds.
 */
const READ_TIMEOUT_MS = 10_000;

/** Seconds a signed decision transaction stays valid. */
export const DECISION_TX_TIMEOUT_S = 60;

/** Horizon did not answer before anything was signed. */
const NOT_ANSWERED = "Stellar did not answer, so nothing was recorded. Try again in a minute";

export class HorizonDecisionLedger implements DecisionLedger {
  private readonly server: Horizon.Server;
  private readonly signer: Keypair;
  private readonly passphrase: string;
  private readonly lock: Serialize;

  constructor(opts: {
    horizonUrl: string;
    ledgerSecret: string;
    networkPassphrase: string;
    server?: Horizon.Server;
    readTimeoutMs?: number;
    /** Held around each sign and submit; the app passes the Postgres advisory lock. Default: one at a time in this process only, not shared with the app. */
    lock?: Serialize;
  }) {
    this.server = opts.server ?? new Horizon.Server(opts.horizonUrl);
    if (!opts.server) this.server.httpClient.defaults.timeout = opts.readTimeoutMs ?? READ_TIMEOUT_MS;
    this.signer = Keypair.fromSecret(opts.ledgerSecret);
    this.passphrase = opts.networkPassphrase;
    this.lock = opts.lock ?? oneAtATime();
  }

  serialize<T>(fn: () => Promise<T>): Promise<T> {
    return this.lock(fn);
  }

  get publicKey(): string {
    return this.signer.publicKey();
  }

  async sign(record: DecisionRecord): Promise<SignedDecision> {
    const key = ledgerKey(record.submission, record.appealOf !== null);
    let account;
    try {
      account = await this.server.loadAccount(this.signer.publicKey());
    } catch (cause) {
      if (cause instanceof NotFoundError) {
        throw new AppError("LEDGER", "the decision ledger account does not exist on this network, so no decision can be recorded; the operator must open it", { account: this.publicKey }, { cause });
      }
      throw new AppError("LEDGER", NOT_ANSWERED, { account: this.publicKey, reason: horizonDetail(cause) }, { cause });
    }
    const free = freeXlmStroops(account);
    if (free === null) throw new AppError("LEDGER", NOT_ANSWERED, { account: this.publicKey, reason: "no XLM balance in Horizon's answer" });
    if (free < DECISION_MIN_FREE_STROOPS) {
      log.error("decision ledger account low on XLM", { account: this.publicKey, freeXlm: fromStroops(free > 0n ? free : 0n) });
      throw new AppError(
        "LEDGER",
        `the decision ledger account has ${fromStroops(free > 0n ? free : 0n)} XLM free, less than the ${fromStroops(DECISION_MIN_FREE_STROOPS)} XLM a decision needs; the operator must top it up`,
        { account: this.publicKey },
      );
    }

    // Set, then remove: the record lives in the transaction, not as a lasting entry on the account.
    const tx = new TransactionBuilder(account, { fee: DECISION_FEE_STROOPS, networkPassphrase: this.passphrase })
      .addOperation(Operation.manageData({ name: key, value: ledgerValue(record) }))
      .addOperation(Operation.manageData({ name: key, value: null }))
      .addMemo(Memo.hash(decisionHash(record)))
      .setTimeout(DECISION_TX_TIMEOUT_S)
      .build();
    tx.sign(this.signer);
    return { txHash: tx.hash().toString("hex"), envelopeXdr: tx.toEnvelope().toXDR("base64"), expiresAt: expiryOf(tx) };
  }

  async submit(signed: SignedDecision): Promise<void> {
    const tx = TransactionBuilder.fromXDR(signed.envelopeXdr, this.passphrase);
    try {
      await this.server.submitTransaction(tx, { skipMemoRequiredCheck: true });
      log.info("decision committed", { txHash: signed.txHash });
    } catch (cause) {
      if (isDefinitiveRejection(cause)) throw new DecisionRejectedError(horizonDetail(cause), cause, { badSeq: transactionCode(cause) === "tx_bad_seq" });
      log.warn("decision submission outcome unknown", { txHash: signed.txHash, err: horizonDetail(cause) });
      throw new DecisionPendingError(cause);
    }
  }

  async status({ txHash, expiresAt }: Pick<SignedDecision, "txHash" | "expiresAt">): Promise<DecisionTxStatus> {
    try {
      // How far Horizon is comes first: a ledger it takes in between two requests must not be missed. It is asked only
      // when this server's clock says the time is over; the word on that is the ledger's own closing time.
      const lostAfter = expiresAt.getTime() + ENVELOPE_EXPIRY_MARGIN_MS;
      const over = Date.now() > lostAfter && Date.parse((await this.server.root()).history_latest_ledger_closed_at) > lostAfter;
      try {
        const tx = await this.server.transactions().transaction(txHash).call();
        return tx.successful ? "success" : "failed";
      } catch (cause) {
        if (cause instanceof NotFoundError) return over ? "lost" : "open";
        throw cause;
      }
    } catch (cause) {
      throw new DecisionPendingError(cause);
    }
  }

  /** Signs and submits in one step. For scripts only: the app stores the envelope in between (services/review.ts). */
  async commit(record: DecisionRecord): Promise<{ txHash: string; ledgerKey: string; decisionHash: string; canonicalJson: string }> {
    const signed = await this.serialize(async () => {
      const s = await this.sign(record);
      await this.submit(s);
      return s;
    });
    return {
      txHash: signed.txHash,
      ledgerKey: ledgerKey(record.submission, record.appealOf !== null),
      decisionHash: decisionHash(record).toString("hex"),
      canonicalJson: canonicalJson(record),
    };
  }
}

function expiryOf(tx: Transaction): Date {
  const maxTime = Number(tx.timeBounds?.maxTime ?? "0");
  if (!Number.isFinite(maxTime) || maxTime <= 0) throw new Error("decision transaction has no expiry");
  return new Date(maxTime * 1000);
}

/**
 * Horizon's answer when stellar-core refused the envelope: HTTP 400 with
 * transaction result codes (tx_bad_seq, tx_insufficient_fee, tx_bad_auth,
 * tx_too_late, tx_failed with an operation error, malformed). The SDK hands
 * this over either as the HTTP client's error (`response.data` is the body)
 * or as a `BadResponseError` whose `response` is the body itself, so both
 * places are read.
 */
const rejectionBody = z.object({
  status: z.literal(400),
  extras: z.object({ result_codes: z.object({ transaction: z.string() }).loose() }),
});

function resultCodes(e: unknown): { transaction: string } | null {
  if (typeof e !== "object" || e === null || !("response" in e)) return null;
  const res: unknown = e.response;
  const nested: unknown = typeof res === "object" && res !== null && "data" in res ? res.data : undefined;
  for (const body of [res, nested]) {
    const parsed = rejectionBody.safeParse(body);
    if (parsed.success) return parsed.data.extras.result_codes;
  }
  return null;
}

/** The transaction result code of a refusal (`tx_bad_seq`, ...), or null. */
function transactionCode(e: unknown): string | null {
  return resultCodes(e)?.transaction ?? null;
}

/**
 * True when stellar-core refused the envelope: it is not in the queue and
 * will not be applied. Everything else (timeouts, 5xx, rate limits, lost
 * connections) leaves the envelope possibly in flight.
 */
function isDefinitiveRejection(e: unknown): boolean {
  return resultCodes(e) !== null;
}

function horizonDetail(e: unknown): string {
  const codes = resultCodes(e);
  if (codes !== null) return JSON.stringify(codes);
  if (e instanceof NetworkError) {
    const res: unknown = e.getResponse();
    if (typeof res === "object" && res !== null && "status" in res && typeof res.status === "number") return `http ${res.status}`;
  }
  return e instanceof Error ? e.message : "unknown";
}

/**
 * In-memory ledger for unit tests: deterministic fake hashes, no network.
 * `commits` holds every record whose transaction "landed".
 */
export class FakeDecisionLedger implements DecisionLedger {
  readonly commits: Array<{ txHash: string; record: DecisionRecord }> = [];
  private readonly signed = new Map<string, DecisionRecord>();
  private readonly lock = oneAtATime();

  serialize<T>(fn: () => Promise<T>): Promise<T> {
    return this.lock(fn);
  }

  async sign(record: DecisionRecord): Promise<SignedDecision> {
    const txHash = `fake_${decisionHash(record).toString("hex").slice(0, 16)}`;
    this.signed.set(txHash, record);
    return { txHash, envelopeXdr: txHash, expiresAt: new Date(Date.now() + DECISION_TX_TIMEOUT_S * 1000) };
  }

  async submit(signed: SignedDecision): Promise<void> {
    const record = this.signed.get(signed.txHash);
    if (!record) throw new DecisionRejectedError("unknown envelope");
    if (!this.commits.some((c) => c.txHash === signed.txHash)) this.commits.push({ txHash: signed.txHash, record });
  }

  async status({ txHash, expiresAt }: Pick<SignedDecision, "txHash" | "expiresAt">): Promise<DecisionTxStatus> {
    if (this.commits.some((c) => c.txHash === txHash)) return "success";
    return Date.now() > expiresAt.getTime() + ENVELOPE_EXPIRY_MARGIN_MS ? "lost" : "open";
  }
}
