import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { funderRequestSchema } from "@/services/access";
import { createCampaignSchema } from "@/services/campaign";
import { profileSchema } from "@/services/profile";

/**
 * A name, a title, a team and a city may hold the joiners that change the word
 * in every font (`SHOWN_JOINERS` in src/domain/plain-text.ts), such as the one
 * in the "eyelash" ra of Marathi and Nepali and the one between the ra and the
 * ya of Bengali and Kannada. Without it the ra moves over or behind the next
 * letter and the word is another one. Refused, it could not be typed at all:
 * the keyboard types the same joiner again.
 */
const oneLine = (text: string): Record<string, string | null> => ({
  name: profileSchema.safeParse({ displayName: text }).data?.displayName ?? null,
  city: profileSchema.safeParse({ displayName: "Ada", city: text }).data?.city ?? null,
  title:
    createCampaignSchema.safeParse({
      title: text,
      brief: "A brief long enough to pass validation.",
      prizes: ["10"],
      budget: "10",
      deadlineAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      disputeResolverPubkey: Keypair.random().publicKey(),
    }).data?.title ?? null,
  team: funderRequestSchema.safeParse({ team: text, note: "note" }).data?.team ?? null,
});

describe("a word that is another one without its joiner", () => {
  it.each([
    ["Marathi, the family name Gorhe", "\u0917\u094B\u0930\u094D\u200D\u0939\u0947"],
    ["Marathi, the town Karhad", "\u0915\u0930\u094D\u200D\u0939\u093E\u0921"],
    ["Nepali, \"did\"", "\u0917\u0930\u094D\u200D\u092F\u094B"],
    ["Bengali, \"raffle\"", "\u09B0\u200D\u09CD\u09AF\u09BE\u09AB\u09C7\u09B2"],
    ["Kannada, \"rank\"", "\u0CB0\u200D\u0CCD\u0CAF\u0CBE\u0C82\u0C95\u0CCD"],
  ])("is taken in every one-line text: %s", (_language, word) => {
    const kept = oneLine(word);
    expect(kept).toEqual({ name: expect.any(String), city: expect.any(String), title: expect.any(String), team: expect.any(String) });
    // Dropping the joiner in silence would misspell it.
    for (const text of Object.values(kept)) expect(text).not.toBe(word.replace("\u200D", ""));
  });
});

/** Unicode's own lists of countries and currencies write it there. No font shows it. */
describe("a half-space after the last letter of a word", () => {
  it.each([
    ["Telugu, \"France\"", "\u0C2B\u0C4D\u0C30\u0C3E\u0C28\u0C4D\u0C38\u0C4D"],
    ["Odia, \"China\"", "\u0B1A\u0B40\u0B28\u0B4D"],
    ["Kannada, \"dollar\"", "\u0CA1\u0CBE\u0CB2\u0CB0\u0CCD"],
    ["Malayalam, \"dollar\"", "\u0D21\u0D4B\u0D33\u0D30\u0D4D"],
  ])("is taken in every one-line text, which is kept without it: %s", (_language, word) => {
    const inEach = (text: string) => ({ name: text, city: text, title: text, team: text });
    expect(oneLine(`${word}\u200C`)).toEqual(inEach(word));
    expect(oneLine(`${word}\u200C A`)).toEqual(inEach(`${word} A`));
    expect(oneLine(`${word}\u200C.`)).toEqual(inEach(`${word}.`));
  });

  it("is refused inside a Malayalam word, where the font decides what it shows", () => {
    expect(oneLine("\u0D28\u0D4D\u200C\u0D2E")).toEqual({ name: null, city: null, title: null, team: null });
  });
});
