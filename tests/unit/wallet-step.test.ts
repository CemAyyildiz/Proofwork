import { describe, expect, it, vi } from "vitest";
import { MoneyCallError } from "@/components/money-call";
import { TxExpiredError } from "@/components/tx-window";
import { describeStop, isStale, type StepEnd, type StepStop, walletStep } from "@/components/wallet-step";
import { EXPIRED_MESSAGE } from "@/lib/errors";
import { NoAnswerError } from "@/lib/send-json";

/**
 * The one path of a step a wallet signs: prepare, sign, submit. The page may
 * say that nothing was sent only when that is certain, and must say it is done
 * when the server found it on chain.
 */

const OP = { opId: "op_1", unsignedXdr: "xdr_1" };
const HASH = "a".repeat(64);
const conflict = (reason: string, message = "m", more: Record<string, unknown> = {}) => new MoneyCallError(message, 409, { reason, ...more });

function deps(over: { prepare?: () => Promise<typeof OP | null>; sign?: () => Promise<string>; submit?: () => Promise<{ txHash: string }>; beforeSign?: (op: typeof OP) => boolean } = {}) {
  return {
    prepare: vi.fn(over.prepare ?? (async () => OP)),
    sign: vi.fn(over.sign ?? (async () => "signed_1")),
    submit: vi.fn(over.submit ?? (async () => ({ txHash: HASH }))),
    ...(over.beforeSign ? { beforeSign: over.beforeSign } : {}),
  };
}
const fails = (e: unknown) => () => Promise.reject(e);

describe("walletStep", () => {
  it("prepares, signs what was prepared and hands the signed one over", async () => {
    const d = deps();
    expect(await walletStep(d)).toEqual({ kind: "done", result: { txHash: HASH } });
    expect(d.sign).toHaveBeenCalledWith("xdr_1");
    expect(d.submit).toHaveBeenCalledWith({ opId: "op_1", signedXdr: "signed_1" });
  });

  it("asks the wallet for nothing when nothing was built, or when the page takes it back", async () => {
    const none = deps({ prepare: async () => null });
    expect(await walletStep(none)).toEqual({ kind: "nothing" });
    const back = deps({ beforeSign: () => false });
    expect(await walletStep(back)).toEqual({ kind: "nothing" });
    for (const d of [none, back]) expect(d.sign).not.toHaveBeenCalled();
  });

  it.each(["prepare", "submit"] as const)("a step the server finds on chain at %s is done, with its transaction", async (at) => {
    const recorded = conflict("confirmed", "fund already confirmed", { txHash: HASH, milestoneIndex: null });
    expect(await walletStep(deps({ [at]: fails(recorded) }))).toEqual({ kind: "recorded", details: { reason: "confirmed", txHash: HASH, milestoneIndex: null } });
  });

  it.each<[string, Parameters<typeof deps>[0], StepEnd<unknown>]>([
    ["the wallet declines", { sign: fails({ code: -4, message: "User declined access" }) }, { kind: "cancelled" }],
    ["the wallet fails", { sign: fails(new Error("Freighter is locked")) }, { kind: "not-sent", message: "Freighter is locked" }],
    ["a wallet that throws no Error", { sign: fails({ code: -1, message: "no session" }) }, { kind: "not-sent", message: "no session" }],
    ["the server will not build it", { prepare: fails(new MoneyCallError("campaign is closed", 409)) }, { kind: "not-prepared", message: "campaign is closed" }],
    ["the session is over before anything was built", { prepare: fails(new MoneyCallError("sign in", 401)) }, { kind: "not-prepared", message: "sign in" }],
    ["an earlier press is still on its way", { prepare: fails(conflict("in-progress")) }, { kind: "open", message: "m" }],
    ["sent and not settled", { submit: fails(conflict("unresolved")) }, { kind: "open", message: "m" }],
    ["the wrong signature", { submit: fails(conflict("signature")) }, { kind: "refused", message: "m" }],
    ["expired before it was sent", { submit: fails(new TxExpiredError(EXPIRED_MESSAGE)) }, { kind: "not-sent", message: EXPIRED_MESSAGE }],
    ["stopped by a check before the send", { submit: fails(new MoneyCallError("late", 409, { sent: false })) }, { kind: "not-sent", message: "late" }],
    ["a provider error after the send", { submit: fails(new MoneyCallError("request failed (502)", 502)) }, { kind: "unknown", message: "request failed (502)" }],
    ["no answer to the submit", { submit: fails(new NoAnswerError("no signal")) }, { kind: "unknown", message: "no signal", noAnswer: true }],
    ["no answer to the prepare", { prepare: fails(new NoAnswerError("no signal")) }, { kind: "not-prepared", message: "no signal", noAnswer: true }],
  ])("%s", async (_name, over, expected) => {
    expect(await walletStep(deps(over))).toEqual(expected);
  });

  it("a server message that reads like a cancel is not taken for one", async () => {
    expect(await walletStep(deps({ submit: fails(new MoneyCallError("request rejected", 502)) }))).toEqual({ kind: "unknown", message: "request rejected" });
  });
});

describe("describeStop", () => {
  const say = (stop: StepStop) => describeStop(stop, "fund");

  it("says that nothing was sent only when that is certain", () => {
    expect(say({ kind: "cancelled" })).toEqual({ tone: "muted", text: "Signature cancelled in your wallet. Nothing was sent." });
    expect(say({ kind: "not-sent", message: "Freighter is locked." })).toEqual({ tone: "fail", text: "Freighter is locked. Nothing was sent." });
    for (const kind of ["not-prepared", "refused", "open", "unknown"] as const) expect(say({ kind, message: "m" }).text).not.toMatch(/nothing was sent/i);
  });

  it("a refused prepare names the step, a lost answer says where to look", () => {
    expect(say({ kind: "not-prepared", message: "campaign is closed" })).toEqual({ tone: "fail", text: "Fund not prepared: campaign is closed." });
    expect(say({ kind: "unknown", message: "request failed (502)" })).toEqual({ tone: "fail", text: "The fund may have reached the chain; refresh to see (request failed (502))." });
  });

  it("the server's own sentence stands alone when it says what became of the transaction", () => {
    const text = "the fund transaction landed on Stellar, but the escrow does not show it yet. Reload the page in a minute";
    expect(say({ kind: "open", message: text })).toEqual({ tone: "muted", text: `T${text.slice(1)}.` });
    expect(say({ kind: "refused", message: "the wallet signed with another account." })).toEqual({ tone: "fail", text: "The wallet signed with another account." });
  });
});

describe("isStale", () => {
  it("the page is read again after everything but a cancel, and never without a connection", () => {
    expect(isStale({ kind: "done", result: null })).toBe(true);
    expect(isStale({ kind: "recorded", details: {} })).toBe(true);
    expect(isStale({ kind: "not-prepared", message: "m" })).toBe(true);
    expect(isStale({ kind: "unknown", message: "m" })).toBe(true);
    expect(isStale({ kind: "cancelled" })).toBe(false);
    // Next turns a refresh that cannot load into a full page load, and what the page said is gone.
    expect(isStale({ kind: "unknown", message: "m", noAnswer: true })).toBe(false);
  });
});
