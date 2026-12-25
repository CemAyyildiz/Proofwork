import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FeeBumpTransaction, Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { HomeData } from "@/components/site/home";
import { LEDGER_ACCOUNTS, PROOFWORK_FUNDERS } from "@/config/network";
import { feeFloor, TX_FEE_FLOOR_XLM } from "@/domain/funding-readiness";
import { FakeEscrow } from "@/escrow/fake";
import mainnetEnvelopes from "./tw-mainnet-envelopes.json";

/**
 * What the public pages and the README promise. Each sentence here was once
 * wrong; the tests keep the wrong one out and the true one in.
 */
vi.mock("server-only", () => ({}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
});

const { Home } = await import("@/components/site/home");
const { MoneyFlow } = await import("@/components/site/money-flow");
const { default: CustodyPage } = await import("@/app/(public)/custody/page");
const { TeamStart } = await import("@/components/workspace/team-start");

/** The words of a page as a reader sees them: no tags, plain quotes, single spaces. */
function words(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|’/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}
const render = (el: ReactElement) => words(renderToStaticMarkup(el));

const readmeText = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");
const README = readmeText.replace(/\s+/g, " ");

const DATA: HomeData = {
  network: "Stellar testnet",
  latestDecision: null,
  evidence: null,
  totals: null,
  payouts: [],
  bounties: [],
  cta: { href: "/explore", label: "Find a bounty" },
};
const home = () => render(createElement(Home, { data: DATA }));
const custody = () => render(CustodyPage());
const teamStart = () => render(createElement(TeamStart, { limits: { maxOpenCampaigns: 1, maxOpenBudget: "50" } }));

