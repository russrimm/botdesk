/** Interaction lab: pages that make mouse, keyboard, dialog, download, new-tab and upload behavior observable. */
import { DEMO_LAYOUT } from './layout';
import { at, esc, shell } from './html';

const logScript = (maxLines: number): string => `
const log = document.getElementById('log');
const MAX_LINES = ${maxLines};
function add(line) {
  const lines = (log.textContent + line).split('\\n').filter(Boolean);
  log.textContent = lines.slice(-MAX_LINES).join('\\n') + '\\n';
}
function flags(e) { return 'ctrl=' + Number(e.ctrlKey) + ' shift=' + Number(e.shiftKey) + ' alt=' + Number(e.altKey) + ' meta=' + Number(e.metaKey); }
`;

export function mousePage(brand: string): string {
  const m = DEMO_LAYOUT.mouse;
  return shell(
    `${brand} mouse lab`,
    `<h1 style="position:absolute;left:100px;top:60px">Mouse lab</h1>
<div id="target" ${at(m.target, 'background:#cfe3ff;border:2px solid #0b5fff;padding:8px')}>Click target</div>
<div id="drag-handle" ${at(m.dragHandle, 'background:#ffd166;cursor:grab;user-select:none;padding:8px')}>Drag me</div>
<div id="drop-zone" ${at(m.dropZone, 'background:#d8f5d0;border:2px dashed #2e7d32;padding:8px')}>Drop zone</div>
<div id="scroller" ${at(m.scroller, 'overflow:auto;border:1px solid #888;background:#fff')}><div style="height:2000px;padding:8px">Scroll content</div></div>
<div id="scroll-pos" style="position:absolute;left:520px;top:420px">scrollTop=0</div>
<pre id="log" ${at({ left: 100, top: 640, width: 1000, height: 150 }, 'overflow:auto')} aria-label="Event log"></pre>
<script>
${logScript(80)}
const target = document.getElementById('target');
for (const type of ['click', 'dblclick', 'contextmenu', 'mousedown', 'mouseup']) {
  target.addEventListener(type, (e) => {
    if (type === 'contextmenu') e.preventDefault();
    add(type + ' button=' + e.button + ' x=' + e.clientX + ' y=' + e.clientY + ' ' + flags(e));
  });
}
target.addEventListener('wheel', (e) => add('wheel dx=' + e.deltaX + ' dy=' + e.deltaY), { passive: true });
const handle = document.getElementById('drag-handle');
const drop = document.getElementById('drop-zone');
let dragging = false;
let moves = 0;
handle.addEventListener('mousedown', (e) => { dragging = true; moves = 0; add('drag-start x=' + e.clientX + ' y=' + e.clientY); });
document.addEventListener('mousemove', () => { if (dragging) moves += 1; });
document.addEventListener('mouseup', (e) => {
  if (!dragging) return;
  dragging = false;
  add('drag-end x=' + e.clientX + ' y=' + e.clientY + ' moves=' + moves);
  const r = drop.getBoundingClientRect();
  if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) add('dropped');
});
const scroller = document.getElementById('scroller');
scroller.addEventListener('scroll', () => { document.getElementById('scroll-pos').textContent = 'scrollTop=' + scroller.scrollTop; });
</script>`,
  );
}

export function keysPage(brand: string): string {
  const k = DEMO_LAYOUT.keys;
  return shell(
    `${brand} keyboard lab`,
    `<h1 style="position:absolute;left:100px;top:60px">Keyboard lab</h1>
<textarea id="notes" aria-label="Notes" ${at(k.textarea)}></textarea>
<pre id="value" ${at({ left: 640, top: 150, width: 600, height: 160 })} aria-label="Notes value"></pre>
<pre id="log" ${at({ left: 100, top: 330, width: 1000, height: 400 }, 'overflow:auto')} aria-label="Key log"></pre>
<script>
${logScript(60)}
document.getElementById('notes').addEventListener('input', (e) => {
  document.getElementById('value').textContent = e.target.value.split('\\n').join('\u23ce');
});
document.addEventListener('keydown', (e) => {
  add('keydown key=' + JSON.stringify(e.key) + ' code=' + e.code + ' ' + flags(e));
});
document.addEventListener('keyup', (e) => {
  add('keyup key=' + JSON.stringify(e.key) + ' ' + flags(e));
});
</script>`,
  );
}

export function dialogPage(brand: string): string {
  const d = DEMO_LAYOUT.dialog;
  return shell(
    `${brand} dialogs`,
    `<h1 style="position:absolute;left:100px;top:60px">Dialogs</h1>
<button id="alert-btn" ${at(d.alertButton)} onclick="alert('Hello from the demo site'); document.getElementById('result').textContent = 'alert dismissed'">Show alert</button>
<button id="confirm-btn" ${at(d.confirmButton)} onclick="document.getElementById('result').textContent = confirm('Really proceed?') ? 'confirmed' : 'cancelled'">Ask to confirm</button>
<div id="result" role="status" ${at(d.result)}></div>`,
  );
}

export function downloadPage(brand: string): string {
  return shell(
    `${brand} downloads`,
    `<h1 style="position:absolute;left:100px;top:60px">Downloads</h1>
<a id="download-link" href="/extras/report.txt" download ${at(DEMO_LAYOUT.download.link, 'display:block')}>Download report</a>`,
  );
}

export const DEMO_REPORT_TEXT = 'Quarterly report\nRevenue: 42\n';

export function popupPage(brand: string): string {
  return shell(
    `${brand} new tabs`,
    `<h1 style="position:absolute;left:100px;top:60px">New tabs</h1>
<a id="popup-link" href="/extras/popup-target" target="_blank" ${at(DEMO_LAYOUT.popup.link, 'display:block')}>Open in a new tab</a>`,
  );
}

