import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Stage } from "@/components/contributor-state";
import type { Decision, Payout, Submission } from "@/db/schema";
import { DISCLOSURE } from "@/domain/disclosure";
import { formatDateShort } from "@/lib/format";
import type { MySubmission, PublicCampaign } from "@/services/submission";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));

const WALLET = "GDXGQ7VJ2Y6XJ3KZ5L4M8N2P7R9S3T6U1W4X8Y2Z5A7B9C3D6EQR4F2A";
const FUTURE = new Date(Date.now() + 86_400_000);
const PAST = new Date(Date.now() - 60_000);

const campaign = (over: Partial<PublicCampaign> = {}): PublicCampaign => ({
  id: "cmp_1",
  slug: "launch",
  title: "Launch week",
  brief: "A brief.",
  rewardAmount: "50",
  prizes: ["50", "30"],
  budget: "80",
  deadlineAt: FUTURE,
  escrowContractId: null,
  open: true,
  funded: true,
  listed: true,
  closedAt: null,
  remainderTxHash: null,
  ...over,
});

const decision = (outcome: "PASS" | "FAIL", id = "d1"): Decision => ({
  id,
  submissionId: "sub_1",
  reviewerPubkey: "G_REV",
  outcome,
  reasonCode: outcome === "PASS" ? "R00_PASS" : "R03_TASK",
  signals: { account_genuine: true },
  note: "n",
  appealOf: null,
  canonicalJson: "{}",
  decisionHash: "h",
  ledgerKey: `pw:${id}`,
  txHash: "t".repeat(64),
  decidedAt: PAST,
});

function mine(status: Submission["status"], decisions: Decision[] = [], payout: Payout | null = null): MySubmission {
  return {
    submission: { id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: WALLET, workUrl: "https://x.com/a/status/1", postId: "1", fundingSource: null, status, submittedAt: PAST, postCheckedAt: null, postMissingAt: null, postHiddenAt: null, postRemovedAt: null, postLatestId: null, withdrawnAt: null, xUserId: null },
    decisions,
    payout,
  };
}

