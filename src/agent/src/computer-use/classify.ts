import type { Computer, ComputerAction, TargetDescription } from '@botdesk/shared';
import type { GateInput } from '../runtime/gate';
import type { ReviewCategory } from '../review/types';
import { classifyLabel, findCredentialPatterns } from '../util/patterns';
import { oneLine } from '../util/text';
import { normalizeUrlInput, parseUrl } from '../util/urls';

const ENTER_KEYS = new Set(['enter', 'return', 'kp_enter', 'numpadenter']);
const ADDRESS_BAR_COMBOS = [
  ['ctrl', 'l'],
  ['control', 'l'],
  ['alt', 'd'],
  ['meta', 'l'],
  ['cmd', 'l'],
  ['f6'],
];

function lower(keys: readonly string[]): string[] {
  return keys.map((k) => k.toLowerCase());
}

function isEnter(keys: readonly string[]): boolean {
  const k = lower(keys);
  return k.some((x) => ENTER_KEYS.has(x)) && !k.includes('shift');
}

function isAddressBarShortcut(keys: readonly string[]): boolean {
  const k = lower(keys);
  return ADDRESS_BAR_COMBOS.some(
    (combo) => combo.length === k.length && combo.every((c) => k.includes(c)),
  );
}

/** Absolute http(s)/file/data destination of a link, or undefined for in-page, script and mail links. */
function destinationOf(t: TargetDescription): URL | undefined {
  if (!t.href) return undefined;
  const raw = t.href.trim();
  if (!raw || raw.startsWith('#') || /^(?:javascript|mailto|tel|sms|blob):/i.test(raw))
    return undefined;
  return parseUrl(raw, t.url) ?? undefined;
}

function isInputLike(t: TargetDescription): boolean {
  return (
    t.tag === 'input' ||
    t.tag === 'textarea' ||
    t.tag === 'select' ||
    t.role === 'textbox' ||
    t.role === 'searchbox' ||
    t.role === 'combobox'
  );
}

function labelOf(t: TargetDescription): string {
  const name = (t.name ?? '').trim();
  const text = (t.text ?? '').trim();
  if (!name) return text;
  if (!text || name.includes(text)) return name;
  if (text.includes(name)) return text;
  return `${name} ${text}`;
}

function hostLabel(url: string | undefined): string {
  return url ? (parseUrl(url)?.host ?? url) : 'the page';
}

/**
 * Decides, before each pixel action runs, whether it is consequential. Uses `Computer.describeAt` (DOM-backed
 * backends) for clicks, remembers the last focused control for Enter-to-submit, and tracks address-bar typing so a
 * keyboard-driven navigation is reviewed like any other. Returns a `GateInput` for Auto Review, or null when the
 * action is routine.
 */
export class ActionClassifier {
  readonly #computer: Computer;
  readonly #screenId: string;
  #lastTarget: TargetDescription | null = null;
  #addressBar: { armed: boolean; typed: string } = { armed: false, typed: '' };

  constructor(computer: Computer, screenId: string) {
    this.#computer = computer;
    this.#screenId = screenId;
  }

  /** True when assessing this action needs the live page (so earlier actions must have run). */
  needsLivePage(action: ComputerAction): boolean {
    if (action.type === 'click' || action.type === 'double_click')
      return typeof this.#computer.describeAt === 'function';
    return false;
  }

