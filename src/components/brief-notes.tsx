import { engagementAsked } from "@/domain/brief-check";
import { DISCLOSURE } from "@/domain/disclosure";

const listed = (words: readonly string[]) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? ""));

/** What a funder needs to know while writing the brief: it cannot be changed later, and every post is judged against it. */
export function BriefNotes({ brief }: { brief: string }) {
  const asked = engagementAsked(brief);
  return (
    <div className="mt-2.5 space-y-2 text-[13px] leading-relaxed text-white/60">
      <p>Ask for original posts, not for follows, likes, reposts or replies.</p>
      {/* Always in the page, so a screen reader hears the warning when it appears. */}
      <div role="status">
        {asked.length > 0 ? (
          <p className="rounded-2xl border border-white/20 bg-white/[0.04] px-4 py-3 text-white/80">
            {`This brief seems to ask for ${listed(asked)}. X can treat paid follows, likes, reposts and replies as manipulation and may act against the accounts involved. Ask for a post in the contributor's own words instead. You can still save it.`}
          </p>
        ) : null}
      </div>
      <p>
        Posts of any age are accepted, also ones written before the campaign. The reviewer judges each one against this brief, so say here if only new
        posts count.
      </p>
      <p>{`Contributors are told: “${DISCLOSURE}”`}</p>
    </div>
  );
}
