import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@/components/hash-check";
import {
  EVIDENCE_TXS,
  landingEvidence,
  SPIKE_FUND,
  SPIKE_RECORD,
  SPIKE_RELEASE,
  type ChainDecision,
} from "@/components/landing/evidence";
import type { HomeData } from "@/components/site/home";
import { explorerFor, NETWORKS, type StellarNetwork } from "@/config/network";
import { ledgerValue, type DecisionRecord } from "@/ledger/canonical";
import { verdictFor } from "@/components/landing/rubric-playground";
import { evaluate, SIGNALS, type Signals } from "@/domain/rubric";

const EVIDENCE = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");

describe("verify playground record", () => {
  it("hashes to the memo recorded on testnet", async () => {
    expect(createHash("sha256").update(SPIKE_RECORD.canonicalJson, "utf8").digest("hex")).toBe(SPIKE_RECORD.memoHash);
    // The same WebCrypto path the browser runs.
    expect(await sha256Hex(SPIKE_RECORD.canonicalJson)).toBe("6a72919fdfbd4426a88b50a293779bede72201987328912e593acbffd721220f");
  });

  it("is the canonical JSON and decision tx in the README escrow cycle", () => {
    expect(EVIDENCE).toContain(SPIKE_RECORD.canonicalJson);
    expect(EVIDENCE).toContain(`tx/${SPIKE_RECORD.txHash}`);
    expect(EVIDENCE).toContain(`key=${SPIKE_RECORD.ledgerKey}`);
    expect(EVIDENCE).toContain("CCDKBF7H5NOMNHBLYP7DFMAPBUA4YJ2DMOLETHIDNKKMLAX2PZC33WBF");
  });

  it("shows the manage_data value the ledger writer produces", () => {
    const record = JSON.parse(SPIKE_RECORD.canonicalJson) as DecisionRecord;
    // Read from Horizon for tx 1be85aa3…d19e on 2026-09-25.
    expect(ledgerValue(record).toString("utf8")).toBe("v1|PASS|R00_PASS|6a72919fdfbd4426");
  });

  it("uses only transaction hashes from the README evidence", () => {
    for (const tx of [...EVIDENCE_TXS.map((t) => t.hash), SPIKE_FUND.txHash, SPIKE_RELEASE.txHash]) {
      expect(tx).toMatch(/^[0-9a-f]{64}$/);
      expect(EVIDENCE).toContain(`tx/${tx}`);
    }
  });
});

function withPasses(n: number): Signals {
  return Object.fromEntries(SIGNALS.map((s, i) => [s.id, i < n])) as Signals;
}

describe("rubric playground", () => {
  it("fails at 3 of 6, exactly as evaluate() does", () => {
    const s = withPasses(3);
    const v = verdictFor(s);
    expect(evaluate(s).outcome).toBe("FAIL");
    expect(v.outcome).toBe(evaluate(s).outcome);
    expect(v.passCount).toBe(3);
    expect(v.reason).toBe(SIGNALS[3].failCode);
  });

  it("passes at 4 of 6, exactly as evaluate() does", () => {
    const s = withPasses(4);
    const v = verdictFor(s);
    expect(evaluate(s).outcome).toBe("PASS");
    expect(v.outcome).toBe(evaluate(s).outcome);
    expect(v.passCount).toBe(4);
    expect(v.reason).toBe("R00_PASS");
  });
});

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));

const { Home } = await import("@/components/site/home");

/** A mainnet decision as `latestDecisionEvidence` returns it. */
const MAINNET_RECORD = '{"v":1,"submission":"s_main","outcome":"PASS"}';
const MAINNET: ChainDecision = {
  canonicalJson: MAINNET_RECORD,
  decisionHash: createHash("sha256").update(MAINNET_RECORD, "utf8").digest("hex"),
  txHash: "d".repeat(64),
  txs: [
    { label: "Deploy", hash: "1".repeat(64) },
    { label: "Fund", hash: "2".repeat(64) },
    { label: "Decision pw:d_main", hash: "d".repeat(64) },
  ],
};

