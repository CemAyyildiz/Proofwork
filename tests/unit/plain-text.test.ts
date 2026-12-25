import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { funderRequestSchema } from "@/services/access";
import { createCampaignSchema } from "@/services/campaign";
import { profileSchema } from "@/services/profile";

/**
 * What people write about themselves and their campaigns is shown on public
 * pages and in the operator's queue. A bidi override or a zero-width character
 * there reorders or hides what the reader sees, so it is refused, except where
 * an emoji or a word is written with it.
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

/** The display name as it is kept, or null when it is refused. */
const name = (displayName: string) => profileSchema.safeParse({ displayName }).data?.displayName ?? null;

/** What becomes of `text` as each of the one-line texts, and as each of the longer ones; null where it is refused. */
const oneLine = (text: string) => [
  name(text),
  profileSchema.safeParse({ displayName: "Ada", city: text }).data?.city ?? null,
  campaign({ title: text }).data?.title ?? null,
  funderRequestSchema.safeParse({ team: text, note: "note" }).data?.team ?? null,
];
const longer = (text: string) => [
  profileSchema.safeParse({ displayName: "Ada", bio: text }).data?.bio ?? null,
  campaign({ brief: text }).data?.brief ?? null,
  funderRequestSchema.safeParse({ team: "Team", note: text }).data?.note ?? null,
];
const inEach = (texts: unknown[], kept: string | null) => expect(texts).toEqual(texts.map(() => kept));

