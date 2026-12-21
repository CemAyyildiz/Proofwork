/**
 * Structured JSON logger. Redacts anything that looks like a Stellar secret
 * seed or an API key before it reaches stdout. Use this, never console.*.
 */
type Level = "debug" | "info" | "warn" | "error";

const SECRET_PATTERNS = [
  /S[A-Z2-7]{55}/g,
  /(x-api-key|api[_-]?key|token|secret)["']?\s*[:=]\s*["']?[^"'\s,}]+/gi,
  // An Authorization value, and the credentials of a URL (a database connection string in a driver's error).
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?<=:\/\/)[^\s/@:]+:[^\s/@]+(?=@)/g,
];

/**
 * An error's message for a log line. A failed query (drizzle's
 * `DrizzleQueryError`) names the statement and then its parameter values,
 * which are whatever the request carried: a profile's contact fields, a
 * request's note, a signed envelope. The values are dropped and the
 * database's own error code and message are kept in their place.
 */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const at = e.message.indexOf("\nparams:");
  if (!e.message.startsWith("Failed query:") || at === -1) return e.message;
  const cause = e.cause instanceof Error ? e.cause : null;
  const code = cause && "code" in cause && typeof cause.code === "string" ? ` [${cause.code}]` : "";
  return `${e.message.slice(0, at)}${cause ? `: ${cause.message}${code}` : ""}`;
}

function redact(value: unknown): unknown {
  if (typeof value === "string") {
    return SECRET_PATTERNS.reduce<string>((s, re) => s.replace(re, "[redacted]"), value);
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redact(v)]));
  }
  return value;
}

function emit(level: Level, msg: string, fields?: Record<string, unknown>): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...(fields ? (redact(fields) as object) : {}) });
  if (level === "error" || level === "warn") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => {
    if (process.env["NODE_ENV"] !== "production") emit("debug", msg, fields);
  },
  info: (msg: string, fields?: Record<string, unknown>) => emit("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit("error", msg, fields),
};
