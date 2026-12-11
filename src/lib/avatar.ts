/**
 * A wallet's avatar, drawn from its address alone: a 3 × 3 board of Bauhaus
 * tiles (quarter circles, half discs, dots, wedges) in the site's palette.
 * Pure and deterministic, so the server, the browser and every page draw the
 * same picture for the same wallet; no image is fetched or stored.
 */

export type TileShape = "quarter" | "half" | "dot" | "wedge" | "block" | "ring";

export interface AvatarTile {
  shape: TileShape;
  /** Quarter turns, 0–3. */
  turn: number;
  /** Fill of the tile's ground and of its shape. */
  ground: string;
  ink: string;
}

/** Stellar yellow, paper, ink and a graphite step between them. */
export const AVATAR_PALETTE = ["#fdda24", "#f2f0e9", "#0b0b0b", "#2b2b29"] as const;

const SHAPES: readonly TileShape[] = ["quarter", "half", "dot", "wedge", "block", "ring"];

/** FNV-1a over the string, then mulberry32: a small, stable stream of numbers per address. */
function stream(seed: string): () => number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(list: readonly T[], r: number): T {
  // r is in [0, 1), so the index is always inside the list.
  return list[Math.floor(r * list.length)] as T;
}

/**
 * Nine tiles, row by row. Every board carries yellow: at least one tile has a
 * yellow ground or shape, and a tile's shape never matches its ground.
 */
export function avatarTiles(pubkey: string): AvatarTile[] {
  const next = stream(pubkey);
  const tiles: AvatarTile[] = Array.from({ length: 9 }, () => {
    const ground = pick(AVATAR_PALETTE, next());
    const inks = AVATAR_PALETTE.filter((c) => c !== ground);
    return { shape: pick(SHAPES, next()), turn: Math.floor(next() * 4), ground, ink: pick(inks, next()) };
  });
  const yellow = AVATAR_PALETTE[0];
  if (!tiles.some((t) => t.ground === yellow || t.ink === yellow)) {
    const i = Math.floor(next() * tiles.length);
    const t = tiles[i];
    // No ground is yellow here, so a yellow shape never matches its ground.
    if (t) tiles[i] = { ...t, ink: yellow };
  }
  return tiles;
}
