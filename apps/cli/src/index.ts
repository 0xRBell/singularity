#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DaemonAuthMismatchError,
  DaemonOfflineError,
  followLogs,
  isLoopbackHost,
  openDaemonUi,
  probeDaemonHealth,
  readDaemonToken,
  readTailLogs,
  resolveSingularityHome,
  resolveTargetEndpoint,
  restartDaemon,
  serveDaemon,
  startDaemon,
  stopDaemon,
  type DaemonControlDeps,
} from './daemon-control.js';
import { formatMcpConfig, isMcpConfigFormat, MCP_CONFIG_FORMATS } from './mcp-config.js';
import { assertStdioDaemonTokenTarget, runStdioBridge } from './stdio-bridge.js';

export interface CliDeps {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  version?: string;
  daemonDeps?: DaemonControlDeps;
  ensureRunning?: () => Promise<void>;
  logFollowSignal?: AbortSignal;
  stdioSignal?: AbortSignal;
}

export interface ResolvedStdioTarget {
  mcpUrl: string;
  singularityHome: string;
  autoStartHost: string;
  autoStartPort: number;
  canAutoStart: boolean;
  targetHost: string;
  isLoopback: boolean;
}

export function resolveStdioTarget(
  options: {
    url?: string;
    host?: string;
    port?: string;
    noAutostart?: boolean;
  },
  daemonDeps: Pick<DaemonControlDeps, 'env' | 'existsSync' | 'readFileSync'> = {},
): ResolvedStdioTarget {
  const endpoint = resolveTargetEndpoint({ host: options.host, port: options.port }, daemonDeps);

  let mcpUrl = endpoint.mcpUrl;
  let autoStartHost = endpoint.host;
  let autoStartPort = endpoint.port;
  let targetHost = endpoint.connectHost;
  let canAutoStart = !options.noAutostart && isLoopbackHost(endpoint.connectHost);

  if (options.url) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(options.url);
    } catch {
      throw new Error(`Invalid --url "${options.url}".`);
    }
    mcpUrl = parsedUrl.toString();
    targetHost = parsedUrl.hostname;
    const urlIsLoopback = isLoopbackHost(parsedUrl.hostname);
    canAutoStart = !options.noAutostart && urlIsLoopback;
    if (urlIsLoopback) {
      autoStartHost = parsedUrl.hostname;
      autoStartPort = parsedUrl.port
        ? Number(parsedUrl.port)
        : parsedUrl.protocol === 'https:'
          ? 443
          : 80;
    }
  }

  return {
    mcpUrl,
    singularityHome: endpoint.singularityHome,
    autoStartHost,
    autoStartPort,
    canAutoStart,
    targetHost,
    isLoopback: isLoopbackHost(targetHost),
  };
}

const DEFAULT_VERSION = '0.1.0';

function readCliVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback to default version
  }
  return DEFAULT_VERSION;
}

const TOP_LEVEL_HELP = `Singularity CLI

Usage:
  singularity <command> [options]

Commands:
  serve       Run the Singularity daemon in the foreground
  start       Start the Singularity daemon in the background
  stop        Stop the running Singularity daemon
  restart     Restart the Singularity daemon
  status      Show daemon health and endpoint URLs
  logs        Print or follow daemon logs
  stdio       Bridge stdio JSON-RPC to the daemon /mcp endpoint
  open        Open the Singularity web UI in your browser
  mcp-config  Print copy-ready MCP client configuration

Global Options:
  -h, --help     Show help
  -v, --version  Show version
`;

