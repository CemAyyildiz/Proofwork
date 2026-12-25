import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminAccess } from "@/components/admin-access";
import { AdminReviewers } from "@/components/admin-reviewers";
import { BlockedWallets } from "@/components/blocked-wallets";
import { RowConfirm } from "@/components/row-confirm";
import { button, elements, mount, press, type Props } from "./drive";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
afterEach(() => vi.unstubAllGlobals());

const wallet = "GASKGMUKVOE3PPPX2AWOW3NV6ZCQSEKHKTQ6MWMMMGSDDWPUB56I772Z";
const row = (over: Partial<Parameters<typeof RowConfirm>[0]> = {}) => mount(RowConfirm, { label: "Unblock", busyLabel: "Unblocking…", disabled: false, busy: false, onConfirm: async () => true, ...over });

describe("a row action that asks once more", () => {
  it("sends nothing on the first press, and goes back to it once the change went through", async () => {
    const onConfirm = vi.fn(async () => true);
    const draw = row({ onConfirm });
    press(draw(), "Unblock");
    expect(onConfirm).not.toHaveBeenCalled();
    press(draw(), "Confirm unblock");
    await vi.waitFor(() => expect(button(draw(), "Unblock")).toBeDefined());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("keeps asking when the change was refused, so the answer stands beside its button", async () => {
    const onConfirm = vi.fn(async () => false);
    const draw = row({ onConfirm });
    press(draw(), "Unblock");
    press(draw(), "Confirm unblock");
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(button(draw(), "Confirm unblock")).toBeDefined();
  });

  it("is off while another change is under way", () => {
    expect(button(row({ disabled: true })(), "Unblock")?.["disabled"]).toBe(true);
  });
});

describe("the operator's lists send the change of their own row", () => {
  /** The one row action in a list. */
  const action = (tree: unknown): Props => elements(tree).find((p) => "onConfirm" in p)!;
  it.each<[string, () => unknown, string, string, unknown]>([
    ["a reviewer", mount(AdminReviewers, { reviewers: [{ pubkey: wallet, grantedAt: "1 Dec", grantedBy: null }] }), "Revoke", "POST /api/admin/access", { action: "revoke_reviewer", pubkey: wallet }],
    ["a funder", mount(AdminAccess, { pending: [], pendingPage: null, funders: [{ pubkey: wallet, team: null, grantedAt: "1 Dec" }], log: [], logCut: null }), "Revoke", "POST /api/admin/access", { action: "revoke", pubkey: wallet }],
    ["a blocked wallet", mount(BlockedWallets, { blocked: [{ pubkey: wallet, reason: "Spam", blockedAt: "1 Dec", blockedBy: null, xAccounts: [], campaigns: [] }], cut: null }), "Unblock", "DELETE /api/admin/block", { pubkey: wallet }],
  ])("%s", async (_, draw, label, call, body) => {
    const sent: Array<[string, unknown]> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => (sent.push([`${init.method} ${url}`, JSON.parse(String(init.body))]), new Response("{}"))));
    expect(action(draw())["label"]).toBe(label);
    expect(await (action(draw())["onConfirm"] as () => Promise<boolean>)()).toBe(true);
    expect(sent).toEqual([[call, body]]);
  });
});
