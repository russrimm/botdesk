import type { HumanInputEvent, Id, ScreenController, ScreenSocketClientMessage, ScreenSocketServerMessage } from '@botdesk/shared';
import { encodePng } from './png';
import { Raster, hex, type Color } from './raster';
import type { MockHub } from './state';

export type Variant = 'results' | 'product' | 'cart' | 'captcha' | 'bank' | 'mail';

interface Sim {
  id: Id;
  variant: Variant;
  accent: Color;
  botName: string;
  controller: ScreenController;
  human: { x: number; y: number };
  agent: { x: number; y: number };
  typed: string;
  scrollY: number;
  ripple?: { x: number; y: number; at: number; human: boolean };
  hud: string;
  hudAt: number;
  task?: { startedAt: number };
  watchers: Set<Watcher>;
}

export interface Watcher {
  send(data: string | Buffer, binary: boolean): void;
  fps: number;
  lastSent: number;
}

const W = 800;
const H = 500;
const INK: Color = hex('#1F1D19');
const MUTED: Color = hex('#6B655A');
const PAPER: Color = hex('#FBF8F2');
const LINE: Color = hex('#E4DED4');
const SOFT: Color = hex('#EFEAE0');

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

function arrow(img: Raster, x: number, y: number, fill: Color): void {
  const shape: [number, number][] = [[0, 0], [0, 17], [4.5, 13], [8, 20.5], [11, 19], [7.5, 12], [13, 12]];
  img.polygon(shape.map(([px, py]) => [x + px + 1, y + py + 1] as const), [0, 0, 0, 70]);
  img.polygon(shape.map(([px, py]) => [x + px, y + py] as const), [255, 255, 255]);
  img.polygon(shape.map(([px, py]) => [x + 1.6 + px * 0.82, y + 1.6 + py * 0.82] as const), fill);
}

function label(img: Raster, x: number, y: number, text: string, bg: Color): void {
  const w = img.textWidth(text, 1) + 12;
  img.roundRect(x, y, w, 16, 8, bg);
  img.text(x + 6, y + 5, text, [255, 255, 255], 1);
}

function chair(img: Raster, x: number, y: number, accent: Color): void {
  const dark: Color = [58, 62, 66];
  img.roundRect(x + 78, y + 22, 92, 112, 22, dark);
  img.roundRect(x + 88, y + 34, 72, 88, 14, [86, 92, 98]);
  img.roundRect(x + 66, y + 126, 130, 28, 12, dark);
  img.capsule(x + 130, y + 152, x + 130, y + 190, 6, [150, 150, 150]);
  img.capsule(x + 78, y + 196, x + 182, y + 196, 6, [150, 150, 150]);
  for (const cx of [78, 130, 182]) img.circle(x + cx, y + 204, 7, dark);
  img.circle(x + 20, y + 20, 6, accent);
}

