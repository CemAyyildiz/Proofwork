import "server-only";
import { Keypair } from "@stellar/stellar-sdk";
import { env } from "@/config/env";
import { LEDGER_ACCOUNTS } from "@/config/network";

/**
 * The accounts this deployment's decisions are sent from: the one in use,
 * read from the key itself so it cannot name another, then the listed ones it
 * is not. Shown on `/verify` for anyone to compare a transaction with.
 */
export function ledgerAccounts(): string[] {
  return [...new Set([Keypair.fromSecret(env.DECISION_LEDGER_SECRET).publicKey(), ...LEDGER_ACCOUNTS[env.STELLAR_NETWORK]])];
}
