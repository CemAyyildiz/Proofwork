import { describe, expect, it, vi } from "vitest";
import { MoneyCallError } from "@/components/money-call";
import { describeRelease, type PreparedRelease, type ReleaseDeps, type ReleaseOutcome, releaseSelected } from "@/components/release-flow";
import { TxExpiredError } from "@/components/tx-window";
import { EXPIRED_MESSAGE } from "@/lib/errors";
import { NoAnswerError } from "@/lib/send-json";

const HASH = (n: number) => String(n).repeat(64).slice(0, 64);

/**
 * A server holding `releasable` selected payouts (milestones 1..n) and a
 * wallet that signs. Each step can be overridden to fail at the n-th call.
 */
function world(releasable: number, over: Partial<Pick<ReleaseDeps, "prepare" | "sign" | "submit">> = {}) {
  let next = 1;
  const prepare = vi.fn(async (): Promise<PreparedRelease | null> => (next <= releasable ? { opId: `op_${next}`, unsignedXdr: `xdr_${next}` } : null));
  const sign = vi.fn(async (xdr: string) => `signed_${xdr}`);
  const submit = vi.fn(async ({ opId }: { opId: string; signedXdr: string }) => {
    const idx = Number(opId.slice(3));
    next = idx + 1;
    return { milestoneIndex: idx, txHash: HASH(idx) };
  });
  /** What the server does when it finds payout `idx` on chain: it records it and refuses to build it again. */
  const found = (idx: number) => {
    next = idx + 1;
    return new MoneyCallError(`release already confirmed (tx ${HASH(idx)})`, 409, { reason: "confirmed", txHash: HASH(idx), milestoneIndex: idx });
  };
  return { prepare: over.prepare ?? prepare, sign: over.sign ?? sign, submit: over.submit ?? submit, found, defaults: { prepare, sign, submit } };
}

/** Fails the n-th call (1-based) with `error`, otherwise behaves as `inner`. */
function failOn<A extends unknown[], R>(n: number, error: unknown, inner: (...a: A) => Promise<R>) {
  let calls = 0;
  return vi.fn(async (...a: A): Promise<R> => {
    calls += 1;
    if (calls === n) throw typeof error === "function" ? error() : error;
    return inner(...a);
  });
}

/** The outcome as the page lays it out, with each released tx shown as "tx". */
function text(o: ReleaseOutcome, released: number): string {
  const links = Array.from({ length: released }, () => "tx").join(", ");
  return o.headline ? `${o.headline} (${links}).${o.detail ? ` ${o.detail}` : ""}` : o.detail;
}

const IDS = ["sub_1", "sub_2", "sub_3"];
const paid = (...idx: number[]) => idx.map((i) => ({ milestoneIndex: i, txHash: HASH(i) }));

describe("releaseSelected", () => {
  it("releases every selected payout, one prepare → sign → submit at a time, with progress", async () => {
    const w = world(2);
    const progress: string[] = [];
    const res = await releaseSelected({ submissionIds: ["sub_1", "sub_3"], ...w, onProgress: (n, t) => progress.push(`Signing ${n} of ${t}…`) });
    expect(res).toEqual({ released: paid(1, 2), unsent: 0, stop: null });
    expect(progress).toEqual(["Signing 1 of 2…", "Signing 2 of 2…"]);
    // Every prepare names the selection, never the whole campaign.
    for (const call of w.defaults.prepare.mock.calls as unknown[][]) expect(call[0]).toEqual(["sub_1", "sub_3"]);
    expect(w.defaults.sign.mock.calls.map((c) => c[0])).toEqual(["xdr_1", "xdr_2"]);
    expect(text(describeRelease(res, 2), 2)).toBe("2 of 2 released (tx, tx).");
    expect(describeRelease(res, 2).tone).toBe("ok");
  });

  it("does not ask the server more than once per selected payout", async () => {
    let n = 0;
    const prepare = vi.fn(async () => ({ opId: `op_${(n += 1)}`, unsignedXdr: "xdr" }));
    const w = world(0, { prepare });
    const res = await releaseSelected({ submissionIds: ["sub_1", "sub_1", "sub_2"], ...w });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(res.released).toHaveLength(2);
  });

  it("a selection the server will not release: nothing built, listed as not releasable", async () => {
    const w = world(0);
    const none = await releaseSelected({ submissionIds: ["sub_1", "sub_2"], ...w });
    expect(none).toEqual({ released: [], unsent: 0, stop: null });
    expect(w.defaults.sign).not.toHaveBeenCalled();
    expect(describeRelease(none, 2)).toEqual({
      tone: "muted",
      headline: null,
      detail: "None of the 2 selected payouts can be released (not approved, already paid or not in this campaign).",
    });

    const some = await releaseSelected({ submissionIds: IDS, ...world(2) });
    expect(text(describeRelease(some, 3), 2)).toBe("2 of 3 released (tx, tx). 1 not releasable (not approved, already paid or not in this campaign).");
  });
});

