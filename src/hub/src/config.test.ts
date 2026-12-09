import { afterEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { loadConfig } from './config';
import { startHub, type RunningHub } from './start';

describe('configuration', () => {
  it('listens on this machine only under dev auth, and everywhere under Entra, unless HOST says otherwise', () => {
    expect(loadConfig({}, { testMode: true }).host).toBe('127.0.0.1');
    expect(loadConfig({ AUTH_MODE: 'dev' }, { testMode: true }).host).toBe('127.0.0.1');
    expect(loadConfig({ AUTH_MODE: 'entra' }, { testMode: true }).host).toBe('0.0.0.0');
    expect(loadConfig({ AUTH_MODE: 'dev', HOST: '0.0.0.0' }, { testMode: true }).host).toBe('0.0.0.0');
    expect(loadConfig({ AUTH_MODE: 'entra', HOST: '10.0.0.4' }, { testMode: true }).host).toBe('10.0.0.4');
    expect(loadConfig({ HOST: '  ' }, { testMode: true }).host).toBe('127.0.0.1'); // empty counts as unset
  });

  it('reads the settings of the Azure and Windows backends', () => {
    const config = loadConfig(
      {
        HUB_OBJECT_ID: '0b8a7d2e-4c1f-4f3a-9d57-1a2b3c4d5e6f',
        AZURE_TENANT_ID: 'tenant-1',
        W365_POOL_ID: 'pool-1',
        W365_SESSION_API: 'https://api.example.com',
        W365_TOKEN_SCOPE: 'api://w365/.default',
        WSL_AUTO_SETUP: 'true',
        WSL_ENABLE_VNC: '1',
        WSL_PORT: '18090',
      },
      { testMode: true },
    );
    expect(config.azure).toMatchObject({ hubObjectId: '0b8a7d2e-4c1f-4f3a-9d57-1a2b3c4d5e6f', tenantId: 'tenant-1' });
    expect(config.w365).toEqual({ route: 'session-api', gatewayMaxComputers: 1, poolId: 'pool-1', sessionApi: 'https://api.example.com', tokenScope: 'api://w365/.default' });
    expect(config.wsl).toEqual({ autoSetup: true, enableVnc: true, headlessBrowser: false, port: 18090 });
    expect(loadConfig({}, { testMode: true }).wsl).toEqual({ autoSetup: false, enableVnc: false, headlessBrowser: false });
  });

  it('reads the Windows 365 gateway route, which defaults to the session API', () => {
    expect(loadConfig({}, { testMode: true }).w365.route).toBe('session-api');
    const config = loadConfig(
      {
        W365_ROUTE: 'gateway',
        W365_GATEWAY_URL: 'https://agent365.example/agents/tenants/t/servers/mcp_W365ComputerUse',
        W365_BLUEPRINT_ID: '11111111-1111-4111-8111-111111111111',
        W365_AGENT_IDENTITY_ID: '22222222-2222-4222-8222-222222222222',
        W365_AGENT_USER: 'agent-1@contoso.example',
        W365_TOKEN_SCOPE: 'api://agent365/.default',
        W365_GATEWAY_MAX_COMPUTERS: '3',
        W365_BROWSER_MODE: 'legacy',
      },
      { testMode: true },
    );
    expect(config.w365).toEqual({
      route: 'gateway',
      gatewayUrl: 'https://agent365.example/agents/tenants/t/servers/mcp_W365ComputerUse',
      blueprintId: '11111111-1111-4111-8111-111111111111',
      agentIdentityId: '22222222-2222-4222-8222-222222222222',
      agentUser: 'agent-1@contoso.example',
      tokenScope: 'api://agent365/.default',
      gatewayMaxComputers: 3,
      browserMode: 'legacy',
    });
    expect(() => loadConfig({ W365_ROUTE: 'portal' }, { testMode: true })).toThrow();
    expect(() => loadConfig({ W365_GATEWAY_MAX_COMPUTERS: '0' }, { testMode: true })).toThrow();
    expect(() => loadConfig({ W365_BROWSER_MODE: 'firefox' }, { testMode: true })).toThrow();
  });
});

describe('startHub', () => {
  let running: RunningHub | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  const logLines = (): { lines: string[]; log: ReturnType<typeof pino> } => {
    const lines: string[] = [];
    return { lines, log: pino({ level: 'warn' }, { write: (line: string) => void lines.push(line) }) };
  };

  it('warns when dev auth is reachable from beyond this machine, and only then', async () => {
    const exposed = logLines();
    running = await startHub(loadConfig({ AUTH_MODE: 'dev', HOST: '0.0.0.0' }, { testMode: true, port: 0 }), {
      log: exposed.log as never,
    });
    expect(exposed.lines.join('')).toContain('AUTH_MODE=dev signs everybody in as one user');
    await running.close();

    const local = logLines();
    running = await startHub(loadConfig({ AUTH_MODE: 'dev' }, { testMode: true, port: 0 }), { log: local.log as never });
    expect(local.lines).toEqual([]);
    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });
});