function homeData(network: StellarNetwork, chain: ChainDecision | null): HomeData {
  const explorer = explorerFor(network);
  return {
    network: NETWORKS[network].name,
    latestDecision: chain ? "/verify/d_main" : null,
    evidence: landingEvidence(network, chain),
    totals: { paid: "12", payouts: 2, decisions: 3, campaigns: 1, registered: 9, xVerified: 4, paidContributors: 2, fundedBy: null },
    payouts: [{ amount: "6", campaign: "Launch week", slug: "launch-week", hash: "eeeeee…eeeeee", href: explorer.tx("e".repeat(64)), ago: "1 hour ago" }],
    bounties: [],
    cta: { href: "/explore", label: "Find a bounty" },
  };
}

describe("landing evidence by network", () => {
  it("keeps the recorded spike run, with testnet links, on testnet", () => {
    const ev = landingEvidence("testnet", null);
    expect(ev?.record).toEqual({
      canonicalJson: SPIKE_RECORD.canonicalJson,
      memoHash: SPIKE_RECORD.memoHash,
      txHash: SPIKE_RECORD.txHash,
      href: `https://stellar.expert/explorer/testnet/tx/${SPIKE_RECORD.txHash}`,
      accounts: [],
    });
    expect(ev?.txs.map((t) => t.hash)).toEqual(EVIDENCE_TXS.map((t) => t.hash));
    for (const t of ev?.txs ?? []) expect(t.href).toBe(`https://stellar.expert/explorer/testnet/tx/${t.hash}`);
  });

  it("shows the latest mainnet decision with mainnet links, and nothing before the first one", () => {
    expect(landingEvidence("mainnet", null)).toBeNull();
    const ev = landingEvidence("mainnet", MAINNET, ["G_LEDGER"]);
    expect(ev?.record).toEqual({ canonicalJson: MAINNET_RECORD, memoHash: MAINNET.decisionHash, txHash: MAINNET.txHash, href: `https://stellar.expert/explorer/public/tx/${MAINNET.txHash}`, accounts: ["G_LEDGER"] });
    for (const t of ev?.txs ?? []) expect(t.href).toBe(`https://stellar.expert/explorer/public/tx/${t.hash}`);
    expect(JSON.stringify(ev)).not.toMatch(/testnet|spike/i);
  });
});

describe("landing page render", () => {
  it("on mainnet shows only mainnet evidence: no testnet text, link or spike hash", () => {
    const html = renderToStaticMarkup(createElement(Home, { data: homeData("mainnet", MAINNET) }));
    expect(html).not.toMatch(/testnet/i);
    expect(html).not.toContain("explorer/testnet");
    for (const tx of [SPIKE_RECORD.txHash, ...EVIDENCE_TXS.map((t) => t.hash)]) expect(html).not.toContain(tx);
    expect(html).not.toContain("spike");
    expect(html).toContain("Don’t trust us. Check.");
    expect(html).toContain(`https://stellar.expert/explorer/public/tx/${MAINNET.txHash}`);
    for (const t of MAINNET.txs) expect(html).toContain(`https://stellar.expert/explorer/public/tx/${t.hash}`);
    expect(html).toContain("Check the latest Stellar mainnet decision");
  });

  it("on mainnet before any decision hides the proof card and the transaction belt", () => {
    const html = renderToStaticMarkup(createElement(Home, { data: homeData("mainnet", null) }));
    expect(html).not.toMatch(/testnet/i);
    expect(html).not.toContain("Don’t trust us. Check.");
    expect(html).not.toContain("Recorded hash");
    expect(html).not.toContain(SPIKE_RECORD.txHash);
    expect(html).toContain("Try the rubric.");
  });

  it("on testnet shows the recorded run with its testnet links", () => {
    const html = renderToStaticMarkup(createElement(Home, { data: homeData("testnet", null) }));
    expect(html).toContain("recorded testnet run");
    expect(html).toContain(`https://stellar.expert/explorer/testnet/tx/${SPIKE_RECORD.txHash}`);
    expect(html).not.toContain("explorer/public");
  });
});
