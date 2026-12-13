/**
 * Environment variables read by the feature modules (routines, mail, connectors, push, suggestions).
 * They are parsed here rather than in `config.ts` (owned by hub-core). Defaults are safe for local development.
 *
 *  MAIL_SMTP_HOST / MAIL_SMTP_PORT    bind address of the local SMTP sink (default 127.0.0.1:2525)
 *  GRAPH_MAILBOX                      mailbox (user principal name or object id) used when MAIL_PROVIDER=graph
 *  GRAPH_MAIL_POLL_SECONDS            inbox polling interval for the Graph provider (default 60, minimum 15)
 *  GRAPH_SEND_AS_ALIAS                "1" sends outgoing Graph mail from the user's bot address (the mailbox needs that alias)
 *  ALLOW_LOCAL_COMMAND_CONNECTORS     "1" enables `mcp-command` connectors (spawns processes on the hub host; dev only)
 *  ALLOW_PRIVATE_CONNECTOR_URLS       "1" lets remote MCP connectors target private/loopback hosts (dev only)
 *  GITHUB_WEBHOOK_SECRET              verifies `X-Hub-Signature-256` on `event` triggers with source `github`
 *  SLACK_SIGNING_SECRET               verifies `X-Slack-Signature` on `event` triggers with source `slack`
 *  GITHUB_TOKEN                       optional; raises GitHub's limit for importing skills from 60 to 5,000 requests an hour. It is
 *                                     sent to api.github.com and raw.githubusercontent.com only, and a token with no permissions is enough
 *  INITIATIVE_ENABLED                 "0" disables the daily initiative job (suggestions)
 *  SCHEDULER_TICK_SECONDS             how often the routine scheduler looks for due work (default 15, minimum 1)
 */
export interface FeatureEnv {
  mailSmtpHost: string;
  mailSmtpPort: number;
  graphMailbox?: string;
  graphPollSeconds: number;
  graphSendAsAlias: boolean;
  allowLocalCommandConnectors: boolean;
  allowPrivateConnectorUrls: boolean;
  eventSecrets: { github?: string; slack?: string };
  githubToken?: string;
  initiativeEnabled: boolean;
  schedulerTickSeconds: number;
}

const flag = (value: string | undefined): boolean =>
  value === '1' || value?.toLowerCase() === 'true';

function int(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = value === undefined || value.trim() === '' ? Number.NaN : Number(value);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function featureEnv(env: Record<string, string | undefined> = process.env): FeatureEnv {
  const mailbox = env['GRAPH_MAILBOX']?.trim();
  const githubToken = env['GITHUB_TOKEN']?.trim();
  return {
    mailSmtpHost: env['MAIL_SMTP_HOST']?.trim() || '127.0.0.1',
    mailSmtpPort: int(env['MAIL_SMTP_PORT'], 2525, 0, 65535),
    ...(mailbox ? { graphMailbox: mailbox } : {}),
    graphPollSeconds: int(env['GRAPH_MAIL_POLL_SECONDS'], 60, 15, 3600),
    graphSendAsAlias: flag(env['GRAPH_SEND_AS_ALIAS']),
    allowLocalCommandConnectors: flag(env['ALLOW_LOCAL_COMMAND_CONNECTORS']),
    allowPrivateConnectorUrls: flag(env['ALLOW_PRIVATE_CONNECTOR_URLS']),
    eventSecrets: {
      ...(env['GITHUB_WEBHOOK_SECRET'] ? { github: env['GITHUB_WEBHOOK_SECRET'] } : {}),
      ...(env['SLACK_SIGNING_SECRET'] ? { slack: env['SLACK_SIGNING_SECRET'] } : {}),
    },
    ...(githubToken ? { githubToken } : {}),
    initiativeEnabled: env['INITIATIVE_ENABLED'] !== '0',
    schedulerTickSeconds: int(env['SCHEDULER_TICK_SECONDS'], 15, 1, 3600),
  };
}
