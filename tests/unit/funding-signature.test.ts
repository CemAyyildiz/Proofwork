import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { assessFunding, describeMissing } from "@/domain/funding-readiness";
import { readFunderAccount } from "@/wallet/onboarding";
import { fakeFetch } from "./fake-fetch";
import { horizonAccount, USDC_ISSUER, wallet } from "./funder-wallet";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));

const { FundingReadinessPanel } = await import("@/components/funding-readiness");

const OWN = "GCDSL5MRXQ44BWITRLP23BUUKH3OA4ITCLYAMNDDASH4BGONXKWY2NX5";
const SECOND = "GCKFBEIYV2U22IO2BJ4KVJOIP7XPWQGQFKKWXR6DOSJBV7STMAQSMTGG";

/** A funded account with these thresholds (low, medium, high) and signer weights, read as the server reads it. */
const account = (thresholds: [number, number, number], weights: Record<string, number>) =>
  readFunderAccount(OWN, {
    horizonUrl: "https://horizon-testnet.stellar.org",
    usdcIssuer: USDC_ISSUER,
    fetch: fakeFetch(() => ({
      status: 200,
      body: {
        ...horizonAccount("1000.0000000"),
        thresholds: { low_threshold: thresholds[0], med_threshold: thresholds[1], high_threshold: thresholds[2] },
        signers: Object.entries(weights).map(([key, weight]) => ({ key, weight, type: "ed25519_public_key" })),
      },
    })),
  });

describe("a funder's account that one signature is not enough for", () => {
  it.each([
    ["two signers of weight 1 and a medium threshold of 2", [1, 2, 2], { [OWN]: 1, [SECOND]: 1 }, { weight: 1, needed: 2 }],
    ["LOBSTR Vault's setup: every threshold 20, two keys of 10", [20, 20, 20], { [OWN]: 10, [SECOND]: 10 }, { weight: 10, needed: 20 }],
    ["its own key switched off", [0, 0, 0], { [OWN]: 0, [SECOND]: 1 }, { weight: 0, needed: 1 }],
    ["a low threshold above the medium one", [3, 1, 3], { [OWN]: 2, [SECOND]: 2 }, { weight: 2, needed: 3 }],
  ] as const)("%s: neither deploy nor fund is ready", async (_label, thresholds, weights, short) => {
    const read = await account([...thresholds], weights);
    for (const step of ["deploy", "fund"] as const) {
      expect(assessFunding(read, "50", step)).toEqual({ status: "not-ready", missing: [{ item: "signature", ...short }] });
    }
  });

  it.each([
    ["an ordinary account", [0, 0, 0], { [OWN]: 1 }],
    ["a key that is enough alone, beside a backup signer", [1, 2, 2], { [OWN]: 2, [SECOND]: 1 }],
    ["a high threshold only, which no escrow transaction asks for", [0, 1, 5], { [OWN]: 1, [SECOND]: 4 }],
  ] as const)("%s stays ready", async (_label, thresholds, weights) => {
    expect((await account([...thresholds], weights)).kind).toBe("account");
    expect(assessFunding(await account([...thresholds], weights), "50", "deploy").status).toBe("ready");
  });

  it("is not guessed at when the answer names no signers", () => {
    expect(assessFunding(wallet("50"), "50", "fund").status).toBe("ready");
  });

  it("is the first thing on the list, said the same on both networks, with a way out and no button", async () => {
    const readiness = assessFunding(await account([1, 2, 2], { [OWN]: 1, [SECOND]: 1 }), "5000", "fund");
    if (readiness.status !== "not-ready") throw new Error("expected something to be missing");
    expect(readiness.missing.map((m) => m.item)).toEqual(["signature", "usdc"]);
    const text = describeMissing(readiness.missing[0]!);
    expect(text).toBe(describeMissing(readiness.missing[0]!, "mainnet"));
    expect(text).toMatch(/counts for 1 and an escrow transaction needs 2/);
    expect(text).toMatch(/Use a wallet that signs alone/);
    expect(text).toMatch(/until the campaign is closed/);

    const html = renderToStaticMarkup(createElement(FundingReadinessPanel, { address: OWN, step: "fund", readiness, sent: false }));
    expect(html).toContain("One signature is not enough");
    expect(html.indexOf("One signature is not enough")).toBeLessThan(html.indexOf("USDC: 1000 of 5000 needed"));
    expect(html).not.toContain(">Ready<");
  });

  it("holds back the trustline button, whose signature the network would refuse too", () => {
    const button = (readiness: Parameters<typeof FundingReadinessPanel>[0]["readiness"]) =>
      /<button[^>]*>(?:(?!<\/button>).)*Add USDC trustline/.exec(renderToStaticMarkup(createElement(FundingReadinessPanel, { address: OWN, step: "fund", readiness, sent: false })))?.[0];
    expect(button({ status: "not-ready", missing: [{ item: "trustline" }] })).not.toMatch(/disabled=""/);
    expect(button({ status: "not-ready", missing: [{ item: "signature", weight: 1, needed: 2 }, { item: "trustline" }] })).toMatch(/disabled=""/);
  });
});
