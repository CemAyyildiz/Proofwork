import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectoryRow } from "@/services/public-directory";

const world = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("@/services/public-directory", () => ({
  publicDirectory: async () => world.list,
  publicTotals: async () => ({ paidAmount: "0", payouts: 0, decisions: 0, campaigns: 0, registered: 0, xVerified: 0, paidContributors: 0 }),
  recentPayouts: async () => [],
  latestDecisionId: async () => null,
}));
vi.mock("@/services/ledger-account", () => ({ ledgerAccounts: () => [] }));
vi.mock("@/lib/current-user", () => ({ viewer: async () => null }));

const { default: ExplorePage, metadata } = await import("@/app/(public)/explore/page");
const { default: HomePage } = await import("@/app/(public)/page");
const { formatDateShort } = await import("@/lib/format");
const { BountyGrid } = await import("@/components/site/directory");
const { Payouts } = await import("@/components/site/bounty");

const DAY = 86_400_000;
const row = (over: Partial<DirectoryRow>): DirectoryRow => ({
  id: "c1",
  slug: "launch",
  title: "Launch week",
  rewardAmount: "50",
  prizes: ["50"],
  budget: "50",
  deadlineAt: new Date(Date.now() + 2 * DAY),
  escrowContractId: "C",
  open: true,
  funded: true,
  listed: true,
  closedAt: null,
  remainderTxHash: null,
  team: null,
  submissions: 0,
  paid: 0,
  ...over,
});
const ENDED = row({ id: "c2", slug: "old", title: "Old one", open: false, deadlineAt: new Date(Date.now() - DAY) });
const PAUSED = row({ id: "c3", slug: "stopped", title: "Stopped one", open: false });

const html = async () => renderToStaticMarkup((await ExplorePage({ searchParams: Promise.resolve({}) })) as ReactElement);
const plain = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
const heading = async () => plain(/<h1[^>]*>(.*?)<\/h1>/.exec(await html())?.[1] ?? "").trim();

beforeEach(() => {
  world.list = [];
});

describe("the campaign list", () => {
  it("is headed Open now only while something is open", async () => {
    world.list = [row({}), ENDED];
    expect(await heading()).toBe("Open now.");
    world.list = [ENDED];
    expect(await heading()).toBe("Bounties.");
    world.list = [];
    expect(await heading()).toBe("Bounties.");
  });

  it("with nothing open says where the next campaign is announced", async () => {
    for (const list of [[ENDED], []]) {
      world.list = list;
      const page = await html();
      expect(plain(page)).toContain("Follow @proofworkapp on X for the next one");
      expect(page).toContain('href="https://x.com/proofworkapp"');
    }
  });

  it("shows a stopped campaign as not taking posts, never as open or unfunded", async () => {
    world.list = [PAUSED];
    const page = plain(await html());
    expect(await heading()).toBe("Bounties.");
    expect(page).toContain("Not taking posts · deadline");
    expect(page).not.toContain("Not funded yet");
    expect(page).not.toContain("Do this bounty");
  });

  it("gives a stopped campaign its deadline and never calls it ended, here and on the home page", async () => {
    world.list = [PAUSED];
    const home = plain(renderToStaticMarkup((await HomePage()) as ReactElement));
    for (const page of [plain(await html()), home]) {
      expect(page).toContain(`Not taking posts · deadline ${formatDateShort(PAUSED.deadlineAt)}`);
      expect(page).not.toMatch(/\bended\b/i);
    }
    expect(home).toContain("0 open, 1 not taking posts.");
  });

  it("does not promise payment for a pass", () => {
    expect(metadata.description).toContain("the winners are paid in USDC");
    expect(metadata.description).not.toContain("get paid");
  });
});

describe("lists that rise in", () => {
  it("are sent visible, so they are there without the page's script", () => {
    const card = { slug: "a", title: "A", team: null, reward: "5", prizes: null, budget: "10", paid: 0, submissions: 0, open: true, deadline: new Date().toISOString(), distance: "in 1d", status: "Open", dateLabel: "" };
    const grid = renderToStaticMarkup(createElement(BountyGrid, { items: [card], variant: "open" }));
    expect(/<li[^>]*>/.exec(grid)?.[0]).not.toMatch(/opacity-0|translate-y-12/);
    const payouts = renderToStaticMarkup(
      createElement(Payouts, { payouts: [{ shortId: "s1", amount: "5", hash: "aa…bb", href: "https://x", ago: "1d ago", verify: null, removed: null }], fee: { gross: "5", net: "4.985" }, none: { heading: "", line: "" } }),
    );
    expect(/<li[^>]*>/.exec(payouts)?.[0]).not.toMatch(/opacity-0|translate-x-10/);
  });
});
