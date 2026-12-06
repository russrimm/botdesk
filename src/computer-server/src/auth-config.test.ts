import { describe, expect, it } from 'vitest';
import { isAuthorized, presentedTokens, safeEqual } from './auth';
import { loadConfig, parseDisplaySize } from './config';
import { findUser } from './privileges';

describe('authentication helpers', () => {
  it('compares tokens of any length in constant time semantics', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', 'x')).toBe(false);
  });

  it('reads Bearer and X-Computer-Token credentials', () => {
    expect(presentedTokens({ authorization: 'Bearer abc' })).toEqual(['abc']);
    expect(presentedTokens({ authorization: 'bearer   spaced  ' })).toEqual(['spaced']);
    expect(presentedTokens({ 'x-computer-token': ' direct ' })).toEqual(['direct']);
    expect(presentedTokens({ authorization: 'Bearer entra', 'x-computer-token': 'app' })).toEqual(['entra', 'app']);
    expect(presentedTokens({ authorization: 'Basic abc' })).toEqual([]);
    expect(presentedTokens({ authorization: ['Bearer first', 'Bearer second'] })).toEqual(['first']);
    expect(presentedTokens({})).toEqual([]);
  });

  it('is open without a configured token and strict with one (either header may carry it)', () => {
    expect(isAuthorized(undefined, {})).toBe(true);
    expect(isAuthorized('secret', {})).toBe(false);
    expect(isAuthorized('secret', { authorization: 'Bearer wrong' })).toBe(false);
    expect(isAuthorized('secret', { authorization: 'Bearer secret' })).toBe(true);
    expect(isAuthorized('secret', { 'x-computer-token': 'secret' })).toBe(true);
    // An ingress that consumes Authorization (Entra) still lets the app token through the other header.
    expect(isAuthorized('secret', { authorization: 'Bearer entra-token', 'x-computer-token': 'secret' })).toBe(true);
  });
});

describe('loadConfig', () => {
  it('listens on COMPUTER_PORT, then PORT, then 8080', () => {
    expect(loadConfig({}).port).toBe(8080);
    expect(loadConfig({ PORT: '9000' }).port).toBe(9000);
    expect(loadConfig({ PORT: '9000', COMPUTER_PORT: '9100' }).port).toBe(9100);
    expect(loadConfig({ COMPUTER_PORT: '0' }).port).toBe(0);
    expect(loadConfig({ COMPUTER_PORT: '', PORT: '9000' }).port).toBe(9000); // blank counts as unset
    expect(loadConfig({ COMPUTER_PORT: '  ', PORT: '' }).port).toBe(8080);
  });

  it('rejects ports and sizes that make no sense, naming the variable', () => {
    expect(() => loadConfig({ COMPUTER_PORT: 'abc' })).toThrow('COMPUTER_PORT');
    expect(() => loadConfig({ PORT: '70000' })).toThrow('PORT');
    expect(() => loadConfig({ DISPLAY_SIZE: '800' })).toThrow('DISPLAY_SIZE');
    expect(() => loadConfig({ DESKTOP_CAPTURE: 'gimp' })).toThrow('DESKTOP_CAPTURE');
    expect(() => loadConfig({ COMPUTER_STATE_MODE: 'forever' })).toThrow('COMPUTER_STATE_MODE');
  });

  it('reads the documented defaults and overrides', () => {
    const defaults = loadConfig({});
    expect(defaults).toMatchObject({ host: '0.0.0.0', display: ':99', headless: false, enableVnc: false, runAsUser: 'bot', backend: 'local-linux-desktop', stateMode: 'persistent', maxScreens: 20 });
    expect(defaults.token).toBeUndefined();
    expect(defaults.displaySize).toEqual({ width: 1280, height: 800, depth: 24 });
    const custom = loadConfig({
      COMPUTER_TOKEN: '  tok  ',
      COMPUTER_HOST: '127.0.0.1',
      DISPLAY: ':5',
      DISPLAY_SIZE: '1920x1080',
      BROWSER_HEADLESS: 'true',
      ENABLE_VNC: '1',
      ALLOW_PRIVATE_HOSTS: '127.0.0.1, *.test',
      BROWSER_ARGS: '--a --b=1',
      DATA_DIR: '/data',
      WORKSPACE_DIR: '/work',
      COMPUTER_STATE_MODE: 'ephemeral',
    });
    expect(custom).toMatchObject({ token: 'tok', host: '127.0.0.1', display: ':5', headless: true, enableVnc: true, stateMode: 'ephemeral' });
    expect(custom.displaySize).toEqual({ width: 1920, height: 1080, depth: 24 });
    expect(custom.allowPrivateHosts).toEqual(['127.0.0.1', '*.test']);
    expect(custom.browserArgs).toEqual(['--a', '--b=1']);
    expect(loadConfig({ COMPUTER_TOKEN: '   ' }).token).toBeUndefined();
    expect(parseDisplaySize('1024x768')).toEqual({ width: 1024, height: 768, depth: 24 });
  });
});

describe('findUser', () => {
  const passwd = ['root:x:0:0:root:/root:/bin/bash', 'bot:x:10001:10002::/home/bot:/bin/bash', 'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin'].join('\n');
  it('finds users by exact name', () => {
    expect(findUser('bot', passwd)).toEqual({ name: 'bot', uid: 10001, gid: 10002, home: '/home/bot' });
    expect(findUser('bo', passwd)).toBeUndefined();
    expect(findUser('missing', passwd)).toBeUndefined();
  });
});
