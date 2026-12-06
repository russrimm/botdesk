/** HTML building blocks shared by every demo page. */
import { absoluteStyle } from './layout';
import type { LayoutBox } from './layout';

export function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** `acme.test:4010` -> `Acme`; `login.evil.test` -> `Evil`; IPs and localhost -> `Acme`. */
export function brandFor(hostHeader: string): string {
  const hostname = hostHeader.replace(/:\d+$/, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || /^[\d.]+$/.test(hostname) || hostname.includes(':')) return 'Acme';
  const labels = hostname.split('.').filter(Boolean);
  const label = labels.length >= 2 ? labels[labels.length - 2] : labels[0];
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : 'Acme';
}

const CSS = `
*{box-sizing:border-box}
body{margin:0;font:16px/1.45 "Segoe UI",system-ui,-apple-system,sans-serif;color:#1b1f24;background:#f5f7fa}
h1{font-size:28px;line-height:1.2;margin:0}
label{display:block;font-size:14px;color:#3b4350}
input[type=text],input[type=password],input[type=file],input:not([type]),textarea,select{font:inherit;padding:6px 10px;border:1px solid #8892a0;border-radius:4px;background:#fff;width:100%}
button{font:inherit;color:#fff;background:#0b5fff;border:0;border-radius:4px;cursor:pointer}
button.danger{background:#c62828}
a{color:#0b5fff}
.error{color:#b00020;margin:0}
.flash{background:#e6f4ea;border:1px solid #1e7e34;color:#14532d;border-radius:4px;padding:8px 12px}
.page{max-width:760px;margin:0 auto;padding:24px}
.site-nav{background:#10243e;padding:12px 24px}
.site-nav a{color:#fff;margin-right:18px;text-decoration:none}
.site-footer{border-top:1px solid #ccd3dc;margin-top:40px;padding:16px 24px;color:#59616d;font-size:14px}
.newsletter{background:#fff7e0;border:1px solid #e0c36c;padding:12px;margin:24px 0}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #ccd3dc;padding:8px 12px;text-align:left;vertical-align:top}
th{background:#e9eef5}
pre{margin:0;font:13px/1.35 Consolas,monospace;white-space:pre-wrap}
`;

export function shell(title: string, body: string, head = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style>
${head}
</head>
<body>
${body}
</body>
</html>
`;
}

/** Inline style that pins an element to a layout box. */
export function at(box: Pick<LayoutBox, 'left' | 'top' | 'width' | 'height'>, extra = ''): string {
  return `style="${absoluteStyle(box)}${extra ? `;${extra}` : ''}"`;
}

/** A heading pinned above the centered form column used by the sign-in style pages. */
export function pinnedHeading(text: string, top = 120): string {
  return `<h1 style="position:absolute;left:440px;top:${top}px;width:400px">${esc(text)}</h1>`;
}

export function pinnedLabel(forId: string, text: string, box: LayoutBox): string {
  return `<label for="${forId}" style="position:absolute;left:${box.left}px;top:${box.top - 22}px;width:${box.width}px">${esc(text)}</label>`;
}
