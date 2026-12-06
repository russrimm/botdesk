export interface Size {
  width: number;
  height: number;
}

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

/**
 * Map a client-space point to frame pixels. The canvas is scaled by CSS, so coordinates are
 * proportional to the element rect. Points outside the rect are clamped unless `clampToFrame` is false.
 */
export function toFrameCoords(point: Point, rect: RectLike, frame: Size, clampToFrame = true): Point | null {
  if (rect.width <= 0 || rect.height <= 0 || frame.width <= 0 || frame.height <= 0) return null;
  const nx = (point.x - rect.left) / rect.width;
  const ny = (point.y - rect.top) / rect.height;
  if (!clampToFrame && (nx < 0 || nx > 1 || ny < 0 || ny > 1)) return null;
  return {
    x: clamp(Math.floor(nx * frame.width), 0, frame.width - 1),
    y: clamp(Math.floor(ny * frame.height), 0, frame.height - 1),
  };
}

/** PNG frames start with 0x89 'P' 'N' 'G'; everything else is treated as JPEG. */
export function sniffImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' {
  return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 ? 'image/png' : 'image/jpeg';
}