describe("who can move the money", () => {
  const OLD = [
    /Not Proofwork\./,
    /cannot send funds/i,
    /only your wallet can pay out/i,
    /cannot release, withdraw or move/i,
    /or move any amount out of the escrow/i,
    /can never move money/i,
    /no authority to release/i,
    /no custody\./i,
    /no funds held by Proofwork/i,
    /never holds (your budget|the funds)/i,
    /sign only operations that move no money/i,
    /wallet the release names/i,
  ];

  it.each([
    ["the home page", home],
    ["/custody", custody],
    ["the README", () => README],
  ])("%s does not say that Proofwork cannot move it", (_name, text) => {
    for (const old of OLD) expect(text()).not.toMatch(old);
  });

  it.each([
    ["the home page", home],
    ["/custody", custody],
    ["the README", () => README],
  ])("%s says that Proofwork holds the resolver key and that the contract does not limit it", (_name, text) => {
    const t = text();
    expect(t).toMatch(/server can release or withdraw/i);
    expect(t).toMatch(/resolver key/i);
    expect(t).toMatch(/kept in a wallet/i);
    expect(t).toMatch(/contract (itself )?does not demand that/i);
    expect(t).toMatch(/to return money to the funder and to settle a prize in dispute/i);
    // Before the close it needs a server key too, after it none.
    expect(t).toMatch(/After the close,? (the resolver|this) key alone could send what is left somewhere else/i);
    expect(t).not.toMatch(/Payouts never depend on it/i);
  });

  /** A funded escrow whose only milestone, the close, is untouched. */
  async function openEscrow() {
    const e = new FakeEscrow();
    const roles = { funder: "G_FUNDER", platformAdmin: "G_ADMIN", platformOps: "G_OPS", disputeResolver: "G_DR" };
    const deploy = await e.buildDeploy({ engagementId: "c1", title: "t", description: "d", roles, signer: roles.funder, closeMilestone: { description: "close", amount: "0.0000001" } });
    const id = (await e.submit(deploy.unsignedXdr)).contractId!;
    await e.submit((await e.buildFund(id, roles.funder, "100", e.rolesOf(id))).unsignedXdr);
    const withdraw = async () => e.submit((await e.buildWithdrawRemaining(id, roles.disputeResolver, [{ address: "G_ANYBODY", amount: "100" }])).unsignedXdr);
    const left = async () => (await e.getEscrow(id)).balance;
    return { e, id, roles, withdraw, left };
  }

  it("and that is so: after the funder's own close the resolver key sends the rest to any wallet, with no other key", async () => {
    const { e, id, roles, withdraw, left } = await openEscrow();
    await e.submit((await e.buildDispute(id, roles.funder, [0]))[0]!.unsignedXdr);
    await withdraw();
    expect(await left()).toBe("0");
  });

  it("before the close it reaches nothing by itself, so a leaked resolver key alone is no reason to close", async () => {
    const { e, id, roles, withdraw, left } = await openEscrow();
    await expect(withdraw()).rejects.toThrow(/not every milestone is fully processed/);
    await expect(e.buildDispute(id, roles.disputeResolver, [0]).then((t) => e.submit(t[0]!.unsignedXdr))).rejects.toThrow(/dispute resolver cannot raise a dispute/);
    expect(await left()).toBe("100");
    const row = readmeText.split("\n").find((l) => l.startsWith("| Resolver key (in a wallet) |")) ?? "";
    expect(row).toContain("Do not close an open campaign because of this key alone");
  });

  it("a prize its winner disputes is settled by the resolver key alone", async () => {
    const { e, id, roles, left } = await openEscrow();
    await e.appendMilestones(id, [{ description: "1st", amount: "50", receiver: "G_WINNER" }], e.rolesOf(id));
    await e.submit((await e.buildDispute(id, "G_WINNER", [1]))[0]!.unsignedXdr);
    await e.submit((await e.buildResolve(id, roles.disputeResolver, 1, [{ address: "G_ANYBODY", amount: "50" }])).unsignedXdr);
    expect(await left()).toBe("50");
    expect(custody()).toContain("except a prize in dispute: only that key can settle it");
  });

  it.each([
    ["the home page", home],
    ["the text for teams that ask for access", teamStart],
    ["/custody", custody],
    ["the README", () => README],
  ])("%s promises the funder's signature for a release, not for everything that is paid", (_name, text) => {
    const t = text();
    expect(t).toMatch(/signs every release|no prize (is )?released without (the funder's|your) signature/i);
    expect(t).not.toMatch(/no payout without/i);
    expect(t).not.toMatch(/(no prize|nothing) leaves the escrow without/i);
    expect(t).not.toMatch(/signs every payout/i);
  });

  it("and that is so: a server key opens a dispute and the resolver key sends the budget to any wallet, before the close and without the funder", async () => {
    const e = new FakeEscrow();
    const roles = { funder: "G_FUNDER", platformAdmin: "G_ADMIN", platformOps: "G_OPS", disputeResolver: "G_DR" };
    const deploy = await e.buildDeploy({ engagementId: "c1", title: "t", description: "d", roles, signer: roles.funder, closeMilestone: { description: "close", amount: "0.0000001" } });
    const contractId = (await e.submit(deploy.unsignedXdr)).contractId!;
    await e.submit((await e.buildFund(contractId, roles.funder, "100", e.rolesOf(contractId))).unsignedXdr);

    await e.submit((await e.buildDispute(contractId, roles.platformOps, [0]))[0]!.unsignedXdr);
    await e.submit((await e.buildWithdrawRemaining(contractId, roles.disputeResolver, [{ address: "G_ANYBODY", amount: "100" }])).unsignedXdr);
    expect((await e.getEscrow(contractId)).balance).toBe("0");
  });

  it("the drawing names the resolver box as Proofwork's key", () => {
    expect(render(createElement(MoneyFlow, {}))).toMatch(/Dispute resolver · Proofwork's key/);
  });
});

describe("who gets paid", () => {
  it("the home page says a pass is eligible and the team picks the winners after the deadline", () => {
    const t = home();
    expect(t).toMatch(/after the deadline/i);
    expect(t).toMatch(/eligible/i);
    expect(t).toContain("Not every pass wins.");
    expect(t).not.toMatch(/the escrow pays you/i);
    expect(t).not.toMatch(/get paid for the work/i);
    expect(t).not.toMatch(/gives the final approval/i);
  });

  it("the money drawing and /custody pay winners, to the wallet on the payout line", () => {
    const t = custody();
    expect(t).not.toMatch(/per approved post/i);
    expect(t).not.toMatch(/the campaign's reward/i);
    expect(t).toContain("one release per winner");
    expect(t).toContain("wallet on that payout line");
    expect(t).toMatch(/link of the post/);
  });
});

describe("what goes on Stellar", () => {
  it("the home page does not say that the reviewer's answers are written there", () => {
    const t = home();
    expect(t).not.toMatch(/The answers and the reason are recorded/i);
    expect(t).toMatch(/result and the reason code go on Stellar with a hash of/i);
  });
});

describe("/custody before a team funds", () => {
  it("says what was audited, and when", () => {
    expect(custody()).toContain(
      "Runtime Verification audited an earlier version of Trustless Work's contracts in August and September 2025; the version these escrows run is newer.",
    );
    expect(renderToStaticMarkup(CustodyPage())).toContain('href="https://runtimeverification.com/public-report/trustless-work"');
  });

  it("says that nothing can be paid or closed while Trustless Work is down, and that the budget stays in the contract", () => {
    expect(custody()).toMatch(/While it is down, nothing can be funded, released or closed/);
    expect(custody()).toMatch(/the budget stays in the contract/i);
    expect(custody()).toMatch(/same keys can call the contract directly on Stellar/);
  });

  it("says that a team is approved by hand first, and links to where it asks", () => {
    expect(custody()).toContain("Proofwork approves each team by hand before it can create a campaign.");
    expect(renderToStaticMarkup(CustodyPage())).toContain('href="/campaigns"');
  });

  it("says that one key must be enough", () => {
    expect(custody()).toMatch(/An account that needs a second signature cannot run a campaign/);
  });

  it("names network fees no lower than the bids of the mainnet deploys and fundings on record", () => {
    const bid = (xdr: string) => {
      const tx = TransactionBuilder.fromXDR(xdr, Networks.PUBLIC);
      return Number(tx instanceof FeeBumpTransaction ? tx.innerTransaction.fee : tx.fee) / 1e7;
    };
    const max = (...xs: string[]) => Math.max(...xs.map(bid));
    const m = /deploying up to about ([\d.]+) XLM, funding up to about ([\d.]+) XLM/i.exec(custody());
    expect(m).not.toBeNull();
    const env = mainnetEnvelopes as unknown as Record<string, string>;
    const deploy = max(env.deploy ?? "", env.bd_deploy ?? "");
    const fund = max(env.fund ?? "", env.bd_fund ?? "");
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(deploy);
    expect(Number(m?.[2])).toBeGreaterThanOrEqual(fund);
    expect(Number(TX_FEE_FLOOR_XLM)).toBeGreaterThan(deploy);
  });

  it("does not call the platform fee fixed from the deploy on: the contract keeps it only while the escrow holds money", () => {
    const t = custody();
    expect(t).not.toMatch(/fixed (on the escrow )?when you deploy it/);
    expect(t).not.toMatch(/cannot be raised on an escrow that already exists/);
    // The second half is `assertPlatformConfig` in the adapter: no fund is built for an escrow with a fee.
    expect(t).toMatch(/refuses to fund an escrow with any other fee, and while the escrow holds money the contract lets nobody change it/);
  });

  it("the XLM is checked before the deploy and the fund only (services/campaign.ts), and /custody names what each check asks for", () => {
    expect([feeFloor("deploy"), feeFloor("fund")]).toEqual(["1", "0.5"]);
    expect(custody()).toMatch(/Before the deploy the app asks for 1 XLM free[^.]*, and before the funding for 0\.5 XLM\. Every release, one per winner, and the close cost a fee too; the app does not check your XLM before those\./);
  });
});

describe("what a team should know before it funds", () => {
  it("that Proofwork can block its wallet, and what that stops (services/moderation.ts)", () => {
    expect(custody()).toMatch(/Proofwork can block a wallet that abuses campaigns\. While yours is blocked, your campaigns take no posts and you can give no new prizes/);
  });

  it("that one prize in dispute, or one its winner cannot receive, holds up the close", () => {
    expect(custody()).toMatch(/the campaign cannot close until that prize is paid or settled/);
  });
});

it("the home page gives one re-review per post until the close, as requestAppeal does", () => {
  expect(home()).toContain("one re-review per post until the funder closes the campaign");
  expect(home()).not.toMatch(/per rejection/);
});

describe("what the public pages count and credit", () => {
  it("calls an X account connected, not verified: Proofwork vouches for no account", () => {
    const totals = { paid: "10", payouts: 1, decisions: 1, campaigns: 1, registered: 26, xVerified: 9, paidContributors: 1, fundedBy: null };
    const t = render(createElement(Home, { data: { ...DATA, totals } }));
    expect(t).toMatch(/X accounts connected/);
    expect(t).not.toMatch(/X accounts verified/);
    expect(readFileSync(fileURLToPath(new URL("../../src/app/(public)/explore/page.tsx", import.meta.url)), "utf8")).not.toMatch(/X accounts verified/);
  });

  it("the footer links the notices of the software the site is built with", async () => {
    const { SiteFooter } = await import("@/components/site/footer");
    expect(renderToStaticMarkup(createElement(SiteFooter))).toContain('href="/third-party-notices.txt"');
  });
});

describe("the README", () => {
  /** The text under a heading, up to the next one of the same or a higher level. */
  function section(heading: string): string {
    const level = /^#+/.exec(heading)?.[0].length ?? 0;
    const lines = readmeText.split("\n");
    const at = lines.indexOf(heading);
    if (at < 0) throw new Error(`README has no "${heading}"`);
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((l) => /^#+ /.test(l) && (/^#+/.exec(l)?.[0].length ?? 9) <= level);
    return rest.slice(0, end < 0 ? undefined : end).join("\n");
  }

  /** The one line that starts so: a bullet or a table row. */
  function lineOf(start: string): string {
    const found = readmeText.split("\n").filter((l) => l.startsWith(start));
    if (found.length !== 1) throw new Error(`README has ${found.length} lines that start with "${start}"`);
    return found[0] ?? "";
  }

  it("lists every top section in its contents, and no other", () => {
    const slug = (h: string) => h.toLowerCase().replace(/[^\w\s-]/g, "").trim().replace(/\s/g, "-");
    const sections = [...readmeText.matchAll(/^## (.+)$/gm)].map((m) => m[1] ?? "").filter((h) => h !== "Contents");
    const linked = [...section("## Contents").matchAll(/^- \[(.+)\]\(#(.+)\)$/gm)].map((m) => [m[1], m[2]]);
    expect(linked).toEqual(sections.map((h) => [h, slug(h)]));
  });

  it("says a pass is eligible and the funder picks the winners after the deadline", () => {
    expect(section("# Proofwork").split("## Contents")[0]).toMatch(/after the deadline/i);
    expect(README).not.toMatch(/Approved contributors are paid/);
  });

  it("says what is stored from X, and that a post link holds a handle", () => {
    const xData = section("## Security").split("\n").find((l) => l.startsWith("- **X data.**"));
    expect(xData).toMatch(/account ID and when it was connected/);
    expect(xData).toMatch(/link of a submitted post contains the handle/);
    expect(lineOf("- **The hashed record does not name the post.**")).toMatch(/older payout lines may carry the link as it was submitted, with the handle/);
    expect(README).not.toMatch(/The only thing it stores is the X account ID/);
    expect(README).not.toMatch(/PKCE verifier, handles and post text are never stored/);
  });

  it("does not make the review sample larger than it is", () => {
    expect(README).not.toMatch(/campaigns in the tens of submissions/);
    expect(section("## Known limits")).toMatch(/one decision in each of the two mainnet campaigns/);
  });

  it("names the limits a team should know before it funds", () => {
    const limits = section("## Known limits");
    expect(limits).toMatch(/Proofwork's keys can move a budget\.\*\* Before the close it takes two of them/);
    expect(limits).toMatch(/While Trustless Work's service is down, no escrow step can be started/);
    expect(limits).toMatch(/One key must be enough/);
    expect(limits).toMatch(/not what or when/);
    expect(limits).toMatch(/not the account's signers/);
    expect(limits).toMatch(/Runtime Verification audited an earlier version of Trustless Work's contracts in August and September 2025; the version these escrows run is newer\./);
  });

  it("describes sealed review as an experiment outside the normal flow, shown by a script", () => {
    const sealed = section("### Experimental: sealed dual review");
    expect(sealed).toMatch(/not available for new campaigns/);
    expect(sealed).toMatch(/refused on mainnet/);
    expect(sealed).toMatch(/scripts\/sub-rosa-testnet-e2e\.mts/);
    expect(sealed).not.toMatch(/two authorized reviewer wallets/);
    // The table of the normal flow stands under its own heading, before the experiment.
    expect(sealed).not.toContain("| Step | Who signs |");
    expect(section("## How it works").indexOf("| Step | Who signs |")).toBeLessThan(section("## How it works").indexOf("### Experimental"));
    expect(README).not.toMatch(/merged on 2026-11-07 and run on testnet/);
  });

  it("tells a reader to check the sender, not only the memo", () => {
    const verify = section("## Verify a decision yourself");
    expect(verify).toMatch(/source account/i);
    expect(verify).toMatch(/printed in full on every `\/verify` page/);
    expect(verify).toMatch(/does not prove/i);
    // Named here and not only on the page that is being checked, the accounts used before a key change included.
    for (const a of [...LEDGER_ACCOUNTS.testnet, ...LEDGER_ACCOUNTS.mainnet]) expect(verify).toContain(a);
  });

  it("publishes the wallets counted as Proofwork's own funders", () => {
    for (const a of PROOFWORK_FUNDERS.mainnet) expect(section("## On-chain evidence")).toContain(a);
  });

  it("names the command that settles a prize on the contract and the one that records it, where such a prize holds up the close", () => {
    const limit = lineOf("- **A prize the winner cannot receive holds up the close.**");
    expect(limit).toContain("`pnpm escrow:direct <contract>`");
    expect(limit).toContain("`pnpm escrow:close <contract> --record <tx>`");
    // No page of the app settles a dispute, so the tool is not only for the day Trustless Work is down.
    expect(lineOf("| `pnpm escrow:direct")).toMatch(/prize in dispute/);
  });

  it("says that a close made outside the app is recorded by the funder's Close, where it says how the other steps are", () => {
    const limit = lineOf("- **Every escrow step needs Trustless Work.**");
    expect(limit).toContain("--record <tx>");
    expect(limit).toMatch(/A close is recorded when the funder presses Close in the app/);
  });

  it("says what stands in front of a script that is run for the live site: `.env` from the template is for testnet", () => {
    const scripts = section("## Getting started").split("**Operator scripts**")[1] ?? "";
    expect(scripts).toMatch(/`NEXT_PUBLIC_STELLAR_NETWORK=mainnet`/);
    expect(scripts).toMatch(/`DATABASE_URL`/);
    // A host kept in `.env` for testnet would be asked for the live escrow (scripts/escrow-direct.ts).
    expect(scripts).toMatch(/Leave `HORIZON_URL`, `SOROBAN_RPC_URL`, `USDC_ISSUER` and `TW_BASE_URL` empty/);
    const down = lineOf("| Trustless Work down |");
    expect(down).toMatch(/`NEXT_PUBLIC_STELLAR_NETWORK=mainnet` in front/);
    expect(down).toMatch(/`DATABASE_URL`/);
  });

  it("has a line for each thing that can break, and the order for changing a key", () => {
    const runbook = section("## When something breaks");
    for (const c of ["Bad deploy", "Leaked key or password", "Database down", "Trustless Work down", "Soroban RPC down", "X token dead", "Upstash down", "Account out of XLM", "Resolver key lost"]) {
      expect(runbook).toContain(`| ${c} |`);
    }
    for (const secret of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET", "SESSION_SECRET", "DATABASE_URL", "TW_API_KEY", "X_BEARER_TOKEN", "UPSTASH_REDIS_REST_TOKEN", "CRON_SECRET"]) {
      expect(runbook).toContain(`\`${secret}\``);
    }
    expect(runbook).toMatch(/only while no campaign is open/);
    expect(runbook).toMatch(/until the last escrow that names it is empty/);
    expect(README).not.toMatch(/Instant Rollback is always safe/);
  });

  it("has a row for every part that the health report can call down", async () => {
    const { checkHealth, SWEEP_MAX_AGE_MS } = await import("@/services/health");
    const fails = () => Promise.reject(new Error("down"));
    const { components } = await checkHealth({
      database: fails, appliedMigration: fails, journal: [], now: () => new Date(), redis: fails, horizon: fails, sorobanRpc: fails, trustlessWork: fails,
      accounts: [{ label: "platform-admin", pubkey: "G", minXlm: 1 }], spendableXlm: fails, lastSweep: fails, lastRefusal: fails, lastXAnswer: fails,
    });
    const row: Record<string, string> = {
      database: "Database down", schema: "Database behind the code", redis: "Upstash down", horizon: "Horizon down", "soroban-rpc": "Soroban RPC down",
      "trustless-work": "Trustless Work down", balance: "Account out of XLM", "post-sweep": "Post sweep down", "escrow-guard": "Transaction refused", x: "X token dead",
    };
    expect(components.map((c) => c.status)).toEqual(components.map(() => "down"));
    const [report = ""] = section("## When something breaks").trim().split("\n");
    for (const { name } of components) {
      const [part = "", account] = name.split(":");
      expect(report, name).toContain(account ? `\`${part}:<account>\`` : `\`${part}\``);
      expect(lineOf(`| ${row[part]} |`), name).toBeTruthy();
    }
    expect(lineOf("| Post sweep down |")).toContain(`No sweep has finished for ${SWEEP_MAX_AGE_MS / 3_600_000} hours`);
  });

  it("names only commands that exist, and only settings that the code, the template or a test knows", () => {
    const { scripts } = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as { scripts: Record<string, string> };
    const named = [...readmeText.matchAll(/pnpm ([a-z][\w:-]*)/g)].map((m) => m[1] ?? "");
    expect(named.length).toBeGreaterThan(20);
    // The two of pnpm itself.
    for (const c of named) expect([...Object.keys(scripts), "install", "audit"], c).toContain(c);

    const known = [".env.example", "src/config/env.ts", "src/config/network.ts", "tests/unit/two-servers.test.ts"].map((f) => readFileSync(fileURLToPath(new URL(`../../${f}`, import.meta.url)), "utf8")).join("\n");
    for (const heading of ["## Known limits", "## Getting started", "## Deployment", "## When something breaks"]) {
      for (const [, name = ""] of section(heading).matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) expect(known, name).toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  /** What a row of the table under "Changing a key" says to do. */
  const orderOf = (start: string) => lineOf(start).split("|")[3]?.trim() ?? "";

  it("changes a key in an order that works: the new account is ready and checked before the deployment uses it", () => {
    const platform = orderOf("| `PLATFORM_ADMIN_SECRET`, `PLATFORM_OPS_SECRET` |");
    // On mainnet nothing funds an account and no script opens the trustline (scripts/prepare-testnet-accounts.ts).
    expect(platform).toMatch(/^New payouts in every open campaign\. Finish and close those first.*`pnpm keys:gen --mainnet`.*XLM.*USDC trustline.*`pnpm preflight`.*redeploy/);
    expect(platform).toMatch(/on testnet `pnpm accounts:prepare`/i);
    expect(orderOf("| `DECISION_LEDGER_SECRET` |")).toMatch(/`pnpm keys:gen --mainnet`.*XLM.*`LEDGER_ACCOUNTS`.*set the value/i);
    expect(orderOf("| `SESSION_SECRET` |")).toContain("`openssl rand -base64 48`");
    expect(orderOf("| `CRON_SECRET` |")).toMatch(/`CRON_SECRET_MAINNET`.*`CRON_SECRET_TESTNET`/);
  });

  it("an operator's wallet in the wrong hands: the role goes first, because /admin blocks no operator (services/moderation.ts)", () => {
    const wallet = orderOf("| An operator's or reviewer's wallet |");
    expect(wallet).toMatch(/`pnpm role:grant G\.\.\. ops --revoke`.*new wallet.*Block the old wallet/);
    expect(wallet).toContain("`DATABASE_URL`");
    expect(lineOf("- **Sign-in checks the key, not the account's signers.**")).toMatch(/operator's.*first.*`pnpm role:grant G\.\.\. ops --revoke`/);
  });

  it("both kinds of key leaked: the funder closes, which the operator cannot do alone, also where the app does not offer it yet", () => {
    const order = orderOf("| Resolver key (in a wallet) |");
    expect(order).toMatch(/ask each funder to close/);
    expect(order).toMatch(/`pnpm escrow:direct <contract> dispute 0`.*`withdraw`/);
  });

  it("a leaked resolver key: what a thief can take with it alone is named, and saving that comes first", () => {
    const [, , thief = "", order = ""] = lineOf("| Resolver key (in a wallet) |").split("|").map((c) => c.trim());
    expect(thief).toMatch(/closed campaign/);
    expect(thief).toMatch(/prize in dispute/);
    expect(order).toMatch(/^First return what closed campaigns still hold/);
    expect(order).toContain("Return remainder");
    expect(order).toMatch(/settle any prize in dispute/);
  });

  it("a lost resolver key: a prize in dispute can never be settled, so its campaign never closes", () => {
    const [, , meaning = "", order = ""] = lineOf("| Resolver key lost |").split("|").map((c) => c.trim());
    expect(meaning).toMatch(/prize in dispute can never be settled/);
    // The resolver is written on a campaign when it is created, not when it is deployed (services/campaign.ts).
    expect(order).toMatch(/created before the change keeps the lost key/);
  });

  it("X refuses the app's token: names each step that reads a post on X first, and where the new token is tried", () => {
    const [, , meaning = "", order = ""] = lineOf("| X token dead |").split("|").map((c) => c.trim());
    const changed = lineOf("| `X_CLIENT_SECRET`, `X_BEARER_TOKEN` |");
    for (const [service, step] of [["submission", "submission"], ["review", "PASS"], ["payout", "new prize"]] as const) {
      const source = readFileSync(fileURLToPath(new URL(`../../src/services/${service}.ts`, import.meta.url)), "utf8");
      expect(source, service).toMatch(/await (postAuthor|checkSubmissionPost)\(/);
      expect(meaning, step).toContain(step);
      expect(changed, step).toContain(step);
    }
    expect(meaning).toContain("Prizes already given can still be released");
    // The script reads the values from `.env`; what the site itself got from X shows only in its health report.
    expect(order).toMatch(/`\.env`.*`pnpm x:check <post id> <account id>`.*redeploy.*`\/api\/health`/);
  });

  it("states the merge rule and that both networks share one rate-limit database", () => {
    const deployment = section("## Deployment");
    expect(deployment).toMatch(/Merge to `main` only when the `check` job is green/);
    expect(deployment).toMatch(/one Upstash database/);
  });

  it("does not say that settings are checked when the server starts: they are checked on first use", () => {
    expect(README).not.toMatch(/validated at startup/);
    expect(README).not.toMatch(/refuses to start/);
  });
});

describe("the sealed review evidence", () => {
  it("records only what the run measured", () => {
    const script = readFileSync(fileURLToPath(new URL("../../scripts/sub-rosa-testnet-e2e.mts", import.meta.url)), "utf8");
    expect(script).not.toMatch(/proofworkPinsFirstCommitment: true/);
    const guide = readFileSync(fileURLToPath(new URL("../../docs/sub-rosa-sealed-dual-review.txt", import.meta.url)), "utf8");
    expect(guide).toMatch(/has not been completed in the app\'s own pages/);
  });
});
