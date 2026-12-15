import { NextResponse, type NextRequest } from "next/server";
import { contentSecurityPolicy, newNonce } from "@/config/csp";
import { parseNetwork } from "@/config/network";

/**
 * Gives every request its own CSP nonce. The policy goes on the request, where
 * Next.js reads the nonce while rendering and stamps it on its scripts, and on
 * the response, where the browser enforces it. The other security headers are
 * static and come from next.config.ts.
 *
 * Every page is rendered per request (the root layout reads the nonce), since
 * a page built ahead of time would carry no nonce and none of its scripts
 * would run.
 */
const NETWORK = parseNetwork(process.env.NEXT_PUBLIC_STELLAR_NETWORK);
const DEV = process.env.NODE_ENV === "development";

export function proxy(request: NextRequest): NextResponse {
  const nonce = newNonce();
  const csp = contentSecurityPolicy({ nonce, network: NETWORK, dev: DEV });

  // `set` replaces whatever the client sent under these names.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  // A public profile is rendered for the session that asks (its owner sees an unnamed page as a preview): no shared cache may keep it.
  if (request.nextUrl.pathname.startsWith("/u/")) response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = {
  // Everything but build assets: hashed JS/CSS files are not documents, a CSP on them does nothing.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
