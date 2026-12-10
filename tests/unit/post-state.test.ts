import { describe, expect, it } from "vitest";
import { nextPostState, POST_RECHECK_MS, postStateOf, type PostColumns } from "@/domain/post-state";

const T0 = new Date("2026-12-10T10:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const LIVE: PostColumns = { postCheckedAt: null, postMissingAt: null, postHiddenAt: null, postRemovedAt: null };
const MISSING: PostColumns = { postCheckedAt: T0, postMissingAt: T0, postHiddenAt: null, postRemovedAt: null };

describe("nextPostState", () => {
  it("live and found: checked now, nothing missing", () => {
    expect(nextPostState(LIVE, "found", T0)).toEqual({ postCheckedAt: T0, postMissingAt: null, postHiddenAt: null, postRemovedAt: null });
  });

  it("live and not found: missing since now", () => {
    const next = nextPostState(LIVE, "not_found", T0);
    expect(next).toEqual({ postCheckedAt: T0, postMissingAt: T0, postHiddenAt: null, postRemovedAt: null });
    expect(postStateOf(next)).toBe("missing");
  });

  it("missing and found again: back to live", () => {
    const next = nextPostState(MISSING, "found", at(60_000));
    expect(next).toEqual({ postCheckedAt: at(60_000), postMissingAt: null, postHiddenAt: null, postRemovedAt: null });
    expect(postStateOf(next)).toBe("live");
  });

  it("missing and not found again before 10 minutes: still missing since the first answer", () => {
    const next = nextPostState(MISSING, "not_found", at(POST_RECHECK_MS - 1));
    expect(next).toEqual({ postCheckedAt: at(POST_RECHECK_MS - 1), postMissingAt: T0, postHiddenAt: null, postRemovedAt: null });
    expect(postStateOf(next)).toBe("missing");
  });

  it("missing and not found again 10 minutes or more later: removed now", () => {
    const exactly = nextPostState(MISSING, "not_found", at(POST_RECHECK_MS));
    expect(exactly.postRemovedAt).toEqual(at(POST_RECHECK_MS));
    expect(postStateOf(exactly)).toBe("removed");
    expect(postStateOf(nextPostState(MISSING, "not_found", at(3 * POST_RECHECK_MS)))).toBe("removed");
  });

  it("removed is final, whatever X answers", () => {
    const removed: PostColumns = { postCheckedAt: at(POST_RECHECK_MS), postMissingAt: T0, postHiddenAt: null, postRemovedAt: at(POST_RECHECK_MS) };
    expect(nextPostState(removed, "found", at(2 * POST_RECHECK_MS))).toBe(removed);
    expect(nextPostState(removed, "not_found", at(2 * POST_RECHECK_MS))).toBe(removed);
  });
});

describe("a protected or suspended author (not visible)", () => {
  const HIDDEN: PostColumns = { postCheckedAt: T0, postMissingAt: null, postHiddenAt: T0, postRemovedAt: null };

  it("live and not visible: hidden since now, not missing", () => {
    const next = nextPostState(LIVE, "not_visible", T0);
    expect(next).toEqual({ postCheckedAt: T0, postMissingAt: null, postHiddenAt: T0, postRemovedAt: null });
    expect(postStateOf(next)).toBe("hidden");
  });

  it("hidden for any length of time is never removed, and keeps the time of the first answer", () => {
    const later = nextPostState(HIDDEN, "not_visible", at(100 * POST_RECHECK_MS));
    expect(later).toEqual({ postCheckedAt: at(100 * POST_RECHECK_MS), postMissingAt: null, postHiddenAt: T0, postRemovedAt: null });
    expect(postStateOf(later)).toBe("hidden");
  });

  it("missing and then not visible: hidden, and the earlier not-found still counts, so alternating answers complete a deletion", () => {
    const hidden = nextPostState(MISSING, "not_visible", at(POST_RECHECK_MS / 2));
    expect(hidden).toEqual({ postCheckedAt: at(POST_RECHECK_MS / 2), postMissingAt: T0, postHiddenAt: at(POST_RECHECK_MS / 2), postRemovedAt: null });
    expect(postStateOf(hidden)).toBe("hidden");
    const removed = nextPostState(hidden, "not_found", at(POST_RECHECK_MS));
    expect(removed).toEqual({ postCheckedAt: at(POST_RECHECK_MS), postMissingAt: T0, postHiddenAt: null, postRemovedAt: at(POST_RECHECK_MS) });
    expect(postStateOf(removed)).toBe("removed");
  });

  it("hidden with no not-found before it: a not-found starts the 10 minutes", () => {
    const hidden = nextPostState(LIVE, "not_visible", T0);
    const missing = nextPostState(hidden, "not_found", at(POST_RECHECK_MS));
    expect(missing).toEqual({ postCheckedAt: at(POST_RECHECK_MS), postMissingAt: at(POST_RECHECK_MS), postHiddenAt: null, postRemovedAt: null });
  });

  it("hidden and found again: live", () => {
    expect(postStateOf(nextPostState(HIDDEN, "found", at(60_000)))).toBe("live");
  });

  it("a removed row stays removed when X later answers not visible", () => {
    const removed: PostColumns = { postCheckedAt: T0, postMissingAt: T0, postHiddenAt: null, postRemovedAt: T0 };
    expect(nextPostState(removed, "not_visible", at(POST_RECHECK_MS))).toBe(removed);
  });
});
