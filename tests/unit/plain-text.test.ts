import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { funderRequestSchema } from "@/services/access";
import { createCampaignSchema } from "@/services/campaign";

/**
 * Text a funder writes is shown on public pages and in the operator's queue.
 * A bidi override or a zero-width character there reorders or hides what the
 * reader sees, so it is refused where a profile name already refuses it.
 */
const campaign = (over: Record<string, unknown>) =>
  createCampaignSchema.safeParse({
    title: "A campaign",
    brief: "A brief long enough to pass validation.",
    prizes: ["10"],
    budget: "10",
    deadlineAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    disputeResolverPubkey: Keypair.random().publicKey(),
    ...over,
  });

describe("funder-written text", () => {
  it("a plain campaign passes, and a brief keeps its line breaks", () => {
    const parsed = campaign({ brief: "First line of the brief.\r\nSecond line of it." });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.brief).toBe("First line of the brief.\nSecond line of it.");
  });

  it.each([
    ["a right-to-left override", "Win 100‮CDSU"],
    ["a zero-width space", "Proof​work official"],
    ["a line break", "Two\nlines"],
  ])("a title with %s is refused", (_label, title) => {
    expect(campaign({ title }).success).toBe(false);
  });

  it("a brief with an invisible formatting character is refused", () => {
    expect(campaign({ brief: "A brief long enough⁦ to pass validation." }).success).toBe(false);
  });

  it("a funder request refuses them in the team name and the note", () => {
    expect(funderRequestSchema.safeParse({ team: "Team", note: "Line one\nline two" }).success).toBe(true);
    expect(funderRequestSchema.safeParse({ team: "Te‮am", note: "note" }).success).toBe(false);
    expect(funderRequestSchema.safeParse({ team: "Team", note: "no​te" }).success).toBe(false);
  });
});
