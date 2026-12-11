import { cx } from "@/components/ui/cx";
import { avatarTiles, type AvatarTile } from "@/lib/avatar";

/** One tile's shape in a 1 × 1 box, drawn before the tile is turned. */
function Shape({ tile }: { tile: AvatarTile }) {
  switch (tile.shape) {
    case "quarter":
      return <path d="M0 0H1A1 1 0 0 1 0 1Z" fill={tile.ink} />;
    case "half":
      return <path d="M0 1A0.5 0.5 0 0 1 1 1Z" fill={tile.ink} />;
    case "dot":
      return <circle cx="0.5" cy="0.5" r="0.3" fill={tile.ink} />;
    case "wedge":
      return <path d="M0 0H1L0 1Z" fill={tile.ink} />;
    case "block":
      return <path d="M0 0H1V0.5H0Z" fill={tile.ink} />;
    case "ring":
      return <circle cx="0.5" cy="0.5" r="0.29" fill="none" stroke={tile.ink} strokeWidth="0.16" />;
  }
}

/**
 * The wallet's avatar: its own board of nine Bauhaus tiles (lib/avatar), the
 * same on every page. Decorative: the name or address beside it says whose it
 * is. With `animate` the tiles pop in one after another, as the escrow slots
 * do; reduced motion shows them at once.
 */
export function Avatar({ pubkey, className, animate = false }: { pubkey: string; className?: string; animate?: boolean }) {
  const tiles = avatarTiles(pubkey);
  return (
    <span aria-hidden="true" className={cx("inline-block shrink-0 overflow-hidden bg-[#0b0b0b]", className)}>
      <svg viewBox="0 0 3 3" className="block size-full" focusable="false">
        {tiles.map((t, i) => (
          <g key={i} transform={`translate(${i % 3} ${Math.floor(i / 3)})`}>
            <g className={cx(animate && "origin-center animate-pop [transform-box:fill-box]")} style={animate ? { animationDelay: `${120 + i * 45}ms` } : undefined}>
              {/* A hair wider than the tile, so no seam shows between neighbours at any size. */}
              <rect x="-0.005" y="-0.005" width="1.01" height="1.01" fill={t.ground} />
              <g transform={`rotate(${t.turn * 90} 0.5 0.5)`}>
                <Shape tile={t} />
              </g>
            </g>
          </g>
        ))}
      </svg>
    </span>
  );
}
