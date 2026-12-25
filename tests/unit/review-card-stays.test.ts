import { isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Draft, ReviewItem } from "@/components/review-state";
import type { SignalId } from "@/domain/rubric";

/**
 * Signing in again in the middle of a review refreshes the page, and a post
 * that came in meanwhile may sort first. The card on screen stays, with the
 * answers it promised to keep.
 *
 * Runs the real ReviewQueue without a DOM: state and refs live in `hooks`
 * between calls, and the card's own props are what the reviewer sees and does.
 */
const hooks = vi.hoisted(() => {
  let slots: unknown[] = [];
  let at = 0;
  let queued: Array<() => void> = [];
  const same = (a?: readonly unknown[], b?: readonly unknown[]) => a !== undefined && b !== undefined && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  return {
    reset() {
      slots = [];
      queued = [];
    },
    render<T>(component: () => T): T {
      at = 0;
      const out = component();
      const run = queued;
      queued = [];
      for (const effect of run) effect();
      return out;
    },
    useState(initial: unknown) {
      const i = at++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [slots[i], (next: unknown) => (slots[i] = typeof next === "function" ? (next as (before: unknown) => unknown)(slots[i]) : next)];
    },
    useRef(initial: unknown) {
      const i = at++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const i = at++;
      const before = slots[i] as { deps?: readonly unknown[]; undo?: void | (() => void) } | undefined;
      if (before && same(before.deps, deps)) return;
      queued.push(() => {
        before?.undo?.();
        slots[i] = { deps, undo: effect() };
      });
    },
  };
});
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useEffect: hooks.useEffect,
  useEffectEvent: (f: unknown) => f,
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined });

const { ReviewQueue } = await import("@/components/review-queue");
const { ReviewCard } = await import("@/components/review-card");
const { signedOut } = await import("@/lib/signed-out");

interface Card {
  item: ReviewItem;
  draft: Draft;
  error: string | null;
  onSignal: (id: SignalId, value: boolean) => void;
  onDraft: (next: Draft) => void;
  onRecord: () => void;
}

function find(node: unknown): Card | null {
  if (Array.isArray(node)) return node.map(find).find((hit) => hit !== null) ?? null;
  if (!isValidElement<{ children?: unknown }>(node)) return null;
  return node.type === ReviewCard ? (node.props as unknown as Card) : find(node.props.children);
}

const post = (id: string): ReviewItem => ({
  submissionId: id,
  shortId: id,
  workUrl: "https://x.com/a/status/1001",
  submittedAt: "2026-12-20T10:00:00.000Z",
  status: "pending",
  postedAt: null,
  campaign: { id: "cmp_1", slug: "camp-1", title: "Campaign 1", brief: "brief", deadlineAt: "2026-12-30T10:00:00.000Z", createdAt: "2026-12-10T10:00:00.000Z" },
  priorDecision: null,
  sharedFundingCount: 0,
  funderCreatedWallet: false,
  removedPaidPosts: 0,
  postMissingSince: null,
  postHiddenSince: null,
  postLatestId: null,
  xOtherWallets: 0,
});

/** The card on screen for this list from the server. */
function card(items: ReviewItem[]): Card {
  const shown = find(hooks.render(() => ReviewQueue({ items, now: 0 })));
  if (!shown) throw new Error("no card on screen");
  return shown;
}

const SIGNALS: SignalId[] = ["account_genuine", "content_original", "task_done", "follows_brief", "single_account", "not_spam"];

beforeEach(() => {
  hooks.reset();
  signedOut.set(false);
});

describe("signing in again in the middle of a review", () => {
  it("leaves the card and its answers on screen when another post sorts before it now", async () => {
    const before = [post("aaa"), post("bbb")];
    expect(card(before).item.submissionId).toBe("aaa");
    for (const id of SIGNALS) card(before).onSignal(id, true);
    card(before).onDraft({ ...card(before).draft, note: "Real use of the product." });

    // The session has ended: the card says what to do and that nothing is lost.
    vi.stubGlobal("fetch", async () => Response.json({ error: "UNAUTHENTICATED", message: "authentication required" }, { status: 401 }));
    card(before).onRecord();
    await new Promise((done) => setTimeout(done, 0));
    expect(card(before).error).toBe("Your sign-in ended. Press Connect wallet, then record again; your answers are kept.");

    // The wallet button signs in and refreshes the page. A post that came in meanwhile sorts first for this reviewer.
    signedOut.set(false);
    const after = card([post("new"), post("aaa"), post("bbb")]);
    expect(after.error).toBeNull();
    expect({ card: after.item.submissionId, note: after.draft.note, answered: Object.values(after.draft.signals).filter((v) => v !== null).length }).toEqual({
      card: "aaa",
      note: "Real use of the product.",
      answered: 6,
    });
  });
});
