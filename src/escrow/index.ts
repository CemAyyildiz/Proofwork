import "server-only";
import { Asset, Keypair } from "@stellar/stellar-sdk";
import { env } from "@/config/env";
import { NETWORKS } from "@/config/network";
import { db } from "@/db/client";
import { advisoryLock, DECISION_LEDGER_LOCK } from "@/db/advisory-lock";
import { HorizonDecisionLedger } from "@/ledger/decision-ledger";
import { hasUsdcTrustline } from "@/wallet/onboarding";
import { sorobanEscrowReader } from "./chain-read";
import { horizonTxLanded } from "./horizon";
import type { EscrowPort } from "./port";
import { TrustlessWorkAdapter } from "./trustless-work/adapter";
import { TrustlessWorkClient } from "./trustless-work/client";

/**
 * Composition root for the on-chain side. Everything is created on first use
 * so importing this module never reads the environment (build safety).
 * Server keys are held as Keypair objects; the secret strings never travel.
 */
interface Wiring {
  escrow: EscrowPort;
  ledger: HorizonDecisionLedger;
  platformKeys: { admin: string; ops: string; ledger: string };
  trustlessWork: TrustlessWorkClient;
}

let wiring: Wiring | undefined;

function wire(): Wiring {
  const platformAdmin = Keypair.fromSecret(env.PLATFORM_ADMIN_SECRET);
  const platformOps = Keypair.fromSecret(env.PLATFORM_OPS_SECRET);
  const networkPassphrase = NETWORKS[env.STELLAR_NETWORK].passphrase;
  // Every instance signs from the one ledger account: the advisory lock keeps their sequence numbers apart.
  const ledger = new HorizonDecisionLedger({
    horizonUrl: env.HORIZON_URL,
    ledgerSecret: env.DECISION_LEDGER_SECRET,
    networkPassphrase,
    lock: advisoryLock(db, DECISION_LEDGER_LOCK),
  });
  const trustlessWork = new TrustlessWorkClient(env.TW_BASE_URL, env.TW_API_KEY);
  return {
    escrow: new TrustlessWorkAdapter({
      client: trustlessWork,
      usdcIssuer: env.USDC_ISSUER,
      platformAdmin,
      platformOps,
      networkPassphrase,
      deployer: env.TW_DEPLOYER,
      chain: sorobanEscrowReader(env.SOROBAN_RPC_URL, new Asset("USDC", env.USDC_ISSUER).contractId(networkPassphrase)),
      txLanded: horizonTxLanded(env.HORIZON_URL),
      receiverReady: (address) => hasUsdcTrustline(address, { horizonUrl: env.HORIZON_URL, usdcIssuer: env.USDC_ISSUER }),
    }),
    ledger,
    platformKeys: { admin: platformAdmin.publicKey(), ops: platformOps.publicKey(), ledger: ledger.publicKey },
    trustlessWork,
  };
}

export function getEscrow(): EscrowPort {
  return (wiring ??= wire()).escrow;
}
export function getLedger(): HorizonDecisionLedger {
  return (wiring ??= wire()).ledger;
}
export function getPlatformKeys(): Wiring["platformKeys"] {
  return (wiring ??= wire()).platformKeys;
}
/** The escrow's own Trustless Work client, so a health probe counts against the same request window. */
export function getTrustlessWork(): TrustlessWorkClient {
  return (wiring ??= wire()).trustlessWork;
}
