import { describe, expect, it } from 'vitest';
import { skillOriginUrl } from './skills';

describe('skillOriginUrl', () => {
  const commit = 'a'.repeat(40);

  it('links to the skill folder at the commit it was read at, encoding every part of the path', () => {
    expect(skillOriginUrl({ repository: 'github/awesome-copilot', folder: 'skills/pdf', commit })).toBe(`https://github.com/github/awesome-copilot/tree/${commit}/skills/pdf`);
    expect(skillOriginUrl({ repository: 'o/r', folder: 'a b/c#d/?x', commit })).toBe(`https://github.com/o/r/tree/${commit}/a%20b/c%23d/%3Fx`);
  });

  it('links to the repository root for a skill that sits at the top', () => {
    expect(skillOriginUrl({ repository: 'o/r', folder: '', commit })).toBe(`https://github.com/o/r/tree/${commit}`);
  });
});
