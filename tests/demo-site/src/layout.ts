/**
 * Fixed pixel layout of the pages that pixel-mode tests drive. Elements are absolutely positioned from the
 * top-left corner, so the coordinates hold for any viewport at least 900 x 700 CSS pixels.
 * `x`/`y` are the element's center, i.e. where a click should land.
 */
export interface LayoutBox {
  left: number;
  top: number;
  width: number;
  height: number;
  x: number;
  y: number;
}

function box(left: number, top: number, width: number, height: number): LayoutBox {
  return { left, top, width, height, x: left + width / 2, y: top + height / 2 };
}

export const DEMO_LAYOUT = {
  login: {
    username: box(440, 230, 400, 36),
    password: box(440, 300, 400, 36),
    submit: box(440, 360, 400, 40),
  },
  mfa: {
    code: box(440, 230, 400, 36),
    submit: box(440, 290, 400, 40),
  },
  dashboard: {
    sendReport: box(440, 200, 400, 44),
    deleteAccount: box(440, 270, 400, 44),
    securityLink: box(440, 340, 400, 28),
  },
  security: {
    disableTwoFactor: box(440, 200, 400, 44),
  },
  verify: {
    code: box(440, 230, 400, 36),
    submit: box(440, 290, 400, 40),
  },
  /** `/extras/mouse`: an interactive target, a drag handle and a scroll area. */
  mouse: {
    target: box(100, 150, 300, 200),
    dragHandle: box(500, 150, 80, 80),
    dropZone: box(700, 150, 200, 200),
    scroller: box(100, 420, 400, 200),
  },
  /** `/extras/keys`: a text area that logs key events. */
  keys: {
    textarea: box(100, 150, 500, 160),
  },
  /** `/extras/dialog`: buttons that open an alert and a confirm dialog. */
  dialog: {
    alertButton: box(100, 150, 200, 40),
    confirmButton: box(100, 210, 200, 40),
    result: box(100, 270, 400, 30),
  },
  /** `/extras/download` and `/extras/popup`: a download link and a target=_blank link. */
  download: { link: box(100, 150, 220, 30) },
  popup: { link: box(100, 150, 220, 30) },
  /** `/extras/upload`: a file input and a status line. */
  upload: {
    input: box(100, 150, 320, 40),
    result: box(100, 210, 700, 30),
  },
  /** `/extras/frame`: a same-origin iframe (no border) containing a button 20px in from its corner. */
  frame: {
    iframe: box(100, 150, 400, 200),
    innerButton: box(120, 170, 200, 40),
  },
} as const;

export function absoluteStyle(b: Pick<LayoutBox, 'left' | 'top' | 'width' | 'height'>): string {
  return `position:absolute;left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${b.height}px;box-sizing:border-box`;
}
