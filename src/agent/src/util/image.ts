import type { Frame } from '@botdesk/shared';

/** `data:` URL for a frame, ready for `input_image.image_url` / `computer_screenshot.image_url`. */
export function frameToDataUrl(frame: Pick<Frame, 'mime' | 'data'>): string {
  const bytes = frame.data;
  return `data:${frame.mime};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}`;
}