type Panel = typeof import("@/components/site/submission-panel").SubmissionPanel;
let SubmissionPanel: Panel;
beforeEach(async () => {
  ({ SubmissionPanel } = await import("@/components/site/submission-panel"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const html = (stage: Stage, over: Partial<Parameters<Panel>[0]> = {}): string =>
  renderToStaticMarkup(createElement(SubmissionPanel, { c: campaign({ open: stage === "open" }), stage, signedIn: true, pubkey: WALLET, mine: null, xConnected: true, xAvailable: true, xNote: null, ...over }));
const plain = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&rsquo;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
const text = (...a: Parameters<typeof html>) => plain(html(...a));
const signedOut = { signedIn: false, pubkey: null };
const ended = campaign({ open: false, deadlineAt: PAST });

describe("coming back after the deadline, signed out", () => {
  const LINE = "Submitted a post here? Connect your wallet to see its review and prize.";

  it("says that connecting shows the result, with the button to do it", () => {
    for (const stage of ["ended", "closed"] as const) {
      expect(text(stage, signedOut)).toContain(LINE);
      expect(text(stage, signedOut)).toContain("Connect wallet");
    }
  });

  it("not to someone signed in without a submission, nor where nothing could be submitted yet", () => {
    expect(text("ended")).not.toContain(LINE);
    expect(text("unfunded", { ...signedOut, c: campaign({ open: false, funded: false }) })).not.toContain(LINE);
  });
});

describe("a first visit", () => {
  it("on mainnet says before anything else that a new wallet needs XLM, and promises no minute", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "mainnet");
    ({ SubmissionPanel } = await import("@/components/site/submission-panel"));
    const page = text("open", signedOut);
    expect(page).toContain("A new wallet also needs about 2 XLM, sent from an exchange or another wallet.");
    expect(page).not.toMatch(/about a minute/i);
  });

  it("on testnet asks for no XLM: the page activates the wallet", () => {
    expect(text("open", signedOut)).not.toContain("2 XLM");
  });

  // A browser runs an extension's script only in pages loaded after the install, so this tab would go on listing Varial as "Install".
  it("says to reload the tab after the wallet is installed", () => {
    expect(text("open", signedOut)).toContain("Come back to this tab, reload it and press Connect wallet. A page that was open before the install does not see the wallet.");
  });
});

it.each([
  ["whose funder is blocked", { funderBlocked: true }, "This campaign is not taking posts. Proofwork blocked the wallet that funds it"],
  ["that is being closed", {}, "The funder is closing this campaign, so it takes no posts now."],
])("a campaign %s takes no post and says why, signed in or not", (_, why, said) => {
  for (const who of [{}, signedOut]) {
    const page = text("paused", { ...who, ...why });
    expect(page).toContain(said);
    expect(page).not.toContain("Connect your X account");
  }
});

describe("after submitting", () => {
  it("says when winners are picked, that nothing is sent, and where to look", () => {
    const page = html("open", { mine: mine("pending") });
    expect(plain(page)).toContain(`The funder picks the winners after ${formatDateShort(FUTURE)}.`);
    expect(plain(page)).toContain("Proofwork sends no messages. For the result, come back here or open My submissions in the wallet menu.");
    expect(page).toMatch(/<a href="\/profile\?tab=submissions"/);
  });

  it("after the deadline names no date that has passed", () => {
    const page = text("ended", { c: ended, mine: mine("pending") });
    expect(page).toContain("The funder picks the winners once every post is reviewed.");
    expect(page).toContain("If it passes, the funder can pick it as a winner.");
    expect(page).not.toContain("after the deadline");
  });

  it("once the result is final there is nothing to come back for", () => {
    expect(text("closed", { c: { ...ended, closedAt: PAST }, mine: mine("decided", [decision("PASS")]) })).not.toContain("sends no messages");
  });

  it("a payout settled in a dispute without paying the wallet is a final result, before the campaign closes too", () => {
    const settled: Payout = { id: "p", submissionId: "sub_1", milestoneIndex: 1, place: 1, amount: "50", status: "failed", releaseTxHash: null, releasedAt: null, createdAt: PAST };
    const byPlace = text("ended", { c: ended, mine: mine("decided", [decision("PASS")], settled) });
    const perPost = text("open", { c: campaign({ prizes: null }), mine: mine("decided", [decision("PASS")], { ...settled, place: null }) });
    for (const page of [byPlace, perPost]) {
      expect(page).toContain("Not paid");
      expect(page).not.toContain("sends no messages");
    }
    expect(text("ended", { c: ended, mine: mine("decided", [decision("PASS")], { ...settled, status: "approved" }) })).toContain("sends no messages");
  });
});

it("a passed post that was deleted on X is not called eligible any more", () => {
  const m = mine("decided", [decision("PASS")]);
  const page = text("open", { mine: { ...m, submission: { ...m.submission, postRemovedAt: PAST } } });
  expect(page).toContain("Your post was removed from X, so it can no longer win a prize.");
  expect(page).not.toContain("Your post is eligible");
  expect(page).not.toContain("sends no messages");
});

describe("a post that X does not show", () => {
  const NOT_VISIBLE = "Post not visible on X (protected or suspended account)";
  const hidden = (m: MySubmission): MySubmission => ({ ...m, submission: { ...m.submission, postHiddenAt: PAST } });
  const place = (status: Payout["status"]): Payout => ({ id: "p", submissionId: "sub_1", milestoneIndex: 1, place: 1, amount: "50", status, releaseTxHash: status === "released" ? "r".repeat(64) : null, releasedAt: null, createdAt: PAST });

  it("is said to be kept from what X is asked for: a pass, a prize or its payment", () => {
    expect(text("open", { mine: hidden(mine("pending")) })).toContain(`${NOT_VISIBLE}. It cannot pass a review until X shows it again.`);
    expect(text("ended", { c: ended, mine: hidden(mine("rejected", [decision("FAIL")])), placesLeft: 1 })).toContain(`${NOT_VISIBLE}. It cannot pass a review until X shows it again.`);
    expect(text("ended", { c: ended, mine: hidden(mine("decided", [decision("PASS")])), placesLeft: 1 })).toContain(`${NOT_VISIBLE}. It cannot be given a prize until X shows it again.`);
    expect(text("open", { c: campaign({ prizes: null }), mine: hidden(mine("decided", [decision("PASS")])) })).toContain(`${NOT_VISIBLE}. It cannot be paid until X shows it again.`);
  });

  it("is not said to wait for X with a place that is given or paid, or with a final result", () => {
    const passed = mine("decided", [decision("PASS")]);
    const pages = [
      text("ended", { c: ended, mine: hidden(mine("decided", [decision("PASS")], place("approved"))) }),
      text("ended", { c: ended, mine: hidden(mine("paid", [decision("PASS")], place("released"))) }),
      text("ended", { c: ended, mine: hidden(mine("rejected", [decision("FAIL"), decision("FAIL", "d2")])), placesLeft: 1 }),
      text("ended", { c: ended, mine: hidden(mine("rejected", [decision("FAIL")])), placesLeft: 1, sealed: true }),
      text("ended", { c: ended, mine: hidden(mine("rejected", [decision("FAIL")])), placesLeft: 1, blocked: { reason: "spam ring" } }),
      text("ended", { c: ended, mine: hidden(passed), placesLeft: 0 }),
      text("closed", { c: { ...ended, closedAt: PAST }, mine: hidden(passed), placesLeft: 1 }),
    ];
    for (const page of pages) expect(page).not.toContain(NOT_VISIBLE);
  });
});

describe("a failed post", () => {
  it("reads its reason in words beside the code", () => {
    expect(text("open", { mine: mine("rejected", [decision("FAIL")]) })).toContain("R03_TASK · Task not done");
  });

  it("can ask for a re-review until the funder closes, and learns when it can win nothing any more", () => {
    const free = text("ended", { c: ended, mine: mine("rejected", [decision("FAIL")]), placesLeft: 1 });
    expect(free).toContain("You can ask once, until the funder closes the campaign.");
    expect(free).not.toContain("Every prize is already given");
    const full = text("ended", { c: ended, mine: mine("rejected", [decision("FAIL")]), placesLeft: 0 });
    expect(full).toContain("Request a re-review You can ask once, until the funder closes the campaign. Every prize is already given, so a pass would count on your profile only.");
    const pending = text("ended", { c: ended, mine: mine("appealed", [decision("FAIL")]), placesLeft: 0 });
    expect(pending).toContain("Every prize is already given. A pass would count on your profile only.");
    expect(pending).not.toContain("the funder can pick it");
  });

  it("is offered no re-review where a sealed decision is final", () => {
    expect(text("ended", { c: ended, mine: mine("rejected", [decision("FAIL")]), sealed: true })).not.toContain("Request a re-review");
  });
});

describe("a blocked wallet with a submission", () => {
  const blocked = { reason: "spam ring" };

  it("whose post passed is told about the block and its reason, not that the post is eligible", () => {
    for (const [stage, c] of [["open", campaign()], ["ended", ended]] as const) {
      const page = text(stage, { c, mine: mine("decided", [decision("PASS")]), placesLeft: 2, blocked });
      expect(page).toContain("This wallet is blocked");
      expect(page).toContain("Reason: spam ring");
      expect(page).toContain("This wallet is blocked, so its post cannot be given a prize.");
      expect(page).not.toContain("Your post is eligible");
      expect(page).not.toContain("picking the winners");
      expect(page.indexOf("spam ring")).toBeLessThan(page.indexOf("Submitted"));
    }
  });

  it("keeps a prize already given", () => {
    const won: Payout = { id: "p", submissionId: "sub_1", milestoneIndex: 1, place: 2, amount: "30", status: "approved", releaseTxHash: null, releasedAt: null, createdAt: PAST };
    const page = text("ended", { c: ended, mine: mine("decided", [decision("PASS")], won), blocked });
    expect(page).toContain("Won 2nd place · 30 USDC");
    expect(page).not.toContain("cannot be given a prize.");
  });

  it("on a per-post campaign is not told that the funder will sign", () => {
    const page = text("open", { c: campaign({ prizes: null }), mine: mine("decided", [decision("PASS")]), blocked });
    expect(page).toContain("This wallet is blocked, so its post cannot be paid.");
    expect(page).not.toContain("once the funder signs");
  });
});

describe("focus and announcements", () => {
  it("every state has the one status line and a title that can take the focus", () => {
    const states = [html("open", signedOut), html("open"), html("open", { mine: mine("pending") }), html("ended"), html("open", { blocked: { reason: "r" } }), html("paused")];
    for (const page of states) {
      expect(page).toMatch(/^<p role="status" class="sr-only"><\/p>/);
      expect(page.match(/<h2 id="submission-title" tabindex="-1"/g)).toHaveLength(1);
    }
  });
});

it("the form repeats the label rule beside Submit", async () => {
  const { SubmitForm } = await import("@/components/submit-form");
  expect(plain(renderToStaticMarkup(createElement(SubmitForm, { campaignSlug: "c", payTo: WALLET })))).toContain(DISCLOSURE);
});

it("the form says beside Submit what a prize leaves on Stellar for good", async () => {
  const { SubmitForm } = await import("@/components/submit-form");
  const page = (locked: boolean) => plain(renderToStaticMarkup(createElement(SubmitForm, { campaignSlug: "c", payTo: WALLET, locked })));
  expect(page(false)).toContain("If it wins, the post's number, your wallet and the prize are written into the escrow contract on Stellar and stay there.");
  expect(page(true)).not.toContain("stay there");
});

it("a field on a phone has 16 px text, so iPhones do not zoom into it", async () => {
  const { SubmitForm } = await import("@/components/submit-form");
  const { formField } = await import("@/components/profile-form");
  const input = /<input[^>]*>/.exec(renderToStaticMarkup(createElement(SubmitForm, { campaignSlug: "c", payTo: WALLET })))?.[0];
  for (const classes of [input, formField]) expect(classes).toMatch(/(^|[\s"])text-base[\s"]/);
});

it("a link to a transaction has a name short enough to listen to, and keeps the full value as its title", async () => {
  const { HashChip } = await import("@/components/ui/hash-chip");
  const hash = "867be2".padEnd(58, "0") + "abcdef";
  const chip = renderToStaticMarkup(createElement(HashChip, { value: hash, href: "https://stellar.expert/x" }));
  expect(/<a [^>]*>/.exec(chip)?.[0]).toContain('aria-label="867be2…abcdef on Stellar Expert"');
  expect(/<a [^>]*>/.exec(chip)?.[0]).toContain(`title="${hash}"`);
});