function drawPage(img: Raster, sim: Sim, now: number): void {
  const accent = sim.accent;
  const off = -sim.scrollY;
  const top = 38;
  // Content area is drawn clipped by painting the chrome last.
  img.rect(0, top, W, H - top, PAPER);

  // Header
  img.rect(0, top + off, W, 56, [255, 255, 255]);
  img.rect(0, top + 56 + off, W, 1, LINE);
  const brand = sim.variant === 'bank' ? 'EXAMPLE BANK' : sim.variant === 'mail' ? 'EXAMPLE MAIL' : 'EXAMPLE SHOP';
  img.text(24, top + 18 + off, brand, accent, 3);
  const nav = sim.variant === 'bank' ? ['ACCOUNTS', 'STATEMENTS'] : sim.variant === 'mail' ? ['INBOX', 'SENT', 'DRAFTS'] : ['CHAIRS', 'DESKS', 'SALE'];
  let navX = 250;
  for (const item of nav) {
    img.text(navX, top + 22 + off, item, INK, 2);
    navX += img.textWidth(item, 2) + 28;
  }
  img.roundRect(W - 210, top + 12 + off, 186, 32, 16, SOFT);
  const query = sim.typed.length > 0 ? sim.typed : 'SEARCH';
  img.text(W - 198, top + 22 + off, query.slice(-13), sim.typed.length ? INK : MUTED, 2);
  if (Math.floor(now / 500) % 2 === 0 && sim.typed.length > 0) {
    img.rect(W - 198 + Math.min(13, sim.typed.length) * 12, top + 20 + off, 2, 18, accent);
  }

  const y0 = top + 76 + off;
  if (sim.variant === 'product' || sim.variant === 'results') {
    img.text(24, y0, 'HOME / CHAIRS / ERGONOMIC', MUTED, 1);
    if (sim.variant === 'results') {
      img.text(24, y0 + 22, 'RESULTS FOR AERON CHAIR', INK, 3);
      for (let i = 0; i < 6; i++) {
        const cx = 24 + (i % 3) * 252;
        const cy = y0 + 62 + Math.floor(i / 3) * 190;
        img.roundRect(cx, cy, 236, 176, 14, [255, 255, 255]);
        img.strokeRoundRect(cx, cy, 236, 176, 14, 1, LINE);
        img.roundRect(cx + 12, cy + 12, 212, 100, 10, SOFT);
        img.circle(cx + 118, cy + 62, 26, i === 0 ? accent : [200, 194, 182]);
        img.text(cx + 14, cy + 124, ['AERON B', 'ERGO PRO', 'TASK CHAIR', 'MESH LITE', 'EXEC LEATHER', 'STOOL'][i] ?? '', INK, 2);
        img.text(cx + 14, cy + 148, ['$1,245', '$1,289', '$310', '$240', '$899', '$129'][i] ?? '', accent, 2);
      }
    } else {
      img.roundRect(24, y0 + 22, 330, 252, 16, [255, 255, 255]);
      img.strokeRoundRect(24, y0 + 22, 330, 252, 16, 1, LINE);
      chair(img, 66, y0 + 36, accent);
      img.text(390, y0 + 26, 'AERON CHAIR', INK, 4);
      img.text(390, y0 + 66, 'SIZE B  GRAPHITE  MESH', MUTED, 2);
      img.text(390, y0 + 100, '$1,245.00', accent, 4);
      img.text(390, y0 + 142, 'FREE SHIPPING  12 YEAR WARRANTY', MUTED, 1);
      for (let i = 0; i < 5; i++) img.circle(396 + i * 18, y0 + 168, 6, i < 4 ? [233, 170, 40] : [220, 214, 202]);
      img.roundRect(390, y0 + 196, 190, 44, 22, accent);
      img.text(390 + 95 - img.textWidth('ADD TO CART', 2) / 2, y0 + 211, 'ADD TO CART', [255, 255, 255], 2);
      img.roundRect(594, y0 + 196, 150, 44, 22, [255, 255, 255]);
      img.strokeRoundRect(594, y0 + 196, 150, 44, 22, 2, accent);
      img.text(594 + 75 - img.textWidth('BUY NOW', 2) / 2, y0 + 211, 'BUY NOW', accent, 2);
      img.text(24, y0 + 304, 'CUSTOMER REVIEWS', INK, 2);
      for (let i = 0; i < 4; i++) {
        img.roundRect(24, y0 + 336 + i * 34, 300 + ((i * 97) % 280), 10, 5, LINE);
        img.roundRect(24, y0 + 352 + i * 34, 180 + ((i * 53) % 200), 8, 4, SOFT);
      }
    }
  } else if (sim.variant === 'cart') {
    img.text(24, y0, 'YOUR CART', INK, 4);
    img.roundRect(24, y0 + 44, 520, 96, 14, [255, 255, 255]);
    img.strokeRoundRect(24, y0 + 44, 520, 96, 14, 1, LINE);
    img.roundRect(40, y0 + 58, 96, 68, 10, SOFT);
    img.text(156, y0 + 62, 'AERON CHAIR  SIZE B', INK, 2);
    img.text(156, y0 + 92, 'QTY 1', MUTED, 2);
    img.text(440, y0 + 62, '$1,245.00', INK, 2);
    img.roundRect(568, y0 + 44, 208, 180, 14, [255, 255, 255]);
    img.strokeRoundRect(568, y0 + 44, 208, 180, 14, 1, LINE);
    img.text(584, y0 + 60, 'SUBTOTAL', MUTED, 1);
    img.text(690, y0 + 60, '$1,245.00', INK, 1);
    img.text(584, y0 + 82, 'SHIPPING', MUTED, 1);
    img.text(690, y0 + 82, 'FREE', INK, 1);
    img.text(584, y0 + 114, 'TOTAL', INK, 2);
    img.text(660, y0 + 114, '$1,245.00', accent, 2);
    img.roundRect(584, y0 + 160, 176, 42, 21, accent);
    img.text(584 + 88 - img.textWidth('PLACE ORDER', 2) / 2, y0 + 174, 'PLACE ORDER', [255, 255, 255], 2);
  } else if (sim.variant === 'captcha') {
    img.text(24, y0, 'ONE MORE STEP', INK, 4);
    img.text(24, y0 + 40, 'CONFIRM YOU ARE HUMAN TO CONTINUE', MUTED, 2);
    img.roundRect(24, y0 + 76, 330, 220, 12, [255, 255, 255]);
    img.strokeRoundRect(24, y0 + 76, 330, 220, 12, 1, LINE);
    img.roundRect(40, y0 + 96, 30, 30, 6, [255, 255, 255]);
    img.strokeRoundRect(40, y0 + 96, 30, 30, 6, 2, MUTED);
    img.text(84, y0 + 104, 'I AM NOT A ROBOT', INK, 2);
    for (let i = 0; i < 9; i++) {
      img.roundRect(40 + (i % 3) * 100, y0 + 146 + Math.floor(i / 3) * 46, 94, 40, 6, i % 4 === 0 ? [196, 204, 190] : SOFT);
    }
  } else if (sim.variant === 'bank') {
    img.text(24, y0, 'STATEMENTS', INK, 4);
    img.roundRect(24, y0 + 44, 752, 260, 14, [255, 255, 255]);
    img.strokeRoundRect(24, y0 + 44, 752, 260, 14, 1, LINE);
    for (let i = 0; i < 6; i++) {
      const ry = y0 + 64 + i * 40;
      img.text(44, ry, ['NOV 2026', 'OCT 2026', 'SEP 2026', 'AUG 2026', 'JUL 2026', 'JUN 2026'][i] ?? '', INK, 2);
      img.text(330, ry, 'CHECKING 4471', MUTED, 2);
      img.roundRect(640, ry - 4, 112, 26, 13, i === 0 ? accent : SOFT);
      img.text(656, ry + 2, 'DOWNLOAD', i === 0 ? [255, 255, 255] : INK, 1);
      img.rect(44, ry + 24, 708, 1, LINE);
    }
  } else {
    img.text(24, y0, 'INBOX', INK, 4);
    for (let i = 0; i < 6; i++) {
      const ry = y0 + 44 + i * 52;
      img.roundRect(24, ry, 752, 44, 10, i === 0 ? [255, 255, 255] : PAPER);
      img.strokeRoundRect(24, ry, 752, 44, 10, 1, LINE);
      img.circle(52, ry + 22, 12, i === 2 ? accent : [200, 194, 182]);
      img.text(80, ry + 10, ['JAMIE MORGAN', 'ACME HOSTING', 'BANK ALERTS', 'CALENDAR', 'PAYROLL', 'NEWSLETTER'][i] ?? '', INK, 2);
      img.text(80, ry + 28, ['THURSDAY SYNC?', 'YOUR DECEMBER RECEIPT', 'VERIFY YOUR ACCOUNT', 'QUARTERLY PLANNING', 'PAY STUB', 'WEEKLY DIGEST'][i] ?? '', MUTED, 1);
    }
  }

  // Window chrome (always on top of scrolled content)
  img.rect(0, 0, W, top, hex('#E9E4DA'));
  [[16, '#E5675B'], [34, '#E8B84A'], [52, '#5CBF6B']].forEach(([x, c]) => img.circle(x as number, 19, 6, hex(c as string)));
  img.roundRect(80, 7, 640, 24, 12, [255, 255, 255]);
  img.text(96, 12, shorten(sim.id === 'scr_ledger' ? 'bank.example.com/statements' : sim.id === 'scr_ember' ? 'mail.example.com/inbox' : 'shop.example.com/aeron-chair', 48), MUTED, 2);
  const loading = sim.task ? (now % 1600) / 1600 : 1;
  img.rect(80, 36, Math.round(640 * loading), 2, accent);
}