const COMMAND_HELP: Record<string, string> = {
  serve: `Usage: singularity serve [--host <host>] [--port <port>] [--open] [--no-open] [--allow-non-loopback] [--web-dir <dir>]`,
  start: `Usage: singularity start [--host <host>] [--port <port>] [--open] [--allow-non-loopback]`,
  stop: `Usage: singularity stop [--host <host>] [--port <port>]`,
  restart: `Usage: singularity restart [--host <host>] [--port <port>] [--open] [--allow-non-loopback]`,
  status: `Usage: singularity status [--host <host>] [--port <port>] [--json]`,
  logs: `Usage: singularity logs [-f|--follow] [-n|--lines <N>]`,
  stdio: `Usage: singularity stdio [--url <url>] [--host <host>] [--port <port>] [--no-autostart] [--allow-non-loopback]

Bridges newline-delimited JSON-RPC on stdin/stdout to the daemon /mcp endpoint.
By default, daemon.token is sent only to loopback hosts (127.0.0.1, ::1, localhost).
Pass --allow-non-loopback to opt in to attaching daemon.token to a remote --url or --host.`,
  open: `Usage: singularity open [--host <host>] [--port <port>]`,
  'mcp-config': `Usage: singularity mcp-config [--format claude|cursor|codex|http] [--host <host>] [--port <port>] [--include-token]`,
};

function parsePositiveInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected a non-negative integer.`);
  }
  return Number(trimmed);
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const daemonDeps = deps.daemonDeps ?? {};
  const env = daemonDeps.env ?? process.env;

  if (argv.length === 0) {
    stdout.write(TOP_LEVEL_HELP);
    return 0;
  }

  const first = argv[0];
  if (first === '-h' || first === '--help' || first === 'help') {
    const maybeSub = argv[1];
    if (maybeSub && COMMAND_HELP[maybeSub]) {
      stdout.write(`${COMMAND_HELP[maybeSub]}\n`);
    } else {
      stdout.write(TOP_LEVEL_HELP);
    }
    return 0;
  }

  if (first === '-v' || first === '--version') {
    stdout.write(`${deps.version ?? readCliVersion()}\n`);
    return 0;
  }

  if (!first || first.startsWith('-')) {
    stderr.write(`Unknown option or missing command: ${first ?? ''}\n\n${TOP_LEVEL_HELP}`);
    return 1;
  }

  const command = first;
  const subArgs = argv.slice(1);

  try {
    switch (command) {
      case 'serve': {
        const { values } = parseArgs({
          args: subArgs,
          strict: true,
          allowPositionals: false,
          options: {
            host: { type: 'string' },
            port: { type: 'string' },
            open: { type: 'boolean' },
            'no-open': { type: 'boolean' },
            'allow-non-loopback': { type: 'boolean' },
            'web-dir': { type: 'string' },
            help: { type: 'boolean', short: 'h' },
          },
        });
        if (values.help) {
          stdout.write(`${COMMAND_HELP.serve}\n`);
          return 0;
        }
        return await serveDaemon(
          {
            host: values.host,
            port: values.port,
            open: values.open,
            noOpen: values['no-open'],
            allowNonLoopback: values['allow-non-loopback'],
            webDir: values['web-dir'],
          },
          daemonDeps,
        );
      }

      case 'start': {
        const { values } = parseArgs({
          args: subArgs,
          strict: true,
          allowPositionals: false,
          options: {
            host: { type: 'string' },
            port: { type: 'string' },
            open: { type: 'boolean' },
            'allow-non-loopback': { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
          },
        });
        if (values.help) {
          stdout.write(`${COMMAND_HELP.start}\n`);
          return 0;
        }
        const result = await startDaemon(
          {
            host: values.host,
            port: values.port,
            allowNonLoopback: values['allow-non-loopback'],
          },
          daemonDeps,
        );
        const prefix =
          result.status === 'already_running'
            ? 'Singularity daemon already running'
            : 'Singularity daemon started';
        stdout.write(
          `${prefix}\n  UI:  ${result.endpoint.url}\n  MCP: ${result.endpoint.mcpUrl}\n`,
        );
        if (values.open) {
          await openDaemonUi(
            {
              host: result.endpoint.host,
              port: result.endpoint.port,
              singularityHome: result.endpoint.singularityHome,
            },
            daemonDeps,
          );
        }
        return 0;
      }

      case 'stop': {
        const { values } = parseArgs({
          args: subArgs,
          strict: true,
          allowPositionals: false,
          options: {
            host: { type: 'string' },
            port: { type: 'string' },
            help: { type: 'boolean', short: 'h' },
          },
        });
        if (values.help) {
          stdout.write(`${COMMAND_HELP.stop}\n`);
          return 0;
        }
        const result = await stopDaemon({ host: values.host, port: values.port }, daemonDeps);
        if (result.status === 'not_running') {
          stdout.write('Daemon is not running\n');
        } else {
          stdout.write(`Stopped Singularity daemon at ${result.endpoint.url}\n`);
        }
        return 0;
      }

      case 'restart': {
        const { values } = parseArgs({
          args: subArgs,
          strict: true,
          allowPositionals: false,
          options: {
            host: { type: 'string' },
            port: { type: 'string' },
            open: { type: 'boolean' },
            'allow-non-loopback': { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
          },
        });
        if (values.help) {
          stdout.write(`${COMMAND_HELP.restart}\n`);
          return 0;
        }
        const result = await restartDaemon(
          {
            host: values.host,
            port: values.port,
            allowNonLoopback: values['allow-non-loopback'],
          },
          daemonDeps,
        );
        stdout.write(
          `Singularity daemon restarted\n  UI:  ${result.endpoint.url}\n  MCP: ${result.endpoint.mcpUrl}\n`,
        );
        if (values.open) {
          await openDaemonUi(
            {
              host: result.endpoint.host,
              port: result.endpoint.port,
              singularityHome: result.endpoint.singularityHome,
            },
            daemonDeps,
          );
        }
        return 0;
      }

      case 'status': {
        const { values } = parseArgs({
          args: subArgs,
          strict: true,
          allowPositionals: false,
          options: {
            host: { type: 'string' },
            port: { type: 'string' },
            json: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
          },
        });
        if (values.help) {
          stdout.write(`${COMMAND_HELP.status}\n`);
          return 0;
        }
        const endpoint = resolveTargetEndpoint(
          { host: values.host, port: values.port },
          daemonDeps,
        );
        const probe = await probeDaemonHealth(
          { url: endpoint.url, singularityHome: endpoint.singularityHome },
          daemonDeps,
        );
        if (values.json) {
          const jsonPayload = probe.online
            ? {
                online: true,
                url: endpoint.url,
                mcpUrl: endpoint.mcpUrl,
                ...probe.health,
              }
            : {
                online: false,
                authMismatch: probe.authMismatch,
                ...(probe.authMismatch ? { status: probe.status } : {}),
                url: endpoint.url,
                mcpUrl: endpoint.mcpUrl,
                error: probe.error,
              };
          stdout.write(`${JSON.stringify(jsonPayload, null, 2)}\n`);
          return probe.online ? 0 : 1;
        }

        if (!probe.online) {
          if (probe.authMismatch) {
            throw new DaemonAuthMismatchError(endpoint.url, probe.status);
          }
          stdout.write(`Status:  offline\nUI URL:  ${endpoint.url}\nMCP URL: ${endpoint.mcpUrl}\n`);
          return 1;
        }

        stdout.write(
          [
            'Status:  online',
            `UI URL:  ${endpoint.url}`,
            `MCP URL: ${endpoint.mcpUrl}`,
            `Version: ${probe.health.version}`,
            `Uptime:  ${probe.health.uptimeSec}s`,
            `Storage: ${probe.health.storageAdapter}`,
            '',
          ].join('\n'),
        );
        return 0;
      }

      case 'logs': {
        const { values } = parseArgs({
          args: subArgs,
          strict: true,
          allowPositionals: false,
          options: {
            follow: { type: 'boolean', short: 'f' },
            lines: { type: 'string', short: 'n' },
            help: { type: 'boolean', short: 'h' },
          },
        });
        if (values.help) {
          stdout.write(`${COMMAND_HELP.logs}\n`);
          return 0;
        }
        const lines = values.lines !== undefined ? parsePositiveInt(values.lines, '--lines') : 100;
        const singularityHome = resolveSingularityHome(env);
        const tail = readTailLogs({ singularityHome, lines }, daemonDeps);
        if (!tail.exists) {
          stdout.write(`No daemon log file found at ${tail.logPath}\n`);
          if (!values.follow) {
            return 0;
          }
        } else if (tail.content.length > 0) {
          stdout.write(tail.content);
        }

        if (values.follow) {
          await followLogs(
            {
              logPath: tail.logPath,
              initialOffset: tail.byteOffset,
              onChunk: (chunk) => stdout.write(chunk),
              signal: deps.logFollowSignal,
            },
            daemonDeps,
          );
        }
        return 0;
      }

      case 'stdio': {
        const { values } = parseArgs({
          args: subArgs,
          strict: true,
          allowPositionals: false,
          options: {
            url: { type: 'string' },
            host: { type: 'string' },
            port: { type: 'string' },
            'no-autostart': { type: 'boolean' },
            'allow-non-loopback': { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
          },
        });
        if (values.help) {
          stdout.write(`${COMMAND_HELP.stdio}\n`);
          return 0;
        }

        const target = resolveStdioTarget(
          {
            url: values.url,
            host: values.host,
            port: values.port,
            noAutostart: values['no-autostart'],
          },
          daemonDeps,
        );
        const allowNonLoopback = Boolean(values['allow-non-loopback']);
        assertStdioDaemonTokenTarget(target.mcpUrl, allowNonLoopback);

        const ensureRunning =
          deps.ensureRunning ??
          (async () => {
            await startDaemon(
              {
                host: target.autoStartHost,
                port: target.autoStartPort,
                singularityHome: target.singularityHome,
              },
              daemonDeps,
            );
          });

        await runStdioBridge({
          mcpUrl: target.mcpUrl,
          singularityHome: target.singularityHome,
          autoStart: target.canAutoStart,
          allowNonLoopback,
          stdin,
          stdout,
          ensureRunning,
          readToken: () => readDaemonToken(target.singularityHome, daemonDeps),
          fetchImpl: daemonDeps.fetchImpl,
          signal: deps.stdioSignal,
        });
        return 0;
      }

      case 'open': {
        const { values } = parseArgs({
          args: subArgs,
          strict: true,
          allowPositionals: false,
          options: {
            host: { type: 'string' },
            port: { type: 'string' },
            help: { type: 'boolean', short: 'h' },
          },
        });
        if (values.help) {
          stdout.write(`${COMMAND_HELP.open}\n`);
          return 0;
        }
        const result = await openDaemonUi({ host: values.host, port: values.port }, daemonDeps);
        stdout.write(`Opening ${result.endpoint.url}\n`);
        return 0;
      }

      case 'mcp-config': {
        const { values } = parseArgs({
          args: subArgs,
          strict: true,
          allowPositionals: false,
          options: {
            format: { type: 'string' },
            host: { type: 'string' },
            port: { type: 'string' },
            'include-token': { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
          },
        });
        if (values.help) {
          stdout.write(`${COMMAND_HELP['mcp-config']}\n`);
          return 0;
        }

        const rawFormat = (values.format ?? 'claude').trim().toLowerCase();
        if (!isMcpConfigFormat(rawFormat)) {
          throw new Error(
            `Unsupported --format "${values.format}". Expected one of: ${MCP_CONFIG_FORMATS.join(', ')}.`,
          );
        }

        const endpoint = resolveTargetEndpoint(
          { host: values.host, port: values.port },
          daemonDeps,
        );
        const formatted = formatMcpConfig({
          format: rawFormat,
          mcpUrl: endpoint.mcpUrl,
          singularityHome: endpoint.singularityHome,
          includeToken: Boolean(values['include-token']),
          readToken: () => readDaemonToken(endpoint.singularityHome, daemonDeps),
        });
        stdout.write(formatted);
        return 0;
      }

      default: {
        stderr.write(`Unknown command "${command}".\n\n${TOP_LEVEL_HELP}`);
        return 1;
      }
    }
  } catch (err) {
    if (err instanceof DaemonOfflineError || err instanceof DaemonAuthMismatchError) {
      stderr.write(`${err.message}\n`);
      return 1;
    }
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`Error: ${message}\n`);
    return 1;
  }
}

const isMainModule = (() => {
  try {
    const argvPath = process.argv[1];
    if (!argvPath) return false;
    return fs.realpathSync(argvPath) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMainModule) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
