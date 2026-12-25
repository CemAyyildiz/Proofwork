import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyPage } from "./fake-wallets";

/**
 * The wallet kit is loaded on the first wallet action
 * (src/wallet/kit.ts, `kit()`). When one of its files does not arrive, the
 * loader of the installed Next.js tries once more and then rejects with a
 * `ChunkLoadError` whose text names the file and the module
 * (`Failed to load chunk ${chunkUrl} from module ${id}`). That happens on a
 * weak network, and in a tab that was open while another version went live and
 * asks for a file of the old one. The page must not show the loader's text,
 * and it must say that a reload helps: pressing again asks for the same file.
 *
 * The kit also reads `localStorage` while it is imported, and a browser that
 * keeps no cookies or site data for this site throws there. No wallet was
 * asked for anything, so that is no cancelled signature either.
 */
const broken = vi.hoisted(() => {
  const lost = new Error("Failed to load chunk /_next/static/chunks/0d_ks0ow7ur6m.js from module 48213");
  lost.name = "ChunkLoadError";
  return { lost, by: lost as Error };
});
vi.mock("@creit.tech/stellar-wallets-kit/sdk", () => ({
  get StellarWalletsKit() {
    throw broken.by;
  },
}));
vi.mock("@creit.tech/stellar-wallets-kit/state", () => ({ selectedModuleId: { value: "varial" }, wcSessionPaths: { value: [] }, allowedWallets: { value: [] } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/varial", () => ({ VarialModule: class {}, VARIAL_ID: "varial" }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", () => ({ xBullModule: class {} }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hana", () => ({ HanaModule: class {} }));

const { login, signTransaction } = await import("@/wallet/kit");
const { isSignatureRejection, walletErrorMessage } = await import("@/wallet/errors");
const { describeStop, walletStep } = await import("@/components/wallet-step");

const LOADERS_WORDS = /_next|chunk|module/i;
vi.stubGlobal("document", emptyPage);
afterEach(() => void (broken.by = broken.lost));

describe("a wallet action whose code did not arrive", () => {
  it("connect: the wallet button says to reload, not which file is missing", async () => {
    const e = await login().then(
      () => null,
      (x: unknown) => x,
    );
    // What src/components/wallet-button.tsx shows.
    const said = walletErrorMessage(e);
    expect(said).not.toMatch(LOADERS_WORDS);
    expect(said).toMatch(/reload/i);
  });

  it("a release, fund or close: the line under the button says to reload, and that nothing was sent", async () => {
    const submit = vi.fn();
    const end = await walletStep({
      prepare: async () => ({ opId: "op_1", unsignedXdr: "AAAA" }),
      sign: (xdr) => signTransaction("G_FUNDER", xdr),
      submit,
    });
    expect(submit).not.toHaveBeenCalled();
    if (end.kind !== "not-sent") throw new Error(`the step ended as ${end.kind}`);
    const said = describeStop(end, "release").text;
    expect(said).toMatch(/Nothing was sent\.$/);
    expect(said).not.toMatch(LOADERS_WORDS);
    expect(said).toMatch(/reload/i);
  });
});

describe("a wallet action in a browser that keeps no site data", () => {
  it.each([
    ["Chrome", "Failed to read the 'localStorage' property from 'Window': Access is denied for this document."],
    ["Safari and Firefox", "The operation is insecure."],
  ])("in %s, names the setting that stands in the way, not a cancelled signature", async (_browser, words) => {
    broken.by = new DOMException(words, "SecurityError");
    const SAYS = "This browser blocks cookies and site data here, and no wallet can connect without them. Allow them for this site, reload the page and try again.";
    const e = await login().then(
      () => null,
      (x: unknown) => x,
    );
    expect(isSignatureRejection(e)).toBe(false);
    expect(walletErrorMessage(e)).toBe(SAYS);

    const end = await walletStep({ prepare: async () => ({ opId: "op_1", unsignedXdr: "AAAA" }), sign: (xdr) => signTransaction("G_FUNDER", xdr), submit: vi.fn() });
    expect(end).toEqual({ kind: "not-sent", message: SAYS });
  });
});