const shorten = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function drawOverlay(img: Raster, sim: Sim, now: number): void {
  if (sim.ripple) {
    const age = (now - sim.ripple.at) / 700;
    if (age < 1) {
      const color = sim.ripple.human ? hex('#D9622B') : sim.accent;
      img.strokeRoundRect(sim.ripple.x - 8 - age * 24, sim.ripple.y - 8 - age * 24, 16 + age * 48, 16 + age * 48, 8 + age * 24, 3, [color[0], color[1], color[2], Math.round(220 * (1 - age))]);
    }
  }
  if (sim.task) {
    arrow(img, sim.agent.x, sim.agent.y, sim.accent);
    label(img, sim.agent.x + 16, sim.agent.y + 20, sim.botName.toUpperCase(), sim.accent);
  }
  if (sim.controller === 'human' && sim.human.x >= 0) {
    arrow(img, sim.human.x, sim.human.y, hex('#D9622B'));
    label(img, sim.human.x + 16, sim.human.y + 20, 'YOU', hex('#D9622B'));
  }
  img.roundRect(10, H - 28, 214, 20, 10, [20, 20, 18, 150]);
  img.text(22, H - 22, 'DEMO COMPUTER - SIMULATED', [255, 255, 255], 1);
  const clock = new Date(now).toTimeString().slice(0, 8);
  img.roundRect(W - 86, H - 28, 76, 20, 10, [20, 20, 18, 150]);
  img.text(W - 74, H - 22, clock, [255, 255, 255], 1);
  if (now - sim.hudAt < 2500 && sim.hud) {
    const w = img.textWidth(sim.hud, 1) + 20;
    img.roundRect(W / 2 - w / 2, H - 56, w, 22, 11, [20, 20, 18, 190]);
    img.text(W / 2 - w / 2 + 10, H - 50, sim.hud, [255, 255, 255], 1);
  }
}