export function popupTargetPage(brand: string): string {
  return shell(
    `${brand} popup target`,
    `<div class="page"><h1>Popup target</h1><p id="note">You opened this page in a new tab.</p></div>`,
  );
}

export function uploadPage(brand: string): string {
  const u = DEMO_LAYOUT.upload;
  return shell(
    `${brand} upload`,
    `<h1 style="position:absolute;left:100px;top:60px">Upload</h1>
<input id="file" name="upload" type="file" aria-label="Choose a file" ${at(u.input)}>
<div id="result" role="status" ${at(u.result)}>No file selected</div>
<script>
document.getElementById('file').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files);
  const parts = await Promise.all(files.map(async (f) => f.name + ' (' + f.size + ' bytes, ' + (f.type || 'unknown type') + '): ' + (await f.text()).slice(0, 80)));
  document.getElementById('result').textContent = 'Selected: ' + parts.join(' | ');
});
</script>`,
  );
}

export function formPage(brand: string): string {
  return shell(
    `${brand} form lab`,
    `<div class="page">
<h1>Form lab</h1>
<p><label for="plan">Plan</label>
<select id="plan" name="plan"><option value="basic">Basic</option><option value="pro">Pro</option><option value="team">Team</option></select></p>
<div id="plan-status" role="status">plan=basic</div>
<p><div id="hover-target" tabindex="0" style="display:inline-block;padding:8px;border:1px solid #888">Hover me</div></p>
<div id="hover-status" role="status">idle</div>
<form id="search-form">
<p><label for="query">Search</label> <input id="query" name="query" type="text"> <button type="submit">Search</button></p>
</form>
<div id="submitted" role="status"></div>
<div id="storage-status" role="status"></div>
<div id="loading">Loading...</div>
<div id="ready" hidden>Content ready</div>
</div>
<script>
const previousCookie = (document.cookie.match(/(?:^|; )prefs=([^;]*)/) || [])[1] || 'none';
const previousLocal = localStorage.getItem('visited') || 'none';
document.getElementById('storage-status').textContent = 'cookie=' + previousCookie + ' local=' + previousLocal;
document.cookie = 'prefs=dark; max-age=86400; path=/';
localStorage.setItem('visited', 'yes');
document.getElementById('plan').addEventListener('change', (e) => { document.getElementById('plan-status').textContent = 'plan=' + e.target.value; });
const hover = document.getElementById('hover-target');
hover.addEventListener('mouseenter', () => { document.getElementById('hover-status').textContent = 'hovered'; });
document.getElementById('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  document.getElementById('submitted').textContent = 'Submitted: ' + document.getElementById('query').value;
});
setTimeout(() => {
  document.getElementById('loading').remove();
  document.getElementById('ready').hidden = false;
}, 400);
</script>`,
  );
}

export function probePage(brand: string, params: { fetch?: string; ws?: string; img?: string; delay?: number }): string {
  return shell(
    `${brand} network probe`,
    `<div class="page">
<h1>Network probe</h1>
<div id="fetch-result" role="status">${params.fetch ? 'pending' : 'not requested'}</div>
<div id="ws-result" role="status">${params.ws ? 'pending' : 'not requested'}</div>
${params.img ? `<img id="probe-img" src="${esc(params.img)}" alt="probe image" width="8" height="8">` : ''}
</div>
<script>
const fetchTarget = ${JSON.stringify(params.fetch ?? '').replace(/</g, '\\u003c')};
const wsTarget = ${JSON.stringify(params.ws ?? '').replace(/</g, '\\u003c')};
const delayMs = ${Math.max(0, Math.min(5000, Math.round(params.delay ?? 0)))};
setTimeout(() => {
  if (fetchTarget) {
    fetch(fetchTarget, { mode: 'no-cors' })
      .then((r) => { document.getElementById('fetch-result').textContent = 'fetched: ' + r.type; })
      .catch((e) => { document.getElementById('fetch-result').textContent = 'failed: ' + e.message; });
  }
  if (wsTarget) {
    const ws = new WebSocket(wsTarget);
    const out = document.getElementById('ws-result');
    ws.onmessage = (m) => { out.textContent = 'message: ' + m.data; };
    ws.onerror = () => { if (out.textContent === 'pending') out.textContent = 'error'; };
    ws.onclose = (e) => { if (out.textContent === 'pending' || out.textContent === 'error') out.textContent = 'closed: ' + e.code; };
  }
}, delayMs);
</script>`,
  );
}

/** A page whose only content is an iframe on `src` (any URL, any origin). */
export function frameHostPage(brand: string, src: string): string {
  return shell(
    `${brand} frame host`,
    `<div class="page"><h1>Frame host</h1><iframe id="inner" title="Inner frame" src="${esc(src)}" width="700" height="300" style="border:1px solid #ccd3dc"></iframe></div>`,
  );
}

/** A same-origin iframe with a button inside, at a fixed position. */
export function sameOriginFramePage(brand: string): string {
  return shell(
    `${brand} same-origin frame`,
    `<h1 style="position:absolute;left:100px;top:60px">Same-origin frame</h1>
<iframe id="inner" title="Same-origin frame" src="/extras/frame-inner" ${at(DEMO_LAYOUT.frame.iframe, 'border:0;background:#fff')}></iframe>`,
  );
}

export function frameInnerPage(brand: string): string {
  const inner = { left: 20, top: 20, width: 200, height: 40 };
  return shell(
    `${brand} frame content`,
    `<button id="inner-button" type="button" ${at(inner)}>Inner button</button>`,
  );
}

export function notFoundPage(path: string): string {
  return shell('Not found', `<div class="page"><h1>Not found</h1><p>No page at <code>${esc(path)}</code>.</p></div>`);
}



