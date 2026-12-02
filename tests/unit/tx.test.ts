import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { isExpired, txHashOf, txMaxTime } from "@/lib/tx";

const SOURCE = Keypair.random().publicKey();

function envelope(maxTime: number | null): string {
  const b = new TransactionBuilder(new Account(SOURCE, "0"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
    ...(maxTime === null ? {} : { timebounds: { minTime: 0, maxTime } }),
  }).addOperation(Operation.manageData({ name: "t", value: "v" }));
  return (maxTime === null ? b.setTimeout(0) : b).build().toXDR();
}

describe("txMaxTime / isExpired", () => {
  it("reads the envelope's own maxTime in unix seconds", () => {
    expect(txMaxTime(envelope(1_800_000_000))).toBe(1_800_000_000);
  });

  it("no upper bound reads as null and is never expired", () => {
    const xdr = envelope(null);
    expect(txMaxTime(xdr)).toBeNull();
    expect(isExpired(xdr, Date.now() + 10 * 365 * 86_400_000)).toBe(false);
  });

  it("expired once maxTime is at or before now", () => {
    const xdr = envelope(1_000);
    expect(isExpired(xdr, 999_000)).toBe(false);
    expect(isExpired(xdr, 1_000_000)).toBe(true);
    expect(isExpired(xdr, 1_000_001)).toBe(true);
  });

  it("a malformed envelope is a validation error, as for the hash", () => {
    expect(() => txMaxTime("not-xdr")).toThrow(/invalid transaction envelope/);
    expect(() => txHashOf("not-xdr")).toThrow(/invalid transaction envelope/);
  });
});
