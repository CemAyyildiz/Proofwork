import { horizonOperationsSchema, horizonRootSchema, horizonTransactionSchema, type OnchainRead } from "@/domain/onchain-check";

/** A visitor waits at most this long for Horizon before the check says it did not answer. */
const TIMEOUT_MS = 10_000;

/** The browser's fetch, asking Horizon directly: no cookie goes with it and no server of ours is in between. */
const browserFetch = (url: string) => fetch(url, { credentials: "omit", signal: AbortSignal.timeout(TIMEOUT_MS) });

/**
 * Reads a decision's transaction, its operations and the network's name from
 * Horizon. Called from the visitor's browser only. Never throws: every
 * failure is an answer the page can show.
 */
export async function readDecisionTx(horizonUrl: string, txHash: string, get: (url: string) => Promise<Response> = browserFetch): Promise<OnchainRead> {
  const txUrl = `${horizonUrl}/transactions/${encodeURIComponent(txHash)}`;
  try {
    const [root, tx, ops] = await Promise.all([get(`${horizonUrl}/`), get(txUrl), get(`${txUrl}/operations?limit=50`)]);
    if (tx.status === 404) return { kind: "not-found" };
    if (!root.ok || !tx.ok || !ops.ok) return { kind: "no-answer" };
    return {
      kind: "read",
      networkPassphrase: horizonRootSchema.parse(await root.json()).network_passphrase,
      transaction: horizonTransactionSchema.parse(await tx.json()),
      operations: horizonOperationsSchema.parse(await ops.json())._embedded.records,
    };
  } catch {
    return { kind: "no-answer" };
  }
}
