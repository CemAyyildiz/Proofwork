/**
 * Typed application errors. Every boundary (server action, route handler,
 * script) maps these to a response; nothing else throws raw strings.
 */
export type ErrorCode =
  | "VALIDATION"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "EXPIRED"
  | "RATE_LIMITED"
  /** A backend this request depends on is down (the rate limiter): nothing was done, retry shortly. */
  | "UNAVAILABLE"
  | "ESCROW"
  | "LEDGER"
  | "X"
  | "INTERNAL";

export const EXPIRED_MESSAGE =
  "The transaction expired before it was sent: a wallet has about 2 minutes to sign. Press the button again and sign right away.";

/** What a form shows after a server fault: the write may have been recorded before it failed. */
export const INTERNAL_MESSAGE = "Proofwork hit an error. Reload the page to see whether it went through, then try again.";

export const RATE_LIMITED_MESSAGE = "Too many tries. Wait a few minutes and try again.";
/** For the limits that count over an hour. */
export const RATE_LIMITED_HOUR_MESSAGE = "Too many tries. Wait an hour and try again.";

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AppError";
  }

  static validation(message: string, details?: Record<string, unknown>): AppError {
    return new AppError("VALIDATION", message, details);
  }
  /** The default is what a form shows when the 24-hour sign-in ended under an open page. */
  static unauthenticated(message = "Your sign-in has ended. Connect your wallet again."): AppError {
    return new AppError("UNAUTHENTICATED", message);
  }
  static forbidden(message = "not allowed"): AppError {
    return new AppError("FORBIDDEN", message);
  }
  static notFound(what: string): AppError {
    return new AppError("NOT_FOUND", `${what} not found`);
  }
  static conflict(message: string): AppError {
    return new AppError("CONFLICT", message);
  }
  /** A signed transaction past its own timeBounds.maxTime: nothing was sent, prepare again. */
  static expired(): AppError {
    return new AppError("EXPIRED", EXPIRED_MESSAGE);
  }
}

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}

export function httpStatus(code: ErrorCode): number {
  switch (code) {
    case "VALIDATION":
      return 400;
    case "UNAUTHENTICATED":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
    case "EXPIRED":
      return 409;
    case "RATE_LIMITED":
      return 429;
    case "UNAVAILABLE":
      return 503;
    case "ESCROW":
    case "LEDGER":
    case "X":
      return 502;
    case "INTERNAL":
      return 500;
  }
}

/**
 * True when a Postgres unique constraint rejected the write (SQLSTATE 23505).
 * Drizzle wraps driver errors, so the `cause` chain is walked; postgres-js and
 * PGlite both expose the SQLSTATE as `code`.
 */
export function isUniqueViolation(e: unknown): boolean {
  let cur: unknown = e;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth++) {
    if ((cur as { code?: unknown }).code === "23505") return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}