/** Where the scripted bot cursor is at time `t` (ms) of a task, plus what it has typed. */
function agentFrame(sim: Sim, now: number): void {
  if (!sim.task) return;
  const t = (now - sim.task.startedAt) % 9000;
  const search = { x: W - 150, y: 70 };
  const add = { x: 480, y: 320 };
  const buy = { x: 668, y: 320 };
  const lerp = (a: { x: number; y: number }, b: { x: number; y: number }, p: number): { x: number; y: number } => ({
    x: a.x + (b.x - a.x) * clamp(p, 0, 1),
    y: a.y + (b.y - a.y) * clamp(p, 0, 1),
  });
  const text = 'aeron chair';
  if (t < 1400) {
    sim.agent = lerp({ x: 200, y: 260 }, search, t / 1200);
    sim.typed = '';
    sim.variant = 'product';
  } else if (t < 3600) {
    sim.agent = search;
    sim.typed = text.slice(0, Math.min(text.length, Math.floor((t - 1400) / 180)));
  } else if (t < 5000) {
    sim.agent = lerp(search, add, (t - 3600) / 1100);
  } else if (t < 6500) {
    sim.agent = add;
    if (!sim.ripple || now - sim.ripple.at > 3000) sim.ripple = { x: add.x, y: add.y, at: now, human: false };
    sim.variant = 'cart';
  } else {
    sim.agent = lerp(add, buy, (t - 6500) / 2000);
  }
  if (t < 1400) sim.variant = 'product';
}

