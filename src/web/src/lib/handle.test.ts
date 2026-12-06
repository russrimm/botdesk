import { describe, expect, it } from 'vitest';
import { activeMention, applyMention, botHandle, extractMentions, filterMentions, mentionOptions } from './handle';
import { group, ledger, scout } from '../../test/fixtures';

describe('mention helpers', () => {
  it('builds handles by removing whitespace', () => {
    expect(botHandle('Research  Bot')).toBe('ResearchBot');
    expect(botHandle('Scout')).toBe('Scout');
  });

  it('finds the @query under the caret only at a word start', () => {
    expect(activeMention('hi @sc', 6)).toEqual({ start: 3, query: 'sc' });
    expect(activeMention('@', 1)).toEqual({ start: 0, query: '' });
    expect(activeMention('(@a', 3)).toEqual({ start: 1, query: 'a' });
    expect(activeMention('mail me@exam', 12)).toBeNull();
    expect(activeMention('@sc done', 8)).toBeNull();
    expect(activeMention('no mention', 10)).toBeNull();
    // The caret decides: text after it is ignored.
    expect(activeMention('hi @sc and more', 6)).toEqual({ start: 3, query: 'sc' });
  });

  it('filters by handle or label prefix, case-insensitively, and caps the list', () => {
    const options = mentionOptions([scout, ledger], [group()], false);
    expect(filterMentions(options, 'sc').map((o) => o.handle)).toEqual(['Scout', 'Opscrew']);
    expect(filterMentions(options, 'scou').map((o) => o.handle)).toEqual(['Scout']);
    expect(filterMentions(options, 'LEDGER').map((o) => o.handle)).toEqual(['LedgerPro']);
    expect(filterMentions(options, 'ops').map((o) => o.kind)).toEqual(['group']);
    expect(filterMentions(options, '')).toHaveLength(3);
    expect(filterMentions(options, '', 2)).toHaveLength(2);
    expect(filterMentions(options, 'zzz')).toEqual([]);
  });

  it('offers @everyone only in groups', () => {
    expect(mentionOptions([scout], [], true)[0]).toMatchObject({ kind: 'everyone', handle: 'everyone' });
    expect(mentionOptions([scout], [], false).some((o) => o.kind === 'everyone')).toBe(false);
  });

  it('inserts a mention at the caret and keeps the text after it', () => {
    expect(applyMention('ask @Le please', 7, 4, 'LedgerPro')).toEqual({ text: 'ask @LedgerPro  please', caret: 15 });
    expect(applyMention('@', 1, 0, 'Scout')).toEqual({ text: '@Scout ', caret: 7 });
  });

  it('extracts mentioned handles in order', () => {
    expect(extractMentions('@Scout and (@Ledger-Pro) not a@b.c @Scout')).toEqual(['Scout', 'Ledger-Pro', 'Scout']);
  });
});
