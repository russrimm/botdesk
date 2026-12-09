import type { ApprovalWarning, BackendKind, BackendStatus, BotAvatar, RoutineTrigger } from '@botdesk/shared';

export const AVATAR_SHAPES: BotAvatar['shape'][] = ['circle', 'square', 'hex', 'diamond', 'star'];

/** Bot colors, all dark enough for white initials (WCAG AA) or light enough for dark initials. */
export const AVATAR_COLORS = [
  '#0E7C72',
  '#B4492B',
  '#6B4FBB',
  '#1F6FB2',
  '#9A6700',
  '#B02A6B',
  '#3F7D20',
  '#4A5568',
];

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  const first = words[0] ?? '';
  const second = words[1] ?? '';
  return (words.length > 1 ? first.charAt(0) + second.charAt(0) : first.slice(0, 2)).toUpperCase();
}

/** Black or white, whichever has the higher contrast on `hex`. */
export function readableOn(hex: string): '#111111' | '#ffffff' {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return '#ffffff';
  const n = parseInt(m[1] as string, 16);
  const lin = (v: number): number => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const l = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return l > 0.36 ? '#111111' : '#ffffff';
}

export const WARNING_LABELS: Record<ApprovalWarning, string> = {
  irreversible: 'Can’t be undone',
  security_settings: 'Security settings',
  shares_data: 'Shares data',
  payment: 'Spends money',
  send_message: 'Sends a message',
  prompt_injection_suspected: 'Possible prompt injection',
};

export const BACKEND_INFO: Record<BackendKind, { label: string; hint: string }> = {
  'local-chromium': { label: 'This computer: browser', hint: 'A Chromium window on this machine. Fast to start, browser only.' },
  'local-linux-desktop': { label: 'This computer: Linux desktop', hint: 'A Linux desktop in WSL2 with a browser, shell and files.' },
  'aca-sandbox': { label: 'Azure sandbox', hint: 'A persistent cloud microVM that can suspend and resume.' },
  'aca-session': { label: 'Azure session (temporary)', hint: 'A short-lived cloud desktop. State is exported between runs.' },
  'foundry-browser': { label: 'Cloud browser', hint: 'A hosted browser with live view. Browser only, temporary.' },
  'w365-agents': { label: 'Windows 365 Cloud PC', hint: 'A Windows desktop for agents with screen sharing.' },
  mock: { label: 'Demo computer', hint: 'A simulated computer for trying BotDesk.' },
};

/** "A", "A and B", "A, B, and C". */
export function listNames(names: string[]): string {
  return names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

/** What a backend needs before this hub can run it: the settings to set, or why it cannot run here. */
export function backendNeeds(status: BackendStatus): string {
  return status.missing && status.missing.length > 0 ? `Set ${listNames(status.missing)}.` : (status.reason ?? 'It is not available on this hub.');
}

/** The backend's name in a list, flagged when the hub cannot run it. */
export function backendOptionLabel(kind: BackendKind, status: BackendStatus | undefined): string {
  if (!status || status.available) return BACKEND_INFO[kind].label;
  return `${BACKEND_INFO[kind].label} (${status.missing && status.missing.length > 0 ? 'not configured' : 'unavailable'})`;
}

export const EVENT_SOURCES: { value: Extract<RoutineTrigger, { type: 'event' }>['source']; label: string }[] = [
  { value: 'github', label: 'GitHub' },
  { value: 'slack', label: 'Slack' },
  { value: 'teams', label: 'Teams' },
  { value: 'linear', label: 'Linear' },
  { value: 'sentry', label: 'Sentry' },
  { value: 'pagerduty', label: 'PagerDuty' },
  { value: 'gmail', label: 'Gmail' },
  { value: 'other', label: 'Other' },
];

export const TRIGGER_LABELS: Record<RoutineTrigger['type'], string> = {
  schedule: 'Schedule',
  webhook: 'Webhook',
  email: 'Email',
  watch: 'Watch',
  event: 'App event',
};

/** One-line summary of a trigger for lists. */
export function describeTrigger(trigger: RoutineTrigger): string {
  switch (trigger.type) {
    case 'schedule':
      if (trigger.everyMinutes) return `Every ${trigger.everyMinutes} min`;
      return trigger.cron ? `Cron ${trigger.cron}` : 'Schedule';
    case 'webhook':
      return trigger.filter ? `Webhook (${trigger.filter})` : 'Webhook';
    case 'email':
      return trigger.senders?.length ? `Email from ${trigger.senders.length === 1 ? trigger.senders[0] : `${trigger.senders.length} senders`}` : 'Any email';
    case 'watch':
      return trigger.target.kind === 'web' ? `Watch ${trigger.target.url}` : `Watch app: ${trigger.target.query}`;
    case 'event':
      return `${EVENT_SOURCES.find((s) => s.value === trigger.source)?.label ?? 'App'} event`;
  }
}
