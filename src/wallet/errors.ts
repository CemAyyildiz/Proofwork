/**
 * What a page says about a wallet that failed. Apart from `onboarding.ts`,
 * because the wallet button on every page needs this and not the schema
 * library that comes with reading accounts.
 */

export class OnboardingError extends Error {
  constructor(
    readonly kind: "unreachable" | "rejected",
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "OnboardingError";
  }
}

/** The text in whatever a wallet threw, or null when there is none. */
export function messageOf(e: unknown): string | null {
  const message = e && typeof e === "object" ? (e as { message?: unknown }).message : undefined;
  return typeof message === "string" && message.trim() !== "" ? message : null;
}

/**
 * True when the browser keeps no cookies or site data for this site: reading
 * `localStorage`, which the wallet library does as it loads, throws a
 * SecurityError then. In Chrome its text says "Access is denied".
 */
function storageBlocked(e: object): boolean {
  return (e as { name?: unknown }).name === "SecurityError";
}

/**
 * True when the wallet reported that the user declined to sign. Wallets Kit
 * normalises wallet errors to `{ code, message }`; Freighter uses code -4 for
 * a user rejection and says "rejected"/"declined" in the message.
 */
export function isSignatureRejection(e: unknown): boolean {
  if (!e || typeof e !== "object" || e instanceof OnboardingError || storageBlocked(e)) return false;
  if ((e as { code?: unknown }).code === -4) return true;
  return /reject|declin|cancel|denied/i.test(messageOf(e) ?? "");
}

/**
 * A message for any thrown value: Wallets Kit rejects with plain
 * `{ code, message }` objects, not Errors. The kit is loaded on the first
 * wallet action; when one of its files does not arrive (a weak network, or a
 * tab left open over a deploy), the loader names the file, and pressing again
 * asks for the same one.
 */
export function walletErrorMessage(e: unknown): string {
  if (e && typeof e === "object" && storageBlocked(e)) {
    return "This browser blocks cookies and site data here, and no wallet can connect without them. Allow them for this site, reload the page and try again.";
  }
  const message = messageOf(e);
  if (message?.startsWith("Failed to load chunk ")) return "Part of this page did not load, so your wallet could not be asked. Reload the page and try again.";
  return message ?? "The wallet gave no answer. Try again.";
}
