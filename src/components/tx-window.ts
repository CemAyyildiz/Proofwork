/**
 * Trustless Work builds every escrow transaction to expire about 2 minutes
 * after it is built. The server refuses one signed later with `EXPIRED`
 * before anything is sent; the signer prepares again.
 */
export const SIGN_WITHIN = "Sign within 2 min…";

/** The server's `EXPIRED` answer: the signed transaction was never sent. */
export class TxExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TxExpiredError";
  }
}

/** Throws a TxExpiredError when a JSON error body is the server's `EXPIRED`. */
export function throwIfExpired(json: unknown): void {
  if (json && typeof json === "object" && (json as { error?: unknown }).error === "EXPIRED") {
    const message = (json as { message?: unknown }).message;
    throw new TxExpiredError(typeof message === "string" ? message : "The transaction expired before it was sent");
  }
}
