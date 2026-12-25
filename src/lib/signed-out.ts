/**
 * Whether the server has told this page that its sign-in is over. A sign-in
 * lasts 24 hours, and an open page keeps showing the wallet it was rendered
 * with. The wallet button reads this and offers "Connect wallet" again in
 * place, so what was typed on the page stays. It follows whatever is newest:
 * an answer (`fetchOrSay`), a wallet button the server has drawn, or a
 * finished sign-in.
 */
let over = false;
const listeners = new Set<() => void>();

export const signedOut = {
  get: (): boolean => over,
  set(value: boolean): void {
    if (over === value) return;
    over = value;
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
