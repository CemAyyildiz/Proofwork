import { publicEnv } from "../src/config/public-env";

/** The environment as the app reads it (`src/config/env.ts`): a line the `.env` template leaves empty is not set. */
export const setValues = (): Record<string, string | undefined> => Object.fromEntries(Object.entries(process.env).filter(([, value]) => value?.trim()));

/** Why a script gave up, with the network it asked: an escrow of the other one is simply "not found" there, and so is its transaction (`recordOutside`). */
export function failure(what: string, e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const hint = /not found on chain|does not report \S+ as a successful release/.test(message) ? `. For an escrow on ${publicEnv.isMainnet ? "testnet" : "mainnet"} put NEXT_PUBLIC_STELLAR_NETWORK=${publicEnv.isMainnet ? "testnet" : "mainnet"} in front of the command` : "";
  return `${what} failed on ${publicEnv.networkName}: ${message}${hint}`;
}
