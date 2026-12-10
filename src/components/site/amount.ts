import { fromStroops, toStroops } from "@/escrow/amount";
import { formatUsdc } from "@/lib/format";

/** "10" from "10.0000000", with thousands separators: the figure without its unit, for display type. */
export function amount(value: string | number): string {
  return formatUsdc(value).replace(/ USDC$/, "");
}

/**
 * What a contributor receives of `gross` after the escrow's 0.3% protocol fee. Decimal strings in and out.
 * Rate read from mainnet releases on Horizon: tx 289cb08d65c31e501a01393d12f8c711a37d5bdc110031db3b511bc77812ba72
 * paid 9.97 USDC to the contributor and 0.03 to the fee account from a 10 USDC milestone; tx
 * 6bb466f84dffeeeba0ddd4e26fb7138483982c75464e3a12509e6113122d091a paid 39.88 and 0.12 from 40.
 */
export function netOfFee(gross: string): string {
  const g = toStroops(gross);
  return fromStroops(g - (g * 3n) / 1000n);
}
