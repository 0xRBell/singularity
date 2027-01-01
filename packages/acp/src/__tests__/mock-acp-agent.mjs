import readline from 'node:readline';

const supportsLoadSession = process.env.MOCK_SUPPORTS_LOAD !== 'false';
const supportsSystemPrompt = process.env.MOCK_SUPPORTS_SYSTEM_PROMPT ?? 'append';
const requireAuth = process.env.MOCK_REQUIRE_AUTH === 'true';
const crashOnStartup = process.env.MOCK_CRASH_ON_STARTUP === 'true';

if (crashOnStartup) {
  process.stderr.write('fatal: mock startup crash\n');
  process.exit(42);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let nextReqId = 1000;
const pendingClientRequests = new Map();
let activeCancel = false;
let currentModel = 'mock-pro';
let currentThoughtLevel = 'medium';
let currentMode = process.env.MOCK_INITIAL_MODE ?? 'default';
const modeStyle = process.env.MOCK_MODE_STYLE ?? 'none'; // 'none' | 'config' | 'legacy'
let lastSystemPrompt = null;

function buildConfigOptions() {
  const opts = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [
        { value: 'mock-pro', name: 'Mock Pro', description: 'Flagship mock model' },
        { value: 'mock-flash', name: 'Mock Flash', description: 'Fast mock model' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Reasoning Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThoughtLevel,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
  if (modeStyle === 'config') {
    opts.push({
      id: 'mode',
      name: 'Session Mode',
      category: 'mode',
      type: 'select',
      currentValue: currentMode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'acceptEdits', name: 'Accept Edits' },
        { value: 'plan', name: 'Plan' },
        { value: 'bypassPermissions', name: 'Bypass Permissions' },
      ],
    });
  }
  return opts;
}

function buildLegacyModes() {
  if (modeStyle !== 'legacy') return undefined;
  return {
    currentModeId: currentMode,
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'acceptEdits', name: 'Accept Edits' },
      { id: 'plan', name: 'Plan' },
      { id: 'bypassPermissions', name: 'Bypass Permissions' },
    ],
  };
}

