/** Random numbers that are the same at every run, for the tests that walk by chance: whole ones below 2^32 (mulberry32). */
export function numbers(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/** The same as `Math.random` gives them, from 0 up to 1. */
export function chance(seed: number): () => number {
  const next = numbers(seed);
  return () => next() / 2 ** 32;
}
