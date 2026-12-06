/** Tiny software rasterizer (RGBA, anti-aliased shapes, 5x7 bitmap text). Pure JS, used for icons and mock frames. */

export type Color = readonly [number, number, number] | readonly [number, number, number, number];
type Paint = Color | ((x: number, y: number) => Color);
type Sdf = (x: number, y: number) => number;

export function hex(value: string): [number, number, number] {
  const v = value.replace('#', '');
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

export function mix(a: Color, b: Color, t: number): [number, number, number] {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

// Classic 5x7 font, one byte per column, bit 0 = top row. Printable ASCII 0x20..0x5F (lowercase is drawn as uppercase).
const FONT =
  '0000000000 00005f0000 0007000700 147f147f14 242a7f2a12 2313086462 3649562050 0008070300 001c224100 0041221c00 ' +
  '2a1c7f1c2a 08083e0808 0080703000 0808080808 0000606000 2010080402 3e5149453e 00427f4000 7249494946 2141494d33 ' +
  '1814127f10 2745454539 3c4a494931 4121110907 3649494936 464949291e 0000140000 0040340000 0008142241 1414141414 ' +
  '0041221408 0201590906 3e415d594e 7c1211127c 7f49494936 3e41414122 7f4141413e 7f49494941 7f09090901 3e41415173 ' +
  '7f0808087f 00417f4100 2040413f01 7f08142241 7f40404040 7f021c027f 7f0408107f 3e4141413e 7f09090906 3e4151215e ' +
  '7f09192946 2649494932 03017f0103 3f4040403f 1f2040201f 3f4038403f 6314081463 0304780403 6159494d43 007f414141 ' +
  '0204081020 004141417f 0402010204 4040404040';

const GLYPHS: number[][] = FONT.split(' ').map((g) => {
  const cols: number[] = [];
  for (let i = 0; i < g.length; i += 2) cols.push(parseInt(g.slice(i, i + 2), 16));
  return cols;
});

export class Raster {
  readonly data: Uint8Array;

  constructor(
    readonly width: number,
    readonly height: number,
    background: Color = [0, 0, 0, 0],
  ) {
    this.data = new Uint8Array(width * height * 4);
    this.clear(background);
  }

  clear(color: Color): void {
    const [r, g, b, a = 255] = color;
    for (let i = 0; i < this.data.length; i += 4) {
      this.data[i] = r;
      this.data[i + 1] = g;
      this.data[i + 2] = b;
      this.data[i + 3] = a;
    }
  }

  /** Source-over blend of `color` weighted by `coverage` (0..1). */
  private put(x: number, y: number, color: Color, coverage: number): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || coverage <= 0) return;
    const i = (y * this.width + x) * 4;
    const sa = ((color[3] ?? 255) / 255) * Math.min(1, coverage);
    const da = (this.data[i + 3] ?? 0) / 255;
    const oa = sa + da * (1 - sa);
    if (oa <= 0) return;
    for (let c = 0; c < 3; c++) {
      const s = color[c] ?? 0;
      const d = this.data[i + c] ?? 0;
      this.data[i + c] = Math.round((s * sa + d * da * (1 - sa)) / oa);
    }
    this.data[i + 3] = Math.round(oa * 255);
  }

  shape(bounds: { x0: number; y0: number; x1: number; y1: number }, sdf: Sdf, paint: Paint): void {
    const x0 = Math.max(0, Math.floor(bounds.x0) - 1);
    const y0 = Math.max(0, Math.floor(bounds.y0) - 1);
    const x1 = Math.min(this.width - 1, Math.ceil(bounds.x1) + 1);
    const y1 = Math.min(this.height - 1, Math.ceil(bounds.y1) + 1);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = sdf(x + 0.5, y + 0.5);
        const coverage = Math.max(0, Math.min(1, 0.5 - d));
        if (coverage > 0) this.put(x, y, typeof paint === 'function' ? paint(x, y) : paint, coverage);
      }
    }
  }

  rect(x: number, y: number, w: number, h: number, color: Color): void {
    const xa = Math.max(0, Math.round(x));
    const ya = Math.max(0, Math.round(y));
    const xb = Math.min(this.width, Math.round(x + w));
    const yb = Math.min(this.height, Math.round(y + h));
    const opaque = (color[3] ?? 255) === 255;
    for (let py = ya; py < yb; py++) {
      for (let px = xa; px < xb; px++) {
        if (opaque) {
          const i = (py * this.width + px) * 4;
          this.data[i] = color[0];
          this.data[i + 1] = color[1];
          this.data[i + 2] = color[2];
          this.data[i + 3] = 255;
        } else {
          this.put(px, py, color, 1);
        }
      }
    }
  }

  private roundRectSdf(x: number, y: number, w: number, h: number, r: number): Sdf {
    const cx = x + w / 2;
    const cy = y + h / 2;
    const hx = w / 2 - r;
    const hy = h / 2 - r;
    return (px, py) => {
      const qx = Math.abs(px - cx) - hx;
      const qy = Math.abs(py - cy) - hy;
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
    };
  }

  roundRect(x: number, y: number, w: number, h: number, r: number, paint: Paint): void {
    this.shape({ x0: x, y0: y, x1: x + w, y1: y + h }, this.roundRectSdf(x, y, w, h, Math.min(r, w / 2, h / 2)), paint);
  }

  strokeRoundRect(x: number, y: number, w: number, h: number, r: number, thickness: number, paint: Paint): void {
    const outer = this.roundRectSdf(x, y, w, h, Math.min(r, w / 2, h / 2));
    this.shape(
      { x0: x, y0: y, x1: x + w, y1: y + h },
      (px, py) => Math.abs(outer(px, py) + thickness / 2) - thickness / 2,
      paint,
    );
  }

  circle(cx: number, cy: number, r: number, paint: Paint): void {
    this.shape({ x0: cx - r, y0: cy - r, x1: cx + r, y1: cy + r }, (x, y) => Math.hypot(x - cx, y - cy) - r, paint);
  }

  capsule(x1: number, y1: number, x2: number, y2: number, r: number, paint: Paint): void {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1;
    this.shape(
      { x0: Math.min(x1, x2) - r, y0: Math.min(y1, y2) - r, x1: Math.max(x1, x2) + r, y1: Math.max(y1, y2) + r },
      (x, y) => {
        const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2));
        return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy)) - r;
      },
      paint,
    );
  }

  /** 4x4 supersampled polygon fill (even-odd). */
  polygon(points: readonly (readonly [number, number])[], paint: Paint): void {
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    const x0 = Math.floor(Math.min(...xs));
    const x1 = Math.ceil(Math.max(...xs));
    const y0 = Math.floor(Math.min(...ys));
    const y1 = Math.ceil(Math.max(...ys));
    const inside = (px: number, py: number): boolean => {
      let hit = false;
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const a = points[i];
        const b = points[j];
        if (!a || !b) continue;
        if (a[1] > py !== b[1] > py && px < ((b[0] - a[0]) * (py - a[1])) / (b[1] - a[1]) + a[0]) hit = !hit;
      }
      return hit;
    };
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        let n = 0;
        for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) if (inside(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4)) n++;
        if (n > 0) this.put(x, y, typeof paint === 'function' ? paint(x, y) : paint, n / 16);
      }
    }
  }

  textWidth(text: string, scale = 1): number {
    return text.length * 6 * scale - scale;
  }

  text(x: number, y: number, text: string, color: Color, scale = 1): void {
    let cx = Math.round(x);
    for (const ch of text.toUpperCase()) {
      const code = ch.charCodeAt(0) - 0x20;
      const glyph = GLYPHS[code >= 0 && code < GLYPHS.length ? code : 31];
      if (glyph) {
        for (let col = 0; col < 5; col++) {
          const bits = glyph[col] ?? 0;
          for (let row = 0; row < 7; row++) {
            if (bits & (1 << row)) this.rect(cx + col * scale, Math.round(y) + row * scale, scale, scale, color);
          }
        }
      }
      cx += 6 * scale;
    }
  }
}
