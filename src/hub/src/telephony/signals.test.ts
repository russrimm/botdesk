import { describe, expect, it } from 'vitest';
import { isMeaningfulSpeech, looksLikeHold } from './signals';

describe('looksLikeHold', () => {
  it('recognizes what a hold queue says', () => {
    for (const line of [
      'Please hold while we connect you to the next available representative.',
      'Your call is important to us. Please stay on the line.',
      'Thank you for holding. Someone will be with you shortly.',
      'The estimated wait time is about eight minutes.',
      'All of our agents are currently busy assisting other customers.',
    ]) {
      expect(looksLikeHold(line), line).toBe(true);
    }
  });

  it('does not mistake a conversation for a hold queue', () => {
    for (const line of ['Riverside Pharmacy, this is Dana. How can I help?', 'Your prescription is ready for pickup after three.', 'I can hold the order for you until Friday.']) {
      expect(looksLikeHold(line), line).toBe(false);
    }
  });
});

describe('isMeaningfulSpeech', () => {
  it('ignores what speech-to-text invents from music and silence', () => {
    for (const noise of ['Thank you.', 'you', '♪ ♪', '[Music]', 'Okay.', '...', '']) expect(isMeaningfulSpeech(noise), noise).toBe(false);
  });

  it('counts a few real words', () => {
    expect(isMeaningfulSpeech('Riverside Pharmacy, this is Dana.')).toBe(true);
    expect(isMeaningfulSpeech('Yes it is')).toBe(true);
    expect(isMeaningfulSpeech('Yes, sure')).toBe(false);
  });
});
