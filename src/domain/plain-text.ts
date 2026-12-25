import { z } from "zod";

/**
 * What people write for others to read. A character nobody can see is refused:
 * it can reorder a name (bidi overrides and isolates), make it look blank, or
 * make it look like somebody else's. Some belong to what is written, though:
 * the marks inside an emoji, and the joiners in the words of some scripts.
 */

/** A whole emoji. Built from a string, because the compiler's target does not know the flag. */
const EMOJI = new RegExp("\\p{RGI_Emoji}", "gv");

/** A joiner between two emoji that make no known one together: it may be a new one. */
const EMOJI_JOINER = /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d(?=\p{Extended_Pictographic})/gu;

/** The pattern for a run of `unseen` characters after or before a `letter`. It starts where the run does, so a long one is read once. */
const beside = (letter: string, unseen: string) => `(?<=${letter})${unseen}+|(?<!${unseen})${unseen}+(?=${letter})`;

/** Joiners, and breaks between words written without spaces, in the scripts whose keyboards type them. */
const SCRIPT_JOINER = new RegExp(
  beside(
    String.raw`(?=[\p{scx=Arab}\p{scx=Deva}\p{scx=Beng}\p{scx=Guru}\p{scx=Gujr}\p{scx=Orya}\p{scx=Taml}\p{scx=Telu}\p{scx=Knda}\p{scx=Mlym}\p{scx=Sinh}\p{scx=Khmr}\p{scx=Mymr}\p{scx=Thai}\p{scx=Laoo}])[\p{L}\p{M}]`,
    String.raw`[\u200b-\u200d]`,
  ),
  "gu",
);

/** Arabic, Persian, Urdu: a half-space that parts a letter from the next one, to which it would connect. */
const PARTING = String.raw`(?<=[\u0620\u0626\u0628\u062a-\u062e\u0633-\u063f\u0641-\u0647\u0649\u064a\u066e\u066f\u0678-\u0687\u069a-\u06bf\u06c1\u06c2\u06cc\u06ce\u06d0\u06d1\u06fa-\u06fc\u06ff]\p{Mn}{0,3})\u200c(?![\u0621\u0674\u06e5\u06e6])(?=[\u0620-\u06ff])(?=\p{L})`;

/** Odia, Telugu, Kannada, Malayalam: a half-space after the last letter of a word, as some write one that ends without a vowel. */
const ENDING = String.raw`(?<=[\u0b4d\u0c4d\u0ccd\u0d4d])\u200c+(?![\p{L}\p{M}\u200d])`;

/** Half-spaces that part nothing, and the breaks a keyboard types between the words of Khmer and its neighbours. */
const NEVER_SHOWN = new RegExp(
  `(?!${PARTING})(?:${beside(String.raw`[\u0620-\u06ff]`, String.raw`\u200c`)})|${beside(String.raw`[\p{scx=Khmr}\p{scx=Laoo}\p{scx=Mymr}\p{scx=Thai}]`, String.raw`\u200b`)}|${ENDING}`,
  "gu",
);

/**
 * The joiners that change the word in every font, the only ones a name may
 * hold. In Hindi, for one, most words are drawn the same without them.
 */
const SHOWN_JOINERS = [
  new RegExp(PARTING, "gu"),
  // Telugu and Kannada: keeps the next letter from going under this one.
  /(?<=\u0c4d)\u200c(?=[\u0c15-\u0c39])|(?<=\u0ccd)\u200c(?=[\u0c95-\u0cb9])/gu,
  // Sinhala: makes the next letter, ya or ra, a stroke of this one.
  /(?<=\u0dca)\u200d(?=[\u0dba\u0dbb])/gu,
  // Marathi and Nepali, then Bengali and Kannada: keeps ra in its place, which otherwise moves over or behind the next letter.
  /(?<=\u0930\u094d)\u200d(?=[\u0915-\u0939\u0958-\u095f])|(?<=\u09b0)\u200d(?=\u09cd\u09af)|(?<=\u0cb0)\u200d(?=\u0ccd[\u0c95-\u0cb9])/gu,
];

/** The check that refuses the first `unseen` character and says where it is. What `shown` matches is seen, or changes what is seen. */
const onlySeen = (shown: RegExp[], unseen: RegExp) => (text: string, ctx: z.RefinementCtx) => {
  // © stands in for them: it is seen, and an emoji itself, so that a joiner after it is one between emoji.
  const at = shown.reduce((t, s) => t.replace(s, (m) => "©".repeat(m.length)), text).search(unseen);
  if (at === -1) return;
  const before = text.slice(0, at).split(/\s+/).filter(Boolean).slice(-3).join(" ");
  const place = before === "" ? "at the start" : `after “${[...before].slice(-40).join("")}”`;
  ctx.addIssue({ code: "custom", message: `there is an invisible character ${place}, often from pasted text. Delete the text at that place and type it again` });
};
const LINE = onlySeen([EMOJI, ...SHOWN_JOINERS], /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u);
const LINES = onlySeen([EMOJI, EMOJI_JOINER, SCRIPT_JOINER], /(?!\n)\p{Cc}|\p{Cf}|^[\s\p{Default_Ignorable_Code_Point}\u2800]+$/u);

/**
 * One spelling for what looks the same: a single space for any gap, no joiner
 * that never shows, and each emoji with the style marks (U+FE0F) the standard
 * gives it. Phones add them to emoji that need none, and leave them out inside
 * longer ones.
 */
const oneSpelling = (text: string) =>
  text
    .replace(/[\p{Zs}\t]+/gu, " ")
    .replace(/\u200c+/gu, "\u200c")
    .replace(NEVER_SHOWN, "")
    .replace(/(?<=[\p{Emoji_Presentation}\p{Emoji_Modifier}])\ufe0f|\ufe0e/gu, "")
    .replace(
      /(?!\p{Emoji_Presentation})\p{Extended_Pictographic}(?=\u200d\p{Extended_Pictographic})|(?<=\u200d)(?!\p{Emoji_Presentation})\p{Extended_Pictographic}(?![\ufe0f\p{Emoji_Modifier}])|[0-9#*](?=\u20e3)/gu,
      "$&\ufe0f",
    );

// A text that is too long is refused before the rest looks at it: a body is checked before anybody has signed in.

/** A name, a title or a place: one line, in which two that look the same are the same. */
export const plainText = (min: number, max: number) =>
  z.string().trim().max(max, { abort: true }).overwrite(oneSpelling).trim().superRefine(LINE).min(min);

/** A bio, a brief or a note: it may break lines, and a tab from a pasted document becomes a space. */
export const plainLines = (min: number, max: number) =>
  z.preprocess((v) => (typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(/\t/g, " ") : v), z.string().trim().max(max, { abort: true }).superRefine(LINES).min(min));
