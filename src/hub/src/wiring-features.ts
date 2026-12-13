import { join } from 'node:path';
import { createTokenProvider, type TokenProvider } from '@botdesk/agent';
import { BotdeskError } from '@botdesk/shared';
import type { HubContext } from './context';
import { ConnectorServiceImpl } from './connectors/service';
import {
  GRAPH_SCOPE,
  GraphMailProvider,
  LocalMailProvider,
  MailServiceImpl,
  type InboundSink,
  type MailProvider,
  type OutboundMail,
} from './mail';
import { createConnectorsPort } from './ports/features/connectors-port';
import { optionalService } from './ports/features/core-services';
import { featureEnv, type FeatureEnv } from './ports/features/env';
import { createMailPort } from './ports/features/mail-port';
import { createPhonePort } from './ports/features/phone-port';
import { createRoutinesPort } from './ports/features/routines-port';
import { errorMessage, systemNow } from './ports/features/util';
import { PushServiceImpl } from './push';
import { SchedulerLease } from './routines/lease';
import { RoutineScheduler } from './routines/scheduler';
import { RoutineServiceImpl } from './routines/service';
import { WatchChecker } from './routines/watch';
import { PORT_KEYS, registerService, SERVICE_KEYS, type BotService } from './services/types';
import { SKILL_IMPORT_SERVICE_KEY, SkillImportServiceImpl } from './skill-import/service';
import { InitiativeJob, InitiativeService } from './suggestions/initiative';
import { INITIATIVE_SERVICE_KEY } from './suggestions/routes';
import { SUGGESTION_SERVICE_KEY, SuggestionServiceImpl } from './suggestions/service';
import { RECORDING_SERVICE_KEY, RecordingServiceImpl } from './teach/service';
import { TwilioProvider } from './telephony/providers/twilio';
import { createRealtimeClient } from './telephony/realtime-client';
import { TelephonyService, missingVoiceSettings, type VoiceBackends } from './telephony/service';
import { initTelemetry, shutdownTelemetry } from './telemetry';

/** Extra service keys of this module (the core keys live in `services/types.ts`). */
export const FEATURE_KEYS = {
  suggestions: SUGGESTION_SERVICE_KEY,
  initiative: INITIATIVE_SERVICE_KEY,
  recordings: RECORDING_SERVICE_KEY,
  skillImport: SKILL_IMPORT_SERVICE_KEY,
  scheduler: 'routineScheduler',
  initiativeJob: 'initiativeJob',
} as const;

export interface FeatureWiringOptions {
  /** Environment for the feature settings (default `process.env`). */
  env?: Record<string, string | undefined>;
  /** Start the scheduler, the initiative job, the mail provider and telemetry. Default: not in test mode. */
  background?: boolean;
}

/** Stands in for a mail provider that is selected but not configured: the hub keeps running, sending explains why not. */
class UnconfiguredMailProvider implements MailProvider {
  readonly kind = 'graph' as const;
  constructor(private readonly reason: string) {}
  async start(_sink: InboundSink): Promise<void> {}
  async stop(): Promise<void> {}
  async send(_mail: OutboundMail): Promise<{ providerMessageId?: string }> {
    throw new BotdeskError('conflict', `Email is not configured on this hub: ${this.reason}`, 503);
  }
}

function createMailProvider(ctx: HubContext, env: FeatureEnv): MailProvider {
  if (ctx.config.mail.provider === 'local') {
    return new LocalMailProvider({
      host: env.mailSmtpHost,
      port: env.mailSmtpPort,
      outboxDir: join(ctx.config.home, 'mail', 'outbox'),
      log: ctx.log,
    });
  }
  const mailbox = env.graphMailbox;
  if (!mailbox) {
    ctx.log.warn('MAIL_PROVIDER=graph needs GRAPH_MAILBOX; email is disabled until it is set');
    return new UnconfiguredMailProvider('set GRAPH_MAILBOX to the bot mailbox.');
  }
  let credential:
    | Promise<{ getToken(scope: string): Promise<{ token: string } | null> }>
    | undefined;
  const lease = new SchedulerLease(ctx.store, systemNow, {
    name: 'mail-poller',
    ttlMs: Math.max(60_000, env.graphPollSeconds * 3000),
  });
  return new GraphMailProvider({
    mailbox,
    pollSeconds: env.graphPollSeconds,
    sendAsAlias: env.graphSendAsAlias,
    log: ctx.log,
    leader: () => lease.ensure(),
    tokenProvider: async () => {
      credential ??= import('@azure/identity').then(
        ({ DefaultAzureCredential }) => new DefaultAzureCredential(),
      );
      const token = await (await credential).getToken(GRAPH_SCOPE);
      if (!token) throw new BotdeskError('internal', 'Could not get a Microsoft Graph token.', 500);
      return token.token;
    },
    cursor: {
      get: async () =>
        (await ctx.store.get<{ id: string; value: string }>('mail_cursor', 'graph'))?.value,
      set: async (value) => {
        await ctx.store.put('mail_cursor', { id: 'graph', value });
      },
    },
  });
}