  async assess(action: ComputerAction): Promise<GateInput | null> {
    switch (action.type) {
      case 'click':
      case 'double_click': {
        this.#addressBar = { armed: false, typed: '' };
        const target = await this.#describe(action.x, action.y);
        this.#lastTarget = target;
        return target ? this.#fromTarget(action.type, action.x, action.y, target) : null;
      }
      case 'keypress': {
        if (isAddressBarShortcut(action.keys)) {
          this.#addressBar = { armed: true, typed: '' };
          return null;
        }
        if (isEnter(action.keys)) return this.#enter();
        return null;
      }
      case 'type': {
        const credential = findCredentialPatterns(action.text);
        if (credential.length > 0) {
          return {
            tool: 'computer.type',
            category: 'write',
            summary: 'Type text that looks like a credential',
            text: action.text,
            outgoing: true,
            target: this.#lastTarget?.url,
          };
        }
        if (this.#addressBar.armed) this.#addressBar.typed += action.text.replace(/\n/g, '');
        if (action.text.includes('\n')) return this.#enter();
        return null;
      }
      default:
        return null;
    }
  }

  async #describe(x: number, y: number): Promise<TargetDescription | null> {
    if (!this.#computer.describeAt) return null;
    try {
      return await this.#computer.describeAt(this.#screenId, x, y);
    } catch {
      return null;
    }
  }

  #fromTarget(
    kind: 'click' | 'double_click',
    x: number,
    y: number,
    t: TargetDescription,
  ): GateInput | null {
    const labelText = labelOf(t);
    const label = oneLine(labelText, 100);
    const cls = classifyLabel(labelText);
    const dest = destinationOf(t);
    const here = parseUrl(t.url);
    const args = {
      x,
      y,
      label,
      tag: t.tag,
      role: t.role,
      type: t.type,
      ...(t.href ? { href: t.href } : {}),
      ...(t.formAction ? { formAction: t.formAction } : {}),
      ...(t.formMethod ? { formMethod: t.formMethod } : {}),
    };
    const base = {
      tool: `computer.${kind}`,
      target: t.url,
      args,
      ...(dest ? { urls: [dest.href] } : {}),
    };
    const verb = kind === 'double_click' ? 'Double-click' : 'Click';
    const kindWord = t.role || t.tag || 'control';

    if (cls?.category === 'credential_access') {
      return {
        ...base,
        category: 'credential_access',
        summary: `${verb} "${label}" on ${hostLabel(t.url)} (would reveal a credential)`,
      };
    }

    let category: ReviewCategory | undefined;
    if (t.isFileInput) category = 'upload';
    else if (cls?.strength === 'strong') category = cls.category;
    else if (t.isSubmit) {
      // A GET form is a read-only query (search, filter): plain navigation.
      category =
        (t.formMethod ?? '').toLowerCase() === 'get' && !cls
          ? 'navigate'
          : (cls?.category ?? 'form_submit');
    } else if (cls) category = cls.category;

    if (
      !category &&
      dest &&
      (dest.protocol !== 'http:' && dest.protocol !== 'https:'
        ? true
        : dest.origin !== here?.origin)
    ) {
      category = 'navigate';
    }
    if (!category) return null;

    const summary =
      category === 'upload'
        ? `Choose a file to upload on ${hostLabel(t.url)}`
        : category === 'navigate'
          ? `Open ${dest?.href ?? t.formAction ?? 'a new page'}`
          : `${verb} "${label || kindWord}" (${kindWord}) on ${hostLabel(t.url)}`;
    return {
      ...base,
      category,
      summary,
      ...(category === 'navigate' && !dest && t.formAction
        ? { urls: [t.formAction], target: t.formAction }
        : {}),
      ...(category === 'navigate' && dest ? { target: dest.href, outgoing: true } : {}),
    };
  }

  #enter(): GateInput | null {
    if (this.#addressBar.armed) {
      const typed = this.#addressBar.typed.trim();
      this.#addressBar = { armed: false, typed: '' };
      if (typed) {
        const url = normalizeUrlInput(typed);
        return {
          tool: 'computer.navigate',
          category: 'navigate',
          summary: `Open ${url}`,
          target: url,
          urls: [url],
          outgoing: true,
        };
      }
      return null;
    }
    const t = this.#lastTarget;
    if (!t || !isInputLike(t) || t.isPassword || t.tag === 'textarea') return null;
    if (
      t.type === 'search' ||
      t.role === 'searchbox' ||
      /\b(?:search|query|find)\b/i.test(t.name ?? '')
    )
      return null;
    if (!t.formAction && !t.formMethod) return null;
    if ((t.formMethod ?? '').toLowerCase() === 'get') return null;
    const action = t.formAction ? parseUrl(t.formAction, t.url) : null;
    return {
      tool: 'computer.submit',
      category: 'form_submit',
      summary: `Press Enter to submit the form${action ? ` (${action.pathname})` : ''} on ${hostLabel(t.url)}`,
      target: t.url,
      args: {
        formAction: t.formAction,
        formMethod: t.formMethod,
        field: oneLine(t.name ?? t.text ?? '', 60),
      },
      ...(action ? { urls: [action.href] } : {}),
    };
  }
}
