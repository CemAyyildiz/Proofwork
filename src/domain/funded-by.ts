/**
 * Whose money the public figures count, in one sentence. Null when nothing was
 * funded yet, or when no wallet of ours is listed for the network (`own` null):
 * then the page says nothing rather than guess.
 */
export function fundedByLine(own: number | null, campaigns: number): string | null {
  if (own === null || campaigns === 0) return null;
  const others = campaigns - own;
  const behind = campaigns === 1 ? "the one campaign behind these figures" : `all ${campaigns} campaigns behind these figures`;
  if (others === 0) return `Proofwork itself funded ${behind}.`;
  if (own === 0) return `${campaigns === 1 ? "Another team" : "Other teams"} funded ${behind}.`;
  return `Proofwork itself funded ${own} of the ${campaigns} campaigns behind these figures; other teams funded ${others}.`;
}
