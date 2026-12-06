import type { SkillInput } from '@botdesk/shared';
import { classifyLabel, looksLikeCredential } from '../util/patterns';
import { oneLine } from '../util/text';
import { originOf } from '../util/urls';
import { SKILL_LIMITS } from './skills';

/** What the hub recorded about the element a human interacted with (a subset of `TargetDescription`). */
export interface RecordedTarget {
  origin?: string;
  url?: string;
  tag?: string;
  role?: string;
  name?: string;
  text?: string;
  type?: string;
  href?: string;
  formAction?: string;
  isSubmit?: boolean;
  isPassword?: boolean;
  isFileInput?: boolean;
}

export type RecordedStep =
  | { kind: 'navigate'; url: string }
  | { kind: 'click' | 'double_click'; target?: RecordedTarget }
  | { kind: 'type'; target?: RecordedTarget; text: string }
  | { kind: 'key'; key: string; target?: RecordedTarget }
  | { kind: 'scroll'; direction?: 'up' | 'down' | 'left' | 'right' }
  | { kind: 'select'; target?: RecordedTarget; value: string }
  | { kind: 'upload'; target?: RecordedTarget; fileName?: string }
  | { kind: 'wait'; ms?: number }
  | { kind: 'note'; text: string };

/** A recorded demonstration: what the human said they were teaching, plus the steps with target descriptions. */
export interface RecordingTrace {
  description: string;
  name?: string;
  startUrl?: string;
  steps: RecordedStep[];
  endUrl?: string;
  endTitle?: string;
}

export type SkillDraft = SkillInput & { source: 'taught'; draft: true };

const USERNAME_FIELD = /\b(?:user(?:name)?|e-?mail|login|account|member)\b/i;
const CODE_FIELD =
  /\b(?:otp|2fa|mfa|verification|authenticator|one[- ]time|security\s+code|passcode|totp)\b/i;

function label(t: RecordedTarget | undefined): string {
  return oneLine(t?.name || t?.text || '', 60);
}

function describe(t: RecordedTarget | undefined): string {
  if (!t) return 'the control shown in the demonstration';
  const name = label(t);
  let noun = 'control';
  if (t.isSubmit || t.type === 'submit') noun = 'button';
  else if (t.isFileInput || t.type === 'file') noun = 'file picker';
  else if (t.type === 'checkbox') noun = 'checkbox';
  else if (t.type === 'radio') noun = 'option';
  else if (t.tag === 'a' || t.role === 'link' || t.href) noun = 'link';
  else if (t.tag === 'button' || t.role === 'button') noun = 'button';
  else if (t.tag === 'select' || t.role === 'combobox' || t.role === 'listbox') noun = 'dropdown';
  else if (
    t.tag === 'input' ||
    t.tag === 'textarea' ||
    t.role === 'textbox' ||
    t.role === 'searchbox'
  )
    noun = 'field';
  return name ? `the "${name}" ${noun}` : `the ${noun}${t.tag ? ` (<${t.tag}>)` : ''}`;
}

function siteOf(trace: RecordingTrace): string | undefined {
  const url =
    trace.startUrl ??
    trace.steps.find((s): s is Extract<RecordedStep, { kind: 'navigate' }> => s.kind === 'navigate')
      ?.url;
  if (url) return originOf(url) ?? undefined;
  const target = trace.steps
    .map((s) => ('target' in s ? s.target : undefined))
    .find((t) => t?.origin);
  return target?.origin;
}

/** Merge noise: repeated scrolls, consecutive typing into one field, trivial waits, exact duplicates. */
function normalize(steps: RecordedStep[]): RecordedStep[] {
  const out: RecordedStep[] = [];
  for (const step of steps) {
    const last = out[out.length - 1];
    if (step.kind === 'wait' && (step.ms ?? 0) < 500) continue;
    if (
      last &&
      step.kind === 'scroll' &&
      last.kind === 'scroll' &&
      last.direction === step.direction
    )
      continue;
    if (
      last &&
      step.kind === 'type' &&
      last.kind === 'type' &&
      label(last.target) === label(step.target)
    ) {
      out[out.length - 1] = { ...last, text: last.text + step.text };
      continue;
    }
    if (
      last &&
      step.kind === 'key' &&
      last.kind === 'key' &&
      last.key === step.key &&
      step.key !== 'Enter'
    )
      continue;
    out.push(step);
  }
  return out;
}

interface Rendered {
  text: string;
  approval?: string;
  example?: string;
}

