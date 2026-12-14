#!/usr/bin/env node
/**
 * Lightweight local stdio-to-HTTP MCP proxy shim.
 * Used when an ACP Driver advertises `supportsMcpHttp: false`.
 *
 * Security invariant: URL and resolved headers (including Bearer tokens) are
 * passed exclusively via scoped child process env vars — NEVER CLI arguments.
 */
import readline from 'node:readline';

const targetUrl = process.env.SINGULARITY_MCP_HTTP_URL;
const rawHeaders = process.env.SINGULARITY_MCP_HTTP_HEADERS_JSON ?? '{}';

if (!targetUrl) {
  process.stderr.write('SINGULARITY_MCP_HTTP_URL is required\n');
  process.exit(1);
}

let configuredHeaders = {};
try {
  const parsed = JSON.parse(rawHeaders);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    configuredHeaders = parsed;
  }
} catch {
  process.stderr.write('Invalid SINGULARITY_MCP_HTTP_HEADERS_JSON\n');
  process.exit(1);
}

let sessionId = null;

function writeMessage(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function parseSsePayloads(text) {
  const payloads = [];
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      const joined = dataLines.join('\n').trim();
      if (joined && joined !== '[DONE]') {
        try {
          payloads.push(JSON.parse(joined));
        } catch {
          // Ignore non-JSON SSE keepalive events
        }
      }
    }
  }
  return payloads;
}

async function forwardJsonRpc(rawLine) {
  let msg;
  try {
    msg = JSON.parse(rawLine);
  } catch {
    return;
  }

  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...configuredHeaders,
  };
  if (sessionId) {
    headers['mcp-session-id'] = sessionId;
  }

  try {
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
    });

    const nextSessionId = response.headers.get('mcp-session-id');
    if (nextSessionId) {
      sessionId = nextSessionId;
    }

    // Notifications (no id) may legitimately return 202/204 with empty body
    if (response.status === 202 || response.status === 204) {
      return;
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const bodyText = await response.text();

    if (!response.ok) {
      if (msg && typeof msg === 'object' && 'id' in msg && msg.id !== undefined) {
        writeMessage({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32000,
            message: `Upstream HTTP MCP error ${response.status}`,
          },
        });
      }
      return;
    }

    if (!bodyText.trim()) {
      return;
    }

    if (contentType.includes('text/event-stream')) {
      for (const payload of parseSsePayloads(bodyText)) {
        writeMessage(payload);
      }
      return;
    }

    const parsed = JSON.parse(bodyText);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        writeMessage(item);
      }
    } else {
      writeMessage(parsed);
    }
  } catch (err) {
    if (msg && typeof msg === 'object' && 'id' in msg && msg.id !== undefined) {
      writeMessage({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32001,
          message: err instanceof Error ? err.message : 'HTTP MCP proxy request failed',
        },
      });
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

const inFlight = new Set();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const task = forwardJsonRpc(trimmed).finally(() => {
    inFlight.delete(task);
  });
  inFlight.add(task);
});

rl.on('close', async () => {
  await Promise.allSettled(Array.from(inFlight));
  process.exit(0);
});
