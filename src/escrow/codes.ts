/**
 * The Trustless Work escrow code this app can operate, by wasm hash, and how
 * each version takes its arguments where they differ. Pure data: the config
 * loader checks an override against it, and `xdr-guard.ts` reads envelopes
 * by it.
 *
 * Each entry was read from the contract spec (`contractspecv0`) of the code
 * entry itself, fetched read-only with Soroban RPC `getLedgerEntries` on
 * 2026-12-10, its sha256 checked against the hash (testnet from
 * soroban-testnet.stellar.org, mainnet from mainnet.sorobanrpc.com). The two
 * differ only in the `trustless_work_address` argument that the testnet
 * code's release, resolve and withdraw take and the mainnet code's do not.
 * Neither spec has an upgrade function, so an escrow's code never changes
 * after its deploy.
 */
export interface EscrowCodeShape {
  /**
   * The account Trustless Work names as `trustless_work_address` in release,
   * resolve and withdraw, for code that takes it; null for code that does not.
   */
  feeAccount: string | null;
}

export const TESTNET_ESCROW_CODE = "5618791548edfc44074e4b79e5d1b29f5712ff98eead12d22fb4d7f04d4edbf2";
export const MAINNET_ESCROW_CODE = "2ddb5ef1f8f029ea93313ed7a6886f763eda7287d8a08bacc0a427ab0aa1dc1f";

export const ESCROW_CODES: Readonly<Record<string, EscrowCodeShape>> = {
  // release_milestone_funds(release_signer, trustless_work_address, milestone_index),
  // resolve_milestone_dispute(dispute_resolver, milestone_index, trustless_work_address, distributions),
  // withdraw_remaining_funds(dispute_resolver, trustless_work_address, distributions).
  // The fee account is the one every testnet release and withdraw TW built for
  // this app names, 2026-10-20 to 2026-12-08 (Horizon testnet: withdraw
  // 3b7a2b91…, release 4367ab0a…, release 9e23b8ed…, withdraw 6d971286…).
  [TESTNET_ESCROW_CODE]: { feeAccount: "GA6KH5VWPCHBOEF63X57SPX6T4H366YFFKKGCVDBTXT2N7JVL6PJCK7G" },
  // release_milestone_funds(release_signer, milestone_index),
  // resolve_milestone_dispute(dispute_resolver, milestone_index, distributions),
  // withdraw_remaining_funds(dispute_resolver, distributions).
  [MAINNET_ESCROW_CODE]: { feeAccount: null },
};

export function isKnownEscrowCode(wasmHash: string): boolean {
  return Object.hasOwn(ESCROW_CODES, wasmHash);
}
