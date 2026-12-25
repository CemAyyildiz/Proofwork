/** Display helpers. Amounts stay strings everywhere else; this is presentation only. */
export function formatUsdc(amount: string | number): string {
  const s = String(amount);
  const [whole, frac = ""] = s.split(".");
  const trimmed = frac.replace(/0+$/, "");
  return `${Number(whole).toLocaleString("en-US")}${trimmed ? "." + trimmed : ""} USDC`;
}

export function formatDate(d: Date): string {
  return d.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";
}

/** UTC to the second, for log rows where the minute is too coarse: "2026-10-13 09:31:07 UTC". */
export function formatTimestamp(d: Date): string {
  return `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/**
 * Keeps `head` leading and `tail` trailing characters around an ellipsis.
 * A value that would not get shorter is returned unchanged.
 */
export function truncateMiddle(value: string, head: number, tail: number): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${tail > 0 ? value.slice(-tail) : ""}`;
}

/** The first letter in upper case. */
export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** A message as the start of a sentence that goes on: one trailing period dropped, so ". Nothing was sent." never reads "..". */
export const clause = (text: string): string => text.replace(/\.$/, "");

/** Wallet address, 4 + 4. */
export function shortKey(k: string): string {
  return truncateMiddle(k, 4, 4);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Short UTC date for public pages, e.g. "2 Oct · 18:00 UTC" (EXPERIENCE.md voice). */
export function formatDateShort(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""} · ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** The UTC day alone, e.g. "2 Oct", for tight rows where `formatDateShort` would wrap; the full time goes in a `title`. */
export function formatDay(d: Date): string {
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""}`;
}

/**
 * Escrow budget meter for the contributor page: the share of the budget still
 * held, clamped to 0–100. Null when the balance could not be read or there is
 * no budget, so the page shows no meter rather than a guess.
 */
export function budgetMeter(balance: string | null, budget: string): { pct: number; label: string } | null {
  const total = Number(budget);
  if (balance === null || !(total > 0)) return null;
  const left = Number(balance);
  const pct = Math.min(100, Math.max(0, (left / total) * 100));
  return { pct, label: `${formatUsdc(balance).replace(/ USDC$/, "")} of ${formatUsdc(budget)} left` };
}

/**
 * Coarse distance from `now` to `d` for a line next to a full date:
 * "in 6d 4h", "in 3h", "in <1m", "9d ago", "just now". Days and hours only; the full
 * UTC date beside it carries the exact time.
 */
export function formatRelative(d: Date, now: Date): string {
  const ms = d.getTime() - now.getTime();
  const abs = Math.abs(ms);
  const days = Math.floor(abs / 86_400_000);
  const hours = Math.floor((abs % 86_400_000) / 3_600_000);
  const minutes = Math.floor((abs % 3_600_000) / 60_000);
  const span = days > 0 ? (days < 7 && hours > 0 ? `${days}d ${hours}h` : `${days}d`) : hours > 0 ? `${hours}h` : minutes > 0 ? `${minutes}m` : null;
  if (span === null) return ms > 0 ? "in <1m" : "just now";
  return ms > 0 ? `in ${span}` : `${span} ago`;
}
