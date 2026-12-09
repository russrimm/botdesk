// @vitest-environment jsdom
import { act, render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Link, botPath, groupPath, navigate, parseRoute, routePath, useRoute, type Route } from './router';

describe('parseRoute', () => {
  it('maps hashes to routes', () => {
    expect(parseRoute('')).toEqual({ name: 'home' });
    expect(parseRoute('#')).toEqual({ name: 'home' });
    expect(parseRoute('#/')).toEqual({ name: 'home' });
    expect(parseRoute('#/bots/bot_1')).toEqual({ name: 'bot', botId: 'bot_1' });
    expect(parseRoute('#/groups/grp_1')).toEqual({ name: 'group', groupId: 'grp_1' });
    expect(parseRoute('#/memory')).toEqual({ name: 'memory', botId: undefined });
    expect(parseRoute('#/memory/bot_1')).toEqual({ name: 'memory', botId: 'bot_1' });
    expect(parseRoute('#/teach/bot_1')).toEqual({ name: 'teach', botId: 'bot_1' });
    for (const page of ['computer', 'inbox', 'more', 'vault', 'rules', 'skills', 'routines', 'connectors', 'mail', 'groups', 'notifications', 'settings', 'audit']) {
      expect(parseRoute(`#/${page}`)).toEqual({ name: page });
    }
  });

  it('decodes ids and ignores query strings', () => {
    expect(parseRoute('#/bots/a%20b%2Fc')).toEqual({ name: 'bot', botId: 'a b/c' });
    expect(parseRoute('#/vault?tab=logins')).toEqual({ name: 'vault' });
  });

  it('opens a section of the Settings page', () => {
    expect(parseRoute('#/settings/computer')).toEqual({ name: 'settings', section: 'computer' });
    expect(parseRoute('#/settings/elsewhere')).toEqual({ name: 'notfound' });
  });

  it('treats everything else as not found', () => {
    for (const hash of ['#/nope', '#/bots', '#/vault/extra', '#/computer/1']) {
      expect(parseRoute(hash), hash).toEqual({ name: 'notfound' });
    }
  });

  it('round-trips through routePath', () => {
    const routes: Route[] = [
      { name: 'home' },
      { name: 'bot', botId: 'a b/c' },
      { name: 'group', groupId: 'grp_1' },
      { name: 'memory', botId: 'bot_1' },
      { name: 'teach' },
      { name: 'settings' },
      { name: 'settings', section: 'computer' },
    ];
    for (const route of routes) expect(parseRoute(`#${routePath(route)}`)).toEqual(route.name === 'teach' ? { name: 'teach', botId: undefined } : route);
    expect(routePath({ name: 'settings', section: 'computer' })).toBe('/settings/computer');
    expect(botPath('x y')).toBe('/bots/x%20y');
    expect(groupPath('g')).toBe('/groups/g');
  });
});

describe('navigation', () => {
  it('sets the hash, updates useRoute, and renders hash links', () => {
    window.location.hash = '';
    const { result } = renderHook(() => useRoute());
    expect(result.current).toEqual({ name: 'home' });
    act(() => {
      navigate('/vault');
    });
    expect(window.location.hash).toBe('#/vault');
    act(() => {
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(result.current).toEqual({ name: 'vault' });
    render(<Link to="/rules">Auto Review</Link>);
    expect(screen.getByRole('link', { name: 'Auto Review' }).getAttribute('href')).toBe('#/rules');
  });

  it('does nothing when already there, and can replace instead of push', () => {
    window.location.hash = '#/rules';
    const before = window.history.length;
    navigate('/rules');
    expect(window.history.length).toBe(before);
    navigate('/mail', { replace: true });
    expect(window.location.hash).toBe('#/mail');
    expect(window.history.length).toBe(before);
    window.location.hash = '';
  });
});
