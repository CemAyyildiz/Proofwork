import { z } from "zod";
import { fromStroops, paysAllCut, toStroops } from "@/escrow/amount";

/**
 * A winner campaign's prize list: one USDC amount per place, place 1 first.
 * The funder sets it at creation and it is public before anyone posts. After
 * the deadline the funder gives places to eligible posts; each place pays its
 * own amount through one escrow milestone. A campaign without a list is a
 * legacy per-post campaign.
 */

/** The escrow contract holds 50 milestones: the close milestone plus 49 prizes. */
export const MAX_PLACES = 49;

/**
 * The most prizes a new campaign may promise. Giving a place publishes the
 * whole escrow in an event and returns it, and Stellar takes 16,384 bytes of
 * the two in one transaction (both networks, read on 2026-12-24). With the
 * longest title and brief the 12th place is too much, with short ones the
 * 16th (`append-size.test.ts`), long before the contract's own limit.
 */
export const MAX_PRIZES = 10;

const AMOUNT = /^\d+(?:\.\d{1,7})?$/;

/** A positive USDC amount with at most 7 decimals, canonicalised ("5.50" → "5.5"). */
export const prizeAmountSchema = z
  .string()
  .trim()
  .refine((v) => AMOUNT.test(v) && toStroops(v) > 0n, "must be a positive USDC amount with at most 7 decimals")
  .transform((v) => fromStroops(toStroops(v)));

export const prizesSchema = z
  .array(prizeAmountSchema)
  .min(1, "set at least one prize")
  .max(MAX_PRIZES, `at most ${MAX_PRIZES} prizes; more would not fit into one Stellar transaction`);

/** The prizes added up, a decimal string. */
export function prizeSum(prizes: readonly string[]): string {
  return fromStroops(prizes.reduce((sum, p) => sum + toStroops(p), 0n));
}

/** Why `budget` cannot pay every one of `prizes`, or null. Throws on an amount that is not a positive USDC amount. */
export function shortfall(budget: string, prizes: readonly string[]): string | null {
  if (toStroops(prizeSum(prizes)) > toStroops(budget)) return "the prizes add up to more than the budget";
  // Its amounts travel as JSON numbers, and larger ones are not exact (`toApiAmount`).
  if (toStroops(budget) > BigInt(Number.MAX_SAFE_INTEGER)) return "make the budget smaller: no escrow can take this much";
  if (!paysAllCut(budget, prizes)) {
    return "make the budget 0.01 USDC larger: this amount can reach the escrow 0.0000001 USDC short, and then the last prize could not be paid. What is not needed comes back to you";
  }
  return null;
}

/** The largest prize; "0" for an empty list. */
export function largestPrize(prizes: readonly string[]): string {
  return fromStroops(prizes.reduce((max, p) => (toStroops(p) > max ? toStroops(p) : max), 0n));
}

/** The prize for a 1-based place, or null when the list has no such place. */
export function prizeFor(prizes: readonly string[], place: number): string | null {
  if (!Number.isInteger(place) || place < 1) return null;
  return prizes[place - 1] ?? null;
}

/**
 * `total` shared equally between `count` places, in whole stroops. What does
 * not divide (fewer than `count` stroops) is left out and goes back with the
 * remainder. Empty when the count is out of range or a share would be zero.
 */
export function equalSplit(total: string, count: number): string[] {
  if (!AMOUNT.test(total.trim()) || !Number.isInteger(count) || count < 1 || count > MAX_PRIZES) return [];
  const share = toStroops(total.trim()) / BigInt(count);
  if (share === 0n) return [];
  return Array.from({ length: count }, () => fromStroops(share));
}

/** True when every place pays the same prize. */
export function allEqual(prizes: readonly string[]): boolean {
  return prizes.every((p) => toStroops(p) === toStroops(prizes[0] ?? "0"));
}

/**
 * The prize list in one line, each amount written by `format`: "10 × 5 USDC"
 * when every place pays the same, else "1st 50 USDC · 2nd 30 USDC".
 */
export function describePrizes(prizes: readonly string[], format: (amount: string) => string): string {
  const first = prizes[0];
  if (prizes.length > 1 && first !== undefined && allEqual(prizes)) return `${prizes.length} × ${format(first)}`;
  return prizes.map((p, i) => `${ordinal(i + 1)} ${format(p)}`).join(" · ");
}

/** "1st", "2nd", "3rd", "4th", "11th", "22nd". */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}
