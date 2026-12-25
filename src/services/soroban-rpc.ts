import { z } from "zod";

/**
 * Whether the Soroban RPC every money step reads the escrow from
 * (`src/escrow/chain-read.ts`) is up and serves this deployment's network. Used
 * by `/api/health` and `pnpm preflight`. A provider's URL can carry its key, so
 * no message names it.
 */
export type SorobanRpcState = "ok" | "other-network";

const healthResult = z.object({ status: z.string() });
const networkResult = z.object({ passphrase: z.string() });

async function ask<T>(url: string, method: "getHealth" | "getNetwork", result: z.ZodType<T>, cfg: { fetch: typeof fetch; signal: AbortSignal }): Promise<T> {
  let res: Response;
  try {
    res = await cfg.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
      signal: cfg.signal,
    });
  } catch {
    throw new Error(`Soroban RPC did not answer ${method}`);
  }
  if (!res.ok) throw new Error(`Soroban RPC ${method} answered ${res.status}`);
  const body = z.object({ result }).safeParse(await res.json().catch(() => null));
  if (!body.success) throw new Error(`Soroban RPC ${method} answered an error or nothing readable`);
  return body.data.result;
}

/** Throws when the RPC does not answer or says it is not healthy, which includes lagging behind the ledger. */
export async function probeSorobanRpc(url: string, passphrase: string, { signal, fetch: fetchImpl = fetch }: { signal: AbortSignal; fetch?: typeof fetch }): Promise<SorobanRpcState> {
  const cfg = { signal, fetch: fetchImpl };
  const [health, network] = await Promise.all([ask(url, "getHealth", healthResult, cfg), ask(url, "getNetwork", networkResult, cfg)]);
  if (health.status !== "healthy") throw new Error("Soroban RPC says it is not healthy");
  return network.passphrase === passphrase ? "ok" : "other-network";
}
