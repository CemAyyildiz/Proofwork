import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActivityLog, Lifecycle, lifecycleNodes } from "@/components/workspace/lifecycle";
import { MoneyStory } from "@/components/workspace/money-story";
import type { Campaign, EscrowOp } from "@/db/schema";
import { campaignStage, escrowFacts, nextStep, NO_SUBMISSIONS, type SubmissionCounts } from "@/domain/campaign-status";

const NOW = new Date("2026-10-14T12:00:00Z");
const DAY = 86_400_000;
const tx = (c: string) => c.repeat(64);

const base: Campaign = {
  id: "cmp_1",
  slug: "camp-1",
  title: "Campaign",
  brief: "A brief long enough to pass validation.",
  rewardAmount: "5",
  prizes: null,
  budget: "50",
  deadlineAt: new Date(NOW.getTime() + DAY),
  funderPubkey: "G_FUNDER",
  releaseSignerPubkey: null,
  founderSealedReview: false,
  disputeResolverPubkey: "G_RESOLVER",
  escrowContractId: null,
  fundedAt: null,
  closedAt: null,
  remainderTxHash: null,
  payoutLockToken: null,
  payoutLockUntil: null,
  unlistedAt: null,
  createdAt: new Date(NOW.getTime() - 5 * DAY),
};

let n = 0;
const op = (kind: EscrowOp["kind"], status: EscrowOp["status"], txHash: string | null): EscrowOp => {
  n += 1;
  return { id: `op_${n}`, campaignId: base.id, kind, idempotencyKey: `k${n}`, payload: {}, status, txHash, error: null, at: NOW, updatedAt: NOW };
};

const deployed = { ...base, escrowContractId: "C1" };
const funded = { ...deployed, fundedAt: new Date(NOW.getTime() - 3 * DAY) };
const ended = { ...funded, deadlineAt: new Date(NOW.getTime() - DAY) };
const chainOps = [op("deploy", "confirmed", tx("a")), op("fund", "confirmed", tx("b"))];

const strip = (c: Campaign, ops: EscrowOp[], over: Partial<SubmissionCounts> = {}) => {
  const counts = { ...NO_SUBMISSIONS, escrow: escrowFacts(ops, c), ...over };
  const stage = campaignStage(c, counts, NOW);
  return lifecycleNodes(c, stage, nextStep(stage, c, counts, NOW), ops, NOW);
};
/** label → [done, txHash] per node. */
const nodes = (c: Campaign, ops: EscrowOp[]) => strip(c, ops).map((x) => [x.label, x.done, x.txHash]);

describe("lifecycleNodes", () => {
  it("draft: only Created is done, and nothing carries a hash", () => {
    expect(nodes(base, [])).toEqual([
      ["Created", true, null],
      ["Escrow deployed", false, null],
      ["Funded", false, null],
      ["Submissions close", false, null],
      ["Closed", false, null],
      ["Remainder returned", false, null],
    ]);
  });

  it("open: deployed and funded are done with their confirmed hashes", () => {
    expect(nodes(funded, chainOps)).toEqual([
      ["Created", true, null],
      ["Escrow deployed", true, tx("a")],
      ["Funded", true, tx("b")],
      ["Submissions close", false, null],
      ["Closed", false, null],
      ["Remainder returned", false, null],
    ]);
  });

  it("ended: submissions are closed; a dispute op not confirmed gives Closed no hash", () => {
    const ops = [...chainOps, op("dispute", "submitted", tx("c")), op("dispute", "failed", tx("d"))];
    expect(nodes(ended, ops)).toEqual([
      ["Created", true, null],
      ["Escrow deployed", true, tx("a")],
      ["Funded", true, tx("b")],
      ["Submissions closed", true, null],
      ["Closed", false, null],
      ["Remainder returned", false, null],
    ]);
  });

  it("closed awaiting return: Closed carries the confirmed dispute tx, the return waits on the resolver", () => {
    const ops = [...chainOps, op("dispute", "failed", tx("d")), op("dispute", "confirmed", tx("c"))];
    const c = { ...ended, closedAt: NOW };
    expect(nodes(c, ops)).toEqual([
      ["Created", true, null],
      ["Escrow deployed", true, tx("a")],
      ["Funded", true, tx("b")],
      ["Submissions closed", true, null],
      ["Closed", true, tx("c")],
      ["Remainder returned", false, null],
    ]);
    expect(strip(c, ops).at(-1)?.detail).toBe("by the resolver G_RE…LVER");
  });

  it("settled: the remainder node carries the remainder tx", () => {
    const ops = [...chainOps, op("dispute", "confirmed", tx("c"))];
    expect(nodes({ ...ended, closedAt: NOW, remainderTxHash: tx("e") }, ops).at(-1)).toEqual(["Remainder returned", true, tx("e")]);
  });

  it("settled without a return, because the prizes used the budget: the last step is done and waits on nobody", () => {
    expect(strip({ ...ended, closedAt: NOW }, chainOps, { paid: 3, total: 3, paidAmount: "49.9999998" }).at(-1)).toEqual({ label: "Nothing left to return", done: true, detail: null, txHash: null });
  });

  it("closed before its deadline: submissions read as closed, not as closing in the future", () => {
    const ops = [...chainOps, op("dispute", "confirmed", tx("c"))];
    expect(nodes({ ...funded, closedAt: NOW }, ops)[3]).toEqual(["Submissions closed", true, null]);
  });

  it("dates the end of submissions by what ended them: the deadline, or a close that came before it", () => {
    const end = (c: Campaign) => strip(c, chainOps)[3]?.detail;
    const hourAgo = new Date(NOW.getTime() - 3_600_000);
    expect(end(funded)).toBe("15 Oct · 12:00 UTC · in 1d");
    expect(end({ ...funded, closedAt: hourAgo })).toBe("14 Oct · 11:00 UTC · 1h ago");
    expect(end({ ...ended, closedAt: hourAgo })).toBe("13 Oct · 12:00 UTC · 1d ago");
  });

  it("abandoned: created, deployed and abandoned only", () => {
    expect(nodes({ ...deployed, closedAt: NOW }, [op("deploy", "confirmed", tx("a"))])).toEqual([
      ["Created", true, null],
      ["Escrow deployed", true, tx("a")],
      ["Abandoned", true, null],
    ]);
  });

  it("never funded and closed on chain, because its escrow held money: no funding or submissions, and the return waits on the resolver", () => {
    const ops = [op("deploy", "confirmed", tx("a")), { ...op("dispute", "confirmed", tx("c")), payload: { milestoneIndex: 0, held: "20" } }];
    expect(nodes({ ...deployed, closedAt: NOW }, ops)).toEqual([
      ["Created", true, null],
      ["Escrow deployed", true, tx("a")],
      ["Closed", true, tx("c")],
      ["Remainder returned", false, null],
    ]);
  });
});

