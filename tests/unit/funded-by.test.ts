import { FeeBumpTransaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { NETWORKS, PROOFWORK_FUNDERS } from "@/config/network";
import { fundedByLine } from "@/domain/funded-by";
import mainnetEnvelopes from "./tw-mainnet-envelopes.json";

/** The figures on the home page and /explore say whose money they count. */
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
const TOTALS = { paidAmount: "10", payouts: 1, decisions: 1, campaigns: 2, registered: 9, xVerified: 4, paidContributors: 1, ownCampaigns: 2 };
vi.mock("server-only", () => ({}));
vi.mock("@/services/public-directory", () => ({ publicDirectory: async () => [], publicTotals: async () => TOTALS, recentPayouts: async () => [] }));

const { default: ExplorePage } = await import("@/app/(public)/explore/page");
const { Home } = await import("@/components/site/home");

describe("fundedByLine", () => {
  it("says how many campaigns Proofwork paid for", () => {
    expect(fundedByLine(2, 2)).toBe("Proofwork itself funded all 2 campaigns behind these figures.");
    expect(fundedByLine(1, 1)).toBe("Proofwork itself funded the one campaign behind these figures.");
    expect(fundedByLine(2, 5)).toBe("Proofwork itself funded 2 of the 5 campaigns behind these figures; other teams funded 3.");
    expect(fundedByLine(0, 3)).toBe("Other teams funded all 3 campaigns behind these figures.");
    expect(fundedByLine(0, 1)).toBe("Another team funded the one campaign behind these figures.");
  });

  it("says nothing without a campaign or without a list of our own wallets", () => {
    expect(fundedByLine(0, 0)).toBeNull();
    expect(fundedByLine(null, 4)).toBeNull();
  });

  it("stands under the figures on the home page", () => {
    const totals = { paid: "12", payouts: 2, decisions: 3, campaigns: 2, registered: 9, xVerified: 4, paidContributors: 2, fundedBy: fundedByLine(2, 2) };
    const data = { network: "Stellar mainnet", latestDecision: null, evidence: null, totals, payouts: [], bounties: [], cta: { href: "/explore", label: "Find a bounty" } };
    expect(renderToStaticMarkup(createElement(Home, { data }))).toContain("Proofwork itself funded all 2 campaigns behind these figures.");
  });
});

describe("/explore", () => {
  it("says it under its figures too", async () => {
    const html = renderToStaticMarkup((await ExplorePage({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect(html).toContain("Proofwork itself funded all 2 campaigns behind these figures.");
  });
});

describe("PROOFWORK_FUNDERS", () => {
  it("lists the wallet that deployed both published mainnet campaigns, and no other", () => {
    const deployer = (xdr: string) => {
      const tx = TransactionBuilder.fromXDR(xdr, NETWORKS.mainnet.passphrase);
      return tx instanceof FeeBumpTransaction ? tx.innerTransaction.source : tx.source;
    };
    expect(PROOFWORK_FUNDERS.mainnet).toEqual([...new Set([deployer(mainnetEnvelopes.deploy), deployer(mainnetEnvelopes.bd_deploy)])]);
  });
});
