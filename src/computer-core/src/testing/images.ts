/**
 * Tiny, deterministic, valid images for fake frames. No browser involved.
 *  - PNG: 8x8 solid color with a tEXt chunk carrying a label.
 *  - JPEG: a real 8x8 baseline JPEG with a COM segment carrying a label (decoders ignore it).
 */
import { crc32, deflateSync } from 'node:zlib';

const JPEG_8X8 = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAL/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJANjn//2Q==',
  'base64',
);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXT_PREFIX = 'tEXtComment\0';

function chunk(type: string, data: Buffer): Buffer {
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, checksum]);
}

/** A valid 8x8 RGB PNG whose `Comment` text chunk is `label`. */
export function fakePng(label: string, rgb: readonly [number, number, number] = [59, 130, 246]): Uint8Array {
  const size = 8;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // color type: RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => rgb).flat())]);
  const pixels = Buffer.concat(Array.from({ length: size }, () => row));
  return new Uint8Array(
    Buffer.concat([
      PNG_SIGNATURE,
      chunk('IHDR', header),
      chunk('tEXt', Buffer.concat([Buffer.from('Comment\0', 'latin1'), Buffer.from(label.slice(0, 500), 'latin1')])),
      chunk('IDAT', deflateSync(pixels)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

/** A valid 8x8 JPEG with a COM segment `label` right after the start-of-image marker. */
export function fakeJpeg(label: string): Uint8Array {
  const text = Buffer.from(label.slice(0, 500), 'latin1');
  const length = Buffer.alloc(2);
  length.writeUInt16BE(text.length + 2);
  return new Uint8Array(
    Buffer.concat([JPEG_8X8.subarray(0, 2), Buffer.from([0xff, 0xfe]), length, text, JPEG_8X8.subarray(2)]),
  );
}

/** The label embedded by `fakePng` / `fakeJpeg`, or undefined for other data. */
export function fakeImageLabel(data: Uint8Array): string | undefined {
  const buf = Buffer.from(data);
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const marker = buf.indexOf(TEXT_PREFIX, 8, 'latin1');
    if (marker < 0) return undefined;
    const length = buf.readUInt32BE(marker - 4);
    // chunk data = "Comment\0" + label; `marker` points at the chunk type
    return buf.subarray(marker + TEXT_PREFIX.length, marker + 4 + length).toString('latin1');
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[3] === 0xfe) {
    const length = buf.readUInt16BE(4);
    return buf.subarray(6, 4 + length).toString('latin1');
  }
  return undefined;
}
