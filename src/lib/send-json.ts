import { PAGE_WALLET_HEADER, pageWallet } from "./page-wallet";
import { signedOut } from "./signed-out";

/** The request got no answer at all: no signal, or the connection dropped. */
export class NoAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoAnswerError";
  }
}

/** What a form says then. The server may have got the request, so the page never says that it did not. */
export const MAYBE_SAVED = "Proofwork did not answer, so this may or may not have been saved. Reload the page before you try again.";

/**
 * `fetch` for the app's own routes. A dropped connection does not say whether
 * the server got the request, so this does not either; the caller adds what
 * that means for its step. It replaces the browser's "Load failed". The
 * request names the wallet the page shows, and a 401 tells the page's wallet
 * button that the sign-in is over.
 */
export async function fetchOrSay(
  path: string,
  init: RequestInit & { headers?: Record<string, string> },
  noAnswer = "Proofwork did not answer. Check your connection.",
): Promise<Response> {
  const wallet = pageWallet.get();
  let res: Response;
  try {
    res = await fetch(path, wallet === null ? init : { ...init, headers: { ...init.headers, [PAGE_WALLET_HEADER]: wallet } });
  } catch {
    throw new NoAnswerError(noAnswer);
  }
  if (res.status === 401) signedOut.set(true);
  // Every route that does not sign in or out asks for the sign-in first, so this one was let in: by a sign-in from another tab, perhaps.
  else if ((res.ok || res.status === 409) && !path.startsWith("/api/auth/")) signedOut.set(false);
  return res;
}

/**
 * Whether the page may be out of date after this failure, so that it should
 * be asked for again. Not without an answer: Next turns a refresh that cannot
 * load into a full page load, and what the page has just said is gone. Not
 * when the sign-in is over either: the page of a visitor without one has no
 * form, and what was typed would go with it.
 */
export const makesStale = (e: unknown): boolean => !(e instanceof NoAnswerError) && !signedOut.get();

type ErrorBody = { message?: unknown; details?: { issues?: Array<{ path: unknown[]; message: string }> } };

/**
 * Sends a form's JSON to one of the app's own routes and returns the answer.
 * Whatever goes wrong is thrown as a sentence for the page: the route's own
 * message, the first field it refused, named by `labels` as the form names
 * it, or a plain line when there was no answer or a host's error page.
 */
export async function sendJson<T>(path: string, body: unknown, { method = "POST", labels = {} }: { method?: "POST" | "PUT" | "DELETE"; labels?: Record<string, string> } = {}): Promise<T> {
  const res = await fetchOrSay(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, MAYBE_SAVED);
  const json = (await res.json().catch(() => null)) as (T & ErrorBody) | null;
  if (res.ok && json !== null) return json;
  const issue = json?.details?.issues?.[0];
  if (issue) {
    const field = issue.path.join(".");
    const name = labels[field] ?? labels[String(issue.path[0])] ?? field;
    throw new Error(name ? `${name}: ${issue.message}` : issue.message);
  }
  throw new Error(typeof json?.message === "string" && json.message ? json.message : `Proofwork could not answer (${res.status}). Reload the page to see whether it went through, then try again.`);
}
