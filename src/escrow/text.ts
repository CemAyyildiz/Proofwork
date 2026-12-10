/**
 * The first `max` characters of `s`, counted in code points, so a cut never
 * splits a surrogate pair (an emoji, some CJK) into an unpaired half that
 * would not survive UTF-8 on the way to the contract.
 */
export function cutText(s: string, max: number): string {
  const points = Array.from(s);
  return points.length <= max ? s : points.slice(0, max).join("");
}
