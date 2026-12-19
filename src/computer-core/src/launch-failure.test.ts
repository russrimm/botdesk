import { describe, expect, it } from 'vitest';
import { launchFailureMessage } from './local-chromium';

describe('launchFailureMessage', () => {
  it('explains a missing Playwright package without exposing the file path', () => {
    const error = Object.assign(new Error("Cannot find package 'playwright' imported from D:\\app\\src\\hub\\dist\\main.mjs"), { code: 'ERR_MODULE_NOT_FOUND' });
    const message = launchFailureMessage(error);
    expect(message).toContain('npm ci');
    expect(message).not.toContain('main.mjs');
  });

  it('keeps other launch errors as they are', () => {
    expect(launchFailureMessage(new Error('Executable does not exist'))).toContain('Executable does not exist');
    const other = Object.assign(new Error("Cannot find package 'left-pad'"), { code: 'ERR_MODULE_NOT_FOUND' });
    expect(launchFailureMessage(other)).toContain('left-pad');
  });
});
