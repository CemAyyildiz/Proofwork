import { Account, Keypair, StrKey, type Transaction } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OnChainEscrow } from "@/escrow/port";
import { TESTNET_CODE } from "./tw-envelopes";

/**
 * `pnpm escrow:direct <contract> resolve <n> <address>=<amount>` writes the
 * resolver's payment of a disputed prize for the day Trustless Work is down.
 * The contract pays whoever is named and nothing can be taken back, so the
 * tool has to say, or refuse, when that is not the prize's own winner and not
 * the funder. It lists every winner's address just above, one line apart.
 */
const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const FIRST = Keypair.random().publicKey();
const SECOND = Keypair.random().publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 1));

const line = (index: number, amount: string, receiver: string, flags = {}) => ({
  index, description: index === 0 ? "campaign close · c" : `short00${index} #${index} https://x.com/i/status/${index}`, amount, receiver, status: "completed", evidence: "",
  approved: false, released: false, disputed: false, resolved: false, ...flags,
});
const state: OnChainEscrow = {
  contractId: CONTRACT, wasmHash: TESTNET_CODE, engagementId: "c", title: "t", description: "d", platformFee: 0, receiverMemo: 0, token: CONTRACT, balance: "20",
  roles: { funder: FUNDER, releaseSigner: FUNDER, approver: Keypair.random().publicKey(), platformAdmin: Keypair.random().publicKey(), platformOps: Keypair.random().publicKey(), disputeResolver: RESOLVER },
  milestones: [line(0, "0.0000001", FUNDER), line(1, "10", FIRST, { approved: true, released: true }), line(2, "10", SECOND, { approved: true, disputed: true })],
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
  vi.restoreAllMocks();
});

/** What the operator reads for `resolve 2 <to>=10`: the lines about the step, not the list of the escrow above it. */
async function resolveSecondPrizeTo(to: string): Promise<string> {
  vi.resetModules();
  process.argv = ["node", "escrow-direct.ts", CONTRACT, "resolve", "2", `${to}=10`];
  let out = "";
  const write = (s: string | Uint8Array) => ((out += String(s)), true);
  vi.spyOn(process.stdout, "write").mockImplementation(write);
  vi.spyOn(process.stderr, "write").mockImplementation(write);
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  await import("../../scripts/escrow-direct");
  await vi.waitFor(() => expect(out).toMatch(/Not signed, not sent|escrow:direct failed/));
  return out.slice(Math.max(0, out.search(/^Step:|^escrow:direct failed/m)));
}

const WARNING = /neither|not (the|this) .*(winner|receiver)|not .*(winner|receiver).*(nor|and not|or) .*funder/i;

describe("escrow:direct resolve", () => {
  it("says, or refuses, when the address is not the prize's winner and not the funder", async () => {
    expect(await resolveSecondPrizeTo(FIRST)).toMatch(WARNING);
  });

  it("says nothing of the kind for the prize's own winner and for the funder", async () => {
    expect(await resolveSecondPrizeTo(SECOND)).not.toMatch(WARNING);
    expect(await resolveSecondPrizeTo(FUNDER)).not.toMatch(WARNING);
  });
});
