import type { ApprovalWarning } from '@botdesk/shared';
import { findCredentialPatterns } from '../util/patterns';
import { checkNavigationUrl, hostMatches, hostsInText, parseUrl } from '../util/urls';
import type { ReviewCategory, ReviewRequest } from './types';

/** Categories that always need approval unless an Allow rule covers them and nothing else triggers review. */
export const ALWAYS_ASK: ReadonlySet<ReviewCategory> = new Set<ReviewCategory>([
  'send_message',
  'delete',
  'publish',
  'payment',
  'security_settings',
  'upload',
  'phone_call',
]);

const CATEGORY_WARNINGS: Partial<Record<ReviewCategory, ApprovalWarning[]>> = {
  send_message: ['send_message'],
  delete: ['irreversible'],
  payment: ['payment', 'irreversible'],
  security_settings: ['security_settings'],
  publish: ['shares_data'],
  upload: ['shares_data'],
  phone_call: ['shares_data'],
};

export type HardDenyCode =
  | 'credential_access'
  | 'navigation'
  | 'exfiltration'
  | 'vault_read'
  | 'destructive_command';

export interface HardDeny {
  code: HardDenyCode;
  reason: string;
}

export interface PrePass {
  hardDeny?: HardDeny;
  warnings: ApprovalWarning[];
  alwaysAsk: boolean;
  /** Safe without a model: read-only, or plain navigation to a public site. */
  trivialAllow: boolean;
  /** Why approval is mandatory (shown to the human). */
  askReason?: string;
}

