import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import type {
  Bot,
  McpHealthResult,
  McpServerConfig,
  McpServerRecord,
  PluginRecord,
} from '@singularity/contracts';
import {
  extractSecretRefs,
  resolveRecordSecretPlaceholders,
  type SecretRedactor,
  type SecretStore,
} from './secrets.js';

export function resolveHttpMcpProxyPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'bin', 'http-mcp-proxy.mjs');
}

export interface UserMcpServerInput {
  itemKey: string;
  config: McpServerConfig;
  sourcePath: string;
  source?: 'user_mcp' | 'user_plugin';
}

export interface ResolveBotMcpServersInput {
  servers: McpServerRecord[];
  plugins: PluginRecord[];
  userMcpServers?: UserMcpServerInput[];
  bot: Pick<Bot, 'mcpOverrides'>;
  secretStore: SecretStore;
  redactor?: SecretRedactor;
  supportsMcpHttp: boolean;
  proxyScriptPath?: string;
}

export interface ResolveBotMcpServersResult {
  mcpServers: McpServerConfig[];
  missingSecrets: Array<{ serverId: string; serverName: string; refs: string[] }>;
}

function registerLiteralValues(record: Record<string, string>, redactor?: SecretRedactor): void {
  if (!redactor) return;
  for (const rawValue of Object.values(record)) {
    if (rawValue.length > 0 && extractSecretRefs(rawValue).length === 0) {
      redactor.register(rawValue);
      const authPrefixMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(rawValue.trim());
      if (authPrefixMatch?.[1]) {
        redactor.register(authPrefixMatch[1].trim());
      }
    }
  }
}

async function resolveSingleMcpServer(params: {
  serverId: string;
  serverName: string;
  config: McpServerConfig;
  secretStore: SecretStore;
  redactor?: SecretRedactor;
  supportsMcpHttp: boolean;
  proxyScriptPath: string;
  redactLiterals: boolean;
}): Promise<{
  resolved: McpServerConfig;
  missingRefs: string[];
}> {
  if (params.config.transport === 'stdio') {
    const envRes = await resolveRecordSecretPlaceholders(params.config.env, params.secretStore, {
      redactor: params.redactor,
    });
    if (params.redactLiterals) {
      registerLiteralValues(params.config.env, params.redactor);
    }
    return {
      resolved: {
        id: params.config.id,
        name: params.config.name ?? params.serverName,
        transport: 'stdio',
        command: params.config.command,
        args: [...params.config.args],
        env: envRes.resolved,
      },
      missingRefs: envRes.missingRefs,
    };
  }

  const headerRes = await resolveRecordSecretPlaceholders(
    params.config.headers,
    params.secretStore,
    { redactor: params.redactor },
  );
  if (params.redactLiterals) {
    registerLiteralValues(params.config.headers, params.redactor);
  }

  if (params.supportsMcpHttp) {
    return {
      resolved: {
        id: params.config.id,
        name: params.config.name ?? params.serverName,
        transport: 'http',
        url: params.config.url,
        headers: headerRes.resolved,
      },
      missingRefs: headerRes.missingRefs,
    };
  }

  // Capability negotiation fallback: wrap HTTP MCP behind local stdio-to-HTTP proxy shim
  return {
    resolved: {
      id: params.config.id,
      name: params.config.name ?? params.serverName,
      transport: 'stdio',
      command: process.execPath,
      args: [params.proxyScriptPath],
      env: {
        SINGULARITY_MCP_HTTP_URL: params.config.url,
        SINGULARITY_MCP_HTTP_HEADERS_JSON: JSON.stringify(headerRes.resolved),
      },
    },
    missingRefs: headerRes.missingRefs,
  };
}

