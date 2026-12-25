import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubmissionsBoard, type BoardRow } from "@/components/workspace/submissions-board";
import { countSubmissions } from "@/domain/campaign-status";
import { signedOut } from "@/lib/signed-out";
import { elements, mount, said } from "./drive";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));

/** The board is drawn again with the rows the refreshed page brings. */
const row = (n: number, over: Partial<BoardRow> = {}): BoardRow => ({
  submissionId: `sub_${n}`, shortId: `s${n}`, workUrl: `https://x.com/a/status/${n}`, contributor: "G", submitted: "10 Dec", status: "decided", outcome: "PASS", reasonCode: "R00_PASS",
  note: null, decisionId: `dec_${n}`, payoutStatus: null, releaseTxHash: null, milestoneIndex: null, place: null, postRemoved: false, postMissing: false, postHidden: false, postLatestId: null,
  unreviewed: false, score: null, failedSignals: [], postedBefore: null, sharedFunding: null, xOtherWallets: 0, blocked: false, barred: false, ...over,
});
const withCounts = (rows: BoardRow[]) => ({ rows, counts: countSubmissions(rows.map((r) => ({ status: r.status, payoutStatus: r.payoutStatus, payoutAmount: null })), { places: 2, picking: true }) });
const select = (tree: unknown, id: string) => elements(tree).find((p) => p["aria-label"] === `Place for ${id}`);
const board = (rows: BoardRow[]) =>
  mount(SubmissionsBoard, { campaignId: "cmp_1", funderPubkey: "G", closed: false, escrow: { budget: "40", reward: "25" }, winners: { prizes: ["25", "15"], picking: true, deadline: "20 Dec" }, ...withCounts(rows) } as Parameters<typeof SubmissionsBoard>[0]);
const option = (tree: unknown, id: string, place: number) => elements(select(tree, id)?.["children"]).find((p) => p["value"] === place);

beforeEach(() => refresh.mockClear());
afterEach(() => vi.unstubAllGlobals());

describe("a pick the server refuses because its post is gone or its wallet is blocked", () => {
  it.each<[string, string, Partial<BoardRow>]>([
    ["the post was deleted on X", "s2: Post deleted on X", { status: "rejected", postRemoved: true }],
    ["the wallet was blocked", "s2: this contributor's wallet is blocked", { blocked: true, barred: true }],
  ])("%s: its place can be given to somebody else", async (_name, message, after) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "CONFLICT", message }), { status: 409 })));
    const draw = board([row(1), row(2)]);

    // First place to s2, then Approve.
    let tree = draw();
    (select(tree, "s2")!["onChange"] as (e: unknown) => void)({ target: { value: "1" } });
    tree = draw();
    const approve = elements(tree).find((p) => p["children"] === "Approve 1 winner")!;
    (approve["onClick"] as () => void)();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());

    // The refreshed page: s2 can win nothing any more and has no place control left.
    tree = draw(withCounts([row(1), row(2, after)]));
    expect(select(tree, "s2")).toBeUndefined();
    expect(option(tree, "s1", 1)).toMatchObject({ value: 1, disabled: false });
  });
});

describe("an approval refused because the sign-in has ended", () => {
  it("is no longer on the board once the wallet is connected again, and the place given is", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "UNAUTHENTICATED", message: "Your sign-in has ended. Connect your wallet again." }, { status: 401 })));
    const draw = board([row(1), row(2)]);
    (select(draw(), "s2")!["onChange"] as (e: unknown) => void)({ target: { value: "1" } });
    (elements(draw()).find((p) => p["children"] === "Approve 1 winner")!["onClick"] as () => void)();
    await vi.waitFor(() => expect(said(draw())).toContain("Connect your wallet again."));
    // What a finished sign-in does (src/wallet/kit.ts, `login`).
    signedOut.set(false);
    expect(said(draw())).not.toContain("Connect your wallet again.");
    expect(select(draw(), "s2")!["value"]).toBe(1);
  });
});
