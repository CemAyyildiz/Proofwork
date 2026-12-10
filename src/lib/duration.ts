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
 * Kept free at the end of a money route. An approve run checks its budget
 * before the X checks, before the append and before each deliver and each
 * approve, so at most one such step (a Trustless Work write, its submit and
 * the chain read that confirms it) is still running once the budget is spent;
 * it fits inside this margin, before the platform stops the function.
 */
export const MONEY_ROUTE_MARGIN_MS = 60_000;

/** How long an approve run starts new steps; past it, it returns the unfinished picks and the client sends them again. */
export const APPROVE_TIME_BUDGET_MS = MONEY_ROUTE_MAX_DURATION_S * 1000 - MONEY_ROUTE_MARGIN_MS;
