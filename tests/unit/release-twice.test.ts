import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubmissionsBoard, type BoardRow } from "@/components/workspace/submissions-board";
import { countSubmissions } from "@/domain/campaign-status";
import { elements, mount, type Props, words } from "./drive";

const refresh = vi.hoisted(() => vi.fn());
/** The signature the wallet refuses, counted from 1; 0 for none. */
const wallet = vi.hoisted(() => ({ refuses: 0, asked: 0 }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({
  signTransaction: async () => {
    if (++wallet.asked === wallet.refuses) throw { code: -4, message: "The user rejected this request." };
    return "signed";
  },
}));

/** `router.refresh()` returns at once and the new rows come seconds later: in between the board still holds the old ones. */

const row = (n: number, over: Partial<BoardRow>): BoardRow => ({
  submissionId: `sub_${n}`, shortId: `s${n}`, workUrl: "https://x.com/a/status/1", contributor: "G", submitted: "10 Dec", status: "decided", outcome: "PASS", reasonCode: "R00_PASS",
  note: null, decisionId: "dec_1", payoutStatus: null, releaseTxHash: null, milestoneIndex: null, place: null, postRemoved: false, postMissing: false, postHidden: false, postLatestId: null,
  unreviewed: false, score: null, failedSignals: [], postedBefore: null, sharedFunding: null, xOtherWallets: 0, blocked: false, barred: false, ...over,
});
const board = (rows: BoardRow[], refreshing: boolean) =>
  mount(
    SubmissionsBoard,
    {
      campaignId: "cmp_1", funderPubkey: "G", rows, closed: false, escrow: { budget: "50", reward: "25" }, winners: { prizes: ["25", "25"], picking: true, deadline: "20 Dec" },
      counts: countSubmissions(rows.map((r) => ({ status: r.status, payoutStatus: r.payoutStatus, payoutAmount: null })), { places: 2, picking: true }),
    } as Parameters<typeof SubmissionsBoard>[0],
    { refreshing },
  );
/** The two action buttons, by the start of their text. */
const action = (tree: unknown, verb: "Approve" | "Release"): Props => elements(tree).find((p) => "onClick" in p && words(p["children"]).startsWith(`${verb} `))!;
const off = (p: Props) => p["disabled"] === true || p["busy"] === true;
const answer = (...bodies: unknown[]) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(bodies.shift()), { status: 200, headers: { "content-type": "application/json" } })));

beforeEach(() => {
  refresh.mockClear();
  Object.assign(wallet, { refuses: 0, asked: 0 });
});
afterEach(() => vi.unstubAllGlobals());

describe("after an action went through, until the refreshed rows are here", () => {
  it.each([true, false])("release: the buttons are off while the refresh is on its way (%s), so a second press cannot replace the result with a refusal", async (refreshing) => {
    answer({ ops: [{ opId: "op_1", unsignedXdr: "xdr" }] }, { txHash: "a".repeat(64), milestoneIndex: 1 });
    const draw = board([row(1, { payoutStatus: "approved", place: 1, milestoneIndex: 1 })], refreshing);
    (elements(draw()).find((p) => p["onToggle"])!["onToggle"] as (id: string) => void)("sub_1");
    expect(words(action(draw(), "Release")["children"])).toBe("Release 1 payout");
    expect(off(action(draw(), "Release"))).toBe(false);
    (action(draw(), "Release")["onClick"] as () => void)();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());

    const outcome = elements(draw()).find((p) => "result" in p && "total" in p)?.["result"] as { released: unknown[] };
    expect(outcome.released).toHaveLength(1);
    expect(off(action(draw(), "Release"))).toBe(refreshing);
  });

  it("approve: the same, also for a funder who goes back to the list of all posts", async () => {
    answer({}, { approved: ["sub_2"], remaining: [] });
    const draw = board([row(2, { payoutStatus: "delivered", place: 1, milestoneIndex: 1 })], true);
    expect(off(action(draw(), "Approve"))).toBe(false);
    (action(draw(), "Approve")["onClick"] as () => void)();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    (elements(draw()).find((p) => "aria-pressed" in p && words(p["children"]).startsWith("All"))!["onClick"] as () => void)();
    expect(words(action(draw(), "Approve")["children"])).toBe("Approve 1 winner");
    expect(off(action(draw(), "Approve"))).toBe(true);
    // The places stay as they are until the new rows say who holds which.
    expect(elements(draw()).find((p) => p["aria-label"] === "Place for s2")?.["disabled"]).toBe(true);
  });
});

describe("a release run the funder stops in the wallet", () => {
  const prepared = (n: number) => ({ ops: [{ opId: `op_${n}`, unsignedXdr: "xdr" }] });
  const approved = (n: number) => row(n, { payoutStatus: "approved", place: n, milestoneIndex: n });

  it.each([
    ["at the second signature: the rows are read again, because the first prize is paid", 2, 1],
    ["at the first signature: the rows are as they were", 1, 0],
  ])("%s", async (_, refuses, refreshed) => {
    wallet.refuses = refuses;
    answer(prepared(1), ...(refuses === 2 ? [{ txHash: "a".repeat(64), milestoneIndex: 1 }, prepared(2)] : []));
    const draw = board([approved(1), approved(2)], false);
    for (const id of ["sub_1", "sub_2"]) (elements(draw()).find((p) => p["onToggle"])!["onToggle"] as (id: string) => void)(id);
    expect(words(action(draw(), "Release")["children"])).toBe("Release 2 payouts");
    (action(draw(), "Release")["onClick"] as () => void)();
    await vi.waitFor(() => expect(elements(draw()).find((p) => "result" in p && "total" in p)?.["result"]).toMatchObject({ stop: { kind: "cancelled" }, unsent: 3 - refuses }));
    await vi.waitFor(() => expect(action(draw(), "Release")["busy"]).toBe(false));
    expect(refresh).toHaveBeenCalledTimes(refreshed);
  });
});