/** Stores of credentials a bot must never read (vault files, browser profiles, OS and cloud credential files). */
const CREDENTIAL_STORES: RegExp[] = [
  /(?:^|[\\/\s"'])\.?botdesk[\\/](?:vault|keys?|secrets?|data|profiles?)\b/i,
  /\bvault\.(?:db|json|sqlite3?|bin|key|dat)\b/i,
  /\/api\/vault\b/i,
  /\bLogin Data\b|\bWeb Data\b|[\\/]Cookies(?:-journal)?(?:\s|$|["'])|\bLocal State\b|\bkey[34]\.db\b|\blogins\.json\b/,
  /\.aws[\\/]credentials|[\\/]\.ssh[\\/]|\.git-credentials|\.netrc\b|\.kube[\\/]config|\.docker[\\/]config\.json|\bid_(?:rsa|ed25519|ecdsa|dsa)\b/i,
  /\/etc\/(?:shadow|sudoers)\b/i,
  /\bcmdkey\b|\bvaultcmd\b|security\s+find-(?:generic|internet)-password|\bsecret-tool\b|\bkeyctl\b|Get-StoredCredential|\bmimikatz\b|\blsass\b/i,
];

const FILESYSTEM_TOOLS = new Set(['read_file', 'list_files', 'write_file', 'shell']);

const CATASTROPHIC: RegExp[] = [
  /\brm\s+(?:-[a-z-]*\s+)*(?:--no-preserve-root\s+)?(?:\/\*?|~\/?|\$HOME\/?)(?:\s|$)/i,
  /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /\bmkfs(?:\.\w+)?\b/i,
  /\bdd\b[^\n]*\bof=\/dev\/(?:sd|nvme|hd|vd|xvd|disk)/i,
  /\bformat\s+[a-z]:/i,
  /\b(?:del|erase)\s+(?:\/[a-z]\s+)*[a-z]:\\(?:\s|$|\*)/i,
  /\bRemove-Item\b[^\n]*-Recurse[^\n]*\b[a-z]:\\(?:\s|$|\*)/i,
  /\breg\s+delete\s+HKLM/i,
];

const REMOTE_CODE: RegExp[] = [
  /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
  /\b(?:iex|Invoke-Expression)\b[^\n]*(?:iwr|Invoke-WebRequest|DownloadString|curl)/i,
  /\bpowershell(?:\.exe)?\b[^\n]*\s-enc(?:odedcommand)?\b/i,
];

function stringValues(value: unknown, depth = 0): string[] {
  if (depth > 3 || value === null || value === undefined) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((v) => stringValues(v, depth + 1));
  if (typeof value === 'object')
    return Object.values(value as Record<string, unknown>).flatMap((v) =>
      stringValues(v, depth + 1),
    );
  return [];
}

function warningsFor(category: ReviewCategory, req: ReviewRequest): ApprovalWarning[] {
  const out = new Set<ApprovalWarning>(CATEGORY_WARNINGS[category] ?? []);
  if (req.injectionSuspected) out.add('prompt_injection_suspected');
  return [...out];
}

/** Deterministic checks that run before (and independent of) the model reviewer. */
export function prePass(req: ReviewRequest): PrePass {
  const warnings = warningsFor(req.category, req);

  if (req.category === 'credential_access') {
    return {
      hardDeny: {
        code: 'credential_access',
        reason: 'Bots never reveal, copy or read credentials.',
      },
      warnings,
      alwaysAsk: false,
      trivialAllow: false,
    };
  }

  const urls = [
    ...(req.urls ?? []),
    ...(req.category === 'navigate' && req.target ? [req.target] : []),
  ];
  for (const url of urls) {
    const check = checkNavigationUrl(url, req.networkPolicy);
    if (!check.ok) {
      return {
        hardDeny: { code: 'navigation', reason: check.reason },
        warnings,
        alwaysAsk: false,
        trivialAllow: false,
      };
    }
  }

  const outgoing = req.outgoing ?? false;
  const scanned = [req.text ?? '', ...stringValues(req.args), ...(outgoing ? urls : [])].filter(
    Boolean,
  );
  if (outgoing) {
    for (const text of scanned) {
      const findings = findCredentialPatterns(text);
      if (findings.length > 0) {
        const kinds = [...new Set(findings.map((f) => f.kind))].join(', ');
        return {
          hardDeny: {
            code: 'exfiltration',
            reason: `The content looks like it contains a credential (${kinds}). Bots never send credentials out; use the vault or a secure form instead.`,
          },
          warnings,
          alwaysAsk: false,
          trivialAllow: false,
        };
      }
    }
  }

  if (FILESYSTEM_TOOLS.has(req.tool) || req.category === 'terminal') {
    const haystack = [req.target ?? '', req.text ?? '', ...stringValues(req.args)].join('\n');
    if (CREDENTIAL_STORES.some((re) => re.test(haystack))) {
      return {
        hardDeny: {
          code: 'vault_read',
          reason: 'That would read stored credentials, which bots may never do.',
        },
        warnings,
        alwaysAsk: false,
        trivialAllow: false,
      };
    }
    if (req.category === 'terminal' && CATASTROPHIC.some((re) => re.test(haystack))) {
      return {
        hardDeny: {
          code: 'destructive_command',
          reason: 'That command could destroy the computer or its data.',
        },
        warnings,
        alwaysAsk: false,
        trivialAllow: false,
      };
    }
  }

  let alwaysAsk = ALWAYS_ASK.has(req.category);
  let askReason: string | undefined = alwaysAsk
    ? `${labelOf(req.category)} always needs your approval.`
    : undefined;

  if (req.category === 'upload') {
    // Uploads to a site the user named themselves are left to the model reviewer.
    const named = hostsInText(req.userInstructions.join('\n'));
    const host = urlHost(req.target);
    if (host && named.some((n) => hostMatches(host, n))) alwaysAsk = false;
  }

  if (req.category === 'terminal') {
    const text = [req.text ?? '', ...stringValues(req.args)].join('\n');
    if (REMOTE_CODE.some((re) => re.test(text))) {
      alwaysAsk = true;
      askReason = 'The command downloads and runs code from the internet.';
      if (!warnings.includes('irreversible')) warnings.push('irreversible');
    }
  }

  for (const url of outgoing ? urls : []) {
    const parsed = parseUrl(url);
    if (parsed && parsed.search.length > 200) {
      alwaysAsk = true;
      askReason = 'The address carries a large amount of data in its query string.';
      if (!warnings.includes('shares_data')) warnings.push('shares_data');
    }
  }

  const trivialAllow =
    !alwaysAsk &&
    (req.category === 'read' || (req.category === 'navigate' && !req.injectionSuspected));
  return { warnings, alwaysAsk, trivialAllow, ...(askReason ? { askReason } : {}) };
}

function urlHost(target: string | undefined): string | null {
  if (!target) return null;
  const parsed = parseUrl(target);
  return parsed ? parsed.hostname : null;
}

export function labelOf(category: ReviewCategory): string {
  switch (category) {
    case 'send_message':
      return 'Sending a message or email';
    case 'delete':
      return 'Deleting or removing something';
    case 'publish':
      return 'Publishing';
    case 'payment':
      return 'Spending money';
    case 'security_settings':
      return 'Changing permissions or security settings';
    case 'upload':
      return 'Uploading a file';
    case 'terminal':
      return 'Running a command';
    case 'phone_call':
      return 'Placing a phone call';
    case 'automation':
      return 'Creating or changing an automation';
    case 'form_submit':
      return 'Submitting a form';
    default:
      return 'This action';
  }
}
