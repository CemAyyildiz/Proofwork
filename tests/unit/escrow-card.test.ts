import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EscrowCard } from "@/components/escrow-card";

const card = (p: { balance: string | null; recorded: string | null; closed?: boolean; loading?: boolean }) =>
  renderToStaticMarkup(createElement(EscrowCard, { contractId: "CCONTRACT", budget: "100", closed: false, remainderTxHash: null, ...p }));

const DIFFERS = "Differs from Proofwork";

describe("the escrow card beside Proofwork's records", () => {
  it("warns when the chain holds less than recorded, whatever the amount", () => {
    expect(card({ balance: "49", recorded: "50" })).toContain(DIFFERS);
    expect(card({ balance: "49.9999999", recorded: "50" })).toContain(DIFFERS);
  });

  it("does not warn over less than a cent more: anyone can send that to the escrow", () => {
    expect(card({ balance: "50.0000001", recorded: "50" })).not.toContain(DIFFERS);
    expect(card({ balance: "50.0099999", recorded: "50" })).not.toContain(DIFFERS);
    expect(card({ balance: "0.005", recorded: "0", closed: true })).not.toContain(DIFFERS);
  });

  it("warns from one cent more on, and says nothing when they agree", () => {
    expect(card({ balance: "50.01", recorded: "50" })).toContain(DIFFERS);
    expect(card({ balance: "50", recorded: "50.0000000" })).not.toContain(DIFFERS);
  });

  it("a closed escrow that holds only dust has nothing left to return", () => {
    const html = card({ balance: "0.0000001", recorded: "0", closed: true });
    expect(html).toContain("Nothing left to return");
    expect(html).not.toContain("Remainder return pending");
    expect(card({ balance: "0.01", recorded: "0", closed: true })).toContain("Remainder return pending");
  });

  it.each([
    ["while the balance loads", true],
    ["when Stellar does not answer", false],
  ])("%s, the records say whether anything is left to return after the close", (_when, loading) => {
    expect(card({ balance: null, loading, recorded: "0", closed: true })).toContain("Nothing left to return");
    expect(card({ balance: null, loading, recorded: "0.0000001", closed: true })).toContain("Nothing left to return");
    expect(card({ balance: null, loading, recorded: "30", closed: true })).toContain("Remainder return pending");
    // Closed before it was funded: the records know no amount, so nothing is said until the balance is there.
    expect(card({ balance: null, loading, recorded: null, closed: true })).not.toMatch(/left to return|return pending/);
  });
});