describe("an emoji", () => {
  it.each([
    ["the technologist", "\u{1F468}\u200D\u{1F4BB}"],
    ["the shrug", "\u{1F937}\u{1F3FD}\u200D\u2642\uFE0F"],
    ["the heart on fire", "\u2764\uFE0F\u200D\u{1F525}"],
    ["the rainbow flag", "\u{1F3F3}\uFE0F\u200D\u{1F308}"],
    ["a family", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}"],
    ["the flag of England", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"],
    ["the flag of T\u00FCrkiye", "\u{1F1F9}\u{1F1F7}"],
    ["a number in a box", "1\uFE0F\u20E3"],
    ["the red heart", "\u2764\uFE0F"],
  ])("is taken in every text, and kept as it was typed: %s", (_label, emoji) => {
    for (const text of [`Ada ${emoji} Lovelace`, `Ada ${emoji}`]) inEach(oneLine(text), text);
    inEach(longer(`We build ${emoji} tools for everybody.`), `We build ${emoji} tools for everybody.`);
  });

  // Phones and sites differ in the style marks (U+FE0E, U+FE0F) they put into one and the same emoji.
  it.each([
    ["a mark too many after the lightning", "\u26A1\uFE0F", "\u26A1"],
    ["one too many after a skin tone", "\u270C\u{1F3FD}\uFE0F", "\u270C\u{1F3FD}"],
    ["the one for black and white", "\u2714\uFE0E", "\u2714"],
    ["none in the shrug", "\u{1F937}\u200D\u2642", "\u{1F937}\u200D\u2642\uFE0F"],
    ["none in the rainbow flag", "\u{1F3F3}\u200D\u{1F308}", "\u{1F3F3}\uFE0F\u200D\u{1F308}"],
    ["none in the eye in a bubble", "\u{1F441}\u200D\u{1F5E8}", "\u{1F441}\uFE0F\u200D\u{1F5E8}\uFE0F"],
    ["none in a number in a box", "1\u20E3", "1\uFE0F\u20E3"],
  ])("makes one and the same name however a phone writes it: %s", (_label, typed, kept) => {
    inEach(oneLine(`Ada ${typed}`), `Ada ${kept}`);
    inEach(oneLine(`Ada ${kept}`), `Ada ${kept}`);
    inEach(longer(`We build ${typed} tools for everybody.`), `We build ${typed} tools for everybody.`);
  });
});

describe("a word that is written with a joiner", () => {
  it.each([
    ["Persian", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"],
    ["Persian, with a vowel sign", "\u0628\u0650\u200C\u0647"],
    ["Sinhala", "\u0DC1\u0DCA\u200D\u0DBB\u0DD3 \u0DBD\u0D82\u0D9A\u0DCF"],
    ["Telugu", "\u0C38\u0C3E\u0C2B\u0C4D\u0C1F\u0C4D\u200C\u0C35\u0C47\u0C30\u0C4D"],
    ["Kannada", "\u0CAB\u0CC7\u0CB8\u0CCD\u200C\u0CAC\u0CC1\u0C95\u0CCD"],
  ])("is taken in every text where the joiner always shows: %s", (_language, word) => {
    inEach(oneLine(word), word);
    inEach(longer(`${word} and what you built with it.`), `${word} and what you built with it.`);
  });

  it.each([
    ["Persian, after a letter that never connects", "\u0645\u062D\u0645\u062F\u200C\u0631\u0636\u0627", "\u0645\u062D\u0645\u062F\u0631\u0636\u0627"],
    ["Persian, after a word in Latin letters", "NFT\u200C\u0647\u0627", "NFT\u0647\u0627"],
    ["Persian, after a number", "\u06F2\u06F4\u200C\u0633\u0627\u0639\u062A\u0647", "\u06F2\u06F4\u0633\u0627\u0639\u062A\u0647"],
    ["Persian, at the end of a word", "\u0639\u0644\u06CC\u200C \u0631\u0636\u0627", "\u0639\u0644\u06CC \u0631\u0636\u0627"],
    ["Persian, typed twice", "\u0645\u06CC\u200C\u200C\u062E\u0648\u0627\u0647\u0645", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"],
    ["Khmer, between two words, where its space bar types it", "\u1781\u17D2\u1789\u17BB\u17C6\u200B\u1785\u1784\u17CB", "\u1781\u17D2\u1789\u17BB\u17C6\u1785\u1784\u17CB"],
    ["Khmer, after a word in Latin letters", "NFT\u200B\u1781\u17D2\u1798\u17C2\u179A", "NFT\u1781\u17D2\u1798\u17C2\u179A"],
  ])("is taken in every text, and a name is kept without it, where it never shows: %s", (_language, typed, kept) => {
    inEach(oneLine(typed), kept);
    inEach(longer(`${typed} and what you built with it.`), `${typed} and what you built with it.`);
  });

  it.each([
    ["Hindi, where most fonts draw the word alike without it", "\u0909\u0928\u094D\u200D\u0939\u094B\u0902\u0928\u0947"],
    ["Malayalam, at the end of the word", "\u0D05\u0D35\u0D28\u0D4D\u200D"],
  ])("is taken only in the longer texts where some fonts show it and others do not: %s", (_language, word) => {
    inEach(oneLine(`${word} A`), null);
    inEach(longer(`${word} and what you built with it.`), `${word} and what you built with it.`);
  });

  it("is not a word of another script", () => {
    for (const joiner of ["\u200C", "\u200D", "\u200B"]) {
      inEach(oneLine(`Proof${joiner}work`), null);
      inEach(longer(`Proof${joiner}work and what you built with it.`), null);
    }
  });
});

describe("two names", () => {
  /** Every character that is drawn as nothing; of the long row of those not given out yet, the first ones. */
  const UNSEEN = [
    ...Array.from({ length: 0xe0200 }, (_, cp) => cp).filter((cp) => /\p{Default_Ignorable_Code_Point}/u.test(String.fromCodePoint(cp))),
    ...[0x2800, 0x2028, 0x2029, 0x00, 0x0a, 0x7f, 0x85],
  ];

  // Each name, and where one more character shows: two emoji become the technologist, letters that connect come apart.
  it.each<[string, string[]]>([
    ["Ada", []],
    ["Ada L", []],
    ["\u0410\u0434\u0430", []],
    ["1a", []],
    ["Ada \u26A1\u2764", ["U+fe0f at 6"]],
    ["Ada \u{1F468}\u{1F4BB}", ["U+200d at 5"]],
    ["\u0645\u062D\u0645\u062F \u0645\u06CCA", ["U+200c at 1", "U+200c at 2", "U+200c at 3", "U+200c at 6"]],
    ["\u0905\u0928\u0928\u094D\u092F\u093E", []],
    ["\u0C15\u0C4D\u0C30\u0C4DA", ["U+200c at 2"]],
    ["\u0CB8\u0CCD\u0CAC\u0CCDA", ["U+200c at 2"]],
    ["\u0DB4\u0DCA\u0DBB\u0DCA\u0D9A", ["U+200d at 2"]],
    ["\u1781\u17D2\u1798\u17C2\u179AA", []],
  ])("never look the same because of a character nobody sees: with one, %s is refused or stays what it was", (plain, shows) => {
    const letters = [...plain];
    const other: string[] = [];
    for (const cp of UNSEEN) {
      for (let i = 0; i <= letters.length; i++) {
        const kept = name([...letters.slice(0, i), String.fromCodePoint(cp), ...letters.slice(i)].join(""));
        if (kept !== null && kept !== plain) other.push(`U+${cp.toString(16)} at ${i}`);
      }
    }
    expect(other).toEqual(shows);
  });

  it("are the same when only their spaces differ, which a page draws alike", () => {
    for (const typed of ["Ada  Lovelace", "Ada\u00A0Lovelace", "Ada \u2003Lovelace", "Ada\tLovelace"]) inEach(oneLine(typed), "Ada Lovelace");
    // In a brief they may be meant, and the page keeps them. A tab, which comes with text from a table or a document, is a space.
    expect(campaign({ brief: "1.\tWrite a post,\n  then send its link." }).data?.brief).toBe("1. Write a post,\n  then send its link.");
  });

  it("are not made of characters that look blank", () => {
    for (const blank of ["\u3164", "\uFFA0", "\u2800", "\u034F", "\u115F"]) {
      inEach(oneLine(blank.repeat(3)), null);
      inEach(longer(blank.repeat(30)), null);
    }
  });
});

describe("the refusal", () => {
  const said = (parsed: { error?: { issues: Array<{ message: string }> } | undefined }) => parsed.error?.issues[0]?.message;

  it("says where the character is that nobody sees, and what to do", () => {
    expect(said(campaign({ brief: `${"Many words of a long brief. ".repeat(100)}Tell us what you\u200B built.` }))).toBe(
      "there is an invisible character after \u201Cus what you\u201D, often from pasted text. Delete the text at that place and type it again",
    );
    expect(said(profileSchema.safeParse({ displayName: "Ada\u00AD Lovelace" }))).toBe(
      "there is an invisible character after \u201CAda\u201D, often from pasted text. Delete the text at that place and type it again",
    );
    expect(said(profileSchema.safeParse({ displayName: "\u202EAda" }))).toBe(
      "there is an invisible character at the start, often from pasted text. Delete the text at that place and type it again",
    );
  });

  it("quotes only what came before, and not all of a word without an end", () => {
    const message = said(campaign({ brief: `${"\u6587".repeat(3000)}\u202E and more` }))!;
    expect(message).toMatch(/after \u201C\u6587{40}\u201D/);
    expect(message).not.toContain("\u202E");
  });
});

it("a text of any length and make is answered at once: nobody has to sign in to send one", () => {
  for (const part of ["\u{1F468}\u200D\u{1F4BB}\u26A1\uFE0F\u2764", "\u{1F3F4}", " \u00A0", "\u0650", "\u0645\u200C", "\u0915\u094D\u200D", "\u200D", "\u3164"]) {
    for (const length of [99, 3900, 1_000_000]) {
      const text = `${part.repeat(length / part.length)}\u202E.`;
      expect(campaign({ title: text }).success).toBe(false);
      expect(campaign({ brief: text }).success).toBe(false);
    }
  }
}, 5_000);
