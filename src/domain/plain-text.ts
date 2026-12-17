import { z } from "zod";

/**
 * No control characters and no format characters (`\p{Cf}`: bidi overrides
 * and isolates, zero-width spaces and joiners, BOM), which can reorder a name
 * or make it look blank in a headline, a page title or a review queue.
 */
export const PLAIN_TEXT = /^[^\p{Cc}\p{Cf}]*$/u;
/** The same, except that the text may break lines. */
export const PLAIN_LINES = /^[^\p{Cf}\u0000-\u0009\u000b-\u001f\u007f-\u009f]*$/u;
export const PLAIN = "no control or invisible formatting characters";

/** Windows and old Mac line breaks become plain newlines before a multi-line text is checked. */
export function plainLines<T extends z.ZodType>(inner: T) {
  return z.preprocess((v) => (typeof v === "string" ? v.replace(/\r\n?/g, "\n") : v), inner);
}
