import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemainderResult } from "@/services/remainder";

/**
 * `pnpm escrow:close` can end with money returned and nothing recorded. What
 * it prints then is what the operator copies: the command that records it, on
 * the network of this escrow, not on the one `.env` happens to name.
 */
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 1));
const HASH = "b".repeat(64);
const world = vi.hoisted(() => ({ end: "" as "" | "swept" | "swept_unrecorded" | "empty_unrecorded" }));

vi.mock("../../src/services/remainder", async (original) => {
  const real = await original<typeof import("@/services/remainder")>();
  return {
    ...real,
    returnRemainder: async (): Promise<RemainderResult> => {
      if (world.end === "swept") return { outcome: "swept", txHash: HASH, recorded: false };
      throw world.end === "swept_unrecorded" ? new real.RemainderError("swept_unrecorded", "the database went away", HASH) : new real.RemainderError("empty_unrecorded", "the escrow is empty");
    },
  };
});

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function said(end: typeof world.end, network: string): Promise<string> {
  vi.resetModules();
  world.end = end;
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", network);
  for (const name of ["TW_BASE_URL", "HORIZON_URL", "SOROBAN_RPC_URL", "USDC_ISSUER", "TW_DEPLOYER_CONTRACT_ID", "TW_ESCROW_WASM_HASH", "FUNDER_SECRET", "DATABASE_URL"]) vi.stubEnv(name, "");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("DISPUTE_RESOLVER_SECRET", Keypair.random().secret());
  process.argv = ["node", "close-escrow.ts", CONTRACT, "--no-record"];
  let out = "";
  const write = (s: string | Uint8Array) => ((out += String(s)), true);
  vi.spyOn(process.stdout, "write").mockImplementation(write);
  vi.spyOn(process.stderr, "write").mockImplementation(write);
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  await import("../../scripts/close-escrow");
  await vi.waitFor(() => expect(out).toMatch(/not recorded/));
  return out;
}

describe.each(["testnet", "mainnet"])("what escrow:close prints for an escrow on %s", (network) => {
  const command = `NEXT_PUBLIC_STELLAR_NETWORK=${network} pnpm escrow:close ${CONTRACT} --record`;

  it.each([
    ["a return made without the database", "swept", `${command} ${HASH}`],
    ["a return that could not be recorded", "swept_unrecorded", `${command} ${HASH}`],
    ["an escrow emptied by a transaction nobody recorded", "empty_unrecorded", `${command} <tx hash>`],
  ] as const)("%s: the command that records it names that network", async (_name, end, expected) => {
    expect(await said(end, network)).toContain(expected);
  });
});
