/**
 * Finds a brief that asks for follows, likes, reposts or replies instead of
 * an original post. A hint for the funder, in English and Turkish: it reads
 * words, not meaning, so it only ever warns.
 */
export type Engagement = "follows" | "likes" | "reposts" | "replies";

/** `\b` knows only ASCII letters, so a word's ends are looked up as letters of any script. */
const word = (source: string, flags = "iu") => new RegExp(`(?<![\\p{L}\\p{N}_@])(?:${source})(?![\\p{L}\\p{N}_])`, flags);

/** "no reposts", "not a retweet": the brief rules it out. */
const RULED_OUT = /(?<![\p{L}])(?:no|not|never|without|don['’]t|do not)\s+(?:an?\s+)?(?:follows?|likes?|reposts?|retweets?|repl(?:y|ies)|comments?)(?![\p{L}])/giu;
/** Instructions to follow, not accounts: "follow the steps", "adımları takip et". */
const OTHER_FOLLOW = /(?<![\p{L}])(?:follow(?:ing)?\s+(?:the|these|this|our|all|every)\s+(?:\p{L}+\s+)?(?:steps?|guides?|brief|rules?|instructions?|links?|tutorials?|docs|documentation)|(?:ad[ıI]m|talimat|yönerge|kural|rehber|k[ıI]lavuz)\p{L}*\s+takip)(?![\p{L}])/giu;

const OURS = "(?:this|that|the|our|my|their|@\\S+)";
const POST = "(?:\\p{L}+\\s+)?(?:posts?|tweets?|threads?|announcements?|page|account)";

const ASKS: ReadonlyArray<readonly [Engagement, readonly RegExp[]]> = [
  ["follows", [word("follow(?:ing)?\\s+(?:us|me|our|the|both|all|on)"), /(?<![\p{L}])follow(?:ing)?\s*:?\s*@/iu, word("follows"), word("tak[iİ]p\\s*(?:et|ed)\\p{L}*"), word("tak[iİ]pç[iİ]\\s+ol\\p{L}*")]],
  ["likes", [word("likes"), word(`(?:like|liking)\\s+${OURS}\\s+${POST}`), word("like\\s*(?:,|&|\\+|/|and)\\s*(?:repost|retweet|rt|share|comment|follow|reply)"), word("(?:leave|drop|give)\\s+(?:us\\s+)?a\\s+like"), word("beğen(?:[iİ]n|[iİ]n[iİ]z|mek|men[iİ]z|meniz|i|ip)?")]],
  ["reposts", [word("re-?posts?(?:ing)?|re-?tweets?(?:ing)?"), word("RT", "u"), word("yen[iİ]den\\s+payla[şŞ]\\p{L}*")]],
  ["replies", [word(`(?:reply|replies|replying)(?:\\s+(?:to|under|with|below))?`), word(`comment\\s+(?:on|under|below)\\s+${OURS}\\s+${POST}`), word("yorum\\s+(?:yap|at|b[ıI]rak)\\p{L}*"), word("yan[ıI]tla\\p{L}*|cevapla\\p{L}*")]],
];

/** What the brief seems to ask for besides a post, in a fixed order; empty for an ordinary brief. */
export function engagementAsked(brief: string): Engagement[] {
  const asked = brief.replace(RULED_OUT, " ").replace(OTHER_FOLLOW, " ");
  return ASKS.filter(([, patterns]) => patterns.some((p) => p.test(asked))).map(([kind]) => kind);
}