export function renderFrame(sim: Sim, now = Date.now()): Raster {
  const img = new Raster(W, H, PAPER);
  agentFrame(sim, now);
  drawPage(img, sim, now);
  drawOverlay(img, sim, now);
  return img;
}

function downscale(img: Raster): Raster {
  const out = new Raster(img.width / 2, img.height / 2);
  for (let y = 0; y < out.height; y++) {
    for (let x = 0; x < out.width; x++) {
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) sum += img.data[((y * 2 + dy) * img.width + (x * 2 + dx)) * 4 + c] ?? 0;
        out.data[(y * out.width + x) * 4 + c] = Math.round(sum / 4);
      }
    }
  }
  return out;
}

const ACCENTS: Record<string, Color> = {
  scr_scout: hex('#0E7C72'),
  scr_ledger: hex('#3E5BA9'),
  scr_ember: hex('#B4492B'),
};

const VARIANTS: Record<string, Variant> = { scr_scout: 'product', scr_ledger: 'bank', scr_ember: 'mail' };

/** Deterministic transcript thumbnail: `thumb_<screenId-suffix>_<n>`. */
export function renderThumbnail(name: string): Buffer | null {
  const match = /^thumb_([a-z]+)_(\d+)$/.exec(name);
  if (!match) return null;
  const screenId = `scr_${match[1]}`;
  const n = Number(match[2]);
  const sim = makeSim(screenId, screenId.replace('scr_', '').replace(/^./, (c) => c.toUpperCase()));
  sim.variant = screenId === 'scr_scout' ? (n === 1 ? 'results' : n === 2 ? 'product' : 'captcha') : (VARIANTS[screenId] ?? 'product');
  if (n === 1) sim.typed = 'aeron chair';
  sim.watchers = new Set();
  sim.human = { x: -100, y: -100 };
  const img = downscale(renderFrame({ ...sim, task: undefined }, Date.UTC(2026, 11, 5, 15, 40, 12)));
  return encodePng(img.width, img.height, img.data, { alpha: false, level: 6 });
}

function makeSim(id: Id, botName: string): Sim {
  return {
    id,
    variant: VARIANTS[id] ?? 'product',
    accent: ACCENTS[id] ?? hex('#0E7C72'),
    botName,
    controller: 'idle',
    human: { x: -100, y: -100 },
    agent: { x: 200, y: 260 },
    typed: '',
    scrollY: 0,
    hud: '',
    hudAt: 0,
    watchers: new Set(),
  };
}

