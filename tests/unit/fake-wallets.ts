/** A page on which nothing has the focus and the kit draws no list, for tests that bring a kit of their own. */
export const emptyPage = { activeElement: null, querySelector: () => null, getElementById: () => null, addEventListener: () => undefined, removeEventListener: () => undefined };

/**
 * A wallet module as the kit's loader constructs it: there, and silent. For
 * tests that need the real wallet layer (src/wallet/kit.ts) and no wallet.
 */
export class SilentWallet {
  readonly productId = "silent";
  readonly productName = "Silent";
  isAvailable = async () => true;
  getAddress = async () => ({ address: "" });
  signTransaction = async () => ({ signedTxXdr: "" });
  signMessage = async () => ({ signedMessage: "" });
  signAuthEntry = async () => ({ signedAuthEntry: "" });
}
