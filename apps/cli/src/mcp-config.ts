import { readDaemonToken } from './daemon-control.js';

export type McpConfigFormat = 'claude' | 'cursor' | 'codex' | 'http';

export const MCP_CONFIG_FORMATS: readonly McpConfigFormat[] = ['claude', 'cursor', 'codex', 'http'];

export function isMcpConfigFormat(value: string): value is McpConfigFormat {
  return (MCP_CONFIG_FORMATS as readonly string[]).includes(value);
}

export interface FormatMcpConfigOptions {
  format: McpConfigFormat;
  mcpUrl: string;
  singularityHome: string;
  includeToken?: boolean;
  readToken?: () => string | null;
}

const TOKEN_PLACEHOLDER = '<YOUR_SINGULARITY_DAEMON_TOKEN>';

export function formatMcpConfig(options: FormatMcpConfigOptions): string {
  switch (options.format) {
    case 'claude':
    case 'cursor': {
      const payload = {
        mcpServers: {
          singularity: {
            command: 'singularity',
            args: ['stdio'],
          },
        },
      };
      return `${JSON.stringify(payload, null, 2)}\n`;
    }
    case 'codex': {
      return ['[mcp_servers.singularity]', 'command = "singularity"', 'args = ["stdio"]', ''].join(
        '\n',
      );
    }
    case 'http': {
      let token = TOKEN_PLACEHOLDER;
      if (options.includeToken) {
        const readToken = options.readToken ?? (() => readDaemonToken(options.singularityHome));
        const resolved = readToken();
        if (!resolved) {
          throw new Error(
            'Daemon token not found; start the daemon first with "singularity start" or omit --include-token.',
          );
        }
        token = resolved;
      }
      const payload = {
        mcpServers: {
          singularity: {
            type: 'http',
            url: options.mcpUrl,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      };
      return `${JSON.stringify(payload, null, 2)}\n`;
    }
  }
}
