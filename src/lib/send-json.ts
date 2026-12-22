/** What a form says when its request got no answer at all: no signal, or the connection dropped. */
export const NOT_REACHED = "The request did not reach Proofwork. Try again.";

/**
 * `fetch` for calls that may move money. A dropped connection does not say
 * whether the server got the request, so this does not either; the caller adds
 * what that means for its step. It replaces the browser's "Load failed".
 */
export async function fetchOrSay(path: string, init: RequestInit, noAnswer = "Proofwork did not answer. Check your connection."): Promise<Response> {
  try {
    return await fetch(path, init);
  } catch {
    throw new Error(noAnswer);
  }
}

type ErrorBody = { message?: unknown; details?: { issues?: Array<{ path: unknown[]; message: string }> } };

/**
 * Sends a form's JSON to one of the app's own routes and returns the answer.
 * Whatever goes wrong is thrown as a sentence for the page: the route's own
 * message, the first field it refused, named by `labels` as the form names
 * it, or a plain line when there was no answer or a host's error page. `moves`
 * for a call that may move money: no answer then never reads as "not sent".
 */
export async function sendJson<T>(path: string, body: unknown, { method = "POST", labels = {}, moves = false }: { method?: "POST" | "PUT" | "DELETE"; labels?: Record<string, string>; moves?: boolean } = {}): Promise<T> {
  const res = await fetchOrSay(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, moves ? undefined : NOT_REACHED);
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
