/**
 * Time limits for the routes that move or record money (payouts, escrow,
 * remainder, review decisions, sealed-review finalize).
 *
 * `maxDuration` is the most Vercel Hobby allows: 300 s, with Fluid compute
 * (Vercel's default). Each route file repeats the literal, because a route
 * segment config must be a static value; tests/unit/money-routes.test.ts
 * checks that every one equals this constant.
 */
export const MONEY_ROUTE_MAX_DURATION_S = 300;

/**
 * Kept free at the end of a money route: one payout step (a Trustless Work
 * write, its submit and the chain read that confirms it) fits inside it, so
 * work started before the budget ran out finishes before the platform stops
 * the function.
 */
export const MONEY_ROUTE_MARGIN_MS = 60_000;

/** How long an approve run starts new picks; past it, it returns what is done and the client sends the rest. */
export const APPROVE_TIME_BUDGET_MS = MONEY_ROUTE_MAX_DURATION_S * 1000 - MONEY_ROUTE_MARGIN_MS;
