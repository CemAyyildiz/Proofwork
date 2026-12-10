import { AppError } from "@/lib/errors";

/**
 * USDC has 7 decimals on Stellar. Inside the app amounts are decimal strings
 * so no float ever touches money. The Trustless Work API takes JS numbers;
 * conversion happens only here, with a bounds check that keeps the number
 * exactly representable.
 */
const DECIMALS = 7;
const AMOUNT_RE = /^(\d+)(?:\.(\d{1,7}))?$/;

/** Well-formed decimal, zero allowed (balances can be zero). */
export function assertAmount(s: string): void {
  if (!AMOUNT_RE.test(s)) throw new AppError("VALIDATION", `invalid amount "${s}"`);
}

/** For user-supplied amounts: rewards, budgets, distributions. */
export function assertPositiveAmount(s: string): void {
  assertAmount(s);
  if (toStroops(s) === 0n) throw new AppError("VALIDATION", "amount must be positive");
}

export function toStroops(s: string): bigint {
  assertAmount(s);
  const m = AMOUNT_RE.exec(s) as RegExpExecArray;
  const whole = m[1] as string;
  const frac = (m[2] ?? "").padEnd(DECIMALS, "0");
  return BigInt(whole) * 10n ** BigInt(DECIMALS) + BigInt(frac);
}

export function fromStroops(n: bigint): string {
  const whole = n / 10n ** BigInt(DECIMALS);
  const frac = (n % 10n ** BigInt(DECIMALS)).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function addAmounts(a: string, b: string): string {
  return fromStroops(toStroops(a) + toStroops(b));
}

export function subAmounts(a: string, b: string): string {
  const r = toStroops(a) - toStroops(b);
  if (r < 0n) throw new AppError("VALIDATION", "amount underflow");
  return fromStroops(r);
}

/** For the provider API: exact as a JS number, or refuse. */
export function toApiAmount(s: string): number {
  assertPositiveAmount(s);
  const stroops = toStroops(s);
  if (stroops > BigInt(Number.MAX_SAFE_INTEGER)) throw new AppError("VALIDATION", "amount too large for provider API");
  return Number(stroops) / 10 ** DECIMALS;
}

/**
 * The stroops Trustless Work may write on chain for decimal `s` sent through
 * `toApiAmount`. Its API takes amounts as JSON numbers and converts them to
 * stroops itself; the conversion is not published (TW's API docs only say
 * "multiply by 10^7", trustlesswork-skill `api/trustlines.md`, and the API
 * source is closed). Where `n * 10^7` is not an exact integer in floating
 * point (0.41 → 4099999.9999999995, about one 7-decimal amount in nine) a
 * floor, ceil or round of it is accepted, which is the exact value or one
 * stroop off it, and nothing else. Seen on
 * chain: 0.6 → 6000000 (mainnet fund da4b63c8…), 0.0000001 → 1.
 */
export function twStroops(s: string): bigint[] {
  const exact = toStroops(s);
  const f = toApiAmount(s) * 10 ** DECIMALS;
  return [...new Set([exact, BigInt(Math.floor(f)), BigInt(Math.ceil(f))])];
}

/** True when `stroops` on chain is what Trustless Work writes for decimal `s` (see `twStroops`). */
export function isTwAmount(stroops: bigint, s: string): boolean {
  return twStroops(s).includes(stroops);
}

export function fromApiAmount(n: number): string {
  if (!Number.isFinite(n) || n < 0) throw new AppError("ESCROW", `provider returned invalid amount ${n}`);
  return fromStroops(BigInt(Math.round(n * 10 ** DECIMALS)));
}