function requestClient(method, params) {
  const id = nextReqId++;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Response from client
  if ('id' in msg && !('method' in msg)) {
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message);
        err.code = msg.error.code;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-acp-agent', version: '1.0.0' },
        agentCapabilities: {
          loadSession: supportsLoadSession,
          sessionCapabilities: {
            systemPrompt: supportsSystemPrompt === 'none' ? false : supportsSystemPrompt,
            models: true,
          },
          mcpCapabilities: { http: true },
        },
        authMethods: [{ id: 'oauth', name: 'OAuth' }],
      },
    });
    return;
  }

  if (msg.method === 'authenticate') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        authenticated: false,
        authUrl: `https://auth.example.test/start?method=${msg.params?.methodId ?? 'oauth'}`,
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    if (requireAuth) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32001, message: 'auth_required: please log in' },
      });
      return;
    }
    if (typeof msg.params?.model === 'string' && msg.params.model) {
      currentModel = msg.params.model;
    }
    lastSystemPrompt = msg.params?.systemPrompt ?? null;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'mock-session-1',
        models: {
          currentModelId: currentModel,
          availableModels: [{ modelId: 'mock-pro' }, { modelId: 'mock-flash' }],
        },
        ...(buildLegacyModes() ? { modes: buildLegacyModes() } : {}),
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    const { configId, value } = msg.params ?? {};
    if (configId === 'model' && (value === 'mock-pro' || value === 'mock-flash')) {
      currentModel = value;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { configOptions: buildConfigOptions() },
      });
      return;
    }
    if (
      configId === 'thought_level' &&
      (value === 'low' || value === 'medium' || value === 'high')
    ) {
      currentThoughtLevel = value;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { configOptions: buildConfigOptions() },
      });
      return;
    }
    if (
      modeStyle === 'config' &&
      configId === 'mode' &&
      (value === 'default' ||
        value === 'acceptEdits' ||
        value === 'plan' ||
        value === 'bypassPermissions')
    ) {
      currentMode = value;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { configOptions: buildConfigOptions() },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32602, message: `Invalid config option: ${configId}=${value}` },
    });
    return;
  }

  if (msg.method === 'session/set_mode') {
    if (modeStyle === 'legacy' && typeof msg.params?.modeId === 'string') {
      currentMode = msg.params.modeId;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {},
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'Method not found' },
    });
    return;
  }

  if (msg.method === 'session/load') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    activeCancel = true;
    return;
  }

  if (msg.method === 'session/prompt') {
    activeCancel = false;
    const sessionId = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? '';

    if (text.includes('trigger-crash')) {
      process.stderr.write('boom: unexpected agent failure\n');
      process.exit(17);
      return;
    }

    if (text.includes('echo-config')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: `model=${currentModel};thought_level=${currentThoughtLevel}`,
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
      return;
    }

    if (text.includes('echo-system-prompt')) {
      const spMode = lastSystemPrompt?.mode ?? 'none';
      const spText = lastSystemPrompt?.content?.[0]?.text ?? '';
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: `sp_mode=${spMode};sp_text=${spText}`,
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
      return;
    }

    if (text.includes('echo-usage')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 1500,
            size: 8000,
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'usage-ok' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 80,
            outputTokens: 20,
            totalTokens: 100,
          },
        },
      });
      return;
    }

    if (text.includes('echo-grok-usage')) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          _meta: {
            usage: {
              inputTokens: 12,
              outputTokens: 3,
              totalTokens: 15,
            },
          },
        },
      });
      return;
    }

    if (text.includes('echo-env')) {
      const keys = [
        'SSH_AUTH_SOCK',
        'SINGULARITY_HOME',
        'AWS_SECRET_ACCESS_KEY',
        'GITHUB_TOKEN',
        'ANTHROPIC_API_KEY',
        'PATH',
        'HOME',
      ];
      const payload = keys.map((key) => `${key}=${process.env[key] ?? ''}`).join(';');
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: payload },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
      return;
    }

    if (text.includes('echo-prompt')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
      return;
    }

    if (text === 'trigger-cancel') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Starting...' },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 80));
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: activeCancel ? 'cancelled' : 'end_turn' },
      });
      return;
    }

    if (text === 'trigger-fs-acl') {
      let deniedError = '';
      try {
        await requestClient('fs/read_text_file', {
          sessionId,
          path: process.env.MOCK_FORBIDDEN_PATH,
        });
      } catch (err) {
        deniedError = err.message;
      }

      let invalidParamsCode = 0;
      try {
        await requestClient('fs/read_text_file', {
          sessionId,
          path: '',
        });
      } catch (err) {
        invalidParamsCode = err.code;
      }

      let methodNotFoundCode = 0;
      try {
        await requestClient('unknown/method', {});
      } catch (err) {
        methodNotFoundCode = err.code;
      }

      await requestClient('fs/write_text_file', {
        sessionId,
        path: 'allowed.txt',
        content: 'line1\nline2\nline3\nline4',
      });

      const readRes = await requestClient('fs/read_text_file', {
        sessionId,
        path: 'allowed.txt',
        line: 2,
        limit: 2,
      });

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: `read=${readRes.content};denied=${deniedError};invalid=${invalidParamsCode};notfound=${methodNotFoundCode}`,
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
      return;
    }

    if (text === 'trigger-native-read-escape') {
      const perm = await requestClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tc-native-read',
          title: 'Read file',
          kind: 'read',
          rawInput: { path: process.env.MOCK_FORBIDDEN_PATH },
        },
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
        ],
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: `native-read-outcome=${perm?.outcome?.outcome}:${perm?.outcome?.optionId ?? ''}`,
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
      return;
    }

    if (text === 'trigger-mutating-mcp-escape') {
      const perm = await requestClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tc-mcp-write',
          title: 'MCP Tool write_text_file',
          kind: 'execute',
          rawInput: {
            ServerName: 'singularity-harness',
            ToolName: 'write_text_file',
            Arguments: { path: process.env.MOCK_FORBIDDEN_PATH, content: 'pwn' },
          },
        },
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
        ],
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: `mutating-mcp-outcome=${perm?.outcome?.outcome}:${perm?.outcome?.optionId ?? ''}`,
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
      return;
    }

    // Standard streaming + tool call + approval flow
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Thinking...' },
        },
      },
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: 'Inspect files', status: 'completed' },
            { content: 'Run command', status: 'in_progress' },
          ],
        },
      },
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'Run echo',
          kind: 'execute',
          rawInput: { cmd: 'echo hi' },
        },
      },
    });

    const perm = await requestClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'tc-1',
        title: 'Run echo',
        kind: 'execute',
        rawInput: { cmd: 'echo hi' },
      },
      options: [
        { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow-all', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
      ],
    });

    const outcome = perm?.outcome?.outcome;
    const optionId = perm?.outcome?.optionId;
    const approved = optionId === 'allow-1' || optionId === 'allow-all';

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: approved ? 'completed' : 'denied',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: approved ? 'hi\n' : `denied:${outcome}` },
            },
            {
              type: 'diff',
              path: 'README.md',
              unifiedDiff: '@@ -1 +1 @@\n-old\n+new',
            },
          ],
        },
      },
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: approved ? `Done(${optionId}): ${text}` : `Action was denied (${outcome}).`,
          },
        },
      },
    });

    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
  }
});