describe("a payout that turns out to be on chain already", () => {
  it("counts as released with its own transaction, and the run goes on to the others", async () => {
    const w = world(3);
    const res = await releaseSelected({ submissionIds: IDS, prepare: failOn(1, () => w.found(1), w.defaults.prepare), sign: w.sign, submit: w.submit });
    expect(res).toEqual({ released: paid(1, 2, 3), unsent: 0, stop: null });
    // The wallet is asked for the two that are left.
    expect(w.defaults.sign.mock.calls.map((c) => c[0])).toEqual(["xdr_2", "xdr_3"]);
    expect(text(describeRelease(res, 3), 3)).toBe("3 of 3 released (tx, tx, tx).");
  });

  it("also when the submit is the one that finds it", async () => {
    const w = world(2);
    const res = await releaseSelected({ submissionIds: ["sub_1", "sub_2"], prepare: w.prepare, sign: w.sign, submit: failOn(1, () => w.found(1), w.defaults.submit) });
    expect(res).toEqual({ released: paid(1, 2), unsent: 0, stop: null });
  });

  it("is never counted twice, and an answer that does not name it stops the run", async () => {
    const same = new MoneyCallError("release already confirmed", 409, { reason: "confirmed", txHash: HASH(1), milestoneIndex: 1 });
    const again = await releaseSelected({ submissionIds: IDS, ...world(3, { prepare: vi.fn(() => Promise.reject(same)) }) });
    expect(again).toEqual({ released: paid(1), unsent: 2, stop: { kind: "not-prepared", message: "release already confirmed" } });

    const unnamed = new MoneyCallError("release already confirmed", 409, { reason: "confirmed" });
    const res = await releaseSelected({ submissionIds: IDS, ...world(3, { prepare: vi.fn(() => Promise.reject(unnamed)) }) });
    expect(res).toMatchObject({ released: [], stop: { kind: "not-prepared" } });
  });
});