describe("the life of a campaign that was not funded in time, or can no longer be", () => {
  const passed = { deadlineAt: new Date(NOW.getTime() - DAY) };
  const deploy = op("deploy", "confirmed", tx("a"));

  it("ends there: no step is left that could still come", () => {
    expect(nodes({ ...base, ...passed }, [])).toEqual([["Created", true, null], ["Deadline passed", true, null]]);
    expect(nodes({ ...deployed, ...passed }, [deploy])).toEqual([["Created", true, null], ["Escrow deployed", true, tx("a")], ["Deadline passed", true, null]]);
    expect(strip({ ...deployed, ...passed }, [deploy]).at(-1)?.detail).toBe("13 Oct · 12:00 UTC");
    expect(nodes({ ...deployed, founderSealedReview: true }, [deploy])).toEqual([["Created", true, null], ["Escrow deployed", true, tx("a")], ["Cannot go live", true, null]]);
  });

  it("draws no tick at an end that is no success, and one at every other end", () => {
    const last = (c: Campaign, ops: EscrowOp[], over?: Partial<SubmissionCounts>) =>
      renderToStaticMarkup(createElement(Lifecycle, { nodes: strip(c, ops, over) }))
        .split("<li")
        .at(-1)!
        .replace(/<(?!li)[^>]+>/g, " ")
        .replace(/^[^>]*>/, "")
        .replace(/\s+/g, " ")
        .trim();
    expect(last({ ...base, ...passed }, [])).toBe("× Deadline passed (the campaign stopped here) 13 Oct · 12:00 UTC");
    expect(last({ ...deployed, founderSealedReview: true }, [deploy])).toBe("× Cannot go live (the campaign stopped here)");
    expect(last({ ...deployed, closedAt: NOW }, [deploy])).toBe("× Abandoned (the campaign stopped here) 14 Oct · 12:00 UTC");
    expect(last({ ...ended, closedAt: NOW }, chainOps, { paid: 3, total: 3, paidAmount: "50" })).toBe("✓ Nothing left to return (done)");
  });

  it("goes on while a fund that was sent may be there", () => {
    expect(nodes({ ...deployed, ...passed }, [deploy, op("fund", "submitted", null)])[2]).toEqual(["Funded", false, null]);
  });
});