function renderStep(
  step: RecordedStep,
  next: RecordedStep | undefined,
  signIn: { hasPassword: boolean; host?: string },
): Rendered {
  switch (step.kind) {
    case 'navigate':
      return { text: `Open ${step.url}.` };
    case 'note':
      return { text: oneLine(step.text, 200) };
    case 'wait':
      return { text: 'Wait for the page to finish loading.' };
    case 'scroll':
      return { text: `Scroll ${step.direction ?? 'down'} to bring more of the page into view.` };
    case 'select':
      return { text: `Choose "${oneLine(step.value, 60)}" in ${describe(step.target)}.` };
    case 'key': {
      if (/^(?:enter|return)$/i.test(step.key)) {
        return {
          text: 'Press Enter.',
          approval: step.target?.formAction
            ? `Pressing Enter submits the form (${step.target.formAction}).`
            : undefined,
        };
      }
      return { text: `Press ${step.key}.` };
    }
    case 'upload': {
      const text = `Upload ${step.fileName ? `"${oneLine(step.fileName, 60)}"` : 'the file'} using ${describe(step.target)}.`;
      return { text, approval: 'Uploading a file to the site.' };
    }
    case 'type': {
      const t = step.target;
      const name = label(t);
      if (t?.isPassword) {
        return {
          text: 'Fill the password with the saved login: call `vault_fill` with field `password`. Never type the password yourself.',
        };
      }
      if (
        signIn.hasPassword &&
        (USERNAME_FIELD.test(name) || t?.type === 'email') &&
        !CODE_FIELD.test(name)
      ) {
        return {
          text: 'Fill the username with the saved login: call `vault_fill` with field `username`.',
        };
      }
      if (signIn.hasPassword && CODE_FIELD.test(name)) {
        return {
          text: 'If the site asks for a one-time code, call `vault_fill` with field `totp`; if the login has no authenticator, call `request_takeover`.',
        };
      }
      const raw = step.text;
      const value = looksLikeCredential(raw) ? '[redacted]' : oneLine(raw, 80);
      return {
        text: `Type ${looksLikeCredential(raw) ? 'the value the user provides' : `"${value}"`} into ${describe(t)}.`,
        example: `${name || 'field'}: "${value}"`,
      };
    }
    case 'click':
    case 'double_click': {
      const t = step.target;
      const verb = step.kind === 'double_click' ? 'Double-click' : 'Click';
      const cls = classifyLabel([t?.name, t?.text].filter(Boolean).join(' '));
      const consequential = t?.isSubmit || t?.isFileInput || cls?.strength === 'strong';
      let text = `${verb} ${describe(t)}.`;
      if (t?.href) {
        const dest = originOf(t.href, t.url);
        const here = t.url ? originOf(t.url) : undefined;
        if (dest && here && dest !== here) text = `${verb} ${describe(t)} (opens ${dest}).`;
      }
      if (next && next.kind === 'type' && next.target?.isPassword)
        text = `${text.replace(/\.$/, '')} to focus it.`;
      return {
        text,
        approval: consequential
          ? `${text.replace(/\.$/, '')}: this changes something or sends data.`
          : undefined,
      };
    }
    default:
      return { text: 'Continue.' };
  }
}

function titleFrom(description: string): string {
  const words = description
    .replace(/[.!?]+$/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  if (words.length === 0) return 'Taught task';
  const joined = words
    .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ');
  return joined.length > SKILL_LIMITS.nameMax
    ? `${joined.slice(0, SKILL_LIMITS.nameMax - 1)}…`
    : joined;
}

/**
 * Turn a recorded demonstration into a draft Skill: standard Markdown sections (when to use, inputs/access, steps,
 * validation, what to return, what requires approval). Passwords and credential-looking text are never copied; sign-in
 * steps become `vault_fill` instructions. The skill is saved as `draft: true` for the human to review.
 */
export function draftSkillFromRecording(trace: RecordingTrace): SkillDraft {
  const steps = normalize(trace.steps);
  const hasPassword = steps.some((s) => s.kind === 'type' && s.target?.isPassword);
  const site = siteOf(trace);
  const signIn = { hasPassword, host: site };

  const rendered = steps.map((s, i) => renderStep(s, steps[i + 1], signIn));
  const stepLines = rendered.map((r, i) => `${i + 1}. ${r.text}`);
  const approvals = rendered.flatMap((r, i) =>
    r.approval ? [`- Step ${i + 1}: ${r.approval}`] : [],
  );
  const examples = [...new Set(rendered.flatMap((r) => (r.example ? [r.example] : [])))];

  const description = trace.description.replace(/\s+/g, ' ').trim();
  const name = trace.name?.trim() || titleFrom(description);
  const skillDescription = (
    description
      ? `Use when asked to ${description.charAt(0).toLowerCase()}${description.slice(1).replace(/[.!?]+$/g, '')}.`
      : 'Replays a task the user demonstrated.'
  ).slice(0, SKILL_LIMITS.descriptionMax);

  const access: string[] = [];
  if (site) access.push(`- Start at ${trace.startUrl ?? site}.`);
  if (hasPassword) {
    access.push(
      `- Needs a saved login for ${site ? new URL(site).hostname : 'the site'} in the vault. Sign in with \`vault_fill\`; if the site shows SSO, a passkey, a CAPTCHA or a QR code, call \`request_takeover\`.`,
    );
  }
  if (examples.length > 0) {
    access.push(
      "- Inputs typed in the demonstration (replace with the values from the user's request):",
    );
    for (const e of examples.slice(0, 10)) access.push(`  - ${e}`);
  }
  if (access.length === 0) access.push('- No special access or inputs.');

  const validation = [
    trace.endUrl || trace.endTitle
      ? `- After the last step the browser should show${trace.endTitle ? ` "${oneLine(trace.endTitle, 80)}"` : ''}${trace.endUrl ? ` (${trace.endUrl})` : ''}.`
      : '- After the last step, confirm the page shows the expected result.',
    '- If a step does not behave as described (missing control, different page), stop and report what you see instead of guessing.',
  ];

  const instructions = [
    `# ${name}`,
    '',
    '## When to use',
    skillDescription,
    '',
    '## Inputs and access',
    ...access,
    '',
    '## Steps',
    ...(stepLines.length > 0
      ? stepLines
      : ['1. (No steps were captured. Ask the user to demonstrate the task again.)']),
    '',
    '## Validation',
    ...validation,
    '',
    '## What to return',
    '- A short summary of what you did and what you found, plus the address of the final page. Never include passwords or codes.',
    '',
    '## What requires approval',
    ...(approvals.length > 0
      ? approvals
      : [
          '- Nothing in the recorded steps changes data or sends anything. Still ask before any step that does.',
        ]),
    '',
  ].join('\n');

  return { name, description: skillDescription, instructions, source: 'taught', draft: true };
}
