import { describe, expect, it } from 'vitest';
import type { MessagePart } from '@botdesk/shared';
import { isSpeakableReply, startersFor } from './chatHelpers';

const text: MessagePart = { type: 'text', text: 'Here you go.' };

describe('isSpeakableReply', () => {
  it('does not speak system messages', () => {
    expect(isSpeakableReply({ authorKind: 'bot', origin: 'system', parts: [text] })).toBe(false);
  });
  it('speaks a plain Bot reply with text', () => {
    expect(isSpeakableReply({ authorKind: 'bot', parts: [text] })).toBe(true);
  });
  it('does not speak user messages, empty replies, or cards that ask for a decision or secret', () => {
    expect(isSpeakableReply({ authorKind: 'user', parts: [text] })).toBe(false);
    expect(isSpeakableReply({ authorKind: 'bot', parts: [{ type: 'text', text: '  ' }] })).toBe(false);
    expect(isSpeakableReply({ authorKind: 'bot', parts: [text, { type: 'approval', approvalId: 'apr_1' }] })).toBe(false);
    expect(isSpeakableReply({ authorKind: 'bot', parts: [text, { type: 'secure_form', formId: 'f_1' }] })).toBe(false);
    expect(isSpeakableReply({ authorKind: 'bot', parts: [text, { type: 'takeover', takeoverId: 't_1' }] })).toBe(false);
  });
});

describe('startersFor', () => {
  it('suggests tasks that need no computer in Fast chat, and computer tasks otherwise', () => {
    expect(startersFor('fast').join(' ')).not.toMatch(/\bprice\b|example\.com/i);
    expect(startersFor('fast')).toHaveLength(3);
    expect(startersFor('agent').join(' ')).toMatch(/example\.com/);
  });
});
