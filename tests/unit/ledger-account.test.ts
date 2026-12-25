import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LEDGER_ACCOUNTS } from "@/config/network";

vi.mock("server-only", () => ({}));

/** The accounts `/verify` compares a decision's sender with. */
const inUse = Keypair.random();

async function accounts(network: "testnet" | "mainnet", listed?: readonly string[]) {
  vi.resetModules();
  if (listed) {
    vi.doMock("@/config/network", async (original) => ({ ...(await original<typeof import("@/config/network")>()), LEDGER_ACCOUNTS: { testnet: listed, mainnet: listed } }));
  }
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", network);
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", network);
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", inUse.secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("DEFAULT_DISPUTE_RESOLVER_PUBKEY", Keypair.random().publicKey());
  return (await import("@/services/ledger-account")).ledgerAccounts();
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("@/config/network");
});

describe("ledgerAccounts", () => {
  it.each(["testnet", "mainnet"] as const)("is the account in use, then every account a decision of the %s site was sent from", async (network) => {
    expect(LEDGER_ACCOUNTS[network].length).toBeGreaterThan(0);
    expect(await accounts(network)).toEqual([inUse.publicKey(), ...LEDGER_ACCOUNTS[network]]);
  });

  it("names the account in use once when it is a listed one", async () => {
    const former = Keypair.random().publicKey();
    expect(await accounts("testnet", [former, inUse.publicKey()])).toEqual([inUse.publicKey(), former]);
  });
});
