#!/usr/bin/env node
/**
 * Live validation of the `aca-sandbox` backend against a real ACA Sandbox group: no hub, no model, so a failure points at
 * one layer. It drives the same `AcaSandboxProvisioner` + `RemoteComputer` the hub uses.
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/live-aca-sandbox.mjs            # all checks, then clean up
 *   node node_modules/tsx/dist/cli.mjs scripts/live-aca-sandbox.mjs --keep     # leave the sandbox running for inspection
 *   node node_modules/tsx/dist/cli.mjs scripts/live-aca-sandbox.mjs --skip-control   # skip the identity positive control
 *   node node_modules/tsx/dist/cli.mjs scripts/live-aca-sandbox.mjs --cleanup  # only delete what an interrupted run left behind
 *
 * Settings (process environment; with azd they are `azd env get-values`): SANDBOX_GROUP, SANDBOX_REGION, SANDBOX_IMAGE,
 * SANDBOX_IDENTITY_ID, AZURE_TENANT_ID, AZURE_SUBSCRIPTION_ID, AZURE_RESOURCE_GROUP; optional HUB_OBJECT_ID (default: the
 * object id of the signed-in identity, which is then the only caller the sandbox port admits).
 *
 * Needs a signed-in identity (`az login` or `azd auth login`) with "Container Apps SandboxGroup Data Owner" on the sandbox
 * group. Creates one or two sandboxes and a snapshot (billable, a few cents) and deletes them at the end; the group disk
 * image is kept (it is reused by the next start). Never prints tokens.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { AcaSandboxProvisioner, INGRESS_SCOPE, RemoteComputer, buildCreateRequest, createSdkSandboxApi, isIdentityIsolated } from '@botdesk/computer-core';

const flags = new Set(process.argv.slice(2));
const KEEP = flags.has('--keep');
const SKIP_CONTROL = flags.has('--skip-control');
const CLEANUP_ONLY = flags.has('--cleanup');

const required = ['SANDBOX_GROUP', 'SANDBOX_REGION', 'SANDBOX_IMAGE', 'SANDBOX_IDENTITY_ID', 'AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID', 'AZURE_RESOURCE_GROUP'];
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Set ${missing.join(', ')} (for example from \`azd env get-values\`).`);
  process.exit(2);
}
const env = process.env;

const USER_ID = 'live-validation';
const RUN = randomBytes(3).toString('hex');
const COMPUTER_ID = `live-${RUN}`;
const CONTROL_ID = `live-control-${RUN}`;

const t0 = Date.now();
const log = (...a) => console.log(`+${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s`, ...a);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' :: ' + String(detail).replace(/\s+/g, ' ').slice(0, 300) : ''}`);
  return ok;
};
async function step(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    return check(name, true, `${detail ?? ''}${detail ? ' ' : ''}(${((Date.now() - started) / 1000).toFixed(1)}s)`);
  } catch (error) {
    const status = error?.statusCode ?? error?.status;
    check(name, false, `${error?.code ? error.code + ': ' : ''}${error?.message ?? error}${status ? ` [HTTP ${status}]` : ''}`);
    return false;
  }
}
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

// -- setup ---------------------------------------------------------------------------------------------------------------
const { DefaultAzureCredential } = await import('@azure/identity');
const credential = new DefaultAzureCredential();

function objectIdFromToken(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).oid;
  } catch {
    return undefined;
  }
}
const hubObjectId = env.HUB_OBJECT_ID ?? objectIdFromToken((await credential.getToken('https://management.azure.com/.default')).token);
if (!hubObjectId) throw new Error('Could not determine the caller object id; set HUB_OBJECT_ID.');

const group = {
  region: env.SANDBOX_REGION,
  subscriptionId: env.AZURE_SUBSCRIPTION_ID,
  resourceGroup: env.AZURE_RESOURCE_GROUP,
  sandboxGroup: env.SANDBOX_GROUP,
};
const api = await createSdkSandboxApi({ ...group, credential });
const sdk = await import('@azure/containerapps-sandbox');
const sdkClient = new sdk.SandboxGroupClient(credential, sdk.endpointForRegion(group.region), group.subscriptionId, group.resourceGroup, group.sandboxGroup);
const computerToken = randomBytes(24).toString('base64url');

const provisioner = new AcaSandboxProvisioner({
  userId: USER_ID,
  computerId: COMPUTER_ID,
  image: env.SANDBOX_IMAGE,
  tenantId: env.AZURE_TENANT_ID,
  hubObjectId,
  identityId: env.SANDBOX_IDENTITY_ID,
  group,
  credential,
  computerToken,
  readyTimeoutMs: 600_000,
});
const computer = new RemoteComputer({ id: COMPUTER_ID, backend: 'aca-sandbox', provisioner });

const sh = async (command, timeoutMs = 60_000) => {
  const result = await computer.exec(command, { timeoutMs });
  return { code: result.exitCode, out: `${result.stdout ?? ''}${result.stderr ? '\n' + result.stderr : ''}`.trim() };
};
const rootSh = async (sandboxId, command) => {
  const result = await api.execInSandbox(sandboxId, { command, user: 'root' });
  return { code: result.exitCode, out: `${result.stdout ?? ''}${result.stderr ? '\n' + result.stderr : ''}`.trim() };
};
const text = (bytes) => Buffer.from(bytes).toString('utf8');
const labelsFor = (user) => ({ 'botdesk-user': user });

async function sandboxIdOf() {
  const found = (await api.listSandboxes({ 'botdesk-user': USER_ID, 'botdesk-computer': COMPUTER_ID }))[0];
  expect(found, 'no sandbox with the computer labels');
  return found.id;
}

async function cleanupAll(reason) {
  log(`cleanup (${reason}): deleting sandboxes and snapshots labelled botdesk-user=${USER_ID}`);
  for (const sandbox of await api.listSandboxes(labelsFor(USER_ID)).catch(() => [])) {
    await api.deleteSandbox(sandbox.id).then(
      () => log(`  deleted sandbox ${sandbox.id}`),
      (e) => log(`  could not delete sandbox ${sandbox.id}: ${e?.message}`),
    );
  }
  try {
    for await (const snapshot of sdkClient.snapshots.list({ labels: labelsFor(USER_ID) })) {
      await sdkClient.snapshots.delete(snapshot.id).then(
        () => log(`  deleted snapshot ${snapshot.id}`),
        (e) => log(`  could not delete snapshot ${snapshot.id}: ${e?.message}`),
      );
    }
  } catch (e) {
    log(`  snapshot cleanup skipped: ${e?.message}`);
  }
}

let aborted = false;
process.on('SIGINT', async () => {
  aborted = true;
  await cleanupAll('interrupted');
  process.exit(130);
});

async function main() {
  log(`group ${group.sandboxGroup} (${group.region}), image ${env.SANDBOX_IMAGE.split('/').pop()}, caller ${hubObjectId}`);
  await cleanupAll('leftovers from earlier runs');

  // 1. base image and start ------------------------------------------------------------------------------------------------
  await step('disk image imported from ACR with the group identity', async () => `id=${await provisioner.ensureDiskImage()}`);
  const started = await step('sandbox created and the computer-server answers through the Entra-protected port', async () => {
    await computer.start();
    const id = await sandboxIdOf();
    const sandbox = await api.getSandbox(id);
    const port = (sandbox.ports ?? []).find((p) => p.port === 8080);
    expect(port?.url, 'port 8080 has no url');
    return `sandbox=${id} state=${sandbox.state} region=${sandbox.region ?? '?'} url=https://${new URL(port.url).host}`;
  });
  if (!started) return;

  const sandboxId = await sandboxIdOf();
  const sandbox = await api.getSandbox(sandboxId);
  const portUrl = (sandbox.ports ?? []).find((p) => p.port === 8080).url;

  await step('create request shape as the service stored it (labels, resources, lifecycle, egress)', async () => {
    const summary = {
      resources: sandbox.resources,
      lifecycle: sandbox.lifecycle,
      egressDefault: sandbox.egressPolicy?.http?.defaultAction,
      egressRules: sandbox.egressPolicy?.http?.hostRules?.length,
      transportRules: sandbox.egressPolicy?.transportRules?.rules?.length,
      portAuth: (sandbox.ports ?? []).map((p) => ({ port: p.port, anonymous: p.auth?.anonymous, entra: p.auth?.entraId?.enabled })),
    };
    return JSON.stringify(summary);
  });
  await step('identity settings: group identity has lifecycle None (isIdentityIsolated)', async () => {
    expect(isIdentityIsolated(sandbox, env.SANDBOX_IDENTITY_ID), `identitySettings=${JSON.stringify(sandbox.identitySettings)}`);
    return JSON.stringify(sandbox.identitySettings);
  });

  // 2. the Entra-protected port --------------------------------------------------------------------------------------------
  const ingressToken = (await credential.getToken(INGRESS_SCOPE)).token;
  await step('port: no credentials -> rejected', async () => {
    const response = await fetch(`${portUrl}/health`, { redirect: 'manual' });
    expect(response.status !== 200, `anonymous request returned ${response.status}`);
    return `HTTP ${response.status}`;
  });
  await step('port: Entra token but no computer token -> rejected by the app-level token', async () => {
    const response = await fetch(`${portUrl}/v1/status`, { headers: { authorization: `Bearer ${ingressToken}` } });
    expect(response.status === 401 || response.status === 403, `returned ${response.status}`);
    return `HTTP ${response.status}`;
  });
  await step('port: Entra token + computer token -> 200', async () => {
    const response = await fetch(`${portUrl}/v1/status`, { headers: { authorization: `Bearer ${ingressToken}`, 'x-computer-token': computerToken } });
    expect(response.status === 200, `returned ${response.status}`);
    return 'HTTP 200';
  });

  // 3. what the computer can do --------------------------------------------------------------------------------------------
  await step('status: running, state mode suspendable', async () => {
    const status = await computer.status();
    expect(status.state === 'running', `state=${status.state}`);
    expect(computer.capabilities.state === 'suspendable', `capabilities.state=${computer.capabilities.state}`);
    return `screens=${status.screens}`;
  });
  await step('shell runs as the unprivileged user "bot"', async () => {
    const r = await sh('id -un; hostname; uname -r; nproc; free -m | sed -n 2p');
    expect(r.code === 0 && r.out.startsWith('bot'), r.out);
    return r.out.split('\n').join(' | ');
  });
  await step('files: write, read, list in the workspace', async () => {
    await computer.writeFile('live-proof.txt', new TextEncoder().encode(`proof-${RUN}`));
    expect(text(await computer.readFile('live-proof.txt')) === `proof-${RUN}`, 'content differs');
    const listing = await computer.listFiles('.');
    expect(listing.some((f) => f.name === 'live-proof.txt'), 'file not listed');
    const onDisk = (await sh('cat /workspace/live-proof.txt')).out;
    expect(onDisk === `proof-${RUN}`, `the shell sees "${onDisk}" in /workspace`);
    return `${listing.length} entries`;
  });
  await step('desktop screen: a screenshot has real pixels', async () => {
    let screens = await computer.listScreens();
    let desktop = screens.find((s) => s.kind === 'desktop') ?? screens[0];
    if (!desktop) desktop = await computer.openScreen({ kind: 'desktop', label: 'Desktop' });
    const frame = await computer.screenshot(desktop.id);
    expect(frame.width > 100 && frame.height > 100 && frame.data.length > 2000, `frame ${frame.width}x${frame.height}, ${frame.data.length} bytes`);
    return `${desktop.kind ?? 'browser'} ${frame.width}x${frame.height} ${frame.mime} ${frame.data.length} bytes`;
  });
  await step('browser screen: Chromium in the sandbox reads https://example.com', async () => {
    const screen = await computer.openScreen({ kind: 'browser', label: 'Live check', url: 'https://example.com' });
    let info;
    for (let i = 0; i < 20; i++) {
      info = await computer.pageInfo(screen.id);
      if (/example/i.test(info.title)) break;
      await sleep(1500);
    }
    expect(/example domain/i.test(info.title), `title="${info.title}" url=${info.url}`);
    return `title="${info.title}"`;
  });

  // 4. egress policy -------------------------------------------------------------------------------------------------------
  const http = (url) => `curl -s -m 10 -o /dev/null -w '%{http_code}' ${url}; true`;
  await step('egress (default policy): the public web is reachable', async () => {
    const r = await sh(http('https://example.com'));
    expect(r.out.endsWith('200'), r.out);
    return r.out;
  });
  await step('egress (default policy): metadata and private addresses are blocked', async () => {
    const metadata = (await sh(http('http://169.254.169.254/metadata/instance?api-version=2021-02-01'))).out;
    const wire = (await sh(http('http://168.63.129.16/'))).out;
    const priv = (await sh(http('http://10.0.0.4/'))).out;
    expect([metadata, wire, priv].every((code) => !/^2/.test(code)), `metadata=${metadata} wireserver=${wire} 10.0.0.4=${priv}`);
    return `metadata=${metadata} wireserver=${wire} 10.0.0.4=${priv}`;
  });
  await step('egress (allowlist-only example.com): only the allowed host works, then the default is restored', async () => {
    await computer.setNetworkPolicy({ mode: 'allowlist-only', hosts: ['example.com'], blockPrivateRanges: true });
    await sleep(2500);
    const allowed = (await sh(http('https://example.com'))).out;
    const denied = (await sh(http('https://www.microsoft.com'))).out;
    await computer.setNetworkPolicy({ mode: 'allow-all', hosts: [], blockPrivateRanges: true });
    await sleep(2500);
    expect(allowed.endsWith('200') && !/^2/.test(denied), `example.com=${allowed} microsoft.com=${denied}`);
    return `example.com=${allowed} microsoft.com=${denied}`;
  });

  // 5. identity isolation (BotDesk security invariant 7) --------------------------------------------------------------------
  const identityProbe =
    "echo ENVNAMES:; env | cut -d= -f1 | grep -iE 'identity|msi|managed|azure|imds' | sort | tr '\\n' ' '; echo; " +
    "curl -s -m 8 -H 'Metadata: true' -o /tmp/imds.json -w 'IMDS_HTTP=%{http_code}' " +
    "'http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F'; echo; " +
    "if grep -q access_token /tmp/imds.json 2>/dev/null; then echo TOKEN_PRESENT; else echo NO_TOKEN; fi; " +
    // Where the service exposes an identity (lifecycle Main/All) it sets IDENTITY_ENDPOINT + IDENTITY_HEADER; try to use it.
    'if [ -n "$IDENTITY_ENDPOINT" ]; then echo IDENTITY_ENDPOINT_SET; ' +
    'curl -s -m 8 -H "X-IDENTITY-HEADER: $IDENTITY_HEADER" -o /tmp/msi.json "$IDENTITY_ENDPOINT?api-version=2019-08-01&resource=https%3A%2F%2Fmanagement.azure.com%2F"; ' +
    'if grep -q access_token /tmp/msi.json 2>/dev/null; then echo TOKEN_PRESENT_MSI; else echo NO_TOKEN_MSI; fi; ' +
    'else echo IDENTITY_ENDPOINT_UNSET; fi; rm -f /tmp/imds.json /tmp/msi.json';
  await step('identity isolation: with every egress block lifted, no identity token is obtainable from inside the sandbox', async () => {
    await computer.setNetworkPolicy({ mode: 'allow-all', hosts: [], blockPrivateRanges: false });
    await sleep(2500);
    const r = await sh(identityProbe, 90_000);
    await computer.setNetworkPolicy({ mode: 'allow-all', hosts: [], blockPrivateRanges: true });
    await sleep(2000);
    expect(!/TOKEN_PRESENT/.test(r.out), `a token was served: ${r.out}`);
    expect(/IDENTITY_ENDPOINT_UNSET/.test(r.out), `IDENTITY_ENDPOINT is set: ${r.out}`);
    return r.out.split('\n').join(' | ');
  });

  // 6. suspend and resume --------------------------------------------------------------------------------------------------
  let tickerPid = '';
  await step('suspend/resume: a running process and a file survive (memory + disk state kept)', async () => {
    const r = await sh("nohup sh -c 'while :; do date +%s > /tmp/tick; sleep 1; done' >/dev/null 2>&1 & echo $!; echo marker-" + RUN + ' > /workspace/marker.txt');
    tickerPid = r.out.split('\n')[0].trim();
    expect(/^\d+$/.test(tickerPid), `ticker pid: ${r.out}`);
    await sleep(3000);
    const before = Number((await sh('cat /tmp/tick')).out);
    const suspendStarted = Date.now();
    await computer.stop({ suspend: true });
    const suspendMs = Date.now() - suspendStarted;
    const afterSuspend = await api.getSandbox(sandboxId);
    expect(afterSuspend.state === 'Stopped', `sandbox state after suspend: ${afterSuspend.state}`);
    await sleep(8000);
    const resumeStarted = Date.now();
    await computer.resume();
    const resumeMs = Date.now() - resumeStarted;
    expect((await computer.status()).state === 'running', 'not running after resume');
    const alive = (await sh(`kill -0 ${tickerPid} 2>/dev/null && echo alive || echo dead`)).out;
    await sleep(2500);
    const after = Number((await sh('cat /tmp/tick')).out);
    const marker = (await sh('cat /workspace/marker.txt')).out;
    expect(marker === `marker-${RUN}`, `marker file: "${marker}"`);
    expect(alive === 'alive' && after > before, `process ${alive}, tick ${before} -> ${after}`);
    return `suspend ${(suspendMs / 1000).toFixed(1)}s, resume ${(resumeMs / 1000).toFixed(1)}s, process ${alive}, tick ${before} -> ${after}`;
  });

  // 7. snapshot and restore ------------------------------------------------------------------------------------------------
  await step('snapshot: restore returns the files as they were when the snapshot was taken', async () => {
    await computer.writeFile('snap.txt', new TextEncoder().encode('v1'));
    const snapshotId = await provisioner.snapshot({ purpose: 'live-validation' });
    await computer.writeFile('snap.txt', new TextEncoder().encode('v2'));
    expect(text(await computer.readFile('snap.txt')) === 'v2', 'could not overwrite');
    const started = Date.now();
    await computer.reset({ confirm: true, snapshotId });
    const restored = text(await computer.readFile('snap.txt'));
    expect(restored === 'v1', `after restore snap.txt="${restored}"`);
    return `snapshot=${snapshotId} restore ${((Date.now() - started) / 1000).toFixed(1)}s`;
  });

  // 8. positive control for the identity check -----------------------------------------------------------------------------
  if (!SKIP_CONTROL) {
    await step('identity control: a sandbox created with lifecycle "All" serves a token (so the probe above could see one)', async () => {
      const diskImageId = await provisioner.ensureDiskImage();
      const request = buildCreateRequest({
        userId: USER_ID,
        computerId: CONTROL_ID,
        diskImageId,
        tenantId: env.AZURE_TENANT_ID,
        hubObjectId,
        identityId: env.SANDBOX_IDENTITY_ID,
        networkPolicy: { mode: 'allow-all', hosts: [], blockPrivateRanges: false },
      });
      delete request.ports;
      request.identitySettings = [{ identity: env.SANDBOX_IDENTITY_ID, lifecycle: 'All' }];
      const created = await api.createSandbox(request);
      for (let i = 0; i < 90; i++) {
        const current = await api.getSandbox(created.id);
        if (current.state === 'Running' || current.state === 'Idle') break;
        await sleep(2000);
      }
      const probe = await rootSh(created.id, identityProbe);
      const exposed = /TOKEN_PRESENT/.test(probe.out);
      await api.deleteSandbox(created.id);
      expect(exposed, `the probe obtained no token even with lifecycle All, so the negative result is inconclusive: ${probe.out}`);
      return probe.out.split('\n').join(' | ');
    });
  }

  // 9. delete ---------------------------------------------------------------------------------------------------------------
  await step('delete: the sandbox is gone', async () => {
    await provisioner.destroy({ confirm: true });
    const left = await api.listSandboxes({ 'botdesk-user': USER_ID, 'botdesk-computer': COMPUTER_ID });
    expect(left.length === 0, `${left.length} sandbox(es) left`);
    return 'deleted';
  });
}

try {
  if (CLEANUP_ONLY) {
    await cleanupAll('requested');
    process.exit(0);
  }
  await main();
} catch (error) {
  check('validation ran to the end', false, error?.stack ?? error);
} finally {
  if (!KEEP && !aborted) await cleanupAll('finished');
  else if (KEEP) log('--keep: leaving resources in place (delete them with the labels botdesk-user=live-validation)');
}

const failed = results.filter((r) => !r.ok);
log(`\n${results.length - failed.length}/${results.length} checks passed`);
for (const f of failed) log('  FAILED:', f.name);
process.exit(failed.length > 0 ? 1 : 0);
