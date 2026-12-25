import { Keypair } from "@stellar/stellar-sdk";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/db/schema";
import { SETTINGS_SECTIONS, SETTINGS_TITLES } from "@/domain/profile";
import { recordSignIn } from "@/services/auth";
import { ownData } from "@/services/own-data";
import { makeTestDb } from "./db";

/** /data: what it says is stored must keep up with the schema, the export and the settings pages. */
vi.mock("server-only", () => ({}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
});

const { default: DataPage, metadata: dataMeta } = await import("@/app/(public)/data/page");
const { metadata: custodyMeta } = await import("@/app/(public)/custody/page");
const { metadata: exploreMeta } = await import("@/app/(public)/explore/page");
const { SettingsNav } = await import("@/components/profile/settings-nav");
const { DataSection } = await import("@/components/settings-panels");

const plain = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|’/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ");
const page = () => plain(renderToStaticMarkup(DataPage()));

/**
 * Every table that names a wallet: the words on /data that cover it, and
 * whether the download holds it. A table left out must be named on the page.
 */
const TABLES: Record<string, { row: RegExp; leftOut?: RegExp }> = {
  account: { row: /Wallet address, first and last sign-in time/ },
  auth_nonce: { row: /Sign-in challenges/, leftOut: /except sign-in challenges/ },
  session_revocation: { row: /time of your last sign-out/ },
  profile: { row: /Display name and bio/ },
  x_account: { row: /X account numeric ID/ },
  x_account_link: { row: /when it was connected to and disconnected from/ },
  submission: { row: /Submissions: the post link/ },
  decision: { row: /Review decisions/ },
  decision_intent: { row: /still being written to Stellar/, leftOut: /a decision that is still being written to Stellar/ },
  campaign: { row: /Campaigns you funded/ },
  funder_request: { row: /Funder access requests/ },
  role_grant: { row: /roles and their change log/ },
  access_log: { row: /roles and their change log/ },
  sealed_review: { row: /sealed review/i, leftOut: /the operator's side of a sealed review/ },
  sealed_review_assignment: { row: /sealed review/i },
};

describe("/data", () => {
  it("reads on a phone without scrolling sideways: each row is a card whose lines name their column", () => {
    const html = renderToStaticMarkup(DataPage());
    const table = /<table[^>]*>.*<\/table>/s.exec(html)?.[0] ?? "";
    expect(table).not.toMatch(/min-w-\[/);
    expect(html).not.toContain("overflow-x-auto");
    const rows = [...table.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)].slice(1).map((m) => m[1] ?? "");
    expect(rows.length).toBeGreaterThan(10);
    for (const row of rows) {
      // The labels are text, not drawn by CSS, and only shown where the column heads are not.
      const labels = [...row.matchAll(/<span class="[^"]*md:hidden[^"]*">([^<]*)<\/span>/g)].map((m) => m[1]);
      expect(labels).toEqual(["Why", "Who sees it", "How to erase it"]);
    }
  });

  it("covers every table that names a wallet, and names the ones the download leaves out", () => {
    const withWallet = Object.values(schema)
      .flatMap((t: unknown) => (t instanceof PgTable ? [getTableConfig(t)] : []))
      .filter((t) => t.columns.some((c) => c.name.includes("pubkey")))
      .map((t) => t.name)
      .sort();
    expect(Object.keys(TABLES).sort()).toEqual(withWallet);
    const text = page();
    for (const [table, { row, leftOut }] of Object.entries(TABLES)) {
      expect(text, table).toMatch(row);
      if (leftOut) expect(text, table).toMatch(leftOut);
    }
  });

  it("says that a winner's post link stays in the escrow contract beside the wallet", () => {
    const text = page();
    expect(text).toMatch(/the link of the post, your wallet and the amount are written into the campaign's escrow contract and stay there/);
    expect(text).toMatch(/also when the post is removed from X/);
    expect(text).toMatch(/That link holds the post's number, not your X name; an older one may hold the name too\./);
    expect(text).not.toMatch(/Public pages show totals only/);
  });

  it("names every use: contact list, country totals, linked wallets, sign-in history", () => {
    const text = page();
    expect(text).toMatch(/list of connected X accounts/);
    expect(text).toMatch(/per country/);
    expect(text).toMatch(/other wallets created by the same account/);
    expect(text).toMatch(/kept as your sign-in history/);
    expect(text).toMatch(/Rate-limit counters keyed by your wallet, your X account's ID or your IP address/);
    expect(text).toMatch(/to keep the X account of a blocked wallet from entering campaigns from another one/);
  });

  it("names what a reviewer is told about a wallet: the funder created it, a paid post is gone, always without an address", () => {
    const text = page();
    expect(text).toMatch(/whether the campaign's funder created yours/);
    expect(text).toMatch(/how many of your earlier paid posts are gone from X/);
    expect(text).toMatch(/never a wallet/);
  });

  it("says what pressing Connect wallet loads, and what it tells the company that runs it", () => {
    const text = page();
    expect(text).toContain("Pressing Connect wallet loads WalletConnect's software, run by Reown.");
    expect(text).toContain("It connects to their servers, which see your IP address and the page you are on, also when you then choose another wallet.");
    expect(text).not.toContain("if you connect a phone wallet with it, WalletConnect");
  });

  it("does not claim that the reviewer's note is on Stellar", () => {
    expect(page()).toMatch(/The note is kept by Proofwork and is not part of the hashed record/);
  });

  it("names the page-view counting and both cookies", () => {
    const text = page();
    expect(text).toContain("Page views, counted by Vercel Web Analytics without a cookie: the page, the site you came from, the country, region and city your connection seems to be in, browser, operating system and device type");
    // The page of a wallet has the address in its path; components/page-views.tsx takes it out before a view is sent.
    expect(text).toContain("Who was signed in is not counted. The public page of a wallet is counted without the address; older counts may still hold it.");
    expect(text).not.toMatch(/not tied to your wallet|Nothing in them names you/);
    expect(text).toMatch(/session cookie/);
    expect(text).toMatch(/second cookie/);
  });

  it("names the log the hosting provider keeps by itself, beside the app's own", () => {
    expect(page()).toContain("Vercel, which runs the site, keeps a log of requests of its own: it can hold the address of the page, your IP address and your browser.");
  });

  it("uses the names the settings pages have, and says when X cannot be disconnected", () => {
    const html = renderToStaticMarkup(DataPage());
    const text = plain(html);
    const titles = Object.values(SETTINGS_TITLES);
    const named = [...text.matchAll(/Settings › ([A-Z][a-zA-Z]*(?: and [a-z]+)*)/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(3);
    for (const n of named) expect(titles).toContain(n);
    const nav = plain(renderToStaticMarkup(createElement(SettingsNav, { current: "profile" })));
    for (const s of SETTINGS_SECTIONS) expect(nav).toContain(SETTINGS_TITLES[s]);
    expect(text).toMatch(/Not while a campaign is still open in which your post is in review, has passed, or can still get its re-review, and not while your wallet is blocked/);
    expect(html).toContain('href="/profile?tab=settings&amp;section=connections"');
  });
});

describe("the download button", () => {
  it("does not promise everything", () => {
    const text = plain(renderToStaticMarkup(createElement(DataSection)));
    expect(text).not.toMatch(/everything Proofwork stores/i);
    expect(text).toContain("Download the records Proofwork keeps about this wallet");
  });

  it("names the two sign-in times the file holds", async () => {
    const { db, close } = await makeTestDb();
    const pubkey = Keypair.random().publicKey();
    const [first, second, last] = [new Date("2026-12-01T10:00:00Z"), new Date("2026-12-08T09:15:00Z"), new Date("2026-12-20T18:30:00Z")];
    try {
      for (const at of [first, second, last]) await recordSignIn(pubkey, db, at);
      const file = JSON.stringify(await ownData({ pubkey }, "testnet", db));
      expect(file).toContain(first.toISOString());
      expect(file).toContain(last.toISOString());
      expect(file).not.toContain(second.toISOString());
    } finally {
      await close();
    }
    expect(plain(renderToStaticMarkup(createElement(DataSection)))).toContain("Of your sign-ins, only the first and the last time are in the file.");
  });
});

describe("shared links", () => {
  it.each([
    ["/custody", custodyMeta],
    ["/data", dataMeta],
    ["/explore", exploreMeta],
  ])("%s previews under its own title and description", (_path, meta) => {
    expect(meta.openGraph).toMatchObject({ title: meta.title, description: meta.description });
    expect(meta.twitter).toMatchObject({ title: meta.title, description: meta.description });
  });
});
