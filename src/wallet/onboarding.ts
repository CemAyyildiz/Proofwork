import { z } from "zod";
import { publicEnv } from "@/config/public-env";
import { neededWeight, thresholdsSchema } from "@/domain/signer-weight";
import { fromStroops, toStroops } from "@/escrow/amount";
import { OnboardingError } from "./errors";

export { isSignatureRejection, OnboardingError, walletErrorMessage } from "./errors";

/**
 * Wallet onboarding against Horizon on the configured network: read the
 * account, fund it with Friendbot (testnet only), open the USDC trustline. Isomorphic on purpose: the browser
 * drives the flow, and the server reuses `canBePaid` to refuse a submission
 * from a wallet that cannot be paid, or a payout to one, `readFundingSource` to record which
 * account created it, and `readFunderAccount` to refuse an escrow transaction
 * a funder's wallet could not pay for. No key ever passes through here; the
 * wallet's owner signs the trustline.
 *
 * Hosts come from config, never from user input. The only interpolated value
 * is a public key, checked against the G-address shape first.
 */

export type AccountState =
  | { kind: "no-account" }
  | { kind: "no-trustline"; sequence: string }
  /** Holds an authorised USDC line. How much it can still take is `canTake`'s question; `sequence` is for raising its limit. */
  | { kind: "ready"; sequence: string; line: UsdcLine };

/** An account's USDC trustline, as decimal strings. */
export interface UsdcLine {
  balance: string;
  /** The most the line may hold. The owner sets it; a line opened without one gets the highest there is. */
  limit: string;
  /** Promised to the account's own open buy offers, so it takes up room. */
  buyingLiabilities: string;
}

export interface HorizonConfig {
  horizonUrl: string;
  usdcIssuer: string;
  fetch?: typeof fetch;
}

/** Horizon reads and Friendbot give up after this long; the caller shows a retry. */
const TIMEOUT_MS = 10_000;
/** The funding source only feeds a reviewer hint, so its read gives up sooner than one a submission depends on. */
const FUNDING_SOURCE_TIMEOUT_MS = 4_000;
/** Horizon's synchronous submit waits for ledger close, which can take far longer than a read. */
const SUBMIT_TIMEOUT_MS = 60_000;

/** Base32 G-address shape. The checksum is Horizon's problem; this only keeps the URL safe. */
const G_ADDRESS = /^G[A-Z2-7]{55}$/;

/** Horizon prints every balance and liability with up to seven decimals. */
const horizonAmount = z.string().regex(/^\d+(\.\d{1,7})?$/);

const accountSchema = z.object({
  sequence: z.string().regex(/^\d+$/),
  balances: z.array(
    z.object({
      asset_type: z.string(),
      asset_code: z.string().optional(),
      asset_issuer: z.string().optional(),
      is_authorized: z.boolean().optional(),
      balance: horizonAmount.optional(),
      limit: horizonAmount.optional(),
      buying_liabilities: horizonAmount.optional(),
    }),
  ),
});

const funderAccountSchema = z.object({
  subentry_count: z.number().int().nonnegative(),
  num_sponsoring: z.number().int().nonnegative().optional(),
  num_sponsored: z.number().int().nonnegative().optional(),
  balances: z.array(
    z.object({
      asset_type: z.string(),
      asset_code: z.string().optional(),
      asset_issuer: z.string().optional(),
      is_authorized: z.boolean().optional(),
      balance: horizonAmount,
      selling_liabilities: horizonAmount.optional(),
    }),
  ),
  // Horizon always sends both. Optional, because the health check and preflight read through here too and need neither.
  thresholds: thresholdsSchema.optional(),
  signers: z.array(z.object({ key: z.string(), weight: z.number() })).optional(),
});

/** One base reserve, in stroops: 0.5 XLM. */
const BASE_RESERVE = 5_000_000n;

/** What a wallet holds of one asset. Amounts are decimal strings. */
export interface Holding {
  balance: string;
  /** Committed to open sell offers, so not free to send. */
  sellingLiabilities: string;
  /** What a transaction can take: for USDC, balance − selling liabilities; for XLM, also minus the minimum reserve. Never below zero. */
  spendable: string;
}

export type FunderAccount =
  | { kind: "no-account" }
  | {
      kind: "account";
      /** Trustlines, offers, signers and data entries; each holds one base reserve. */
      subentries: number;
      xlm: Holding;
      /** The authorised USDC line from the configured issuer, or null when the account has none. */
      usdc: Holding | null;
      /** The weight of the account's own key, and what a contract call or a trustline asks for. Absent when Horizon named no signers. */
      signing?: { weight: number; needed: number };
    };