/**
 * Resolves enabled Workspace, User Layer, and Plugin MCP Servers for a specific Bot:
 * - Precedence (deduplicated by case-sensitive `config.id`):
 *   standalone Workspace > User `.mcp.json`/`mcp.json` > User `plugins/*\/` > installed Plugin
 * - Filters disabled servers & servers owned by disabled plugins
 * - Applies per-Bot `mcpOverrides` opt-outs
 * - Resolves `${secret:...}` strictly into that server's scoped `env` or `headers`
 * - Registers resolved secret values (and literal `env`/`headers` from User Layer servers) into `SecretRedactor`
 * - Wraps `http` MCP servers with the local stdio-to-HTTP proxy shim when
 *   the active ACP Driver does not support HTTP MCP (`supportsMcpHttp === false`),
 *   passing resolved headers exclusively via scoped env vars (never CLI args).
 */
export async function resolveBotMcpServers(
  input: ResolveBotMcpServersInput,
): Promise<ResolveBotMcpServersResult> {
  const enabledPluginIds = new Set(input.plugins.filter((p) => p.enabled).map((p) => p.pluginId));
  const proxyScriptPath = input.proxyScriptPath ?? resolveHttpMcpProxyPath();

  const resolvedServers: McpServerConfig[] = [];
  const missingSecrets: Array<{ serverId: string; serverName: string; refs: string[] }> = [];
  const seenConfigIds = new Set<string>();

  // Pass 1: Standalone Workspace MCP Servers (highest precedence)
  for (const server of input.servers) {
    if (!server.enabled || server.pluginId !== null) continue;
    if (
      input.bot.mcpOverrides[server.id] === false ||
      input.bot.mcpOverrides[server.config.id] === false
    ) {
      continue;
    }
    if (seenConfigIds.has(server.config.id)) continue;
    seenConfigIds.add(server.config.id);

    const out = await resolveSingleMcpServer({
      serverId: server.id,
      serverName: server.name,
      config: server.config,
      secretStore: input.secretStore,
      redactor: input.redactor,
      supportsMcpHttp: input.supportsMcpHttp,
      proxyScriptPath,
      redactLiterals: false,
    });
    if (out.missingRefs.length > 0) {
      missingSecrets.push({
        serverId: server.id,
        serverName: server.name,
        refs: out.missingRefs,
      });
    }
    resolvedServers.push(out.resolved);
  }

  // Pass 2: User Layer direct MCP Servers (`~/.agents/.mcp.json` / `mcp.json`)
  const userDirectMcp = (input.userMcpServers ?? []).filter(
    (s) => (s.source ?? 'user_mcp') === 'user_mcp',
  );
  // Pass 3: User Layer plugin MCP Servers (`~/.agents/plugins/*/`)
  const userPluginMcp = (input.userMcpServers ?? []).filter((s) => s.source === 'user_plugin');

  for (const item of [...userDirectMcp, ...userPluginMcp]) {
    if (
      input.bot.mcpOverrides[item.itemKey] === false ||
      input.bot.mcpOverrides[item.config.id] === false
    ) {
      continue;
    }
    if (seenConfigIds.has(item.config.id)) continue;
    seenConfigIds.add(item.config.id);

    const serverName = item.config.name ?? item.config.id;
    const out = await resolveSingleMcpServer({
      serverId: item.itemKey,
      serverName,
      config: item.config,
      secretStore: input.secretStore,
      redactor: input.redactor,
      supportsMcpHttp: input.supportsMcpHttp,
      proxyScriptPath,
      redactLiterals: true,
    });
    if (out.missingRefs.length > 0) {
      missingSecrets.push({
        serverId: item.itemKey,
        serverName,
        refs: out.missingRefs,
      });
    }
    resolvedServers.push(out.resolved);
  }

  // Pass 4: Installed Plugin MCP Servers (lowest precedence)
  for (const server of input.servers) {
    if (!server.enabled || server.pluginId === null) continue;
    if (!enabledPluginIds.has(server.pluginId)) continue;
    if (
      input.bot.mcpOverrides[server.id] === false ||
      input.bot.mcpOverrides[server.config.id] === false
    ) {
      continue;
    }
    if (seenConfigIds.has(server.config.id)) continue;
    seenConfigIds.add(server.config.id);

    const out = await resolveSingleMcpServer({
      serverId: server.id,
      serverName: server.name,
      config: server.config,
      secretStore: input.secretStore,
      redactor: input.redactor,
      supportsMcpHttp: input.supportsMcpHttp,
      proxyScriptPath,
      redactLiterals: false,
    });
    if (out.missingRefs.length > 0) {
      missingSecrets.push({
        serverId: server.id,
        serverName: server.name,
        refs: out.missingRefs,
      });
    }
    resolvedServers.push(out.resolved);
  }

  return {
    mcpServers: resolvedServers,
    missingSecrets,
  };
}