describe("the activity log", () => {
  const PRESS = "Reload the page in a minute and press again to record it";
  const log = (closed: boolean, kind: EscrowOp["kind"], status: "submitted" | "failed", error = PRESS, pressable = true) =>
    renderToStaticMarkup(createElement(ActivityLog, { ops: [{ ...op(kind, status, null), error }], closed, pressable: () => pressable })).replace(/&#x27;/g, "'");

  it("asks the funder to press again for a step it signs, while the campaign has the button", () => {
    for (const kind of ["deploy", "fund", "release", "dispute"] as const) expect(log(false, kind, "submitted"), kind).toContain(PRESS);
  });

  it("only says what became of a step whose button is not there, or off", () => {
    const told: Array<[note: string, outcome: string]> = [
      ["this transaction did not get onto Stellar, and it no longer can. Press again to build a new one", "this transaction did not get onto Stellar, and it no longer can"],
      ["the fund transaction landed on Stellar, but the escrow does not show it yet. Reload the page in a minute and press again to record it; it is not sent twice", "the fund transaction landed on Stellar, but the escrow does not show it yet"],
      ["the wallet signed with another account, not the one you are signed in with. Stellar refused it and nothing was changed. Switch the account in your wallet and press again", "the wallet signed with another account, not the one you are signed in with. Stellar refused it and nothing was changed"],
      ["Trustless Work refused the request: escrow is not funded", "Trustless Work refused the request: escrow is not funded"],
    ];
    for (const [note, outcome] of told) {
      expect(log(false, "fund", "failed", note)).toContain(`>${note}<`);
      expect(log(false, "fund", "failed", note, false)).toContain(`>${outcome}<`);
    }
  });

  it("does not ask it for the steps Proofwork signs within an approval: a later approval goes past the one that stopped", () => {
    for (const kind of ["append_milestones", "mark_delivered", "approve"] as const) {
      expect(log(false, kind, "submitted"), kind).toContain("Sent");
      expect(log(false, kind, "submitted"), kind).not.toContain(PRESS);
      expect(log(false, kind, "failed", "Stellar did not take the transaction"), kind).toContain("Stellar did not take the transaction");
    }
  });

  it("asks for nothing once the campaign is closed or given up: a fund that never landed, or a return only the resolver signs", () => {
    for (const kind of ["append_milestones", "fund", "release", "withdraw_remaining"] as const) {
      for (const status of ["submitted", "failed"] as const) expect(log(true, kind, status), `${kind} ${status}`).not.toContain(PRESS);
    }
    expect(log(true, "fund", "failed")).toContain("Failed");
  });
});

describe("the money panel of a closed campaign", () => {
  const closed = { ...ended, closedAt: NOW };
  const story = (c: Campaign, paidAmount: string, more: { ops?: EscrowOp[]; releases?: string[] } = {}) => {
    const ops = [...chainOps, ...(more.ops ?? [])];
    const releases = more.releases ?? [tx("f")];
    const counts = { ...NO_SUBMISSIONS, paid: releases.length, total: 1, paidAmount, escrow: escrowFacts(ops, c) };
    const stage = campaignStage(c, counts, NOW);
    return renderToStaticMarkup(createElement(MoneyStory, { campaign: c, stage, counts, ops, releases })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  };

  it("says that nothing is left to return once the payouts used the budget, and names no wallet to wait for", () => {
    const text = story(closed, "50");
    expect(text).toContain("Settled.");
    expect(text).toContain("Nothing left to return");
    expect(text).not.toContain("Awaiting the resolver");
    expect(text).not.toContain("G_RE");
    expect(text).not.toContain("stays in the escrow");
  });

  it("names the fraction of a cent that stays in the escrow", () => {
    const text = story(closed, "49.9999998");
    expect(text).toContain("Settled.");
    expect(text).toContain("0.0000002 USDC stays in the escrow: less than one cent, so nobody signs a return for it.");
  });

  it("still waits for the resolver while there is money to return, and shows the return once it is made", () => {
    expect(story(closed, "49.99")).toMatch(/Closed\. .*Awaiting the resolver G_RE…LVER/);
    expect(story({ ...closed, remainderTxHash: tx("e") }, "49.99")).toMatch(/Settled\. .*Remainder to the funder/);
  });

  it("says what a settled dispute sent to somebody else, with its transaction, and does not call the budget paid out", () => {
    const settled = { ...op("resolve", "confirmed", "9".repeat(64)), payload: { milestoneIndex: 2, elsewhere: "20" } };
    const text = story(closed, "30", { ops: [settled] });
    expect(text).toContain("20 USDC not to the contributor");
    expect(text).toContain("99999999");
    expect(text).toContain("The payouts and the settled dispute used the whole budget.");
    expect(story(closed, "50")).not.toContain("dispute");
  });

  it("does not say that a campaign was funded whose escrow only ever held somebody else's money", () => {
    const text = story({ ...closed, fundedAt: null }, "0", { ops: [{ ...op("dispute", "confirmed", tx("c")), payload: { milestoneIndex: 0, held: "20" } }], releases: [] });
    expect(text).toContain("Funded Never");
    expect(text).toContain("Awaiting the resolver");
  });
});
