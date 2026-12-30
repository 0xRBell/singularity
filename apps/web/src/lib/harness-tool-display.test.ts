import { describe, expect, it } from 'vitest';
import {
  bareHarnessToolName,
  isHarnessSessionTool,
  summarizeHarnessToolCall,
} from './harness-tool-display';

describe('harness-tool-display', () => {
  it('strips harness MCP prefixes from tool names', () => {
    expect(bareHarnessToolName('singularity-harness__list_code_sessions')).toBe(
      'list_code_sessions',
    );
    expect(bareHarnessToolName('mcp__singularity-harness__read_code_session')).toBe(
      'read_code_session',
    );
    expect(isHarnessSessionTool('launch_code_session')).toBe(true);
    expect(isHarnessSessionTool('read_file')).toBe(false);
  });

  it('summarizes list_code_sessions JSON with titles instead of ids', () => {
    const summary = summarizeHarnessToolCall({
      name: 'singularity-harness__list_code_sessions',
      output: JSON.stringify(
        {
          codeSessions: [
            { id: 'cs_api', title: 'API', runtimeState: 'idle', lastTurnStatus: 'completed' },
            { id: 'cs_ui', title: 'UI', runtimeState: 'running', lastTurnStatus: null },
          ],
        },
        null,
        2,
      ),
    });
    expect(summary).toBe('2 Agents: API · idle · completed; UI · running');
    expect(summary).not.toContain('cs_');
  });

  it('summarizes launch, steer, and read output with titles', () => {
    expect(
      summarizeHarnessToolCall({
        name: 'launch_code_session',
        output: JSON.stringify({
          status: 'launched',
          sessions: [{ id: 'cs_api', title: 'API Slice', branch: 'singularity/api' }],
        }),
      }),
    ).toBe('Launched API Slice · singularity/api');

    expect(
      summarizeHarnessToolCall({
        name: 'steer_code_session',
        input: { codeSessionId: 'cs_api', message: 'Please add tests' },
        output: JSON.stringify({ codeSessionId: 'cs_api', turnId: 'turn_1', status: 'running' }),
        resolveTitle: (id) => (id === 'cs_api' ? 'API Slice' : null),
      }),
    ).toBe('Steered API Slice · running');

    expect(
      summarizeHarnessToolCall({
        name: 'mcp__singularity-harness__read_code_session',
        output: JSON.stringify({
          codeSessionId: 'cs_api',
          title: 'API Slice',
          runtimeState: 'idle',
          lastTurnStatus: 'completed',
          children: [{ id: 'cs_child', title: 'Worker' }],
        }),
      }),
    ).toBe('API Slice · idle · completed · children: Worker');
  });

  it('returns null for invalid JSON so the timeline can keep raw output', () => {
    expect(
      summarizeHarnessToolCall({
        name: 'list_code_sessions',
        output: 'not-json',
      }),
    ).toBeNull();
    expect(
      summarizeHarnessToolCall({
        name: 'read_file',
        output: '{"title":"API"}',
      }),
    ).toBeNull();
  });
});
