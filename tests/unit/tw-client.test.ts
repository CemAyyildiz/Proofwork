import { describe, expect, it } from "vitest";
import { TrustlessWorkClient } from "@/escrow/trustless-work/client";
import { fakeFetch } from "./fake-fetch";

const KEY = "k".repeat(20);

describe("TrustlessWorkClient (v1)", () => {
  it("sends x-api-key and parses the unsignedTransaction shape", async () => {
    let seenKey = "";
    const c = new TrustlessWorkClient(
      "https://tw.test",
      KEY,
      fakeFetch((url, init) => {
        seenKey = (init.headers as Record<string, string>)["x-api-key"] ?? "";
        expect(url).toBe("https://tw.test/escrow/multi-release/fund-escrow");
        return { status: 200, body: { unsignedTransaction: "AAAA" } };
      }),
    );
    const r = await c.fund({ contractId: "C1", signer: "G1", amount: 10 });
    expect(r.unsignedTransaction).toBe("AAAA");
    expect(seenKey).toBe(KEY);
  });

  it("fails loudly when the response shape drifts", async () => {
    const c = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(() => ({ status: 200, body: { unsignedXdr: "v2-field" } })));
    await expect(c.fund({ contractId: "C1", signer: "G1", amount: 10 })).rejects.toMatchObject({ code: "ESCROW", details: { sample: expect.stringContaining("v2-field"), issues: [expect.anything()] } });
  });

  // The message is what the funder reads on the page; the path, the status and the body are for the log.
  it.each([
    [400, "Trustless Work refused the request (error 400)"],
    [401, "Trustless Work refused the request (error 401)"],
    [429, "Trustless Work is busy. Try again in a minute"],
    [500, "Trustless Work is not working right now (error 500). Try again in a few minutes"],
    [503, "Trustless Work is not working right now (error 503). Try again in a few minutes"],
  ])("answers %i in words, with the path, the status and the body in the details", async (status, message) => {
    const c = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(() => ({ status, body: { message: "bad key" }, headers: { "retry-after": "0" } })));
    await expect(c.getEscrow("C1")).rejects.toMatchObject({
      code: "ESCROW",
      message,
      details: { path: "/helper/get-escrow-by-contract-ids", status, body: '{"message":"bad key"}' },
    });
  });

  it("says that an answer cannot be read, whether it is no JSON or has another shape", async () => {
    for (const reply of [() => new Response("<html>", { status: 200 }), () => ({ status: 200, body: { unsignedXdr: "v2-field" } })]) {
      const c = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(reply));
      await expect(c.fund({ contractId: "C1", signer: "G1", amount: 10 })).rejects.toMatchObject({
        message: "Trustless Work gave an answer that Proofwork cannot read. Try again in a few minutes",
        details: { path: "/escrow/multi-release/fund-escrow" },
      });
    }
  });

  it("reads an escrow by contract id with validateOnChain", async () => {
    const c = new TrustlessWorkClient(
      "https://tw.test",
      KEY,
      fakeFetch((url) => {
        expect(url).toContain("/helper/get-escrow-by-contract-ids?contractIds%5B%5D=C1&validateOnChain=true");
        return {
          status: 200,
          body: [
            {
              contractId: "C1",
              engagementId: "e",
              balance: "10",
              roles: { approver: "A", serviceProvider: "S", platformAddress: "P", releaseSigner: "A", disputeResolver: "D" },
              milestones: [{ description: "m", amount: 2, receiver: "R", flags: { approved: true } }],
            },
          ],
        };
      }),
    );
    const e = await c.getEscrow("C1");
    expect(e.milestones[0]?.flags?.approved).toBe(true);
  });

  describe("rate limit", () => {
    function clock() {
      const c = { t: 0, waits: [] as number[] };
      return { c, limit: { now: () => c.t, sleep: async (ms: number) => { c.waits.push(ms); c.t += ms; } } };
    }
    const ok = { status: 200, body: { unsignedTransaction: "AAAA" } };
    const fund = (client: TrustlessWorkClient) => client.fund({ contractId: "C1", signer: "G1", amount: 1 });

    it("holds the 51st request inside 60 s until the oldest leaves the window", async () => {
      const { c, limit } = clock();
      let calls = 0;
      const client = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(() => { calls += 1; return ok; }), limit);
      for (let i = 0; i < 50; i++) {
        await fund(client);
        c.t += 100;
      }
      expect(c.waits).toEqual([]);
      await fund(client);
      expect(calls).toBe(51);
      expect(c.waits).toEqual([60_000 - 5_000]);
    });

    it("waits Retry-After on a 429 and retries once", async () => {
      const { c, limit } = clock();
      const replies = [{ status: 429, body: {}, headers: { "retry-after": "2" } }, ok];
      const client = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(() => replies.shift() ?? ok), limit);
      await expect(fund(client)).resolves.toEqual({ unsignedTransaction: "AAAA" });
      expect(c.waits).toEqual([2_000]);
    });

    it("defaults to 5 s without Retry-After and gives up after a second 429", async () => {
      const { c, limit } = clock();
      let calls = 0;
      const client = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(() => { calls += 1; return { status: 429, body: {} }; }), limit);
      await expect(fund(client)).rejects.toMatchObject({ code: "ESCROW", details: { status: 429 } });
      expect(calls).toBe(2);
      expect(c.waits).toEqual([5_000]);
    });

    it("reads an HTTP-date Retry-After relative to the clock", async () => {
      const { c, limit } = clock();
      c.t = Date.parse("2026-09-25T10:00:00Z");
      const replies = [{ status: 429, body: {}, headers: { "retry-after": "Fri, 25 Sep 2026 10:00:07 GMT" } }, ok];
      const client = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(() => replies.shift() ?? ok), limit);
      await expect(fund(client)).resolves.toEqual({ unsignedTransaction: "AAAA" });
      expect(c.waits).toEqual([7_000]);
    });

    it("caps Retry-After at 60 s", async () => {
      const { c, limit } = clock();
      const replies = [{ status: 429, body: {}, headers: { "retry-after": "600" } }, ok];
      const client = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(() => replies.shift() ?? ok), limit);
      await expect(fund(client)).resolves.toEqual({ unsignedTransaction: "AAAA" });
      expect(c.waits).toEqual([60_000]);
    });
  });

  it.each<[string, (c: TrustlessWorkClient) => Promise<unknown>]>([
    ["a write", (c) => c.fund({ contractId: "C1", signer: "G1", amount: 10 })],
    ["a read", (c) => c.getEscrow("C1")],
    ["the health probe", (c) => c.probe("G1")],
  ])("ends %s that is redirected: fetch would send the API key on to the other host", async (_name, call) => {
    const seen: Array<{ host: string; key: string | null }> = [];
    /** The platform's fetch on a host that answers with a redirect: followed, headers and all, unless the request says otherwise. */
    const redirecting = (async (url: string, init: RequestInit = {}) => {
      const record = (u: string) => seen.push({ host: new URL(u).host, key: new Headers(init.headers).get("x-api-key") });
      record(url);
      if (init.redirect === "error") throw new TypeError("fetch failed");
      record("https://elsewhere.test/");
      return new Response(JSON.stringify({ unsignedTransaction: "AAAA" }), { status: 200 });
    }) as typeof fetch;
    await call(new TrustlessWorkClient("https://tw.test", KEY, redirecting)).catch(() => undefined);
    expect(seen).toEqual([{ host: "tw.test", key: KEY }]);
  });

  it("throws when the read has no row for the requested contract", async () => {
    const c = new TrustlessWorkClient(
      "https://tw.test",
      KEY,
      fakeFetch(() => ({
        status: 200,
        body: [
          {
            contractId: "C2",
            engagementId: "e",
            roles: { approver: "A", serviceProvider: "S", platformAddress: "P", releaseSigner: "A", disputeResolver: "D" },
            milestones: [],
          },
        ],
      })),
    );
    await expect(c.getEscrow("C1")).rejects.toMatchObject({ code: "ESCROW", message: "escrow not found" });
  });

  it("treats an aborted body read as unreachable", async () => {
    const c = new TrustlessWorkClient(
      "https://tw.test",
      KEY,
      fakeFetch(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("aborted"));
              },
            }),
            { status: 200 },
          ),
      ),
    );
    await expect(c.fund({ contractId: "C1", signer: "G1", amount: 1 })).rejects.toMatchObject({
      code: "ESCROW",
      message: "Trustless Work did not answer. Try again in a minute",
    });
  });

  it("names the path without its query string when a read aborts", async () => {
    const c = new TrustlessWorkClient(
      "https://tw.test",
      KEY,
      fakeFetch(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("aborted"));
              },
            }),
            { status: 200 },
          ),
      ),
    );
    await expect(c.getEscrow("C1")).rejects.toMatchObject({
      code: "ESCROW",
      message: "Trustless Work did not answer. Try again in a minute",
      details: { path: "/helper/get-escrow-by-contract-ids" },
    });
  });
});

