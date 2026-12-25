import { z } from "zod";

/**
 * Compares a decision record with what Stellar holds for it. Pure: the
 * answers of Horizon come in, a verdict goes out. The browser does the
 * reading (components/onchain-read.ts), so no server of ours is asked whether
 * our own record is right.
 */

const recordSchema = z.object({
  v: z.union([z.literal(1), z.literal(2)]),
  submission: z.string().min(1),
  outcome: z.enum(["PASS", "FAIL"]),
  reason: z.string().min(1),
  appealOf: z.string().nullable(),
});

/**
 * The data entry a record is written as, worked out from the record alone and
 * not from what a page says about it. Same format as `ledgerKey` and
 * `ledgerValue` in ledger/canonical.ts, which a browser cannot load. Null for
 * text that is not a decision record.
 */
export function entryOf(canonicalJson: string, hash: string): { key: string; value: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(canonicalJson);
  } catch {
    return null;
  }
  const r = recordSchema.safeParse(parsed);
  if (!r.success) return null;
  const { v, submission, outcome, reason, appealOf } = r.data;
  return { key: `pw:${submission}${appealOf === null ? "" : ":a1"}`, value: `v${v}|${outcome}|${reason}|${hash.slice(0, 16)}` };
}

export const horizonRootSchema = z.object({ network_passphrase: z.string() });
export const horizonTransactionSchema = z.object({
  hash: z.string(),
  successful: z.boolean(),
  memo_type: z.string(),
  memo: z.string().optional(),
  source_account: z.string(),
  created_at: z.string(),
});
export const horizonOperationsSchema = z.object({
  _embedded: z.object({
    records: z.array(z.object({ type: z.string(), source_account: z.string(), name: z.string().optional(), value: z.string().nullish() })),
  }),
});

/** What Horizon answered: the three bodies, a transaction it does not have, or nothing usable. */
export type OnchainRead =
  | { kind: "read"; networkPassphrase: string; transaction: z.infer<typeof horizonTransactionSchema>; operations: z.infer<typeof horizonOperationsSchema>["_embedded"]["records"] }
  | { kind: "not-found" }
  | { kind: "no-answer" };

export interface OnchainExpected {
  txHash: string;
  canonicalJson: string;
  /** SHA-256 of `canonicalJson`, hex, as the browser computed it. */
  hash: string;
  /** The accounts Proofwork writes decisions from. Empty when none is published for this record. */
  accounts: readonly string[];
  networkPassphrase: string;
}

export type OnchainResult =
  /** Everything agrees. `at` is the time of the ledger that holds it. */
  | { kind: "match"; source: string; at: string }
  /** Everything agrees, but there is no published address to compare the sender with. */
  | { kind: "sender-unknown"; source: string; at: string }
  /** `problems`: one sentence each. */
  | { kind: "mismatch"; problems: string[] }
  | { kind: "not-found" }
  | { kind: "no-answer" };

/** The bytes of a base64 text, or null when it is not base64. */
function bytesOf(base64: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
function hexOf(base64: string): string | null {
  const bytes = bytesOf(base64);
  return bytes ? Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("") : null;
}
function textOf(base64: string): string | null {
  const bytes = bytesOf(base64);
  return bytes ? new TextDecoder().decode(bytes) : null;
}

export function checkOnChain(expected: OnchainExpected, read: OnchainRead): OnchainResult {
  if (read.kind !== "read") return { kind: read.kind };
  const { transaction: tx, operations } = read;
  const problems: string[] = [];
  if (read.networkPassphrase !== expected.networkPassphrase) problems.push("The answer comes from another Stellar network.");
  if (tx.hash !== expected.txHash) problems.push("Horizon answered with another transaction.");
  if (!tx.successful) problems.push("The transaction failed, so it recorded nothing.");
  if (tx.memo_type !== "hash" || tx.memo === undefined || hexOf(tx.memo) !== expected.hash) problems.push("The transaction's memo is not the hash of this record.");

  const entry = entryOf(expected.canonicalJson, expected.hash);
  // An empty value removes the entry: since December 2026 the same transaction sets it and removes it, and the record stays in the transaction.
  const sets = operations.filter((o) => o.type === "manage_data" && o.name === entry?.key && o.value);
  if (!entry || sets.length === 0) problems.push("The transaction does not write this decision's entry.");
  else if (sets.some((o) => textOf(o.value ?? "") !== entry.value)) problems.push("The entry the transaction writes is not this decision.");

  // An operation can act for another account than the transaction's own.
  const senders = [tx.source_account, ...sets.map((o) => o.source_account)];
  const stranger = senders.find((s) => (expected.accounts.length > 0 ? !expected.accounts.includes(s) : s !== tx.source_account));
  if (stranger) problems.push(`It was sent by ${stranger}, which is not Proofwork's ledger account.`);

  if (problems.length > 0) return { kind: "mismatch", problems };
  return { kind: expected.accounts.length > 0 ? "match" : "sender-unknown", source: tx.source_account, at: tx.created_at };
}

/** The result in words: what was found and what it means. */
export function onchainWords(r: OnchainResult): { title: string; detail: string } {
  switch (r.kind) {
    case "match":
      return { title: "On chain", detail: "The transaction succeeded, its memo is this hash, its entry is this decision, and Proofwork's ledger account sent it." };
    case "sender-unknown":
      return { title: "Stellar carries this hash", detail: `The transaction succeeded, its memo is this hash and its entry is this decision. It was sent by ${r.source}, a test account Proofwork has not listed.` };
    case "mismatch":
      return { title: "Stellar says something else", detail: r.problems.join(" ") };
    case "not-found":
      return { title: "Horizon does not have this transaction", detail: "Public Horizon servers drop old history, and a testnet reset removes all of it. Open the transaction in the explorer to check it there. The hash above was still checked on your device." };
    case "no-answer":
      return { title: "Stellar was not read", detail: "Horizon, Stellar's public server, did not answer. Run the check again or open the transaction in the explorer. The hash above was still checked on your device." };
  }
}
