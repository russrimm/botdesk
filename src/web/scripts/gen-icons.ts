/**
 * Generates the PWA icons (PNG + SVG) from one vector description. Run: npm run icons -w @botdesk/web
 * The mark is a monitor with a pointer: "a teammate with a computer".
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from '../mock/png';
import { Raster, mix, type Color } from '../mock/raster';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
mkdirSync(join(root, 'icons'), { recursive: true });

const TOP: Color = [20, 160, 148];
const BOTTOM: Color = [8, 92, 85];
const WHITE: Color = [255, 255, 255];
const ARROW: [number, number][] = [
  [0, 0],
  [0, 92],
  [26, 68],
  [44, 110],
  [66, 100],
  [48, 60],
  [84, 60],
];

interface Options {
  size: number;
  /** Rounded tile with transparent corners; false = full bleed (maskable / apple-touch). */
  rounded: boolean;
  /** 1 = glyph as designed on the 512 grid. Maskable icons use a smaller glyph to stay in the safe zone. */
  glyphScale: number;
  /** White glyph on transparent (notification badge). */
  mono?: boolean;
}

function render({ size, rounded, glyphScale, mono }: Options): Buffer {
  const k = size / 512;
  const img = new Raster(size, size);
  if (!mono) {
    const paint = (x: number, y: number): Color => mix(TOP, BOTTOM, Math.min(1, (x + y) / (2 * size)));
    img.roundRect(0, 0, size, size, rounded ? 112 * k : 0, paint);
  }
  const s = glyphScale * k;
  // Map a coordinate on the 512 design grid to pixels, scaling about the icon center.
  const p = (v: number): number => 256 * k + (v - 256) * s;
  img.strokeRoundRect(p(108), p(116), 296 * s, 212 * s, 40 * s, 26 * s, WHITE);
  img.capsule(p(256), p(328), p(256), p(372), 13 * s, WHITE);
  img.capsule(p(188), p(386), p(324), p(386), 13 * s, WHITE);
  img.polygon(
    ARROW.map(([x, y]) => [p(214 + x), p(170 + y)] as const),
    WHITE,
  );
  return encodePng(size, size, img.data, { alpha: rounded || Boolean(mono) });
}

function write(name: string, data: Buffer | string): void {
  writeFileSync(join(root, name), data);
  console.log(`wrote public/${name}`);
}

write('icons/icon-192.png', render({ size: 192, rounded: true, glyphScale: 1 }));
write('icons/icon-512.png', render({ size: 512, rounded: true, glyphScale: 1 }));
write('icons/maskable-512.png', render({ size: 512, rounded: false, glyphScale: 0.74 }));
write('icons/apple-touch-icon.png', render({ size: 180, rounded: false, glyphScale: 0.86 }));
write('icons/badge-72.png', render({ size: 72, rounded: false, glyphScale: 0.96, mono: true }));

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="BotDesk">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#14A094"/>
      <stop offset="1" stop-color="#085C55"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#g)"/>
  <rect x="121" y="129" width="270" height="186" rx="27" fill="none" stroke="#fff" stroke-width="26"/>
  <path d="M256 328v44M188 386h136" stroke="#fff" stroke-width="26" stroke-linecap="round" fill="none"/>
  <polygon fill="#fff" points="${ARROW.map(([x, y]) => `${214 + x},${170 + y}`).join(' ')}"/>
</svg>
`;
write('icons/icon.svg', svg);
write('favicon.svg', svg);