function holding(balance: string, sellingLiabilities: string, reserve = 0n): Holding {
  const free = toStroops(balance) - toStroops(sellingLiabilities) - reserve;
  return {
    balance: fromStroops(toStroops(balance)),
    sellingLiabilities: fromStroops(toStroops(sellingLiabilities)),
    spendable: fromStroops(free > 0n ? free : 0n),
  };
}

function checkAddress(address: string): void {
  if (!G_ADDRESS.test(address)) throw new OnboardingError("rejected", "not a Stellar public key");
}

async function call(f: typeof fetch, url: string, init: RequestInit = {}, timeoutMs = TIMEOUT_MS): Promise<Response> {
  try {
    return await f(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (cause) {
    throw new OnboardingError("unreachable", `${publicEnv.networkName} did not answer`, { cause });
  }
}

/** Classifies a Horizon account body: does it hold an authorized USDC line from our issuer? */
export function classifyAccount(body: unknown, usdcIssuer: string): AccountState {
  const parsed = accountSchema.safeParse(body);
  if (!parsed.success) throw new OnboardingError("unreachable", "unexpected account response from Horizon");
  // An unauthorized line exists but cannot receive, so a release to it would fail on chain.
  const { sequence, balances } = parsed.data;
  const usdc = balances.find((b) => b.asset_code === "USDC" && b.asset_issuer === usdcIssuer && b.is_authorized !== false);
  if (!usdc) return { kind: "no-trustline", sequence };
  const { balance, limit, buying_liabilities: buyingLiabilities } = usdc;
  // Horizon always sends all three; without them nothing is known about the room.
  if (balance === undefined || limit === undefined || buyingLiabilities === undefined) {
    throw new OnboardingError("unreachable", "unexpected account response from Horizon");
  }
  return { kind: "ready", sequence, line: { balance, limit, buyingLiabilities } };
}

/** How much USDC a line can still take, never below zero. */
export function usdcRoom(line: UsdcLine): string {
  const room = toStroops(line.limit) - toStroops(line.buyingLiabilities) - toStroops(line.balance);
  return fromStroops(room > 0n ? room : 0n);
}

/** Whether a line can still take `amount` USDC. A payment above its room fails on chain as a whole. */
export function canTake(line: UsdcLine, amount: string): boolean {
  return toStroops(usdcRoom(line)) >= toStroops(amount);
}

/** One Horizon read. 404 means the account was never funded; any other failure throws `unreachable`. */
export async function readAccount(address: string, cfg: HorizonConfig): Promise<AccountState> {
  checkAddress(address);
  const res = await call(cfg.fetch ?? fetch, `${cfg.horizonUrl}/accounts/${address}`, { headers: { accept: "application/json" } });
  if (res.status === 404) return { kind: "no-account" };
  if (!res.ok) throw new OnboardingError("unreachable", `Horizon answered ${res.status}`);
  return classifyAccount(await res.json().catch(() => null), cfg.usdcIssuer);
}

/**
 * A Horizon account body as a funder's holdings. Spendable XLM is the balance
 * minus the minimum reserve and selling liabilities. The reserve is two base
 * reserves plus one per subentry; entries the account sponsors for others add
 * to it and entries sponsored for it come off, both zero on an ordinary wallet.
 * With `address`, also whether that key can sign for the account alone.
 */
export function funderAccountFrom(body: unknown, usdcIssuer: string, address?: string): FunderAccount {
  const parsed = funderAccountSchema.safeParse(body);
  if (!parsed.success) throw new OnboardingError("unreachable", "unexpected account response from Horizon");
  const acct = parsed.data;
  const native = acct.balances.find((b) => b.asset_type === "native");
  if (!native) throw new OnboardingError("unreachable", "unexpected account response from Horizon");
  const entries = 2 + acct.subentry_count + (acct.num_sponsoring ?? 0) - (acct.num_sponsored ?? 0);
  const reserve = BASE_RESERVE * BigInt(Math.max(0, entries));
  // An unauthorized line cannot send, so it counts as no line, as in `classifyAccount`.
  const line = acct.balances.find((b) => b.asset_code === "USDC" && b.asset_issuer === usdcIssuer && b.is_authorized !== false);
  const signing =
    address !== undefined && acct.thresholds && acct.signers
      ? { weight: acct.signers.find((s) => s.key === address)?.weight ?? 0, needed: neededWeight(acct.thresholds) }
      : null;
  return {
    kind: "account",
    subentries: acct.subentry_count,
    xlm: holding(native.balance, native.selling_liabilities ?? "0", reserve),
    usdc: line ? holding(line.balance, line.selling_liabilities ?? "0") : null,
    ...(signing ? { signing } : {}),
  };
}

/**
 * One Horizon read of what a funder's wallet holds. 404 means the account was
 * never funded; any other failure throws `unreachable`. `timeoutMs` shortens
 * the wait for a page render.
 */
export async function readFunderAccount(address: string, cfg: HorizonConfig & { timeoutMs?: number }): Promise<FunderAccount> {
  checkAddress(address);
  const res = await call(cfg.fetch ?? fetch, `${cfg.horizonUrl}/accounts/${address}`, { headers: { accept: "application/json" } }, cfg.timeoutMs);
  if (res.status === 404) return { kind: "no-account" };
  if (!res.ok) throw new OnboardingError("unreachable", `Horizon answered ${res.status}`);
  return funderAccountFrom(await res.json().catch(() => null), cfg.usdcIssuer, address);
}

const firstOperationSchema = z.object({
  _embedded: z.object({
    records: z.array(z.object({ type: z.string(), funder: z.string().optional(), account: z.string().optional() })),
  }),
});

/**
 * The account that created `address`, from the first operation in its history,
 * or null when Horizon holds no creation record for it (first operation is not
 * this account's `create_account`, or history starts later). One Horizon read;
 * any failure throws `unreachable`.
 */
export async function readFundingSource(address: string, cfg: Pick<HorizonConfig, "horizonUrl" | "fetch">): Promise<string | null> {
  checkAddress(address);
  const res = await call(
    cfg.fetch ?? fetch,
    `${cfg.horizonUrl}/accounts/${address}/operations?order=asc&limit=1`,
    { headers: { accept: "application/json" } },
    FUNDING_SOURCE_TIMEOUT_MS,
  );
  if (!res.ok) throw new OnboardingError("unreachable", `Horizon answered ${res.status}`);
  const parsed = firstOperationSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new OnboardingError("unreachable", "unexpected operations response from Horizon");
  const first = parsed.data._embedded.records[0];
  if (!first || first.type !== "create_account" || first.account !== address) return null;
  return first.funder !== undefined && G_ADDRESS.test(first.funder) ? first.funder : null;
}

/** Whether `address` can be paid `amount` USDC now: the account exists, trusts USDC, and its line has room for the whole of it. */
export async function canBePaid(address: string, amount: string, cfg: HorizonConfig): Promise<boolean> {
  const a = await readAccount(address, cfg);
  return a.kind === "ready" && canTake(a.line, amount);
}

/** True when the account exists and trusts USDC, whatever room its line has left. */
export async function hasUsdcTrustline(address: string, cfg: HorizonConfig): Promise<boolean> {
  return (await readAccount(address, cfg)).kind === "ready";
}

/**
 * Activates a testnet account with Friendbot. A 400 saying the account already
 * exists is the state we wanted; any other 400 (bad request, rate limit) is a
 * failure. The caller re-reads the account instead of trusting either reply.
 */
export async function fundWithFriendbot(address: string, cfg: { friendbotUrl: string; fetch?: typeof fetch }): Promise<void> {
  checkAddress(address);
  const res = await call(cfg.fetch ?? fetch, `${cfg.friendbotUrl}/?addr=${address}`);
  if (res.ok) return;
  if (res.status === 400) {
    const text = await res.text().catch(() => "");
    if (/createAccountAlreadyExist|op_already_exists/.test(text)) return;
  }
  throw new OnboardingError("unreachable", `Friendbot answered ${res.status}`);
}

/**
 * The most the trustline may cost, in stroops (0.001 XLM). The network takes
 * its minimum, 100, unless its ledgers are full, and then it refuses a bid of
 * the minimum.
 */
const TRUSTLINE_FEE_STROOPS = "10000";
/** How long a trustline transaction can be signed and sent. */
const TRUSTLINE_MINUTES = 5;

/**
 * Unsigned `changeTrust` for USDC with the account as source. It names no
 * limit, which means the highest one, so it also raises the limit of a line
 * that is there already. The SDK is
 * loaded on demand so only a contributor who needs the trustline downloads it.
 */
export async function buildChangeTrustXdr(
  address: string,
  sequence: string,
  cfg: { usdcIssuer: string; networkPassphrase: string },
): Promise<string> {
  checkAddress(address);
  const { Account, Asset, Operation, TransactionBuilder } = await import("@stellar/stellar-sdk");
  return new TransactionBuilder(new Account(address, sequence), { fee: TRUSTLINE_FEE_STROOPS, networkPassphrase: cfg.networkPassphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", cfg.usdcIssuer) }))
    .setTimeout(TRUSTLINE_MINUTES * 60)
    .build()
    .toXDR();
}

const SHARED_SIGNING =
  "This account asks for more than one signature, which this page cannot collect. Do this step in the wallet you use for shared signing, then check again here.";

/** Why Stellar refused the signature on an envelope of ours (`tx_bad_auth`), read from the envelope itself, and what helps. */
async function signatureRefusal(signedXdr: string): Promise<string> {
  try {
    const { FeeBumpTransaction, Keypair, TransactionBuilder } = await import("@stellar/stellar-sdk");
    const tx = TransactionBuilder.fromXDR(signedXdr, publicEnv.networkPassphrase);
    if (!(tx instanceof FeeBumpTransaction)) {
      const owner = Keypair.fromPublicKey(tx.source);
      const own = tx.signatures.filter((s) => s.hint().equals(owner.signatureHint()));
      if (own.length === 0) return "Your wallet signed with another account than the one connected here. Switch to that account in the wallet and try again.";
      if (own.some((s) => owner.verify(tx.hash(), s.signature()))) return SHARED_SIGNING;
      return `Your wallet signed for another network. Switch it to ${publicEnv.networkName} and try again.`;
    }
  } catch {
    // Not an envelope this can read: the general line below still says what to look at.
  }
  return "Stellar refused this wallet's signature. Check which account and network the wallet is on, and try again.";
}

const submitOk = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/), successful: z.boolean().optional() });
const submitFail = z.object({
  extras: z.object({ result_codes: z.object({ transaction: z.string().optional(), operations: z.array(z.string()).optional() }) }).optional(),
});

/** Without an answer, or with a server's error, the transaction may be on its way all the same. */
const notConfirmed = (cause?: unknown) =>
  new OnboardingError("unreachable", "Stellar has not confirmed the transaction yet. It may still go through, so check again in a minute.", { cause });

/**
 * Submits the signed trustline to Horizon and returns the tx hash. A rejected
 * tx throws `rejected` with what helps, or with Horizon's result codes.
 */
export async function submitSignedXdr(signedXdr: string, cfg: { horizonUrl: string; fetch?: typeof fetch }): Promise<string> {
  let res: Response;
  try {
    res = await call(cfg.fetch ?? fetch, `${cfg.horizonUrl}/transactions`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ tx: signedXdr }).toString(),
    }, SUBMIT_TIMEOUT_MS);
  } catch (e) {
    throw notConfirmed(e);
  }
  const body: unknown = await res.json().catch(() => null);
  if (res.ok) {
    const ok = submitOk.safeParse(body);
    if (ok.success && ok.data.successful !== false) return ok.data.hash;
    throw new OnboardingError("unreachable", "unexpected submit response from Horizon");
  }
  if (res.status === 400) {
    const codes = submitFail.safeParse(body).data?.extras?.result_codes;
    if (codes?.operations?.includes("op_low_reserve") || codes?.transaction === "tx_insufficient_balance") {
      throw new OnboardingError("rejected", "This wallet needs more XLM: the USDC trustline holds 0.5 XLM, plus the network fee. Send it at least 1 XLM and try again.");
    }
    if (codes?.transaction === "tx_insufficient_fee") {
      throw new OnboardingError("rejected", "Stellar is busy and asks for a higher network fee right now. Nothing was charged. Try again in a few minutes.");
    }
    if (codes?.transaction === "tx_too_late" || codes?.transaction === "tx_bad_seq") {
      throw new OnboardingError("rejected", `This transaction is no longer valid. Try again and sign the new one within ${TRUSTLINE_MINUTES} minutes.`);
    }
    if (codes?.transaction === "tx_bad_auth") throw new OnboardingError("rejected", await signatureRefusal(signedXdr));
    const detail = [codes?.transaction, ...(codes?.operations ?? [])].filter(Boolean).join(", ");
    throw new OnboardingError("rejected", `Stellar rejected the transaction${detail ? ` (${detail})` : ""}`);
  }
  if (res.status >= 500) throw notConfirmed();
  throw new OnboardingError("unreachable", `Horizon answered ${res.status}`);
}
