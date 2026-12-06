/** Standalone runner: `npm run start -w @botdesk/demo-site` (optionally `PORT=4010 HOST=127.0.0.1`). */
import { DEMO_CREDENTIALS, demoHostResolverRule, startDemoSite } from './server';
import { DEMO_TOTP_SECRET, generateTotp } from './totp';

const port = Number(process.env.PORT ?? process.argv[2] ?? 4010);
const host = process.env.HOST ?? '127.0.0.1';

const site = await startDemoSite({ port, host });
console.log(`BotDesk demo site listening on ${site.url(host)}`);
console.log(`  sign in:      ${DEMO_CREDENTIALS.username} / ${DEMO_CREDENTIALS.password}`);
console.log(`  TOTP secret:  ${DEMO_TOTP_SECRET} (current code ${generateTotp()})`);
console.log(`  Chromium arg: ${demoHostResolverRule()}`);
console.log('  Then browse http://acme.test:%d/ and http://evil.test:%d/', site.port, site.port);

const shutdown = (): void => {
  void site.close().then(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
