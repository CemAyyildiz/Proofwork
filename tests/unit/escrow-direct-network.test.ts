import { readFileSync } from "node:fs";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { FakeEscrow } from "@/escrow/fake";
import type { EscrowPort } from "@/escrow/port";
import { AppError } from "@/lib/errors";
import { recordOutside, returnRemainder } from "@/services/remainder";
import { failure } from "../../scripts/shared";

/**
 * The day Trustless Work is down, read as the operator reads it: the README's
 * "When something breaks" first, then the tool it should name. `.env` made
 * from the template is for testnet, the live site's escrows are on mainnet.
 */
const README = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 1));

vi.mock("../../src/escrow/chain-read", () => ({
  // What the reader answers for a contract of the other network (`decodeEscrowEntries`).
  sorobanEscrowReader: () => async (contractId: string) => {
    throw new AppError("ESCROW", "escrow contract not found on chain", { contractId });
  },
}));

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

describe("the way to escrow:direct when Trustless Work is down", () => {
  it("the row for that day names the tool", () => {
    const row = README.split("\n").find((l) => l.startsWith("| Trustless Work down |"));
    expect(row).toBeDefined();
    expect(row).toContain("escrow:direct");
  });

  it("an escrow of the other network: the refusal names the network that was asked", async () => {
    process.argv = ["node", "escrow-direct.ts", CONTRACT];
    let out = "";
    const write = (s: string | Uint8Array) => ((out += String(s)), true);
    vi.spyOn(process.stdout, "write").mockImplementation(write);
    vi.spyOn(process.stderr, "write").mockImplementation(write);
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await import("../../scripts/escrow-direct");
    await vi.waitFor(() => expect(out).toContain("escrow:direct failed"));
    expect(out).toMatch(/testnet/i);
  });
});

describe("escrow:close --record asked on the other network", () => {
  it("says which network to name, instead of only that the transaction did not succeed", async () => {
    const elsewhere = { readCall: async () => null } as unknown as EscrowPort;
    const refusal = await recordOutside({ contractId: CONTRACT, txHash: "a".repeat(64), say: () => undefined }, elsewhere, null as unknown as Db).catch((e: unknown) => e);
    const said = failure("close", refusal);
    expect(said).toMatch(/^close failed on Stellar testnet: Horizon does not report a{64} as a successful/);
    expect(said).toContain("For an escrow on mainnet put NEXT_PUBLIC_STELLAR_NETWORK=mainnet in front of the command");
  });

  it("a sweep it signed itself went to the network it was asked for: no such hint there", async () => {
    const e = new FakeEscrow();
    const resolver = Keypair.random();
    const roles = { funder: "G_FUNDER", platformAdmin: "G_ADMIN", platformOps: "G_OPS", disputeResolver: resolver.publicKey() };
    const deploy = await e.buildDeploy({ engagementId: "c1", title: "t", description: "d", roles, signer: roles.funder, closeMilestone: { description: "close", amount: "0.0000001" } });
    const contractId = (await e.submit(deploy.unsignedXdr)).contractId!;
    await e.submit((await e.buildFund(contractId, roles.funder, "5", e.rolesOf(contractId))).unsignedXdr);
    await e.submit((await e.buildDispute(contractId, roles.funder, [0]))[0]!.unsignedXdr);
    e.failNextSubmit("accept-without-effect");
    const refusal = await returnRemainder({ contractId, signers: { resolver }, say: () => undefined }, e, null).catch((err: unknown) => err);
    const said = failure("close", refusal);
    expect(said).toMatch(/Horizon does not report [0-9a-f]{64} as successful/);
    expect(said).not.toContain("NEXT_PUBLIC_STELLAR_NETWORK");
  });
});
