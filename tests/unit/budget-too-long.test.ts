import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CampaignForm } from "@/components/campaign-form";
import { shortfall } from "@/domain/prizes";
import { hosts, screen, textOf } from "./drive";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
afterEach(() => vi.unstubAllGlobals());

/**
 * The new-campaign form checks the prizes against the budget on every key
 * press, while it is drawn. A budget with one zero too many must be refused in
 * words there: an exception takes the page away, with everything typed on it.
 */
const TITLE = "Our launch";
const BRIEF = "Write about our wallet in your own words, and link to it.";

/** The form on a page of a funder who has nothing open, and a way to type into its budget field. */
function form() {
  const typed: Record<string, string> = { title: TITLE, brief: BRIEF, budget: "" };
  vi.stubGlobal("FormData", class { get(name: string) { return typed[name] ?? null; } });
  const draw = screen(() =>
    createElement(CampaignForm, {
      pinnedDisputeResolver: "G_RESOLVER",
      now: Date.parse("2026-12-25T12:00:00Z"),
      limits: { maxOpenCampaigns: 2, openCampaigns: 0, maxOpenBudget: "100", openBudget: "0" },
    }),
  );
  return (budget: string) => {
    typed["budget"] = budget;
    const drawn = hosts(draw()).find((h) => h.type === "form");
    (drawn!.props["onInput"] as (e: unknown) => void)({ currentTarget: null });
    return textOf(draw());
  };
}

describe("a budget typed with too many zeros into the form for a new campaign", () => {
  it("leaves the form on the page", () => {
    const type = form();
    // Nine digits: over the funder's limit, and the form says so.
    expect(type("100000000")).toContain("Save campaign");
    // Ten digits, one key later.
    expect(() => type("1000000000")).not.toThrow();
  });

  it("is refused in words by the rule both the form and the server ask", () => {
    let why: string | null = null;
    expect(() => (why = shortfall("1000000000", ["500000000", "500000000"]))).not.toThrow();
    expect(why).toMatch(/budget/);
  });
});
