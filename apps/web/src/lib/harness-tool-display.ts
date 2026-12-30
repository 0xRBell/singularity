export type ResolveHarnessSessionTitle = (sessionId: string) => string | null | undefined;

const HARNESS_SESSION_TOOLS = new Set([
  'launch_code_session',
  'list_code_sessions',
  'steer_code_session',
  'read_code_session',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function bareHarnessToolName(name: string): string {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  for (const prefix of ['mcp__singularity-harness__', 'singularity-harness__']) {
    if (lower.startsWith(prefix)) return trimmed.slice(prefix.length);
  }
  return trimmed;
}

export function isHarnessSessionTool(name: string): boolean {
  return HARNESS_SESSION_TOOLS.has(bareHarnessToolName(name));
}

function parseJsonValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function sessionLabel(
  title: string | null,
  sessionId: string | null,
  resolveTitle?: ResolveHarnessSessionTitle,
): string {
  const live = sessionId ? resolveTitle?.(sessionId)?.replace(/\s+/g, ' ').trim() : null;
  if (live) return live;
  if (title) return title;
  return 'Agent';
}

function formatSessionLine(
  title: string | null,
  sessionId: string | null,
  extras: Array<string | null | undefined>,
  resolveTitle?: ResolveHarnessSessionTitle,
): string {
  const parts = [sessionLabel(title, sessionId, resolveTitle)];
  for (const extra of extras) {
    if (extra) parts.push(extra);
  }
  return parts.join(' · ');
}

function summarizeLaunch(
  data: Record<string, unknown>,
  input: unknown,
  resolveTitle?: ResolveHarnessSessionTitle,
): string | null {
  const status = asString(data.status);
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  const launched = sessions
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) =>
      formatSessionLine(
        asString(entry.title),
        asString(entry.id),
        [asString(entry.branch)],
        resolveTitle,
      ),
    );

  if (launched.length > 0) {
    const prefix =
      status === 'launched' || !status
        ? launched.length === 1
          ? 'Launched'
          : `Launched ${launched.length} Agents`
        : status.replace(/_/g, ' ');
    return launched.length === 1 ? `${prefix} ${launched[0]}` : `${prefix}: ${launched.join('; ')}`;
  }

  const inputSessions = asRecord(input)?.sessions;
  const requested = Array.isArray(inputSessions)
    ? inputSessions
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .map((entry) => asString(entry.title))
        .filter((title): title is string => Boolean(title))
    : [];

  if (status === 'pending_approval') {
    return requested.length > 0
      ? `Waiting for Approval to dispatch ${requested.join(', ')}`
      : 'Waiting for Approval to dispatch Agents';
  }
  if (status === 'paused_spawn_limit') {
    return requested.length > 0
      ? `Paused before dispatching ${requested.join(', ')}`
      : 'Paused before dispatching Agents';
  }
  if (status === 'denied') {
    return requested.length > 0 ? `Dispatch denied for ${requested.join(', ')}` : 'Dispatch denied';
  }
  if (requested.length > 0) {
    return requested.length === 1
      ? `Dispatch ${requested[0]}`
      : `Dispatch ${requested.length} Agents: ${requested.join(', ')}`;
  }
  return status ? status.replace(/_/g, ' ') : null;
}

function summarizeList(
  data: Record<string, unknown>,
  resolveTitle?: ResolveHarnessSessionTitle,
): string | null {
  const sessions = Array.isArray(data.codeSessions) ? data.codeSessions : null;
  if (!sessions) return null;
  if (sessions.length === 0) return 'No Agents';

  const lines = sessions
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) =>
      formatSessionLine(
        asString(entry.title),
        asString(entry.id),
        [asString(entry.runtimeState), asString(entry.lastTurnStatus)],
        resolveTitle,
      ),
    );
  if (lines.length === 0) return 'No Agents';
  const header = lines.length === 1 ? '1 Agent' : `${lines.length} Agents`;
  return `${header}: ${lines.join('; ')}`;
}

function summarizeSteer(
  data: Record<string, unknown>,
  input: unknown,
  resolveTitle?: ResolveHarnessSessionTitle,
): string | null {
  const sessionId = asString(data.codeSessionId) ?? asString(asRecord(input)?.codeSessionId);
  const status = asString(data.status);
  const label = sessionLabel(null, sessionId, resolveTitle);
  return status ? `Steered ${label} · ${status}` : `Steered ${label}`;
}

function summarizeRead(
  data: Record<string, unknown>,
  input: unknown,
  resolveTitle?: ResolveHarnessSessionTitle,
): string | null {
  const sessionId = asString(data.codeSessionId) ?? asString(asRecord(input)?.codeSessionId);
  const title = asString(data.title);
  const extras = [asString(data.runtimeState), asString(data.lastTurnStatus)];
  const children = Array.isArray(data.children) ? data.children : [];
  const childTitles = children
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => sessionLabel(asString(entry.title), asString(entry.id), resolveTitle));
  const line = formatSessionLine(title, sessionId, extras, resolveTitle);
  if (childTitles.length === 0) return line;
  return `${line} · children: ${childTitles.join(', ')}`;
}

function summarizeInput(
  tool: string,
  input: unknown,
  resolveTitle?: ResolveHarnessSessionTitle,
): string | null {
  const rec = asRecord(input);
  if (!rec) return null;
  if (tool === 'launch_code_session') {
    return summarizeLaunch({ status: null, sessions: [] }, rec, resolveTitle);
  }
  if (tool === 'steer_code_session' || tool === 'read_code_session') {
    const sessionId = asString(rec.codeSessionId);
    if (!sessionId) return null;
    const label = sessionLabel(null, sessionId, resolveTitle);
    return tool === 'steer_code_session' ? `Steer ${label}` : `Read ${label}`;
  }
  if (tool === 'list_code_sessions') {
    const bits: string[] = [];
    if (rec.mineOnly === true) bits.push('managed Agents');
    if (asString(rec.status)) bits.push(asString(rec.status)!);
    return bits.length > 0 ? `List ${bits.join(' · ')}` : 'List Agents';
  }
  return null;
}

export function summarizeHarnessToolCall(params: {
  name: string;
  input?: unknown;
  output?: string;
  resolveTitle?: ResolveHarnessSessionTitle;
}): string | null {
  const tool = bareHarnessToolName(params.name);
  if (!HARNESS_SESSION_TOOLS.has(tool)) return null;

  if (params.output?.trim()) {
    const parsed = parseJsonValue(params.output);
    const data = asRecord(parsed);
    if (!data) return null;
    if (tool === 'launch_code_session')
      return summarizeLaunch(data, params.input, params.resolveTitle);
    if (tool === 'list_code_sessions') return summarizeList(data, params.resolveTitle);
    if (tool === 'steer_code_session')
      return summarizeSteer(data, params.input, params.resolveTitle);
    if (tool === 'read_code_session') return summarizeRead(data, params.input, params.resolveTitle);
  }

  return summarizeInput(tool, params.input, params.resolveTitle);
}
