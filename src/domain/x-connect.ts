import { z } from "zod";
import { safeNext } from "./profile";

/**
 * Pure rules shared by the X connect routes, the service and the campaign
 * page. No I/O.
 */

/** X documents a user ID as `^[0-9]{1,19}$`. Kept as a decimal string, in its one canonical spelling: no leading zero. */
export const xUserIdSchema = z.string().regex(/^[1-9][0-9]{0,18}$/);

/**
 * Where the contributor goes back to after the flow: a campaign slug, never a
 * URL. The alphabet is what `slugify` in services/campaign.ts can produce.
 */
export const returnSlugSchema = z.string().regex(/^[a-z0-9_-]{1,80}$/);

/** Every way a connect attempt can end. The campaign page reads one as `?x=<outcome>`. */
export const X_OUTCOMES = [
  "connected",
  "taken",
  "wallet_bound",
  "cancelled",
  "retry",
  "signin",
  "x_failed",
  "unavailable",
  "rate_limited",
  "blocked",
  /** X opened the callback in a browser that holds nothing of the flow: typically its app handed the phone's default browser the address. */
  "elsewhere",
  /** The link was on a page of another wallet than the one signed in to the browser by then. */
  "other_wallet",
] as const;

export type XOutcome = (typeof X_OUTCOMES)[number];

export const xOutcomeSchema = z.enum(X_OUTCOMES);

/**
 * The return target a connect started from the profile page carries. No
 * campaign can have this slug: `slugify` in services/campaign.ts always
 * appends `-<6 chars>`.
 */
export const PROFILE_RETURN = "profile";

/** The return target a connect started from the welcome flow carries; like `PROFILE_RETURN`, no campaign slug can match it. */
export const WELCOME_RETURN = "welcome";

/** Where a flow goes back to. `next` is where the welcome flow goes on to once it is over; other starts have none. */
export interface XReturn {
  slug: string;
  next?: string;
}

/** Longer paths are dropped: `next` travels in a cookie, which a browser refuses past 4 KB. */
const NEXT_MAX = 400;

/** The return target from what the connect link carried: `next` only for the welcome flow, and only a path on this site. */
export function xReturn(slug: string, rawNext?: string): XReturn {
  const next = slug === WELCOME_RETURN ? safeNext(rawNext) : "/";
  return next === "/" || next.length > NEXT_MAX ? { slug } : { slug, next };
}

/** The campaign page a path leads to, or null. */
export function campaignOf(path: string | undefined): string | null {
  return /^\/c\/([a-z0-9_-]{1,80})(?:[?#]|$)/.exec(path ?? "")?.[1] ?? null;
}

/**
 * The campaign page's submit panel with the outcome attached, or the profile
 * account's Connections section for `PROFILE_RETURN`, or the welcome flow's X
 * step for `WELCOME_RETURN`, with where that flow goes on to.
 */
export function returnPath({ slug, next }: XReturn, outcome: XOutcome): string {
  if (slug === PROFILE_RETURN) return `/profile?tab=settings&section=connections&x=${outcome}`;
  if (slug === WELCOME_RETURN) return `/welcome?step=x&x=${outcome}${next ? `&next=${encodeURIComponent(next)}` : ""}`;
  return `/c/${slug}?x=${outcome}#submit`;
}

/** The link that starts Sign in with X for `wallet`, the one its page shows, and comes back to `slug`. */
export function connectPath(slug: string, wallet: string, next = "/"): string {
  return `/api/x/connect?slug=${encodeURIComponent(slug)}&wallet=${encodeURIComponent(wallet)}${next === "/" ? "" : `&next=${encodeURIComponent(next)}`}`;
}

/** Which page a flow started on, for the log: never which campaign. */
export function startedFrom(target: XReturn | null): "campaign" | "settings" | "welcome" | "unknown" {
  if (target === null) return "unknown";
  return target.slug === PROFILE_RETURN ? "settings" : target.slug === WELCOME_RETURN ? "welcome" : "campaign";
}

/** Phone or computer, for the log: flows get lost on phones, where X's own app takes part. */
export function deviceOf(userAgent: string | null): "phone" | "computer" {
  return /Android|iPhone|iPad|Mobile/i.test(userAgent ?? "") ? "phone" : "computer";
}

/**
 * Whether the page tells the person how else to connect: they tapped the
 * link, came back to the page X left behind, and the page, asked again, still
 * has no connection (it shows the link only while there is none).
 */
export function showOtherWay(s: { tapped: boolean; back: boolean; refreshing: boolean }): boolean {
  return s.tapped && s.back && !s.refreshing;
}

/** Where an attempt ends when nothing says which campaign started it: the campaign list, with the outcome. */
export function noCampaignPath(outcome: XOutcome): string {
  return `/explore?x=${outcome}`;
}
