import { createHash } from "node:crypto";
import { Account, Keypair, Operation, StrKey, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { z } from "zod";

/**
 * Pure wallet-signature verification, no I/O. A wallet proves its key by
 * signing a message or, when it signs transactions only (LOBSTR's phone app),
 * a transaction that can never be submitted. A message is verified against
 * SEP-53 ("Stellar Signed Message") first, then raw bytes, because wallets
 * differ in which convention they implement.
 */
const SEP53_PREFIX = "Stellar Signed Message:\n";

export const pubkeySchema = z.string().refine((v) => StrKey.isValidEd25519PublicKey(v), "invalid public key");

/**
 * What a login signature covers, SIWE / SEP-10 style: the site that asked,
 * the account, the network, the nonce and its validity window. A signature
 * collected by another site, for another network or after expiry never
 * verifies here. The server builds this text from its own records and the
 * request it is answering; the wallet signs it exactly as received.
 */
export interface ChallengeFields {
  /** Host of the site the request reached (`proofwork.app`, `localhost:3000`), never caller input. */
  host: string;
  pubkey: string;
  /** "Stellar testnet" / "Stellar mainnet". */
  network: string;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
}

export function challengeMessage(f: ChallengeFields): string {
  return [
    `${f.host} asks you to sign in to Proofwork`,
    `account: ${f.pubkey}`,
    `network: ${f.network}`,
    `nonce: ${f.nonce}`,
    `issued at: ${f.issuedAt.toISOString()}`,
    `expires at: ${f.expiresAt.toISOString()}`,
  ].join("\n");
}

export function verifySignedMessage(pubkey: string, message: string, signatureBase64: string): boolean {
  if (!StrKey.isValidEd25519PublicKey(pubkey)) return false;
  const kp = Keypair.fromPublicKey(pubkey);
  const sig = Buffer.from(signatureBase64, "base64");
  if (sig.length !== 64) return false;
  const sep53 = createHash("sha256").update(SEP53_PREFIX + message, "utf8").digest();
  if (kp.verify(sep53, sig)) return true;
  return kp.verify(Buffer.from(message, "utf8"), sig);
}

/** The most bytes a data entry's name can hold on Stellar. */
const MAX_DATA_NAME = 64;

/** What the wallet shows as the data entry's name. A host too long for it (a preview deployment) is named by its hash. */
function dataName(host: string): string {
  const name = `${host} auth`;
  return Buffer.byteLength(name) <= MAX_DATA_NAME ? name : createHash("sha256").update(host, "utf8").digest("hex");
}

/**
 * The same challenge as a transaction, SEP-10 style: one data entry that names
 * the site and carries the nonce, valid as long as the nonce is. Its sequence
 * number is 0, which no account can use, so the network refuses it whoever
 * signs it.
 */
export function challengeTransaction(f: ChallengeFields, networkPassphrase: string): Transaction {
  const seconds = (d: Date) => Math.floor(d.getTime() / 1000);
  // The builder adds one to the account's sequence number.
  return new TransactionBuilder(new Account(f.pubkey, "-1"), {
    fee: "100",
    networkPassphrase,
    timebounds: { minTime: seconds(f.issuedAt), maxTime: seconds(f.expiresAt) },
  })
    .addOperation(Operation.manageData({ name: dataName(f.host), value: f.nonce }))
    .build();
}

/**
 * True when `envelopeBase64` carries `pubkey`'s signature over `expected`, the
 * transaction the server built itself. Only the signatures are read from the
 * envelope: whatever else it says does not count.
 */
export function verifySignedTransaction(pubkey: string, expected: Transaction, envelopeBase64: string): boolean {
  let signatures: Buffer[];
  try {
    const envelope = xdr.TransactionEnvelope.fromXDR(envelopeBase64, "base64");
    if (envelope.switch() !== xdr.EnvelopeType.envelopeTypeTx()) return false;
    signatures = envelope.v1().signatures().map((s) => s.signature());
  } catch {
    return false;
  }
  const kp = Keypair.fromPublicKey(pubkey);
  const hash = expected.hash();
  return signatures.some((s) => s.length === 64 && kp.verify(hash, s));
}
