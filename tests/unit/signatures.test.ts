import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { signatureGap } from "@/escrow/signatures";

/** Why the network refuses an envelope over its signatures, from the envelope and the account's own record on Horizon. */

const own = Keypair.random();
const second = Keypair.random();
const stranger = Keypair.random();

function envelope(...signers: Keypair[]): string {
  const tx = new TransactionBuilder(new Account(own.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.manageData({ name: "a", value: "b" }))
    .setTimeout(60)
    .build();
  for (const k of signers) tx.sign(k);
  return tx.toXDR();
}

type Signer = { key: string; weight: number; type: string };
const key = (k: Keypair, weight: number): Signer => ({ key: k.publicKey(), weight, type: "ed25519_public_key" });
const account = (thresholds: [number, number, number], ...signers: Signer[]) => ({
  id: own.publicKey(),
  thresholds: { low_threshold: thresholds[0], med_threshold: thresholds[1], high_threshold: thresholds[2] },
  signers,
});
const gap = (xdr: string, body: unknown) => signatureGap(TransactionBuilder.fromXDR(xdr, Networks.TESTNET), body);

describe("signatureGap", () => {
  const plain = account([0, 0, 0], key(own, 1));
  const twoOfTwo = account([1, 2, 2], key(own, 1), key(second, 1));

  it("the account's own signature is enough on an ordinary account", () => {
    expect(gap(envelope(own), plain)).toBeNull();
  });

  it("a signature by a key the account does not know, and none at all", () => {
    expect(gap(envelope(stranger), plain)).toBe("another-account");
    expect(gap(envelope(), plain)).toBe("another-account");
  });

  it("one of two signatures an account asks for is too few; both are enough", () => {
    expect(gap(envelope(own), twoOfTwo)).toBe("too-few");
    expect(gap(envelope(own, second), twoOfTwo)).toBeNull();
    // The same key twice counts once.
    expect(gap(envelope(own, own), twoOfTwo)).toBe("too-few");
  });

  it("a key switched off counts for nothing, a co-signer that is enough alone is fine", () => {
    const handedOver = account([0, 0, 0], key(own, 0), key(second, 1));
    expect(gap(envelope(own), handedOver)).toBe("another-account");
    expect(gap(envelope(second), handedOver)).toBeNull();
  });

  it("says nothing when it cannot tell: another kind of signer, or a body it cannot read", () => {
    const hashed = account([1, 2, 2], key(own, 1), { key: "X…", weight: 1, type: "sha256_hash" });
    expect(gap(envelope(own), hashed)).toBeNull();
    // One that is switched off can add nothing, so the count is complete.
    expect(gap(envelope(own), account([1, 2, 2], key(own, 1), { key: "X…", weight: 0, type: "sha256_hash" }))).toBe("too-few");
    expect(gap(envelope(own), { status: 404 })).toBeNull();
    expect(gap(envelope(own), null)).toBeNull();
  });
});
