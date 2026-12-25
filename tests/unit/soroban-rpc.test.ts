import { describe, expect, it } from "vitest";
import { NETWORKS } from "@/config/network";
import { probeSorobanRpc } from "@/services/soroban-rpc";

const PASSPHRASE = NETWORKS.mainnet.passphrase;
const URL_ = "https://rpc.example/key-in-the-path";

/** A Soroban RPC that answers `getHealth` and `getNetwork` with these JSON-RPC bodies. */
function rpc(over: { health?: unknown; network?: unknown; status?: number } = {}) {
  const asked: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    asked.push(method);
    const body = method === "getHealth" ? (over.health ?? { result: { status: "healthy" } }) : (over.network ?? { result: { passphrase: PASSPHRASE } });
    return Response.json(body, { status: over.status ?? 200 });
  };
  return { asked, fetchImpl };
}

const probe = (r: ReturnType<typeof rpc>) => probeSorobanRpc(URL_, PASSPHRASE, { fetch: r.fetchImpl, signal: AbortSignal.timeout(1_000) });

describe("probeSorobanRpc", () => {
  it("is ok for a healthy RPC of the right network, in two light calls", async () => {
    const r = rpc();
    await expect(probe(r)).resolves.toBe("ok");
    expect(r.asked.sort()).toEqual(["getHealth", "getNetwork"]);
  });

  it("tells an RPC of the other network apart from one that is down", async () => {
    await expect(probe(rpc({ network: { result: { passphrase: NETWORKS.testnet.passphrase } } }))).resolves.toBe("other-network");
  });

  it.each([
    ["answers 503", { status: 503 }, "getHealth answered 503"],
    ["is behind the ledger", { health: { error: { code: -32603, message: "latency too high" } } }, "getHealth answered an error"],
    ["is not healthy", { health: { result: { status: "starting" } } }, "not healthy"],
    ["does not name its network", { network: { result: {} } }, "getNetwork"],
  ])("throws when it %s, without the address in the message", async (_name, over, message) => {
    const failed = probe(rpc(over));
    await expect(failed).rejects.toThrow(message);
    await expect(failed).rejects.not.toThrow(/rpc\.example|key-in-the-path/);
  });
});