/** Owns one simulator per screen and the frame loop that feeds `/ws/screens/:id` sockets. */
export class ScreenHub {
  private sims = new Map<Id, Sim>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly hub: MockHub) {}

  private sim(screenId: Id): Sim | undefined {
    const screen = this.hub.screens.get(screenId);
    if (!screen) return undefined;
    let sim = this.sims.get(screenId);
    if (!sim) {
      sim = makeSim(screenId, this.hub.bots.get(screen.botId)?.name ?? 'Bot');
      this.sims.set(screenId, sim);
    }
    return sim;
  }

  attach(screenId: Id, watcher: Watcher): (() => void) | undefined {
    const sim = this.sim(screenId);
    const screen = this.hub.screens.get(screenId);
    if (!sim || !screen) return undefined;
    sim.watchers.add(watcher);
    this.send(watcher, { type: 'meta', screenId, width: W, height: H, controller: screen.controller, label: screen.label });
    this.ensureLoop();
    return () => {
      sim.watchers.delete(watcher);
      if (sim.watchers.size === 0) sim.human = { x: -100, y: -100 };
    };
  }

  handleMessage(screenId: Id, raw: string, watcher: Watcher): void {
    let message: ScreenSocketClientMessage;
    try {
      message = JSON.parse(raw) as ScreenSocketClientMessage;
    } catch {
      return;
    }
    if (message.type === 'hello') {
      watcher.fps = clamp(message.fps ?? 10, 1, 15);
    } else if (message.type === 'input') {
      this.input(screenId, message.event);
    }
  }

  /** Input is honored only while the human holds control. */
  private input(screenId: Id, event: HumanInputEvent): void {
    const sim = this.sim(screenId);
    const screen = this.hub.screens.get(screenId);
    if (!sim || screen?.controller !== 'human') return;
    const now = Date.now();
    if (event.type === 'mouse') {
      sim.human = { x: event.x, y: event.y };
      if (event.action === 'wheel') {
        sim.scrollY = clamp(sim.scrollY + (event.deltaY ?? 0), 0, 260);
        sim.hud = `WHEEL ${Math.round(event.deltaY ?? 0)}`;
      } else if (event.action !== 'move') {
        sim.ripple = { x: event.x, y: event.y, at: now, human: true };
        sim.hud = `${event.action.toUpperCase()} ${Math.round(event.x)},${Math.round(event.y)}`;
        if ((event.action === 'down' || event.action === 'click') && sim.variant === 'product') {
          const buttonTop = 310 - sim.scrollY;
          if (event.x > 390 && event.x < 580 && event.y > buttonTop && event.y < buttonTop + 44) sim.variant = 'cart';
        }
      }
      sim.hudAt = now;
    } else if (event.type === 'key') {
      if (event.action === 'up') return;
      sim.hudAt = now;
      sim.hud = `KEY ${event.key.toUpperCase()}`;
      if (event.key === 'Backspace') sim.typed = sim.typed.slice(0, -1);
      else if (event.key === 'Enter') sim.variant = 'results';
      else if (event.key.length === 1) sim.typed += event.key;
    } else {
      sim.typed += event.text;
      sim.hudAt = now;
      sim.hud = `TEXT ${event.text.slice(0, 18)}`;
    }
  }

  setController(screenId: Id, controller: ScreenController): void {
    const screen = this.hub.screens.get(screenId);
    if (!screen) return;
    this.hub.setScreen({ ...screen, controller });
    const sim = this.sim(screenId);
    if (sim) {
      sim.controller = controller;
      for (const w of sim.watchers) this.send(w, { type: 'control', controller });
    }
  }

  startTask(screenId: Id, summary: string): void {
    const sim = this.sim(screenId);
    const screen = this.hub.screens.get(screenId);
    if (!sim || !screen) return;
    sim.task = { startedAt: Date.now() };
    sim.controller = 'agent';
    this.hub.setScreen({ ...screen, controller: 'agent', task: { runId: this.hub.next('run'), summary, startedAt: new Date().toISOString() } });
    for (const w of sim.watchers) this.send(w, { type: 'control', controller: 'agent' });
  }

  endTask(screenId: Id): void {
    const sim = this.sim(screenId);
    const screen = this.hub.screens.get(screenId);
    if (!sim || !screen) return;
    sim.task = undefined;
    const { task: _task, ...rest } = screen;
    const controller: ScreenController = screen.controller === 'human' ? 'human' : 'idle';
    sim.controller = controller;
    this.hub.setScreen({ ...rest, controller });
    for (const w of sim.watchers) this.send(w, { type: 'control', controller });
  }

  private send(watcher: Watcher, message: ScreenSocketServerMessage): void {
    watcher.send(JSON.stringify(message), false);
  }

  private ensureLoop(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 100);
  }

  private tick(): void {
    const now = Date.now();
    let any = false;
    for (const sim of this.sims.values()) {
      const due = Array.from(sim.watchers).filter((w) => now - w.lastSent >= 1000 / w.fps - 4);
      if (sim.watchers.size > 0) any = true;
      if (due.length === 0) continue;
      const img = renderFrame(sim, now);
      const png = encodePng(img.width, img.height, img.data, { alpha: false, level: 1 });
      for (const w of due) {
        w.lastSent = now;
        w.send(png, true);
      }
    }
    if (!any && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.sims.clear();
  }
}
