/**
 * Command line for the dedicated WSL distro; the `scripts/wsl-*.ps1` wrappers call it:
 *   node node_modules/tsx/dist/cli.mjs src/computer-core/src/provisioners/wsl/cli.ts <command> [options]
 *
 * Commands
 *   setup    create/prepare the distro (downloads Ubuntu, installs the desktop, deploys the server)   [--force-import] [--reinstall] [--libreoffice] [--test-tools]
 *   deploy   copy a newly built dist/computer-server bundle into the distro
 *   status   show the distro and the computer-server state
 *   start    start the computer-server and keep it running until Ctrl+C                               [--vnc] [--headless] [--port N]
 *   stop     stop the computer-server (and --terminate the distro)
 *   remove   unregister the distro and delete its disk                                                --yes
 * Common options: --distro <botdesk-name> --port <n> --state-dir <dir> --install-dir <dir>
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WslProvisioner } from './wsl-provisioner';
import type { WslProvisionerOptions } from './wsl-provisioner';

const USAGE = `Dedicated WSL distro for the BotDesk Linux computer.
  setup    create/prepare the distro (downloads Ubuntu, installs the desktop, deploys the server)
           [--force-import] [--reinstall] [--libreoffice] [--test-tools]
  deploy   copy a newly built dist/computer-server bundle into the distro
  status   show the distro and the computer-server state
  start    start the computer-server and keep it running until Ctrl+C   [--vnc] [--headless] [--port N]
  stop     stop the computer-server   [--terminate]
  remove   unregister the distro and DELETE its disk   --yes
Common options: --distro <botdesk-name> --port <n> --state-dir <dir> --install-dir <dir> --base-distro <name>`;

interface Parsed {
  command: string;
  flags: Set<string>;
  values: Map<string, string>;
}

function parse(argv: string[]): Parsed {
  const [command = 'help', ...rest] = argv;
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (!arg.startsWith('--')) continue;
    const name = arg.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--') && ['distro', 'port', 'state-dir', 'install-dir', 'base-distro'].includes(name)) {
      values.set(name, next);
      i++;
    } else {
      flags.add(name);
    }
  }
  return { command, flags, values };
}

const say = (line: string): void => {
  console.log(line);
};

export async function runCli(argv: string[]): Promise<number> {
  const { command, flags, values } = parse(argv);
  if (command === 'help' || flags.has('help')) {
    say(USAGE);
    return 0;
  }
  const options: WslProvisionerOptions = {
    onLog: (line) => say(line),
    ...(values.has('distro') ? { distroName: values.get('distro') as string } : {}),
    ...(values.has('port') ? { port: Number(values.get('port')) } : {}),
    ...(values.has('state-dir') ? { stateDir: path.resolve(values.get('state-dir') as string) } : {}),
    ...(values.has('install-dir') ? { installDir: path.resolve(values.get('install-dir') as string) } : {}),
    ...(values.has('base-distro') ? { baseDistro: values.get('base-distro') as string } : {}),
    ...(flags.has('force-import') ? { forceImport: true } : {}),
    ...(flags.has('libreoffice') ? { installLibreOffice: true } : {}),
    ...(flags.has('test-tools') ? { installTestTools: true } : {}),
    ...(flags.has('vnc') ? { enableVnc: true } : {}),
    ...(flags.has('headless') ? { headlessBrowser: true } : {}),
    ...(flags.has('terminate') ? { terminateOnStop: true } : {}),
  };
  const provisioner = new WslProvisioner(options);

  switch (command) {
    case 'setup': {
      const result = await provisioner.ensure();
      say(`setup finished: distro ${result.created}, desktop ${result.installedDesktop ? 'installed' : 'already installed'}, bundle ${result.deployedBundle ? 'deployed' : 'unchanged'}`);
      return 0;
    }
    case 'deploy': {
      const changed = await provisioner.deploy();
      say(changed ? 'bundle deployed' : 'bundle already up to date');
      return 0;
    }
    case 'status': {
      const info = await provisioner.distro.info();
      say(`distro ${provisioner.distro.name}: ${info ? `${info.state} (WSL${info.version})` : 'not installed'}`);
      const status = await provisioner.status();
      say(`computer-server: ${status.state}${status.detail ? ` - ${status.detail}` : ''}`);
      say(`url: ${provisioner.baseUrl}`);
      return 0;
    }
    case 'start': {
      const result = await provisioner.start();
      say(`computer-server is running: ${result.transport.baseUrl} (resource ${JSON.stringify(result.resource)})`);
      say('Press Ctrl+C to stop it.');
      await new Promise<void>((resolve) => {
        const stop = (): void => resolve();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      await provisioner.stop();
      say('stopped');
      return 0;
    }
    case 'stop': {
      await provisioner.stop();
      say('computer-server stopped');
      return 0;
    }
    case 'remove': {
      if (!flags.has('yes')) {
        say(`This unregisters the WSL distro "${provisioner.distro.name}" and DELETES its disk. Re-run with --yes to confirm.`);
        return 2;
      }
      await provisioner.remove({ confirm: true });
      say(`distro ${provisioner.distro.name} removed`);
      return 0;
    }
    default:
      say(`unknown command "${command}". Use: setup | deploy | status | start | stop | remove`);
      return 2;
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry && path.resolve(fileURLToPath(import.meta.url)) === entry) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