/**
 * The real carrier and voice model, when calls are turned on and fully configured. Otherwise undefined: the hub keeps
 * running, `GET /api/phone/config` says what is missing, and the agent is not offered the tool.
 */
function createVoiceBackends(ctx: HubContext): VoiceBackends | undefined {
  const voice = ctx.config.voice;
  if (!voice.enabled) return undefined;
  const missing = missingVoiceSettings(ctx.config);
  if (missing.length > 0) {
    ctx.log.warn({ missing }, 'VOICE_CALLS_ENABLED is set but phone calls are not configured; they stay off until these are set');
    return undefined;
  }
  const { accountSid, authToken, fromNumber, apiBase } = voice.twilio;
  const { endpoint, deployment } = voice.realtime;
  if (!accountSid || !authToken || !fromNumber || !endpoint || !deployment) return undefined;
  const provider = new TwilioProvider({ accountSid, authToken, fromNumber, apiBase, publicBaseUrl: () => ctx.config.publicBaseUrl });
  let token: TokenProvider | undefined;
  return {
    kind: 'real',
    provider,
    publicBaseUrl: () => ctx.config.publicBaseUrl,
    fromNumber,
    realtime: (handlers, config) =>
      createRealtimeClient({
        endpoint,
        deployment,
        tokenProvider: async () => {
          if (!token) {
            const { DefaultAzureCredential } = await import('@azure/identity');
            token = createTokenProvider(new DefaultAzureCredential(), voice.realtime.tokenScope);
          }
          return token();
        },
        carrierFormat: provider.audioFormat,
        modelAudio: voice.realtime.audio,
        config,
        handlers,
      }),
  };
}

/**
 * Registers feature services (routines, connectors, mail, phone calls, push, suggestions, teach, skill import, telemetry) on
 * `ctx.services`. OWNED BY hub-features (H2). Runs after `registerCoreServices`; core services are looked up lazily at call
 * time, so the order of registration never matters.
 *
 * Registered under `SERVICE_KEYS`: `push`, `mail`, `connectors`, `routines`, `inputTap`, `phone`; under `PORT_KEYS`: the
 * agent ports `port:mail`, `port:routines`, `port:connectors`, `port:phone`; under `FEATURE_KEYS`: `suggestions`,
 * `initiative`, `recordings`, `skillImport`, `routineScheduler`, `initiativeJob`.
 *
 * Timers, ports and exporters (routine scheduler, initiative job, mail provider, telemetry) start only when `background`
 * is true; by default that is "not in test mode". Everything stops in `ctx.onClose`; live phone calls are hung up even
 * earlier, in `ctx.onDrain`, while their media streams are still open.
 */
