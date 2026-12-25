/**
 * The wallet a page was drawn for. The tabs of a browser share one sign-in,
 * so a page left open may still show one wallet after another tab has signed
 * in with the next. The header's wallet button sets it from what it shows,
 * `fetchOrSay` names it with every request, and `jsonRoute` refuses one that
 * would be done to a wallet the page does not show.
 */
let shown: string | null = null;

export const PAGE_WALLET_HEADER = "x-page-wallet";

export const pageWallet = {
  get: (): string | null => shown,
  set(pubkey: string | null): void {
    shown = pubkey;
  },
};
