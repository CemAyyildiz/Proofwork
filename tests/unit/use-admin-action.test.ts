import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAdminAction } from "@/components/use-admin-action";
import { MAYBE_SAVED } from "@/lib/send-json";
import { mount } from "./drive";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

/**
 * Next turns a refresh that cannot load into a full page load, and what the
 * page just said is gone. So no refresh follows a request that got no answer,
 * as in `wallet-step.ts`.
 */
beforeEach(() => refresh.mockClear());
afterEach(() => vi.unstubAllGlobals());

const block = () => mount(() => useAdminAction("/api/admin/block"), {}) as () => ReturnType<typeof useAdminAction>;

describe("an operator change", () => {
  it("that got no answer keeps the line that says it may have been saved: no refresh follows it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    const action = block();
    expect(await action().send("block", { pubkey: "G", reason: "Spam" })).toBe(false);
    expect(action().error).toBe(MAYBE_SAVED);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("that was refused refreshes all the same: the list on screen is out of date", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "CONFLICT", message: "already blocked" }), { status: 409 })));
    const action = block();
    expect(await action().send("block", { pubkey: "G", reason: "Spam" })).toBe(false);
    expect(action()).toMatchObject({ error: "already blocked", busy: null });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("that went through refreshes the list", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    expect(await block()().send("block", { pubkey: "G", reason: "Spam" })).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
