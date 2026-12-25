import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BriefNotes } from "@/components/brief-notes";
import { CampaignForm, prizeProblem, spareLine } from "@/components/campaign-form";
import { engagementAsked } from "@/domain/brief-check";
import { DISCLOSURE } from "@/domain/disclosure";
import { hosts, screen, textOf } from "./drive";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const form = (pinnedDisputeResolver: string | null = "G_RESOLVER") =>
  renderToStaticMarkup(createElement(CampaignForm, { pinnedDisputeResolver, now: Date.parse("2026-12-24T12:00:00Z"), limits: { maxOpenCampaigns: 2, openCampaigns: 0, maxOpenBudget: "100", openBudget: "0" } }));
const notes = (brief: string) => text(renderToStaticMarkup(createElement(BriefNotes, { brief })));

describe("the dispute resolver", () => {
  it("is called Proofwork's key only where the deployment sets it; an empty field says what to enter", () => {
    const pinned = text(form());
    expect(pinned).toContain("G_RESOLVER");
    expect(pinned).toContain("Proofwork's resolver key, kept in a wallet and never on the server.");
    const open = text(form(null));
    expect(form(null)).toMatch(/<input(?=[^>]* required)(?=[^>]* name="disputeResolverPubkey")/);
    expect(open).not.toContain("Proofwork's resolver key");
    expect(open).toContain("This site sets no key, so enter the one of somebody you trust, not your own.");
    for (const page of [pinned, open]) expect(page).toContain("After you close the campaign, it signs the return of what is left in the escrow.");
  });
});

describe("engagementAsked", () => {
  it.each([
    ["Write a post and follow @x.", ["follows"]],
    ["3. Follow @proofworkapp, @OverBlock_ and @Stellar_Turkey.", ["follows"]],
    ["You must follow our account on X.", ["follows"]],
    ["Like and repost our pinned tweet, then tell us what you think.", ["likes", "reposts"]],
    ["RT this post and tag two friends.", ["reposts"]],
    ["Retweet the announcement.", ["reposts"]],
    ["Leave a like and reply to our launch post.", ["likes", "replies"]],
    ["Comment under this post with your wallet.", ["replies"]],
    ["Hesabımızı takip edin ve gönderiyi beğenin.", ["follows", "likes"]],
    ["TAKİP ET, BEĞEN, YORUM YAP!", ["follows", "likes", "replies"]],
    ["Duyuruyu yeniden paylaşın ya da RT yapın.", ["reposts"]],
    ["Gönderimizi yanıtlayın.", ["replies"]],
  ])("finds what %j asks for", (brief, kinds) => {
    expect(engagementAsked(brief)).toEqual(kinds);
  });

  it.each([
    "Swap 1 USDC in our wallet, then write in your own words how it went. Link to example.com.",
    "Write about something you like in our app and follow the steps in the guide.",
    "Describe the following three features. It should feel like a review.",
    "Original posts only: no reposts, no replies, not a retweet.",
    "Cüzdanı dene, adımları takip et ve deneyimini kendi cümlelerinle yaz. Yorumunu merak ediyoruz.",
    "",
  ])("stays quiet for %j", (brief) => {
    expect(engagementAsked(brief)).toEqual([]);
  });
});

describe("what the brief field tells the funder", () => {
  it("asks for original posts, says that older posts count and who judges them, and quotes the disclosure line", () => {
    const said = notes("");
    expect(said).toContain("Ask for original posts, not for follows, likes, reposts or replies.");
    expect(said).toContain("Posts of any age are accepted, also ones written before the campaign. The reviewer judges each one against this brief, so say here if only new posts count.");
    expect(DISCLOSURE).toBe("This post can win a prize. Say so in the post: use X's Paid Partnership label or #ad.");
    expect(said).toContain(DISCLOSURE);
    expect(text(form())).toContain(DISCLOSURE);
  });

  it("warns about a brief that asks for follows or reposts, and never blocks it", () => {
    const said = notes("Follow @x and repost this post.");
    expect(said).toContain("This brief seems to ask for follows and reposts.");
    expect(said).toContain("You can still save it.");
    expect(notes("Write about our wallet in your own words.")).not.toContain("seems to ask");
  });
});

describe("prizes the budget cannot pay", () => {
  it("are named before the form is sent, in the server's words", () => {
    expect(prizeProblem("custom", "100", 2, ["60", "40"])).toBeNull();
    expect(prizeProblem("custom", "100", 2, ["60", "41"])).toBe("The prizes add up to more than the budget.");
    expect(prizeProblem("custom", "0.41", 2, ["0.21", "0.2"])).toMatch(/^Make the budget 0\.01 USDC larger: .*\.$/);
  });
});

describe("the campaign form", () => {
  it("offers no sealed review: no new campaign can use it", () => {
    const html = form();
    expect(html).not.toContain("founderSealedReview");
    expect(text(html)).not.toMatch(/sealed/i);
  });

  it("says before Save that a saved campaign cannot be changed: nothing in the app edits one", () => {
    expect(text(form())).toContain("A saved campaign cannot be changed. Check the title, the brief, the prizes, the budget and the deadline first.");
  });

  it("says what each winner gets out of the budget, and what the one winner gets", () => {
    vi.stubGlobal("FormData", class {
      get = (field: string) => ({ title: "", brief: "", budget: "100" })[field];
    });
    try {
      const page = screen(() => createElement(CampaignForm, { pinnedDisputeResolver: null, now: 0, limits: { maxOpenCampaigns: 2, openCampaigns: 0, maxOpenBudget: "100", openBudget: "0" } }));
      const change = (type: string, on: "onInput" | "onChange", event: unknown) =>
        (hosts(page()).find((e) => e.type === type && typeof e.props[on] === "function")!.props[on] as (e: unknown) => void)(event);
      change("form", "onInput", { currentTarget: null });
      change("input", "onChange", { target: { value: "2" } });
      expect(textOf(page())).toContain("Each of the 2 winners gets 50 USDC: the budget shared equally.");
      change("input", "onChange", { target: { value: "1" } });
      expect(textOf(page())).toContain("The one winner gets 100 USDC: the whole budget.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("promises the rest of the budget back only when there is a cent or more of it", () => {
    expect(spareLine(1n)).toBe(" Less than one cent is left over; it stays in the escrow.");
    expect(spareLine(100_000n)).toBe(" The other 0.01 USDC of the budget goes back to you with the remainder after you close.");
    expect(spareLine(0n)).toBe("");
  });
});
