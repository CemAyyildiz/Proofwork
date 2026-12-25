import { type FeeBumpTransaction, Keypair, type Transaction } from "@stellar/stellar-sdk";
import { z } from "zod";
import { neededWeight, thresholdsSchema } from "@/domain/signer-weight";

/**
 * Why the network refuses an envelope over its signatures.
 *   another-account  none of them is by a key the sending account knows
 *   too-few          the account's own keys signed, but it asks for more
 */
export type SignatureGap = "another-account" | "too-few";

const signersSchema = z.object({
  thresholds: thresholdsSchema,
  signers: z.array(z.object({ key: z.string(), weight: z.number(), type: z.string() })),
});

/**
 * What the signatures on `tx` lack for a contract call by the account whose
 * Horizon body is `account`; null when they are enough or it cannot be told:
 * the body is not readable, or the account has signers of another kind than a
 * key. For naming the cause after a refusal, never for refusing before the
 * send: a signature this does not know may still be one the network takes.
 */
export function signatureGap(tx: Transaction | FeeBumpTransaction, account: unknown): SignatureGap | null {
  const parsed = signersSchema.safeParse(account);
  if (!parsed.success) return null;
  const counting = parsed.data.signers.filter((s) => s.weight > 0);
  if (counting.some((s) => s.type !== "ed25519_public_key")) return null;
  const hash = tx.hash();
  const signed = counting.filter((s) => {
    const key = Keypair.fromPublicKey(s.key);
    return tx.signatures.some((d) => d.hint().equals(key.signatureHint()) && key.verify(hash, d.signature()));
  });
  if (signed.length === 0) return "another-account";
  return signed.reduce((sum, s) => sum + s.weight, 0) >= neededWeight(parsed.data.thresholds) ? null : "too-few";
}
