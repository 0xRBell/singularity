import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderProfile } from '@singularity/contracts';
import { describe, expect, it } from 'vitest';
import {
  extractSessionModeCatalog,
  resolveAcpModeForPermissionMode,
} from '../config-options.js';
import { CustomAcpDriver } from '../driver.js';
import { createExecutionIsolator } from '../isolator.js';

const MOCK_AGENT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'mock-acp-agent.mjs',
);

function makeProfile(): ProviderProfile {
  const now = new Date().toISOString();
  return {
    id: 'prof_mode_test',
    workspaceId: 'ws_1',
    driverId: 'custom-acp',
    name: 'Mock ACP Mode Agent',
    commandOverride: process.execPath,
    args: [MOCK_AGENT_PATH],
    defaultModel: null,
    childDefaultModel: null,
    envSecretRefs: {},
    capabilities: {
      supportsLoadSession: true,
      supportsSystemPrompt: 'append',
      supportsMcpStdio: true,
      supportsMcpHttp: true,
      supportsMultimodal: false,
      supportsModelSelection: true,
      supportsPermissionRequests: true,
    },
    authStatus: 'authenticated',
    createdAt: now,
    updatedAt: now,
  };
}

describe('ACP permission mode catalog and mapping', () => {
  it('maps Claude Code modes safely without selecting bypassPermissions, dontAsk, or plan', () => {
    const catalog = extractSessionModeCatalog({
      configOptions: [
        {
          id: 'mode',
          category: 'mode',
          type: 'select',
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'acceptEdits', name: 'Accept Edits' },
            { value: 'plan', name: 'Plan' },
            { value: 'dontAsk', name: "Don't Ask" },
            { value: 'bypassPermissions', name: 'Bypass Permissions' },
          ],
        },
      ],
    });

    expect(catalog.modeConfigId).toBe('mode');
    expect(catalog.currentModeId).toBe('default');
    expect(resolveAcpModeForPermissionMode(catalog, 'supervised')).toBe('default');
    expect(resolveAcpModeForPermissionMode(catalog, 'auto')).toBe('acceptEdits');
  });

  it('maps Codex modes out of read-only and never selects full-access', () => {
    const catalog = extractSessionModeCatalog({
      legacyModes: {
        currentModeId: 'read-only',
        availableModes: [
          { id: 'read-only', name: 'Read Only' },
          { id: 'auto', name: 'Auto (Workspace Write)' },
          { id: 'full-access', name: 'Full Access' },
        ],
      },
    });

    expect(catalog.modeConfigId).toBeNull();
    expect(catalog.currentModeId).toBe('read-only');
    expect(resolveAcpModeForPermissionMode(catalog, 'supervised')).toBe('auto');
    expect(resolveAcpModeForPermissionMode(catalog, 'auto')).toBe('auto');
  });

  it('returns null when only blocked or read-only modes are advertised', () => {
    const catalog = extractSessionModeCatalog({
      legacyModes: {
        currentModeId: 'plan',
        availableModes: [
          { id: 'plan', name: 'Plan' },
          { id: 'read-only', name: 'Read Only' },
          { id: 'bypassPermissions', name: 'Bypass' },
          { id: 'danger-full-access', name: 'Danger' },
        ],
      },
    });

    expect(resolveAcpModeForPermissionMode(catalog, 'supervised')).toBeNull();
    expect(resolveAcpModeForPermissionMode(catalog, 'auto')).toBeNull();
  });

  it('negotiates mode via session/set_config_option at spawn and live via setPermissionMode', async () => {
    const driver = new CustomAcpDriver();
    const isolator = createExecutionIsolator(false);
    const handle = await driver.spawnSession({
      profile: makeProfile(),
      cwd: os.tmpdir(),
      mcpServers: [],
      permissionMode: 'auto',
      isolator,
      env: {
        MOCK_MODE_STYLE: 'config',
        MOCK_INITIAL_MODE: 'default',
      },
    });

    try {
      expect(handle.activeModeId).toBe('acceptEdits');

      const switched = await handle.setPermissionMode?.('supervised');
      expect(switched).toBe(true);
      expect(handle.activeModeId).toBe('default');

      const backToAuto = await handle.setPermissionMode?.('auto');
      expect(backToAuto).toBe(true);
      expect(handle.activeModeId).toBe('acceptEdits');
    } finally {
      await handle.close();
    }
  });

  it('negotiates legacy modes via session/set_mode at spawn and live via setPermissionMode', async () => {
    const driver = new CustomAcpDriver();
    const isolator = createExecutionIsolator(false);
    const handle = await driver.spawnSession({
      profile: makeProfile(),
      cwd: os.tmpdir(),
      mcpServers: [],
      permissionMode: 'auto',
      isolator,
      env: {
        MOCK_MODE_STYLE: 'legacy',
        MOCK_INITIAL_MODE: 'plan',
      },
    });

    try {
      expect(handle.activeModeId).toBe('acceptEdits');

      const switched = await handle.setPermissionMode?.('supervised');
      expect(switched).toBe(true);
      expect(handle.activeModeId).toBe('default');
    } finally {
      await handle.close();
    }
  });
});