describe("a run that stops", () => {
  it("cancel midway: lists what was released and what was not sent", async () => {
    const base = world(3);
    const sign = failOn(2, { code: -4, message: "User declined access" }, base.defaults.sign);
    const res = await releaseSelected({ submissionIds: IDS, prepare: base.prepare, sign, submit: base.submit });
    expect(res).toEqual({ released: paid(1), unsent: 2, stop: { kind: "cancelled" } });
    expect(text(describeRelease(res, 3), 1)).toBe("1 of 3 released (tx). Signature cancelled in your wallet; 2 not sent.");
  });

  it("cancel first: nothing was sent", async () => {
    const sign = failOn(1, { code: -4, message: "rejected" }, async (x: string) => x);
    const w = world(3, { sign });
    const res = await releaseSelected({ submissionIds: IDS, ...w });
    expect(res).toMatchObject({ released: [], unsent: 3, stop: { kind: "cancelled" } });
    expect(w.defaults.submit).not.toHaveBeenCalled();
    expect(describeRelease(res, 3)).toEqual({ tone: "muted", headline: null, detail: "Signature cancelled in your wallet. Nothing was sent." });
  });

  it("a server that will not prepare: its own words, and never that nothing was sent", async () => {
    const base = world(3);
    const refusal = new MoneyCallError("could not read chain state; retry", 409);
    const res = await releaseSelected({ submissionIds: IDS, prepare: failOn(2, refusal, base.defaults.prepare), sign: base.sign, submit: base.submit });
    expect(res).toEqual({ released: paid(1), unsent: 2, stop: { kind: "not-prepared", message: "could not read chain state; retry" } });
    const out = describeRelease(res, 3);
    expect(out.tone).toBe("fail");
    expect(text(out, 1)).toBe("1 of 3 released (tx). Release stopped: could not read chain state; retry. 2 not released.");

    const first = await releaseSelected({ submissionIds: IDS, ...world(3, { prepare: failOn(1, refusal, async () => null) }) });
    expect(describeRelease(first, 3)).toEqual({ tone: "fail", headline: null, detail: "Release stopped: could not read chain state; retry." });
  });

  it("a payout another press is sending, or that is not settled: named as not confirmed yet, the others as not sent", async () => {
    const base = world(3);
    const busy = new MoneyCallError("release is being submitted; wait for confirmation", 409, { reason: "in-progress" });
    const res = await releaseSelected({ submissionIds: IDS, prepare: failOn(2, busy, base.defaults.prepare), sign: base.sign, submit: base.submit });
    expect(res).toEqual({ released: paid(1), unsent: 1, stop: { kind: "open", message: "release is being submitted; wait for confirmation" } });
    expect(text(describeRelease(res, 3), 1)).toBe("1 of 3 released (tx). Payout 2 of 3 is not confirmed yet: release is being submitted; wait for confirmation. 1 not sent.");

    const unseen = new MoneyCallError("the release transaction landed on Stellar, but the escrow does not show it yet", 409, { reason: "unresolved" });
    const only = await releaseSelected({ submissionIds: ["sub_1"], ...world(1, { submit: failOn(1, unseen, async () => ({ milestoneIndex: 1, txHash: HASH(1) })) }) });
    expect(describeRelease(only, 1)).toEqual({
      tone: "muted",
      headline: null,
      detail: "Payout 1 of 1 is not confirmed yet: the release transaction landed on Stellar, but the escrow does not show it yet.",
    });
  });

  it("a wallet failure that is not a decline is an error, not a cancel", async () => {
    const sign = failOn(1, new Error("Freighter is locked"), async (x: string) => x);
    const res = await releaseSelected({ submissionIds: ["sub_1"], ...world(1, { sign }) });
    expect(res.stop).toEqual({ kind: "not-sent", message: "Freighter is locked" });
    expect(describeRelease(res, 1)).toEqual({ tone: "fail", headline: null, detail: "Release stopped: Freighter is locked. Nothing was sent." });
  });

  it("a submit refused before it was sent: that payout is counted as not sent", async () => {
    const base = world(3);
    const submit = failOn(2, new TxExpiredError(EXPIRED_MESSAGE), base.defaults.submit);
    const res = await releaseSelected({ submissionIds: IDS, prepare: base.prepare, sign: base.sign, submit });
    expect(res).toEqual({ released: paid(1), unsent: 2, stop: { kind: "not-sent", message: EXPIRED_MESSAGE } });
    const out = describeRelease(res, 3);
    expect(out.detail).not.toMatch(/may have reached|\.\./);
    expect(text(out, 1)).toBe(`1 of 3 released (tx). Release stopped: ${EXPIRED_MESSAGE.slice(0, -1)}. 2 not sent.`);

    const session = new MoneyCallError("sign in again", 401);
    const only = await releaseSelected({ submissionIds: ["sub_1"], ...world(1, { submit: failOn(1, session, async () => ({ milestoneIndex: 1, txHash: HASH(1) })) }) });
    expect(describeRelease(only, 1).detail).toBe("Release stopped: sign in again. Nothing was sent.");
  });

  it("a signature Stellar refused: the reason, without a doubt about the chain", async () => {
    const wrong = new MoneyCallError("the wallet signed with another account. Stellar refused it and nothing was changed", 409, { reason: "signature" });
    const res = await releaseSelected({ submissionIds: IDS, ...world(3, { submit: failOn(1, wrong, async () => ({ milestoneIndex: 1, txHash: HASH(1) })) }) });
    expect(res).toMatchObject({ released: [], unsent: 3, stop: { kind: "refused" } });
    expect(describeRelease(res, 3)).toEqual({ tone: "fail", headline: null, detail: "Release stopped: the wallet signed with another account. Stellar refused it and nothing was changed." });
  });

  it("submit fails after signing: that payout may have reached the chain, it is never counted as not sent", async () => {
    const base = world(3);
    const submit = failOn(2, new MoneyCallError("send-transaction timed out", 502), base.defaults.submit);
    const res = await releaseSelected({ submissionIds: IDS, prepare: base.prepare, sign: base.sign, submit });
    expect(res).toEqual({ released: paid(1), unsent: 1, stop: { kind: "unknown", message: "send-transaction timed out" } });
    expect(text(describeRelease(res, 3), 1)).toBe(
      "1 of 3 released (tx). Payout 2 of 3 may have reached the chain; refresh to see (send-transaction timed out). 1 not sent.",
    );

    const lost = await releaseSelected({ submissionIds: ["sub_1"], ...world(1, { submit: failOn(1, new NoAnswerError("no signal"), async () => ({ milestoneIndex: 1, txHash: HASH(1) })) }) });
    expect(lost).toMatchObject({ released: [], unsent: 0, stop: { kind: "unknown", noAnswer: true } });
    const out = describeRelease(lost, 1);
    expect(out.detail).toBe("Payout 1 of 1 may have reached the chain; refresh to see (no signal).");
    expect(out.detail).not.toMatch(/not sent|Nothing was sent|cancel/);
  });
});
