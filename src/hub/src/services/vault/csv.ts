/**
 * CSV parsing and column mapping for password-manager exports (1Password, Chrome/Edge, Safari / Apple Passwords, Firefox,
 * Bitwarden, LastPass). Pure functions: nothing here touches the vault or logs a value.
 */

export type CsvSource = '1password' | 'chrome' | 'safari' | 'firefox' | 'bitwarden' | 'lastpass' | 'generic';

export const CSV_SOURCES: readonly CsvSource[] = ['1password', 'chrome', 'safari', 'firefox', 'bitwarden', 'lastpass', 'generic'];

/** Accepts the names users type (`Edge`, `Apple Passwords`, ...). Unknown names mean "detect from the header". */
export function parseSourceName(name: string | undefined): CsvSource | undefined {
  const n = (name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!n) return undefined;
  if (n.includes('1password') || n === 'onepassword') return '1password';
  if (n.includes('chrome') || n.includes('edge') || n.includes('chromium') || n.includes('brave')) return 'chrome';
  if (n.includes('safari') || n.includes('apple') || n.includes('icloud')) return 'safari';
  if (n.includes('firefox')) return 'firefox';
  if (n.includes('bitwarden')) return 'bitwarden';
  if (n.includes('lastpass')) return 'lastpass';
  if (n === 'generic' || n === 'csv') return 'generic';
  return undefined;
}

/** RFC 4180 records. Handles a BOM, quoted fields with embedded delimiters / newlines / doubled quotes, CRLF and LF. */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let fieldStarted = false;
  const endField = (): void => {
    row.push(field);
    field = '';
    fieldStarted = false;
  };
  const endRow = (): void => {
    endField();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      quoted = true;
      fieldStarted = true;
    } else if (ch === delimiter) endField();
    else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      endRow();
    } else if (ch === '\n') endRow();
    else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (field !== '' || fieldStarted || row.length > 0) endRow();
  return rows;
}

function detectDelimiter(text: string): string {
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const ch of text.slice(0, 4000)) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '\n') break;
    else if (!quoted && ch in counts) counts[ch] = (counts[ch] ?? 0) + 1;
  }
  const best = (Object.entries(counts).sort((a, b) => b[1] - a[1])[0] ?? [','])[0] as string;
  return (counts[best] ?? 0) > 0 ? best : ',';
}

const norm = (header: string): string => header.trim().toLowerCase().replace(/[\s_-]+/g, '');

/** Which export this header belongs to (best effort; the column mapping itself does not depend on it). */
export function detectSource(header: string[]): CsvSource {
  const h = new Set(header.map(norm));
  if (h.has('loginuri') && h.has('loginusername') && h.has('loginpassword')) return 'bitwarden';
  if (h.has('url') && h.has('username') && h.has('password') && (h.has('httprealm') || h.has('formactionorigin') || h.has('guid'))) {
    return 'firefox';
  }
  if (h.has('url') && h.has('username') && h.has('password') && (h.has('extra') || h.has('grouping'))) return 'lastpass';
  if (h.has('title') && h.has('password') && (h.has('archived') || h.has('favorite') || h.has('tags') || h.has('folder') || h.has('type'))) {
    return '1password';
  }
  if (h.has('title') && h.has('password') && (h.has('url') || h.has('website')) && (h.has('otpauth') || h.has('notes'))) return 'safari';
  if (h.has('name') && h.has('url') && h.has('username') && h.has('password')) return 'chrome';
  return 'generic';
}

const COLUMN_SYNONYMS = {
  site: ['url', 'loginuri', 'website', 'site', 'webaddress', 'web', 'uri', 'address', 'hostname'],
  username: ['username', 'loginusername', 'user', 'login', 'email', 'account', 'userid'],
  password: ['password', 'loginpassword', 'pass', 'pwd'],
  name: ['name', 'title', 'label', 'nickname'],
  totp: ['totp', 'logintotp', 'otpauth', 'otp', 'twofactor', 'authenticator'],
} as const;

export interface CsvColumns {
  site: number;
  username: number;
  password: number;
  name: number;
  totp: number;
}

/** Column indexes by name (-1 when absent). `site` and `password` are required for an import to make sense. */
export function mapColumns(header: string[]): CsvColumns {
  const names = header.map(norm);
  const find = (candidates: readonly string[]): number => {
    for (const candidate of candidates) {
      const index = names.indexOf(candidate);
      if (index >= 0) return index;
    }
    return -1;
  };
  return {
    site: find(COLUMN_SYNONYMS.site),
    username: find(COLUMN_SYNONYMS.username),
    password: find(COLUMN_SYNONYMS.password),
    name: find(COLUMN_SYNONYMS.name),
    totp: find(COLUMN_SYNONYMS.totp),
  };
}

export interface CsvEntry {
  /** 1-based record number counting the header as row 1 (so the first data row is row 2, as in a spreadsheet). */
  row: number;
  name: string;
  site: string;
  username: string;
  password: string;
  totp: string;
}

export function readEntries(rows: string[][], columns: CsvColumns): CsvEntry[] {
  const cell = (row: string[], index: number): string => (index >= 0 ? (row[index] ?? '').trim() : '');
  const entries: CsvEntry[] = [];
  rows.slice(1).forEach((row, i) => {
    if (row.every((value) => value.trim() === '')) return;
    entries.push({
      row: i + 2,
      name: cell(row, columns.name),
      site: cell(row, columns.site),
      username: cell(row, columns.username),
      password: (row[columns.password] ?? '').replace(/^[\r\n]+|[\r\n]+$/g, ''),
      totp: cell(row, columns.totp),
    });
  });
  return entries;
}
