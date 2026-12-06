import { demoHostResolverRule, startDemoSite } from '@botdesk/demo-site';
import type { DemoSite } from '@botdesk/demo-site';
import { DEFAULT_NETWORK_POLICY } from '@botdesk/shared';
import type { Browser, BrowserContext } from 'playwright';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NetworkPolicyEnforcer } from './network-policy';
import { makeTempDir, removeDir } from './test-support';

/** `NetworkPolicyEnforcer.install` on a context that someone else created (for example the hub or computer-server). */
describe('NetworkPolicyEnforcer.install', () => {
  let site: DemoSite;
  let browser: Browser;
  let context: BrowserContext;
  let dir: string;

  beforeEach(async () => {
    site = await startDemoSite();
    dir = await makeTempDir('guard-');
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ args: [demoHostResolverRule()] });
    context = await browser.newContext();
  });
  afterEach(async () => {
    await browser.close();
    await site.close();
    await removeDir(dir);
  });

  it('blocks private targets, redirect hops and WebSockets on a context it is installed on', async () => {
    const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { allowPrivateHosts: ['*.test'] });
    await enforcer.install(context);
    const page = await context.newPage();
    await page.waitForTimeout(250); // the redirect guard attaches asynchronously to new pages

    const origin = site.url('acme.test');
    const ping = `http://127.0.0.1:${site.port}/__test/ping`;
    await page.goto(`${origin}/`);
    expect(await page.title()).toBe('Acme demo site');

    await expect(page.goto(ping)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
    await page.waitForTimeout(150);
    await expect(page.goto(`${origin}/__test/redirect?to=${encodeURIComponent(ping)}`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
    await page.waitForTimeout(150);
    await page.goto(`${origin}/`);
    const wsResult = await page.evaluate(
      (target) =>
        new Promise<string>((resolve) => {
          const ws = new WebSocket(target);
          ws.onopen = () => resolve('open');
          ws.onerror = () => resolve('error');
          ws.onclose = (e) => resolve(`closed ${e.code}`);
        }),
      `ws://127.0.0.1:${site.port}/socket`,
    );
    expect(wsResult).toMatch(/^(error|closed 1008)$/);
    expect(site.state.pings).toEqual([]);
  });

  it('applies to pages that already existed when it was installed', async () => {
    const existing = await context.newPage();
    await new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { allowPrivateHosts: ['*.test'] }).install(context);
    await existing.waitForTimeout(250);
    const ping = `http://127.0.0.1:${site.port}/__test/ping`;
    await expect(existing.goto(`${site.url('acme.test')}/__test/redirect?to=${encodeURIComponent(ping)}`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
    expect(site.state.pings).toEqual([]);
  });
});
