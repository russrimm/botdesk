import { afterEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { loadConfig } from './config';
import { startHub, type RunningHub } from './start';

describe('configuration', () => {
  it('enables fast chat explicitly and validates the optional keyless speech resource', () => {
    expect(loadConfig({}, { testMode: true }).chat).toMatchObject({ enabled: false });
    const config = loadConfig({
      FAST_CHAT_ENABLED: 'true',
      SPEECH_REGION: 'eastus',
      SPEECH_RESOURCE_ID: '/subscriptions/test/resourceGroups/test/providers/Microsoft.CognitiveServices/accounts/speech-test',
    }, { testMode: true });
    expect(config.chat).toMatchObject({
      enabled: true,
      deployment: 'gpt-5.4-mini',
      speech: { region: 'eastus', voice: 'en-US-Tiana:DragonHDFlashLatestNeural' },
    });
    expect(() => loadConfig({ SPEECH_REGION: 'eastus/evil' }, { testMode: true })).toThrow();
    expect(() => loadConfig({ SPEECH_RESOURCE_ID: 'not-an-arm-id' }, { testMode: true })).toThrow();
  });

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

  it('keeps phone calls off, United States and Canada only, with small limits, unless configured', () => {
    const { voice } = loadConfig({}, { testMode: true });
    expect(voice).toMatchObject({
      enabled: false,
      carrier: 'twilio',
      twilio: { apiBase: 'https://api.twilio.com' },
      allowedCountries: ['1'],
      limits: { maxMinutesPerCall: 30, maxConcurrentPerHub: 2, maxCallsPerDay: 10, dailySpendCapUsd: 5, maxHoldSeconds: 300 },
      realtime: { tokenScope: 'https://cognitiveservices.azure.com/.default', audio: 'g711_ulaw' },
    });

    const on = loadConfig(
      {
        VOICE_CALLS_ENABLED: 'true',
        TWILIO_ACCOUNT_SID: `AC${'0123456789abcdef'.repeat(2)}`,
        TWILIO_AUTH_TOKEN: 'a-long-enough-auth-token',
        TWILIO_FROM_NUMBER: '+15555550100',
        FOUNDRY_ENDPOINT: 'https://foundry.example.test',
        VOICE_REALTIME_DEPLOYMENT: 'realtime-1',
        VOICE_ALLOWED_COUNTRIES: '1, 44',
        VOICE_MAX_CONCURRENT_CALLS: '1',
      },
      { testMode: true },
    ).voice;
    expect(on).toMatchObject({ enabled: true, allowedCountries: ['1', '44'], limits: { maxConcurrentPerHub: 1 }, realtime: { endpoint: 'https://foundry.example.test', deployment: 'realtime-1' } });
    // The auth token is a Secret: it never shows up when the configuration is printed or serialized.
    expect(JSON.stringify(on)).not.toContain('a-long-enough-auth-token');
    expect(on.twilio.authToken?.reveal()).toBe('a-long-enough-auth-token');
  });

  it('refuses phone settings that cannot work or are unsafe', () => {
    const voice = (env: Record<string, string>) => () => loadConfig(env, { testMode: true });
    expect(voice({ TWILIO_ACCOUNT_SID: 'not-a-sid' })).toThrow();
    expect(voice({ TWILIO_FROM_NUMBER: '5555550100' })).toThrow();
    expect(voice({ VOICE_ALLOWED_COUNTRIES: '1,999' })).toThrow(/unsupported calling code/);
    expect(voice({ VOICE_MAX_CALL_MINUTES: '31' })).toThrow();
    expect(voice({ VOICE_REALTIME_AUDIO: 'mp3' })).toThrow();
    // The carrier API is only ever reached over https (http is for the loopback fake of the tests).
    expect(voice({ TWILIO_API_BASE: 'http://api.twilio.example' })).toThrow(/https/);
    expect(loadConfig({ TWILIO_API_BASE: 'http://127.0.0.1:9999' }, { testMode: true }).voice.twilio.apiBase).toBe('http://127.0.0.1:9999');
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

  it('closes the hub even when the server cannot close cleanly, and still reports the failure', async () => {
    running = await startHub(loadConfig({ AUTH_MODE: 'dev' }, { testMode: true, port: 0 }));
    const closed: string[] = [];
    running.hub.onClose.push(() => void closed.push('hub hook'));
    const { app } = running;
    const realClose = app.close.bind(app);
    app.close = (() => Promise.reject(new Error('the server could not close'))) as unknown as typeof app.close;
    await expect(running.close()).rejects.toThrow('the server could not close');
    expect(closed).toEqual(['hub hook']);
    running = undefined;
    await realClose();
  });
});