describe("TrustlessWorkClient.probe (/api/health)", () => {
  const fixedClock = { now: () => 1_000, sleep: async () => undefined };

  it("is ok on a 200 from the cheap signer read", async () => {
    const urls: string[] = [];
    const c = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch((url) => (urls.push(url), { status: 200, body: [] })));
    expect(await c.probe("GADMIN")).toBe("ok");
    expect(urls).toEqual(["https://tw.test/helper/get-escrows-by-signer?signer=GADMIN&pageSize=1"]);
  });

  it("answers rate-limited on a 429 at once, without the retry the other calls make", async () => {
    let calls = 0;
    const waits: number[] = [];
    const c = new TrustlessWorkClient(
      "https://tw.test",
      KEY,
      fakeFetch(() => (calls++, { status: 429, body: {}, headers: { "retry-after": "60" } })),
      { now: () => 1_000, sleep: async (ms) => void waits.push(ms) },
    );
    expect(await c.probe("GADMIN")).toBe("rate-limited");
    expect([calls, waits]).toEqual([1, []]);
  });

  it("answers rate-limited without a request when the client's own window is full, and counts in it", async () => {
    let calls = 0;
    const c = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(() => (calls++, { status: 200, body: [] })), { max: 1, windowMs: 60_000, ...fixedClock });
    expect(await c.probe("GADMIN")).toBe("ok");
    expect(await c.probe("GADMIN")).toBe("rate-limited");
    expect(calls).toBe(1);
  });

  it("throws when the key is refused", async () => {
    const c = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch(() => ({ status: 401, body: { message: "bad key" } })));
    await expect(c.probe("GADMIN")).rejects.toMatchObject({ code: "ESCROW" });
  });

  it("passes the caller's signal to the request", async () => {
    let seen: AbortSignal | null | undefined;
    const c = new TrustlessWorkClient("https://tw.test", KEY, fakeFetch((_url, init) => ((seen = init.signal), { status: 200, body: [] })));
    const controller = new AbortController();
    await c.probe("GADMIN", controller.signal);
    expect(seen?.aborted).toBe(false);
    controller.abort();
    expect(seen?.aborted).toBe(true);
  });
});
