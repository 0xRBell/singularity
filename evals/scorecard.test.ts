import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDefaultDriverRegistry,
  type DetectionResult,
  type ProviderDriver,
} from '../packages/acp/src/index.ts';
import type { AuthStatus, ProviderProfile } from '../packages/contracts/src/index.ts';
import { bootLiveDaemon, closeLiveDaemon } from './boot.ts';
import { resolveScorecardDriver } from './detect.ts';
import {
  countToolCalls,
  oracleChannelMention,
  oracleCodeSessionEdit,
  oracleDirectChatRead,
  oracleDirectChatWrite,
} from './oracles.ts';
import { assertNoCostFields, formatScorecardTable, writeScorecardReport } from './report.ts';
import { runScorecard } from './run.ts';
import { FACT_TOKEN, SCORECARD_TASK_IDS, WRITE_TOKEN, type ScorecardReport } from './types.ts';

function stubDriver(opts: {
  id: string;
  installed: boolean;
  authStatus: AuthStatus;
}): ProviderDriver {
  return {
    id: opts.id,
    displayName: opts.id,
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return { driverId: opts.id, installed: opts.installed };
    },
    async checkAuth(_profile: ProviderProfile): Promise<AuthStatus> {
      return opts.authStatus;
    },
    buildAuthFlow() {
      return { kind: 'acp-authenticate' };
    },
    async testConnection() {
      throw new Error('scorecard tests must not probe a live model');
    },
    async spawnSession() {
      throw new Error('scorecard tests must not spawn a live session');
    },
    async resumeSession() {
      throw new Error('scorecard tests must not resume a live session');
    },
  };
}

describe('live scorecard cheap checks', () => {
  const temps: string[] = [];

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it('counts only persisted tool_call blocks', () => {
    expect(
      countToolCalls([
        { kind: 'text', text: 'hello' },
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'read_text_file',
          status: 'completed',
        },
        { kind: 'thought', text: 'thinking' },
        {
          kind: 'tool_call',
          callId: 'c2',
          name: 'write_text_file',
          status: 'completed',
        },
      ]),
    ).toBe(2);
  });

  it('scores the four default oracles without a live model', () => {
    expect(
      oracleDirectChatWrite({
        fileContents: `  ${WRITE_TOKEN}\n`,
        providerMessage: { status: 'completed', contentMd: 'done', blocks: [] },
      }),
    ).toBe(true);
    expect(
      oracleDirectChatWrite({
        fileContents: 'nope',
        providerMessage: { status: 'completed', contentMd: 'done', blocks: [] },
      }),
    ).toBe(false);

    expect(
      oracleDirectChatRead({
        providerMessage: {
          status: 'completed',
          contentMd: FACT_TOKEN,
          blocks: [],
        },
      }),
    ).toBe(true);
    expect(
      oracleDirectChatRead({
        providerMessage: { status: 'failed', contentMd: FACT_TOKEN, blocks: [] },
      }),
    ).toBe(false);

    expect(
      oracleChannelMention({
        messages: [
          { status: 'completed', contentMd: '@scorecard ping', blocks: [], actorKind: 'human' },
          { status: 'completed', contentMd: 'pong', blocks: [], actorKind: 'bot' },
        ],
      }),
    ).toBe(true);

    expect(
      oracleCodeSessionEdit({
        fileContents: 'right\n',
        providerMessage: {
          status: 'completed',
          contentMd: 'updated',
          blocks: [],
          authorKind: 'provider',
        },
      }),
    ).toBe(true);
  });

  it('skips when the chosen Driver is missing or unauthenticated', async () => {
    const missing = createDefaultDriverRegistry();
    missing.register(
      stubDriver({ id: 'agy', installed: false, authStatus: 'authenticated' }),
    );
    await expect(resolveScorecardDriver(missing, 'agy')).resolves.toMatchObject({
      ok: false,
      skipped: true,
    });

    const unauthenticated = createDefaultDriverRegistry();
    unauthenticated.register(
      stubDriver({ id: 'claude-acp', installed: true, authStatus: 'needs_login' }),
    );
    await expect(resolveScorecardDriver(unauthenticated, 'claude-acp')).resolves.toMatchObject({
      ok: false,
      skipped: true,
    });

    const ready = createDefaultDriverRegistry();
    ready.register(stubDriver({ id: 'grok', installed: true, authStatus: 'authenticated' }));
    await expect(resolveScorecardDriver(ready, 'grok')).resolves.toEqual({
      ok: true,
      driverId: 'grok',
    });
  });

  it('writes a local report with success, wall clock, and tool calls only', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scorecard-report-'));
    temps.push(dir);
    const report: ScorecardReport = {
      startedAt: '2026-12-26T00:00:00.000Z',
      finishedAt: '2026-12-26T00:01:00.000Z',
      skipped: false,
      skipReason: null,
      driverId: 'grok',
      providerProfileId: 'prof_1',
      tasks: [
        {
          id: 'direct-chat-write',
          success: true,
          wallClockMs: 1200,
          toolCallCount: 2,
          driverId: 'grok',
          providerProfileId: 'prof_1',
          model: 'grok-4',
          skipped: false,
        },
      ],
    };
    const written = await writeScorecardReport(report, dir);
    const parsed = JSON.parse(await fs.readFile(written.jsonPath, 'utf8')) as ScorecardReport;
    expect(parsed.tasks[0]?.wallClockMs).toBe(1200);
    expect(parsed.tasks[0]?.toolCallCount).toBe(2);
    expect(formatScorecardTable(parsed)).toContain('direct-chat-write');
    assertNoCostFields(parsed);
    expect(() => assertNoCostFields({ tokens: 12 })).toThrow(/tokens/);
  });

  it('keeps the default run to four tasks and skips when no Driver is ready', async () => {
    expect(SCORECARD_TASK_IDS).toHaveLength(4);
    const previous = process.env.SCORECARD_DRIVER;
    process.env.SCORECARD_DRIVER = 'driver-that-does-not-exist';
    try {
      const report = await runScorecard();
      expect(report.skipped).toBe(true);
      expect(report.tasks.every((task) => task.skipped)).toBe(true);
      expect(report.tasks.map((task) => task.id)).toEqual([...SCORECARD_TASK_IDS]);
    } finally {
      if (previous === undefined) delete process.env.SCORECARD_DRIVER;
      else process.env.SCORECARD_DRIVER = previous;
    }
  });

  it('boots startDaemonServer with the default registry and a temp Workspace', async () => {
    const live = await bootLiveDaemon('agy');
    try {
      expect(live.daemon.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(live.workspace.rootPath).toBe(live.workspaceRoot);
      expect(live.workspaceRoot.includes(`${path.sep}singularity-scorecard-`)).toBe(true);
      expect(live.bot.slug).toBe('scorecard');
      expect(live.bot.autonomyPolicy.mode).toBe('full_auto');
      expect(live.directChat.kind).toBe('direct_chat');
      const health = await fetch(`${live.daemon.url}/api/v1/system/health`, {
        headers: live.headers,
      });
      expect(health.status).toBe(200);
    } finally {
      await closeLiveDaemon(live);
    }
  });
});
