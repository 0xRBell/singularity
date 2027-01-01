import type {
  CapabilityReview,
  McpServerConfig,
  McpServerRecord,
  PluginManifest,
  PluginRecord,
} from '@singularity/contracts';
import {
  assertValidSecretRef,
  extractSecretRefs,
  type SecretRedactor,
  type SecretStore,
} from './secrets.js';

export const MCP_REDACTED_VALUE = '[REDACTED]';

const AUTH_PREFIX_RE = /^(Bearer|Basic|Token)\s+(.+)$/i;

function sanitizeRefPart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._:/-]+/g, '_').replace(/^-+/, '');
  return cleaned.length > 0 ? cleaned : 'value';
}

export function mcpSecretRef(scope: string, kind: 'env' | 'header', key: string): string {
  return assertValidSecretRef(`mcp.${sanitizeRefPart(scope)}.${kind}.${sanitizeRefPart(key)}`);
}

/** True when an env/header value is a non-empty literal with no `${secret:...}` refs. */
export function mcpValueHasRawSecret(value: string): boolean {
  return value.trim().length > 0 && extractSecretRefs(value).length === 0;
}

export function mcpConfigHasRawSecrets(config: McpServerConfig): boolean {
  const record = config.transport === 'stdio' ? config.env : config.headers;
  return Object.values(record).some((value) => mcpValueHasRawSecret(value));
}

export function pluginManifestHasRawMcpSecrets(manifest: PluginManifest): boolean {
  return manifest.contributes.mcpServers.some((config) => mcpConfigHasRawSecrets(config));
}

function redactRecord(record: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    next[key] = mcpValueHasRawSecret(value) ? MCP_REDACTED_VALUE : value;
  }
  return next;
}

export function redactMcpServerConfigSecrets(config: McpServerConfig): McpServerConfig {
  if (config.transport === 'stdio') {
    return { ...config, env: redactRecord(config.env) };
  }
  return { ...config, headers: redactRecord(config.headers) };
}

export function redactMcpServerRecordSecrets(record: McpServerRecord): McpServerRecord {
  return { ...record, config: redactMcpServerConfigSecrets(record.config) };
}

export function redactPluginManifestSecrets(manifest: PluginManifest): PluginManifest {
  return {
    ...manifest,
    contributes: {
      ...manifest.contributes,
      mcpServers: manifest.contributes.mcpServers.map(redactMcpServerConfigSecrets),
    },
  };
}

export function redactPluginRecordSecrets(record: PluginRecord): PluginRecord {
  return { ...record, manifest: redactPluginManifestSecrets(record.manifest) };
}

export function redactCapabilityReviewSecrets(review: CapabilityReview): CapabilityReview {
  return { ...review, manifest: redactPluginManifestSecrets(review.manifest) };
}

async function vaultRecord(
  record: Record<string, string>,
  store: SecretStore,
  scope: string,
  kind: 'env' | 'header',
  redactor?: SecretRedactor,
): Promise<Record<string, string>> {
  const next: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(record)) {
    if (!mcpValueHasRawSecret(rawValue)) {
      next[key] = rawValue;
      continue;
    }

    const trimmed = rawValue.trim();
    const authMatch = AUTH_PREFIX_RE.exec(trimmed);
    const secretValue = authMatch?.[2]?.trim() ? authMatch[2].trim() : rawValue;
    const prefix = authMatch?.[1] ? `${authMatch[1]} ` : '';
    const ref = mcpSecretRef(scope, kind, key);
    await store.set(ref, secretValue);
    redactor?.register(secretValue);
    redactor?.register(rawValue);
    next[key] = `${prefix}\${secret:${ref}}`;
  }
  return next;
}

export async function vaultMcpServerConfigSecrets(
  config: McpServerConfig,
  store: SecretStore,
  scope: string,
  redactor?: SecretRedactor,
): Promise<McpServerConfig> {
  if (config.transport === 'stdio') {
    return {
      ...config,
      env: await vaultRecord(config.env, store, scope, 'env', redactor),
    };
  }
  return {
    ...config,
    headers: await vaultRecord(config.headers, store, scope, 'header', redactor),
  };
}

export async function vaultPluginManifestSecrets(
  manifest: PluginManifest,
  store: SecretStore,
  pluginId: string,
  redactor?: SecretRedactor,
): Promise<PluginManifest> {
  const mcpServers: McpServerConfig[] = [];
  for (const config of manifest.contributes.mcpServers) {
    mcpServers.push(
      await vaultMcpServerConfigSecrets(config, store, `${pluginId}.${config.id}`, redactor),
    );
  }
  return {
    ...manifest,
    contributes: {
      ...manifest.contributes,
      mcpServers,
    },
  };
}
