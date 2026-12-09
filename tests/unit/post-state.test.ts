import { describe, expect, it } from "vitest";
import { nextPostState, POST_RECHECK_MS, postStateOf, type PostColumns } from "@/domain/post-state";

const T0 = new Date("2026-12-10T10:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const LIVE: PostColumns = { postCheckedAt: null, postMissingAt: null, postRemovedAt: null };
const MISSING: PostColumns = { postCheckedAt: T0, postMissingAt: T0, postRemovedAt: null };

describe("nextPostState", () => {
  it("live and found: checked now, nothing missing", () => {
    expect(nextPostState(LIVE, "found", T0)).toEqual({ postCheckedAt: T0, postMissingAt: null, postRemovedAt: null });
  });

  it("live and not found: missing since now", () => {
    const next = nextPostState(LIVE, "not_found", T0);
    expect(next).toEqual({ postCheckedAt: T0, postMissingAt: T0, postRemovedAt: null });
    expect(postStateOf(next)).toBe("missing");
  });

  it("missing and found again: back to live", () => {
    const next = nextPostState(MISSING, "found", at(60_000));
    expect(next).toEqual({ postCheckedAt: at(60_000), postMissingAt: null, postRemovedAt: null });
    expect(postStateOf(next)).toBe("live");
  });

  it("missing and not found again before 10 minutes: still missing since the first answer", () => {
    const next = nextPostState(MISSING, "not_found", at(POST_RECHECK_MS - 1));
    expect(next).toEqual({ postCheckedAt: at(POST_RECHECK_MS - 1), postMissingAt: T0, postRemovedAt: null });
    expect(postStateOf(next)).toBe("missing");
  });

  it("missing and not found again 10 minutes or more later: removed now", () => {
    const exactly = nextPostState(MISSING, "not_found", at(POST_RECHECK_MS));
    expect(exactly.postRemovedAt).toEqual(at(POST_RECHECK_MS));
    expect(postStateOf(exactly)).toBe("removed");
    expect(postStateOf(nextPostState(MISSING, "not_found", at(3 * POST_RECHECK_MS)))).toBe("removed");
  });

  it("removed is final, whatever X answers", () => {
    const removed: PostColumns = { postCheckedAt: at(POST_RECHECK_MS), postMissingAt: T0, postRemovedAt: at(POST_RECHECK_MS) };
    expect(nextPostState(removed, "found", at(2 * POST_RECHECK_MS))).toBe(removed);
    expect(nextPostState(removed, "not_found", at(2 * POST_RECHECK_MS))).toBe(removed);
  });
});
