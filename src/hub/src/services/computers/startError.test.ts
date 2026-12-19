import { describe, expect, it } from 'vitest';
import { computerStartMessage } from './startError';

describe('computerStartMessage', () => {
  it('explains a missing browser component without exposing file paths', () => {
    const error = Object.assign(new Error("Cannot find package 'playwright' imported from D:\\repos\\botdesk\\src\\hub\\dist\\main.mjs"), { code: 'ERR_MODULE_NOT_FOUND' });
    const message = computerStartMessage(error);
    expect(message).toMatch(/browser component/i);
    expect(message).not.toMatch(/main\.mjs|D:\\|repos/);
  });
  it('redacts absolute paths from any other start failure and keeps the reason', () => {
    const message = computerStartMessage(new Error("Executable doesn't exist at C:\\Users\\me\\AppData\\Local\\ms-playwright\\chromium-1\\chrome.exe"));
    expect(message).toContain("Executable doesn't exist");
    expect(message).not.toMatch(/C:\\Users|ms-playwright/);
  });
  it('redacts posix paths too', () => {
    expect(computerStartMessage(new Error('spawn failed at /home/node/app/src/hub/dist/main.mjs'))).not.toContain('/home/node');
  });
});
