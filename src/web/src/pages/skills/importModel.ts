import type { SkillCandidate, SkillDetail } from '@botdesk/shared';

/** Skills shown at first, and added by "Show more". */
export const PAGE = 50;
/** Skills whose descriptions are read in one request (the hub accepts up to 50). */
export const BATCH = 40;

export interface Browse {
  selected: string[];
  query: string;
  shown: number;
  /** What the hub learned from reading SKILL.md files, by folder. */
  details: Record<string, SkillDetail>;
  /** The folder open in the preview pane. */
  preview: string | null;
  /** Reading descriptions failed; nothing is retried until the user asks. */
  describeError: string | null;
  /** Bumped by "Try again" so the reading starts over. */
  retry: number;
}

export const freshBrowse = (): Browse => ({ selected: [], query: '', shown: PAGE, details: {}, preview: null, describeError: null, retry: 0 });

export type BrowseAction =
  | { type: 'reset' }
  | { type: 'search'; query: string }
  | { type: 'more' }
  | { type: 'toggle'; folder: string; limit: number }
  | { type: 'unselect-all' }
  | { type: 'preview'; folder: string | null }
  | { type: 'details'; skills: SkillDetail[] }
  | { type: 'describe-failed'; message: string }
  | { type: 'retry'; folder?: string };

export function browseReducer(state: Browse, action: BrowseAction): Browse {
  switch (action.type) {
    case 'reset':
      return freshBrowse();
    case 'search':
      return { ...state, query: action.query, shown: PAGE };
    case 'more':
      return { ...state, shown: state.shown + PAGE };
    case 'toggle': {
      if (state.selected.includes(action.folder)) return { ...state, selected: state.selected.filter((folder) => folder !== action.folder) };
      return state.selected.length >= action.limit ? state : { ...state, selected: [...state.selected, action.folder] };
    }
    case 'unselect-all':
      return { ...state, selected: [] };
    case 'preview':
      return { ...state, preview: action.folder };
    case 'details':
      return { ...state, details: { ...state.details, ...Object.fromEntries(action.skills.map((skill) => [skill.folder, skill])) } };
    case 'describe-failed':
      return { ...state, describeError: action.message };
    case 'retry': {
      const details = { ...state.details };
      if (action.folder !== undefined) delete details[action.folder];
      return { ...state, details, describeError: null, retry: state.retry + 1 };
    }
  }
}

/** The name before SKILL.md has been read: the folder's last part, or the repository's name for a skill at the root. */
export function nameFromFolder(folder: string, repository: string): string {
  return folder.split('/').filter(Boolean).pop() ?? repository.split('/')[1] ?? repository;
}

export interface Row {
  candidate: SkillCandidate;
  detail: SkillDetail | undefined;
  name: string;
}

/** Every word of the search must appear in the name, the folder or the description. */
export function matchesQuery(row: Row, query: string): boolean {
  const haystack = `${row.name} ${row.candidate.folder} ${row.detail?.description ?? ''}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

/**
 * The folders whose descriptions to read next: what is on screen first, then (while the user searches) everything else,
 * so a word in a description can be found. One batch at a time.
 */
export function nextToRead(rows: readonly Row[], visible: readonly Row[], searching: boolean): string[] {
  const order = searching ? [...visible, ...rows.filter((row) => !visible.includes(row))] : visible;
  return order
    .filter((row) => row.detail === undefined)
    .slice(0, BATCH)
    .map((row) => row.candidate.folder);
}
