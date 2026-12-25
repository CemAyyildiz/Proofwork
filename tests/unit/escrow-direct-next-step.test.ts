import { Account, Keypair, StrKey, type Transaction } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OnChainEscrow } from "@/escrow/port";
import { TESTNET_CODE } from "./tw-envelopes";

/**
 * `pnpm escrow:direct <contract> dispute <n>` closes the campaign for 0 only.
 * For a prize it is the first of two steps: the resolver settles it next, and
 * until then the campaign cannot close. The last line is what the operator
 * goes on with, so for a prize it has to name that step and not a close.
 */
const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const WINNER = Keypair.random().publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 1));

const line = (index: number, amount: string, receiver: string, flags = {}) => ({
  index, description: index === 0 ? "campaign close · c" : `short00${index} #${index} https://x.com/i/status/${index}`, amount, receiver, status: "completed", evidence: "",
  approved: false, released: false, disputed: false, resolved: false, ...flags,
});
const state: OnChainEscrow = {
  contractId: CONTRACT, wasmHash: TESTNET_CODE, engagementId: "c", title: "t", description: "d", platformFee: 0, receiverMemo: 0, token: CONTRACT, balance: "20",
  roles: { funder: FUNDER, releaseSigner: FUNDER, approver: Keypair.random().publicKey(), platformAdmin: Keypair.random().publicKey(), platformOps: Keypair.random().publicKey(), disputeResolver: RESOLVER },
  milestones: [line(0, "0.0000001", FUNDER), line(1, "10", WINNER, { approved: true })],
};

vi.mock("../../src/escrow/chain-read", () => ({ sorobanEscrowReader: () => async () => structuredClone(state) }));
vi.mock("@stellar/stellar-sdk", async (original) => {
  const sdk = await original<typeof import("@stellar/stellar-sdk")>();
  class Server {
    getAccount = async (address: string) => new Account(address, "41");
    prepareTransaction = async (tx: Transaction) => tx;
  }
  return { ...sdk, rpc: { ...sdk.rpc, Server } };
});

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The last line the operator reads after `<kind> <n>`, on the network named in front of the command. */
async function lastLineOf(kind: "release" | "dispute", n: number, network = "testnet"): Promise<string> {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", network);
  process.argv = ["node", "escrow-direct.ts", CONTRACT, kind, String(n)];
  let out = "";
  const write = (s: string | Uint8Array) => ((out += String(s)), true);
  vi.spyOn(process.stdout, "write").mockImplementation(write);
  vi.spyOn(process.stderr, "write").mockImplementation(write);
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  await import("../../scripts/escrow-direct");
  await vi.waitFor(() => expect(out).toMatch(/Not signed, not sent|escrow:direct failed/));
  expect(out).toContain(`Step: ${kind} of milestone ${n}`);
  return out.trim().split("\n").at(-1)!;
}

describe("escrow:direct dispute", () => {
  it("of a prize names the step that settles it, not a close", async () => {
    const last = await lastLineOf("dispute", 1);
    expect(last).toMatch(/resolve 1\b/);
    expect(last).not.toMatch(/presses Close|a close done this way/i);
  });

  it("of milestone 0 says how the close is recorded", async () => {
    expect(await lastLineOf("dispute", 0)).toMatch(/funder presses Close in the app/);
  });
});

/** `.env` made from the template is for testnet and the live site's escrows are on mainnet: a command without the network asks the wrong one. */
describe.each(["testnet", "mainnet"])("the command to go on with for an escrow on %s names that network", (network) => {
  it("after a release: the one that records it", async () => {
    expect(await lastLineOf("release", 1, network)).toMatch(new RegExp(`: NEXT_PUBLIC_STELLAR_NETWORK=${network} pnpm escrow:close ${CONTRACT} --record [0-9a-f]{64}$`));
  });

  it("after the dispute of a prize: the one that settles it", async () => {
    expect(await lastLineOf("dispute", 1, network)).toContain(`: NEXT_PUBLIC_STELLAR_NETWORK=${network} pnpm escrow:direct ${CONTRACT} resolve 1 <G...>=<amount>.`);
  });
});
