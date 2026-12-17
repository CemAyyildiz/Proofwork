import type { Instrumentation } from "next";
import { describeError, log } from "@/lib/logger";

/**
 * Every server error Next.js captures (render, route handler, server action,
 * proxy) becomes one structured `request failed` line. Only the route, method,
 * digest and the error's name and message: no headers, no query string, no
 * body. The logger redacts anything shaped like a secret in the message.
 */
export const onRequestError: Instrumentation.onRequestError = (err, request, context) => {
  const error = err instanceof Error ? err : null;
  const digest = typeof err === "object" && err !== null && "digest" in err ? String(err.digest) : null;
  const q = request.path.indexOf("?");
  log.error("request failed", {
    route: context.routePath,
    routeType: context.routeType,
    path: q === -1 ? request.path : request.path.slice(0, q),
    method: request.method,
    digest,
    name: error?.name ?? typeof err,
    message: describeError(err).slice(0, 500),
  });
};