export async function registerFeatureServices(
  ctx: HubContext,
  options: FeatureWiringOptions = {},
): Promise<void> {
  const env = featureEnv(options.env);
  const background = options.background ?? !ctx.config.testMode;

  if (background) {
    const telemetry = await initTelemetry({
      ...(options.env ? { env: options.env } : {}),
      log: { warn: (message) => ctx.log.warn(message) },
    });
    if (telemetry.enabled) ctx.onClose.push(() => shutdownTelemetry());
  }

  // The dev-only switches are honored only with dev authentication: with Entra they would weaken a production hub.
  const dev = ctx.config.authMode === 'dev';
  if (!dev && (env.allowLocalCommandConnectors || env.allowPrivateConnectorUrls)) {
    ctx.log.warn(
      'ALLOW_LOCAL_COMMAND_CONNECTORS and ALLOW_PRIVATE_CONNECTOR_URLS only apply with AUTH_MODE=dev and are ignored',
    );
  }

  const push = new PushServiceImpl(ctx);
  registerService(ctx, SERVICE_KEYS.push, push);

  const mail = new MailServiceImpl(ctx, {
    provider: createMailProvider(ctx, env),
    domain: ctx.config.mail.domain,
  });
  registerService(ctx, SERVICE_KEYS.mail, mail);

  const connectors = new ConnectorServiceImpl(ctx, {
    allowPrivateUrls: dev && env.allowPrivateConnectorUrls,
    allowLocalCommands: dev && env.allowLocalCommandConnectors,
  });
  registerService(ctx, SERVICE_KEYS.connectors, connectors);
  ctx.onClose.push(() => connectors.closeAll());

  const routines = new RoutineServiceImpl(ctx);
  registerService(ctx, SERVICE_KEYS.routines, routines);
  mail.setEmailHandler(async (args) => {
    await routines.handleEmail(args);
  });
  const watch = new WatchChecker(ctx, {
    now: systemNow,
    connectors: () => optionalService<ConnectorServiceImpl>(ctx, SERVICE_KEYS.connectors),
  });
  const scheduler = new RoutineScheduler(ctx, routines, watch, {
    tickMs: env.schedulerTickSeconds * 1000,
  });
  registerService(ctx, FEATURE_KEYS.scheduler, scheduler);
  ctx.onClose.push(async () => {
    await scheduler.stop();
    await routines.flush(5000);
  });

  const suggestions = new SuggestionServiceImpl(ctx);
  registerService(ctx, FEATURE_KEYS.suggestions, suggestions);
  const initiative = new InitiativeService(ctx, suggestions);
  registerService(ctx, FEATURE_KEYS.initiative, initiative);
  const initiativeJob = new InitiativeJob(ctx, initiative);
  registerService(ctx, FEATURE_KEYS.initiativeJob, initiativeJob);
  ctx.onClose.push(() => initiativeJob.stop());

  const recordings = new RecordingServiceImpl(ctx);
  registerService(ctx, FEATURE_KEYS.recordings, recordings);
  registerService(ctx, SERVICE_KEYS.inputTap, recordings);
  ctx.onClose.push(() => recordings.close());
  void recordings
    .recoverStale()
    .catch((err: unknown) =>
      ctx.log.warn({ err: errorMessage(err) }, 'could not recover open recordings'),
    );

  registerService(
    ctx,
    FEATURE_KEYS.skillImport,
    new SkillImportServiceImpl(ctx, env.githubToken ? { token: env.githubToken } : {}),
  );

  // What the agent can do with mail, routines and connectors goes through these ports.
  registerService(
    ctx,
    PORT_KEYS.mail,
    createMailPort(ctx, () => mail),
  );
  registerService(
    ctx,
    PORT_KEYS.routines,
    createRoutinesPort(() => routines),
  );
  registerService(
    ctx,
    PORT_KEYS.connectors,
    createConnectorsPort(() => connectors),
  );

  // Phone calls: the service always exists (its routes answer 404 until a carrier is installed); the agent's port is
  // offered only while the hub can really place calls.
  const phone = new TelephonyService(ctx);
  registerService(ctx, SERVICE_KEYS.phone, phone);
  registerService(
    ctx,
    PORT_KEYS.phone,
    createPhonePort(() => phone),
  );
  const voiceBackends = createVoiceBackends(ctx);
  if (voiceBackends) phone.setBackends('real', voiceBackends);
  // Live calls are hung up first, while their media streams are still open (see `HubContext.onDrain`); the close hook covers
  // a hub that never started a server.
  ctx.onDrain.push(() => phone.shutdown());
  ctx.onClose.push(() => phone.shutdown());

  // A deleted bot takes its routines, suggestions and open recording with it.
  const bots = optionalService<BotService>(ctx, SERVICE_KEYS.bots);
  if (bots) {
    const unsubscribe = bots.onDeleted(async (bot) => {
      await routines.removeForBot(bot.id);
      await suggestions.removeForBot(bot.id);
      await recordings.removeForBot(bot.id);
      await phone.removeForBot(bot.userId, bot.id);
    });
    ctx.onClose.push(() => unsubscribe());
  }

  if (background) {
    scheduler.start();
    if (env.initiativeEnabled) initiativeJob.start();
    ctx.onClose.push(() => mail.stop());
    void mail
      .start()
      .catch((err: unknown) =>
        ctx.log.warn({ err: errorMessage(err) }, 'the mail provider could not be started'),
      );
    void phone
      .recoverOrphans()
      .catch((err: unknown) => ctx.log.warn({ err: errorMessage(err) }, 'could not close calls left open by a previous process'));
  }
}
