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
  resolveRecordSecretPlaceholders,
  type SecretRedactor,
  type SecretStore,
} from './secrets.js';

export function resolveHttpMcpProxyPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'bin', 'http-mcp-proxy.mjs');
}

export interface ResolveBotMcpServersInput {
  servers: McpServerRecord[];
  plugins: PluginRecord[];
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

/**
 * Resolves enabled app-level and plugin-contributed MCP Servers for a specific Bot:
 * - Filters disabled servers & servers owned by disabled plugins
 * - Applies per-Bot `mcpOverrides` opt-outs
 * - Resolves `${secret:...}` strictly into that server's scoped `env` or `headers`
 * - Registers resolved secret values into `SecretRedactor`
 * - Wraps `http` MCP servers with the local stdio-to-HTTP proxy shim when
 *   the active ACP Driver does not support HTTP MCP (`supportsMcpHttp === false`),
 *   passing resolved headers exclusively via scoped env vars (never CLI args).
 */
export async function resolveBotMcpServers(
  input: ResolveBotMcpServersInput,
): Promise<ResolveBotMcpServersResult> {
  const enabledPluginIds = new Set(
    input.plugins.filter((p) => p.enabled).map((p) => p.pluginId),
  );
  const proxyScriptPath = input.proxyScriptPath ?? resolveHttpMcpProxyPath();

  const resolvedServers: McpServerConfig[] = [];
  const missingSecrets: Array<{ serverId: string; serverName: string; refs: string[] }> = [];

  for (const server of input.servers) {
    if (!server.enabled) continue;
    if (server.pluginId && !enabledPluginIds.has(server.pluginId)) {
      continue;
    }

    // Check per-Bot opt-out override (match by record id OR config id)
    if (
      input.bot.mcpOverrides[server.id] === false ||
      input.bot.mcpOverrides[server.config.id] === false
    ) {
      continue;
    }

    if (server.config.transport === 'stdio') {
      const envRes = await resolveRecordSecretPlaceholders(
        server.config.env,
        input.secretStore,
        { redactor: input.redactor },
      );
      if (envRes.missingRefs.length > 0) {
        missingSecrets.push({
          serverId: server.id,
          serverName: server.name,
          refs: envRes.missingRefs,
        });
      }
      resolvedServers.push({
        id: server.config.id,
        ...(server.config.name ? { name: server.config.name } : { name: server.name }),
        transport: 'stdio',
        command: server.config.command,
        args: [...server.config.args],
        env: envRes.resolved,
      });
      continue;
    }

    const headerRes = await resolveRecordSecretPlaceholders(
      server.config.headers,
      input.secretStore,
      { redactor: input.redactor },
    );
    if (headerRes.missingRefs.length > 0) {
      missingSecrets.push({
        serverId: server.id,
        serverName: server.name,
        refs: headerRes.missingRefs,
      });
    }

    if (input.supportsMcpHttp) {
      resolvedServers.push({
        id: server.config.id,
        ...(server.config.name ? { name: server.config.name } : { name: server.name }),
        transport: 'http',
        url: server.config.url,
        headers: headerRes.resolved,
      });
    } else {
      // Capability negotiation fallback: wrap HTTP MCP behind local stdio-to-HTTP proxy shim
      resolvedServers.push({
        id: server.config.id,
        ...(server.config.name ? { name: server.config.name } : { name: server.name }),
        transport: 'stdio',
        command: process.execPath,
        args: [proxyScriptPath],
        env: {
          SINGULARITY_MCP_HTTP_URL: server.config.url,
          SINGULARITY_MCP_HTTP_HEADERS_JSON: JSON.stringify(headerRes.resolved),
        },
      });
    }
  }

  return {
    mcpServers: resolvedServers,
    missingSecrets,
  };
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
      env: {
        ...process.env,
        ...envRes.resolved,
      },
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
