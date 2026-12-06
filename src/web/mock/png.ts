import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Dependency-free PNG encoder (8-bit RGB or RGBA, filter 0). Used for synthetic frames and icons. */
export function encodePng(
  width: number,
  height: number,
  rgba: Uint8Array,
  opts: { alpha?: boolean; level?: number } = {},
): Buffer {
  const alpha = opts.alpha ?? true;
  const channels = alpha ? 4 : 3;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0;
    if (alpha) {
      raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), row + 1);
    } else {
      let o = row + 1;
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        raw[o++] = rgba[i] ?? 0;
        raw[o++] = rgba[i + 1] ?? 0;
        raw[o++] = rgba[i + 2] ?? 0;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = alpha ? 6 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: opts.level ?? 3 })),
    chunk('IEND', new Uint8Array(0)),
  ]);
}
