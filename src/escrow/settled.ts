import type { EscrowState } from "./port";

/**
 * Why the escrow's balance cannot go back to its funder yet, or null: a
 * reward milestone (any but the campaign's close, index 0) is still open or
 * in dispute. The contract itself refuses the return only while one is open;
 * in dispute it would allow it, and the return would take that prize along.
 */
export function returnBlocker(state: Pick<EscrowState, "milestones">): string | null {
  const rewards = state.milestones.filter((m, i) => i !== 0 && !(m.released || m.resolved));
  const list = (ms: typeof rewards) => ms.map((m) => m.index).join(", ");
  const disputed = rewards.filter((m) => m.disputed);
  if (disputed.length > 0) return `milestones in dispute: ${list(disputed)}. Resolve them first: the return takes everything the escrow holds, their prizes too`;
  if (rewards.length > 0) return `milestones still open: ${list(rewards)}. They have to be released, or disputed and resolved, first`;
  return null;
}