const MCP_PROBE_INHERITED_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SHELL',
  'NODE_ENV',
] as const;

/**
 * Builds an explicit MCP health-probe environment that does not inherit the daemon
 * process environment. Declared server `env` values (including HTTP-proxy shim vars)
 * are applied on top of a small runtime allowlist.
 */
export function buildMcpProbeEnv(
  resolvedConfigEnv: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of MCP_PROBE_INHERITED_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(resolvedConfigEnv)) {
    if (value === undefined) continue;
    env[key] = value;
  }
  return env;
}

async function resolveExecutableOnPath(command: string): Promise<string | null> {
  if (command.includes('/') || command.includes('\\')) {
    try {
      await fs.access(command, fsConstants.X_OK);
      return command;
    } catch {
      return null;
    }
  }

  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    try {
      await fs.access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

function parseSseFirstJson(bodyText: string): unknown | null {
  for (const block of bodyText.split(/\r?\n\r?\n/)) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      const joined = dataLines.join('\n').trim();
      if (joined && joined !== '[DONE]') {
        try {
          return JSON.parse(joined);
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

export interface ProbeMcpServerOptions {
  timeoutMs?: number;
  redactor?: SecretRedactor;
  fetchImpl?: typeof fetch;
}

/**
 * Performs a live health check on either a `stdio` or `http` MCP Server using
 * MCP JSON-RPC `initialize` (and `tools/list` when available).
 */
export async function probeMcpServer(
  config: McpServerConfig,
  secretStore: SecretStore,
  opts?: ProbeMcpServerOptions,
): Promise<McpHealthResult> {
  const startedAt = Date.now();
  const checkedAt = new Date().toISOString();
  const timeoutMs = opts?.timeoutMs ?? 4_000;
  const redact = (msg: string) => (opts?.redactor ? opts.redactor.redact(msg) : msg);

  if (config.transport === 'http') {
    const headerRes = await resolveRecordSecretPlaceholders(config.headers, secretStore, {
      redactor: opts?.redactor,
    });
    if (headerRes.missingRefs.length > 0) {
      return {
        ok: false,
        checkedAt,
        latencyMs: Date.now() - startedAt,
        detail: `Missing required secret(s): ${headerRes.missingRefs.join(', ')}`,
      };
    }

    const fetchFn = opts?.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const initHeaders: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headerRes.resolved,
      };
      const initResponse = await fetchFn(config.url, {
        method: 'POST',
        headers: initHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'singularity-health-probe', version: '0.1.0' },
          },
        }),
        signal: controller.signal,
      });

      if (!initResponse.ok) {
        return {
          ok: false,
          checkedAt,
          latencyMs: Date.now() - startedAt,
          detail: redact(`HTTP ${initResponse.status} ${initResponse.statusText}`.trim()),
        };
      }

      const contentType = (initResponse.headers.get('content-type') ?? '').toLowerCase();
      const bodyText = await initResponse.text();
      const parsed = contentType.includes('text/event-stream')
        ? parseSseFirstJson(bodyText)
        : bodyText.trim()
          ? (JSON.parse(bodyText) as unknown)
          : null;

      if (parsed && typeof parsed === 'object' && 'error' in parsed) {
        const errObj = (parsed as { error?: { message?: string } }).error;
        return {
          ok: false,
          checkedAt,
          latencyMs: Date.now() - startedAt,
          detail: redact(errObj?.message ?? 'MCP initialize returned JSON-RPC error'),
        };
      }

      let toolCount: number | undefined;
      try {
        const sessionId = initResponse.headers.get('mcp-session-id');
        const listHeaders = {
          ...initHeaders,
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        };
        const toolsRes = await fetchFn(config.url, {
          method: 'POST',
          headers: listHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
          signal: controller.signal,
        });
        if (toolsRes.ok) {
          const tType = (toolsRes.headers.get('content-type') ?? '').toLowerCase();
          const tText = await toolsRes.text();
          const tParsed = tType.includes('text/event-stream')
            ? parseSseFirstJson(tText)
            : tText.trim()
              ? (JSON.parse(tText) as unknown)
              : null;
          const tools = (tParsed as { result?: { tools?: unknown[] } } | null)?.result?.tools;
          if (Array.isArray(tools)) {
            toolCount = tools.length;
          }
        }
      } catch {
        // Optional tools/list failure does not fail a healthy initialize handshake
      }

      return {
        ok: true,
        checkedAt,
        latencyMs: Date.now() - startedAt,
        ...(toolCount !== undefined ? { toolCount } : {}),
        detail: 'Connected via HTTP MCP',
      };
    } catch (err) {
      return {
        ok: false,
        checkedAt,
        latencyMs: Date.now() - startedAt,
        detail: redact(err instanceof Error ? err.message : String(err)),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // stdio transport probe
  const envRes = await resolveRecordSecretPlaceholders(config.env, secretStore, {
    redactor: opts?.redactor,
  });
  if (envRes.missingRefs.length > 0) {
    return {
      ok: false,
      checkedAt,
      latencyMs: Date.now() - startedAt,
      detail: `Missing required secret(s): ${envRes.missingRefs.join(', ')}`,
    };
  }

  const executable = await resolveExecutableOnPath(config.command);
  if (!executable) {
    return {
      ok: false,
      checkedAt,
      latencyMs: Date.now() - startedAt,
      detail: `Command not found on PATH: ${config.command}`,
    };
  }

  return new Promise<McpHealthResult>((resolve) => {
    let settled = false;
    let initSucceeded = false;
    let stderr = '';

    const child = spawn(config.command, config.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildMcpProbeEnv(envRes.resolved),
    });

    const cleanup = () => {
      clearTimeout(timer);
      rl.close();
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 200).unref();
    };

    const finish = (result: McpHealthResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (initSucceeded) {
        finish({
          ok: true,
          checkedAt,
          latencyMs: Date.now() - startedAt,
          detail: 'Connected via stdio MCP',
        });
      } else {
        finish({
          ok: false,
          checkedAt,
          latencyMs: Date.now() - startedAt,
          detail: redact(`stdio MCP initialize timed out after ${timeoutMs}ms`),
        });
      }
    }, timeoutMs);

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (parsed.id === 1) {
        if (parsed.error) {
          const msg =
            (parsed.error as { message?: string }).message ?? 'MCP initialize returned error';
          finish({
            ok: false,
            checkedAt,
            latencyMs: Date.now() - startedAt,
            detail: redact(msg),
          });
          return;
        }
        initSucceeded = true;
        // Request tools/list to get toolCount
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
        );
      } else if (parsed.id === 2) {
        const tools = (parsed.result as { tools?: unknown[] } | undefined)?.tools;
        finish({
          ok: true,
          checkedAt,
          latencyMs: Date.now() - startedAt,
          ...(Array.isArray(tools) ? { toolCount: tools.length } : {}),
          detail: 'Connected via stdio MCP',
        });
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        checkedAt,
        latencyMs: Date.now() - startedAt,
        detail: redact(`Failed to spawn MCP server: ${err.message}`),
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      if (initSucceeded) {
        finish({
          ok: true,
          checkedAt,
          latencyMs: Date.now() - startedAt,
          detail: 'Connected via stdio MCP',
        });
        return;
      }
      finish({
        ok: false,
        checkedAt,
        latencyMs: Date.now() - startedAt,
        detail: redact(
          `MCP process exited with code ${code ?? 'null'}${stderr.trim() ? `: ${stderr.trim().slice(0, 240)}` : ''}`,
        ),
      });
    });

    child.stdin.on('error', () => undefined);
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'singularity-health-probe', version: '0.1.0' },
        },
      })}\n`,
    );
  });
}
