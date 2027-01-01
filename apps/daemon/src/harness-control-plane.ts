import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AutonomyPolicySchema,
  CreateBotInputSchema,
  CreateMcpServerInputSchema,
  CreateProviderProfileInputSchema,
  CreateRoutineInputSchema,
  DriverCapabilitiesSchema,
  InstallPluginInputSchema,
  ProviderModelCatalogSchema,
  RoutineRetryPolicySchema,
  randomMascotHorizonAvatar,
  UpdateBotInputSchema,
  UpdateMcpServerInputSchema,
  UpdateProviderProfileInputSchema,
  UpdateRoutineInputSchema,
  UpdateWorkspaceSettingsInputSchema,
  WorkspaceSettingsSchema,
  type ActorRef,
  type ApprovalCategory,
  type AuthStatus,
  type Bot,
  type Conversation,
  type DriverCapabilities,
  type Message,
  type ProviderModelCatalog,
  type ProviderProfile,
  type Routine,
  type Workspace,
} from '@singularity/contracts';
import { validateProviderDirPath, type DetectionResult } from '@singularity/acp';
import { redactMcpServerConfigSecrets } from '@singularity/plugins';
import {
  initBotHomeDirectory,
  searchWorkspaceFiles,
  type StorageProvider,
} from '@singularity/storage';
import type { ApprovalGate } from './approval-gate.js';
import type { RoutineEngine } from './automation/routine-engine.js';
import type { RoutineScheduler } from './automation/scheduler.js';
import type { ServiceManager } from './automation/service-manager.js';
import type { HarnessSessionContext } from './harness-mcp.js';
import type { PluginManager } from './plugin-manager.js';
import type { DriverProbeResult, ProviderRuntimeAdapter } from './routes/providers.js';
import { resolveOverlapPolicy, validateRoutineDefinition } from './routes/routines.js';
import type { WsHub } from './ws-hub.js';

export interface HarnessControlPlaneDependencies {
  storage: StorageProvider;
  wsHub?: WsHub;
  approvalGate?: ApprovalGate;
  pluginManager?: PluginManager;
  serviceManager?: ServiceManager;
  routineEngine?: RoutineEngine;
  routineScheduler?: RoutineScheduler;
  runtime?: ProviderRuntimeAdapter;
  appInternalRoot?: string;
  onInvalidateSessions?: (botId?: string) => Promise<void>;
  onCloseBotSessions?: (botId: string) => Promise<void>;
}

/**
 * Read-only control-plane tools that never mutate state and are safe to auto-allow
 * in AutonomyPolicy evaluation.
 */
export const CONTROL_PLANE_READ_ONLY_TOOL_NAMES = [
  'get_bot',
  'list_conversations',
  'get_messages',
  'search_workspace',
  'search_memory',
  'search_conversations',
  'list_routines',
  'get_service_logs',
  'list_plugins_and_mcp',
  'list_providers',
  'get_workspace_settings',
] as const;

export const CONTROL_PLANE_TOOL_DEFINITIONS = [
  // ---------------------------------------------------------------------------
  // Bots
  // ---------------------------------------------------------------------------
  {
    name: 'get_bot',
    description:
      'Get full configuration details of a Bot (defaults to yourself if botId and botSlug are omitted), including instructions, model, autonomy policy, and overrides.',
    inputSchema: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: 'Optional Bot ID.' },
        botSlug: { type: 'string', description: 'Optional Bot handle/slug (without leading @).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_bot',
    description:
      'Create a new Bot in the Workspace. A create that keeps isolation on, does not raise Autonomy Policy above yours, adds no extra allow rules, and keeps the Workspace base prompt follows your Autonomy Policy (no approval card in workspace_auto or full_auto). Creating a more privileged Bot still requires approval. Singularity assigns a random body, face, and color; do not choose or pass a look.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Lowercase handle/slug (a-z, 0-9, -, _).' },
        name: { type: 'string', description: 'Display name of the Bot.' },
        description: { type: 'string', description: 'Short role description.' },
        instructions: { type: 'string', description: 'Bot-specific system instructions.' },
        defaultProviderProfileId: {
          type: 'string',
          description: 'Provider Profile ID to use by default (defaults to your own if omitted).',
        },
        defaultModel: { type: ['string', 'null'], description: 'Optional default model ID.' },
        defaultReasoningLevel: {
          type: ['string', 'null'],
          description: 'Optional default reasoning level.',
        },
        defaultCodeProviderProfileId: {
          type: ['string', 'null'],
          description: 'Optional default Provider Profile ID for dispatched Code Sessions.',
        },
        defaultCodeModel: {
          type: ['string', 'null'],
          description: 'Optional default model ID for dispatched Code Sessions.',
        },
        defaultCodeReasoningLevel: {
          type: ['string', 'null'],
          description: 'Optional default reasoning level for dispatched Code Sessions.',
        },
        overrideBasePrompt: {
          type: 'boolean',
          description: 'Whether to omit Workspace Base Instructions.',
        },
        autonomyPolicy: {
          type: 'object',
          description:
            'Optional AutonomyPolicy ({ mode: "ask" | "workspace_auto" | "full_auto", rules?: [...] }).',
        },
        isolationEnabled: {
          type: 'boolean',
          description: 'Whether filesystem isolation is enabled (default true).',
        },
      },
      required: ['slug', 'name'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_bot',
    description:
      "Update a Bot's configuration (defaults to yourself if botId and botSlug are omitted). Updating your own instructions, name, description, model, avatar, or overrides follows your AutonomyPolicy; editing a peer Bot or changing autonomyPolicy, isolationEnabled, overrideBasePrompt, or archived always requires human approval.",
    inputSchema: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: 'Optional target Bot ID (defaults to self).' },
        botSlug: { type: 'string', description: 'Optional target Bot slug (defaults to self).' },
        slug: { type: 'string', description: 'New handle/slug.' },
        name: { type: 'string', description: 'New display name.' },
        description: { type: 'string', description: 'New short role description.' },
        instructions: {
          type: 'string',
          description: 'New Bot instructions (Layer 3 system prompt).',
        },
        overrideBasePrompt: {
          type: 'boolean',
          description: 'Whether to omit Workspace Base Instructions (approval-gated).',
        },
        defaultProviderProfileId: {
          type: 'string',
          description: 'New default Provider Profile ID.',
        },
        defaultModel: { type: ['string', 'null'], description: 'New default model ID (or null).' },
        defaultReasoningLevel: {
          type: ['string', 'null'],
          description: 'New default reasoning level (or null).',
        },
        defaultCodeProviderProfileId: {
          type: ['string', 'null'],
          description:
            'Optional default Provider Profile ID for dispatched Code Sessions (or null).',
        },
        defaultCodeModel: {
          type: ['string', 'null'],
          description: 'Optional default model ID for dispatched Code Sessions (or null).',
        },
        defaultCodeReasoningLevel: {
          type: ['string', 'null'],
          description: 'Optional default reasoning level for dispatched Code Sessions (or null).',
        },
        avatar: { type: 'object', description: 'New avatar object.' },
        autonomyPolicy: {
          type: 'object',
          description: 'New AutonomyPolicy (always approval-gated).',
        },
        isolationEnabled: {
          type: 'boolean',
          description: 'Enable/disable isolation (always approval-gated).',
        },
        mcpOverrides: {
          type: 'object',
          description: 'Map of MCP server ID to boolean enabled override.',
        },
        skillOverrides: {
          type: 'object',
          description: 'Map of skill name to boolean enabled override.',
        },
        archived: {
          type: 'boolean',
          description: 'Archive or unarchive the Bot (always approval-gated).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'delete_bot',
    description: 'Delete (or archive) a Bot in the Workspace (always requires human approval).',
    inputSchema: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: 'Target Bot ID.' },
        botSlug: { type: 'string', description: 'Target Bot slug.' },
        archive: {
          type: 'boolean',
          description: 'If true, archive the Bot instead of permanently deleting it.',
        },
      },
      additionalProperties: false,
    },
  },

  // ---------------------------------------------------------------------------
  // Conversations, Messages & Search
  // ---------------------------------------------------------------------------
  {
    name: 'list_conversations',
    description:
      'List Channels, Threads, and your own Direct Chat in the Workspace (peer Direct Chats are private and excluded).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['direct_chat', 'channel', 'thread'],
          description: 'Optional conversation kind filter.',
        },
        parentConversationId: {
          type: 'string',
          description: 'Optional parent Channel ID when listing Threads.',
        },
        includeArchived: {
          type: 'boolean',
          description: 'Include archived conversations (default false).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_messages',
    description: 'Read recent messages in a Channel, Thread, or your own Direct Chat.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID (defaults to current conversation).',
        },
        limit: { type: 'number', description: 'Max messages to return (1-200, default 50).' },
        beforeId: { type: 'string', description: 'Optional pagination cursor message ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_conversation',
    description: 'Create a new Channel or Thread in the Workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['channel', 'thread'],
          description: 'Conversation kind to create.',
        },
        title: { type: 'string', description: 'Title of the Channel or Thread.' },
        topic: { type: 'string', description: 'Optional topic/description.' },
        parentConversationId: {
          type: 'string',
          description: 'Required when kind is "thread".',
        },
        parentMessageId: {
          type: 'string',
          description: 'Optional parent message ID when creating a Thread.',
        },
        memberBotSlugs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of Bot slugs to add as members.',
        },
        defaultResponderBotSlug: {
          type: 'string',
          description: 'Optional default responder Bot slug.',
        },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_conversation',
    description:
      'Update a Channel or Thread (title, topic, archived status, default responder, or Bot membership).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Channel or Thread ID.' },
        title: { type: 'string', description: 'New title.' },
        topic: { type: 'string', description: 'New topic.' },
        archived: { type: 'boolean', description: 'Archive or unarchive the conversation.' },
        defaultResponderBotSlug: {
          type: ['string', 'null'],
          description: 'Set or clear the default responder Bot by slug.',
        },
        addBotSlugs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Bot slugs to add to the conversation.',
        },
        removeBotSlugs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Bot slugs to remove from the conversation.',
        },
      },
      required: ['conversationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_conversation',
    description: 'Permanently delete a Channel or Thread (always requires human approval).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Channel or Thread ID to delete.' },
      },
      required: ['conversationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'post_message',
    description:
      'Post a message as yourself into a Channel, Thread, or your own Direct Chat (does not trigger peer Bots; use ping_bot if you need to wake a peer Bot).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Target conversation ID.' },
        contentMd: { type: 'string', description: 'Markdown message body.' },
      },
      required: ['conversationId', 'contentMd'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_workspace',
    description:
      'Search across Workspace messages, Bots, Conversations, Routines, Services, and files (strictly respecting peer private/ and Direct Chat boundaries).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string.' },
        limit: { type: 'number', description: 'Max results per category (1-50, default 12).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_memory',
    description:
      'Search Warm/Cold Semantic, Procedural, and Episodic markdown notes inside your Bot memory/ directory (including semantic/, procedural/, and episodic/; excluding memory/archive/ unless includeArchive is true) and/or shared/. Never searches private/, ~/.singularity/, peer Bot homes, or binary/oversized files. Conversation transcripts are Working Memory; use search_conversations for those.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Non-empty search query string.',
        },
        scope: {
          type: 'string',
          enum: ['bot', 'shared', 'all'],
          description:
            'Which root(s) to search: "bot" (your memory/), "shared" (shared/), or "all" (both, default).',
        },
        includeArchive: {
          type: 'boolean',
          description: 'When true, also search bots/<slug>/memory/archive/ (default false).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Maximum number of matching hits to return (1-20, default 8).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_conversations',
    description:
      "Full-text search across past messages in conversations you belong to (your Direct Chat, joined Channels/Threads, and your own Routine run logs). Never returns messages from other Bots' Direct Chats or unjoined Channels.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Non-empty search query string.',
        },
        conversationId: {
          type: 'string',
          description:
            'Optional conversation ID to restrict search to (must be a conversation you belong to).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Maximum number of matching message hits to return (1-20, default 8).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },

  // ---------------------------------------------------------------------------
  // Routines
  // ---------------------------------------------------------------------------
  {
    name: 'list_routines',
    description:
      'List all Routines in the Workspace, or inspect a single Routine and its recent runs.',
    inputSchema: {
      type: 'object',
      properties: {
        routineId: { type: 'string', description: 'Optional Routine ID to inspect in detail.' },
        includeRuns: {
          type: 'boolean',
          description: 'When routineId is provided, include recent runs.',
        },
        runLimit: { type: 'number', description: 'Max runs to return (1-200, default 20).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'manage_routine',
    description:
      'Create, update, delete, or manually trigger a Routine. These actions do not require approval. Create requires name, trigger, and target. When the Routine later wakes a Bot, that run still follows the Bot\'s Autonomy Policy. A preCheck that prints { "wake": false } skips the target.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'delete', 'trigger'],
          description: 'Action to perform.',
        },
        routineId: {
          type: 'string',
          description: 'Routine ID (required for update, delete, trigger).',
        },
        name: { type: 'string', description: 'Routine name. Required for create.' },
        enabled: { type: 'boolean', description: 'Whether the Routine is enabled.' },
        trigger: {
          type: 'object',
          description:
            'One of: { kind: "cron", expression, timezone?: "UTC", overlapPolicy?: "skip" | "queue" | "cancel_previous" }; { kind: "interval", intervalMs, overlapPolicy? }; { kind: "webhook", slug, authMode: "hmac-sha256" | "bearer", secretRef, providerPreset?: "singularity" | "github" | "stripe" }; { kind: "file_watch", path, events: ("create" | "modify" | "delete")[], debounceMs? }; { kind: "service_event", serviceId, eventType }.',
        },
        preCheck: {
          type: ['object', 'null'],
          description:
            'Optional check run before the target: { runtime: "node" | "python" | "shell", scriptPath, timeoutMs?: 15000 }. The script reads the trigger JSON on stdin and prints { wake: boolean, payload?: unknown } to stdout. wake false skips the target.',
        },
        target: {
          type: 'object',
          description:
            'Bot: { kind: "bot", botId, destination: { kind: "channel" | "direct_chat" | "run_log", id? }, promptTemplate, providerProfileId? }. Service: { kind: "service", serviceId, endpoint, method?: "POST" | "GET" }.',
        },
        overlapPolicy: { type: 'string', enum: ['skip', 'queue', 'cancel_previous'] },
        retryPolicy: { type: 'object', description: 'Optional retry policy.' },
        unattendedApprovalMode: {
          type: 'string',
          enum: ['pause_and_notify', 'deny_on_timeout', 'scoped_allowlist'],
          description:
            'What to do when a run needs approval and nobody is present. Defaults to pause_and_notify.',
        },
        approvalTimeoutMs: { type: ['number', 'null'] },
        scopedAllowlist: { type: 'array', items: { type: 'object' } },
        payload: { description: 'Optional trigger payload when action is "trigger".' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },

  // ---------------------------------------------------------------------------
  // Services (extends list_services / call_service / propose_service)
  // ---------------------------------------------------------------------------
  {
    name: 'get_service_logs',
    description:
      "Inspect a registered Service's status, manifest metadata, and recent stdout/stderr logs.",
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: 'Service slug or ID.' },
        tail: {
          type: 'number',
          description: 'Number of log lines to return (1-1000, default 200).',
        },
      },
      required: ['service'],
      additionalProperties: false,
    },
  },
  {
    name: 'manage_service',
    description:
      'Start, stop, restart, or delete a registered Service (always requires human approval). Use propose_service to register or update a Service from services/<slug>/service.json.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: 'Service slug or ID.' },
        action: {
          type: 'string',
          enum: ['start', 'stop', 'restart', 'delete'],
          description: 'Lifecycle action to perform.',
        },
      },
      required: ['service', 'action'],
      additionalProperties: false,
    },
  },

  // ---------------------------------------------------------------------------
  // Plugins, MCP Servers, Skills & Rules (AGENTS.md)
  // ---------------------------------------------------------------------------
  {
    name: 'list_plugins_and_mcp',
    description:
      'Inspect installed Plugins, configured MCP Servers, discovered Skills, and/or Workspace & Bot AGENTS.md Rules.',
    inputSchema: {
      type: 'object',
      properties: {
        include: {
          type: 'array',
          items: { type: 'string', enum: ['plugins', 'mcp_servers', 'skills', 'rules'] },
          description: 'Sections to include (defaults to all).',
        },
        botSlug: {
          type: 'string',
          description: 'Optional Bot slug for Bot-scoped skills and rules (defaults to self).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'update_rules',
    description:
      'Update AGENTS.md rules for yourself, a peer Bot, or the Workspace. Updating your own Bot AGENTS.md follows AutonomyPolicy; updating Workspace or peer Bot AGENTS.md always requires human approval.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['bot', 'workspace'],
          description: 'Rules scope (default "bot").',
        },
        botSlug: {
          type: 'string',
          description: 'Target Bot slug when scope is "bot" (defaults to self).',
        },
        content: { type: 'string', description: 'Full markdown content for AGENTS.md.' },
      },
      required: ['content'],
      additionalProperties: false,
    },
  },
  {
    name: 'manage_plugin',
    description:
      'Install, enable, disable, update, or uninstall a Singularity Plugin (always requires human approval).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['install', 'enable', 'disable', 'update', 'uninstall'],
          description: 'Plugin action to perform.',
        },
        pluginId: {
          type: 'string',
          description: 'Installed Plugin ID (required for enable, disable, update, uninstall).',
        },
        sourceKind: {
          type: 'string',
          enum: ['local', 'git', 'marketplace'],
          description:
            'Plugin source kind (default: "local" if sourceUri starts with / or ., else "git").',
        },
        sourceUri: {
          type: 'string',
          description: 'Local path or git URL of plugin (required for install).',
        },
        ref: {
          type: 'string',
          description: 'Optional git branch/tag/commit ref (for install).',
        },
        enabled: {
          type: 'boolean',
          description: 'Whether to enable immediately on install (default true).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'manage_mcp_server',
    description:
      'Create, update, delete, or test an MCP Server configuration. Testing follows AutonomyPolicy; create, update, and delete always require human approval.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'delete', 'test'],
          description: 'Action to perform.',
        },
        mcpServerId: {
          type: 'string',
          description: 'MCP Server ID (required for update, delete, test).',
        },
        name: { type: 'string', description: 'Display name of the MCP server.' },
        enabled: { type: 'boolean', description: 'Whether the MCP server is enabled.' },
        config: {
          type: 'object',
          description:
            'MCP server configuration object ({ id, transport, command?, args?, url?, envSecretRefs?, ... }).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },

  // ---------------------------------------------------------------------------
  // Provider Profiles
  // ---------------------------------------------------------------------------
  {
    name: 'list_providers',
    description:
      'List configured Provider Profiles (including available model/effort catalogs; raw secrets are never returned). Pass includeDetection: true to also probe installed ACP Driver binaries.',
    inputSchema: {
      type: 'object',
      properties: {
        includeDetection: {
          type: 'boolean',
          description: 'When true, probe installed ACP Driver binaries (default false).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'manage_provider_profile',
    description:
      'Probe, create, update, or delete a Provider Profile. Probing follows AutonomyPolicy; create, update, and delete always require human approval.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['probe', 'create', 'update', 'delete'],
          description: 'Action to perform.',
        },
        profileId: {
          type: 'string',
          description: 'Provider Profile ID (required for probe, update, delete).',
        },
        driverId: { type: 'string', description: 'ACP driver ID (required for create).' },
        name: { type: 'string', description: 'Profile display name.' },
        commandOverride: { type: ['string', 'null'], description: 'Optional binary override.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional CLI arguments.' },
        defaultModel: { type: ['string', 'null'], description: 'Optional default model ID.' },
        defaultReasoningLevel: {
          type: ['string', 'null'],
          description: 'Optional default reasoning level.',
        },
        providerDirs: {
          type: ['array', 'null'],
          items: { type: 'string' },
          description:
            'Optional list of provider runtime/state directories allowed read-write (null resets to driver defaults).',
        },
        envSecretRefs: {
          type: 'object',
          description: 'Map of env var name to secret ref (never pass raw secret values).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },

  // ---------------------------------------------------------------------------
  // Workspace Settings
  // ---------------------------------------------------------------------------
  {
    name: 'get_workspace_settings',
    description:
      'Read Workspace settings including name, rootPath, baseSystemPrompt, maxAutonomousHops, isolationGlobalEnabled, and settings.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'update_workspace_settings',
    description:
      'Update Workspace settings such as name, baseSystemPrompt, maxAutonomousHops, isolationGlobalEnabled, or settings (always requires human approval).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Workspace name.' },
        baseSystemPrompt: {
          type: 'string',
          description: 'Workspace Base Instructions (Layer 2 system prompt).',
        },
        maxAutonomousHops: {
          type: 'number',
          description: 'Max autonomous Bot-to-Bot hops (1-50).',
        },
        isolationGlobalEnabled: {
          type: 'boolean',
          description: 'Global filesystem isolation toggle.',
        },
        settings: { type: 'object', description: 'Partial Workspace settings object.' },
      },
      additionalProperties: false,
    },
  },
] as const;

const CONTROL_PLANE_TOOL_NAME_SET = new Set<string>(
  CONTROL_PLANE_TOOL_DEFINITIONS.map((t) => t.name),
);

export function isControlPlaneTool(toolName: string): boolean {
  return CONTROL_PLANE_TOOL_NAME_SET.has(toolName);
}

async function getRequestingBot(
  deps: HarnessControlPlaneDependencies,
  session: HarnessSessionContext,
): Promise<{ bot: Bot; actor: ActorRef }> {
  const bot = await deps.storage.repos.bots.getById(session.botId);
  if (!bot || bot.workspaceId !== session.workspaceId) {
    throw new Error('Requesting Bot not found');
  }
  return {
    bot,
    actor: { kind: 'bot', id: bot.id, displayName: bot.name },
  };
}

async function resolveTargetBot(
  deps: HarnessControlPlaneDependencies,
  workspaceId: string,
  opts: { botId?: unknown; botSlug?: unknown; defaultBotId?: string },
): Promise<Bot> {
  const rawId = typeof opts.botId === 'string' ? opts.botId.trim() : '';
  const rawSlug = typeof opts.botSlug === 'string' ? opts.botSlug.trim().replace(/^@+/, '') : '';

  if (rawId) {
    const bot = await deps.storage.repos.bots.getById(rawId);
    if (!bot || bot.workspaceId !== workspaceId) {
      throw new Error(`Bot not found: ${rawId}`);
    }
    return bot;
  }
  if (rawSlug) {
    const bot = await deps.storage.repos.bots.getBySlug(workspaceId, rawSlug);
    if (!bot) {
      throw new Error(`Bot not found: @${rawSlug}`);
    }
    return bot;
  }
  if (opts.defaultBotId) {
    const bot = await deps.storage.repos.bots.getById(opts.defaultBotId);
    if (bot && bot.workspaceId === workspaceId) {
      return bot;
    }
  }
  throw new Error('Bot not found');
}

function autonomyRank(mode: string | undefined): number {
  if (mode === 'ask') return 0;
  if (mode === 'full_auto') return 2;
  return 1;
}

/**
 * A new Bot is an escalation when it can do more than the Bot that created it:
 * isolation off, a higher autonomy mode, extra allow rules, or dropping the
 * Workspace base prompt. Ordinary creates are not escalations.
 */
function createBotEscalatesPrivileges(
  requester: Bot,
  input: {
    overrideBasePrompt?: boolean;
    isolationEnabled?: boolean;
    autonomyPolicy?: { mode?: string; rules?: readonly unknown[] };
  },
): boolean {
  if (input.overrideBasePrompt === true && requester.overrideBasePrompt !== true) {
    return true;
  }
  if (input.isolationEnabled === false && requester.isolationEnabled) {
    return true;
  }
  const requestedMode = input.autonomyPolicy?.mode ?? 'workspace_auto';
  if (autonomyRank(requestedMode) > autonomyRank(requester.autonomyPolicy.mode)) {
    return true;
  }
  if ((input.autonomyPolicy?.rules?.length ?? 0) > 0) {
    return true;
  }
  return false;
}

async function requestControlPlaneApproval(
  deps: HarnessControlPlaneDependencies,
  session: HarnessSessionContext,
  bot: Bot,
  params: {
    toolName: string;
    category: ApprovalCategory;
    title: string;
    payload: Record<string, unknown>;
    forceAsk: boolean;
  },
): Promise<{ approved: boolean }> {
  if (!deps.approvalGate) {
    throw new Error('ApprovalGate is not attached to harness MCP server');
  }
  const decision = await deps.approvalGate.requestPermission({
    workspaceId: session.workspaceId,
    bot,
    conversationId: session.conversationId,
    messageId: session.messageId,
    category: params.category,
    title: params.title,
    payload: {
      toolName: params.toolName,
      ...params.payload,
    },
    forceAsk: params.forceAsk,
  });
  return { approved: decision !== 'deny' };
}

function assertConversationAccessible(conv: Conversation, session: HarnessSessionContext): void {
  if (conv.workspaceId !== session.workspaceId) {
    throw new Error('Conversation not found');
  }
  if (conv.kind === 'direct_chat' && conv.defaultResponderBotId !== session.botId) {
    throw new Error("Access denied: cannot access another Bot's Direct Chat");
  }
}

const MAX_MEMORY_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_MEMORY_SEARCH_SNIPPET_CHARS = 240;
const MAX_MEMORY_SEARCH_DEPTH = 12;

function isPathWithinRealRoot(realRoot: string, realCandidate: string): boolean {
  const rel = path.relative(realRoot, realCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function formatSearchSnippet(line: string, matchIndex: number): string {
  const trimmed = line.trim();
  if (trimmed.length <= MAX_MEMORY_SEARCH_SNIPPET_CHARS) {
    return trimmed;
  }
  const leadingWhitespace = line.length - line.trimStart().length;
  const adjustedIdx = Math.max(0, matchIndex - leadingWhitespace);
  const halfWindow = Math.floor((MAX_MEMORY_SEARCH_SNIPPET_CHARS - 2) / 2);
  let start = Math.max(0, adjustedIdx - halfWindow);
  let end = start + (MAX_MEMORY_SEARCH_SNIPPET_CHARS - 2);
  if (end > trimmed.length) {
    end = trimmed.length;
    start = Math.max(0, end - (MAX_MEMORY_SEARCH_SNIPPET_CHARS - 2));
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < trimmed.length ? '…' : '';
  return `${prefix}${trimmed.slice(start, end)}${suffix}`;
}

interface MemorySearchHit {
  path: string;
  scope: 'bot' | 'archive' | 'shared';
  lineNumber: number;
  snippet: string;
  exactMatch: boolean;
}

async function execSearchMemory(
  deps: HarnessControlPlaneDependencies,
  session: HarnessSessionContext,
  args: Record<string, unknown>,
): Promise<{
  hits: Array<{
    path: string;
    scope: 'bot' | 'archive' | 'shared';
    lineNumber: number;
    snippet: string;
  }>;
}> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) {
    throw new Error('search_memory requires a non-empty query');
  }
  const rawScope = args.scope;
  if (rawScope !== undefined && rawScope !== 'bot' && rawScope !== 'shared' && rawScope !== 'all') {
    throw new Error('search_memory scope must be "bot", "shared", or "all"');
  }
  const scope: 'bot' | 'shared' | 'all' = rawScope ?? 'all';
  const includeArchive = args.includeArchive === true;
  const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 8;
  const limit = Math.min(Math.max(Math.floor(rawLimit), 1), 20);

  const ws = await deps.storage.repos.workspaces.getById(session.workspaceId);
  if (!ws?.rootPath) {
    return { hits: [] };
  }
  const realWsRoot = await fs.realpath(ws.rootPath).catch(() => null);
  if (!realWsRoot) {
    return { hits: [] };
  }

  const roots: Array<{ kind: 'bot' | 'shared'; realRoot: string }> = [];
  if (scope === 'bot' || scope === 'all') {
    const rawBotHome = path.join(realWsRoot, 'bots', session.botSlug);
    const rawBotMemoryDir = path.join(rawBotHome, 'memory');
    const [realBotHome, realBotMemoryDir] = await Promise.all([
      fs.realpath(rawBotHome).catch(() => null),
      fs.realpath(rawBotMemoryDir).catch(() => null),
    ]);
    if (
      realBotHome &&
      realBotMemoryDir &&
      isPathWithinRealRoot(realWsRoot, realBotHome) &&
      realBotHome !== realWsRoot &&
      realBotMemoryDir === path.join(realBotHome, 'memory')
    ) {
      roots.push({ kind: 'bot', realRoot: realBotMemoryDir });
    }
  }
  if (scope === 'shared' || scope === 'all') {
    const sharedDir = path.join(realWsRoot, 'shared');
    const realSharedDir = await fs.realpath(sharedDir).catch(() => null);
    if (realSharedDir && isPathWithinRealRoot(realWsRoot, realSharedDir)) {
      roots.push({ kind: 'shared', realRoot: realSharedDir });
    }
  }

  const qLower = query.toLowerCase();
  const terms = qLower.split(/\s+/).filter(Boolean);
  const hits: MemorySearchHit[] = [];

  for (const root of roots) {
    const visitedDirs = new Set<string>([root.realRoot]);
    const visitedFiles = new Set<string>();

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_MEMORY_SEARCH_DEPTH) return;
      let dirents;
      try {
        dirents = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (dirent.name === '.DS_Store') continue;
        const candidatePath = path.join(dir, dirent.name);
        if (root.kind === 'bot' && !includeArchive) {
          const rawRel = path.relative(root.realRoot, candidatePath).split(path.sep).join('/');
          if (rawRel === 'archive' || rawRel.startsWith('archive/')) {
            continue;
          }
        }

        const realCandidate = await fs.realpath(candidatePath).catch(() => null);
        if (!realCandidate || !isPathWithinRealRoot(root.realRoot, realCandidate)) {
          continue;
        }

        const relFromRoot = path.relative(root.realRoot, realCandidate).split(path.sep).join('/');
        const isArchive =
          root.kind === 'bot' && (relFromRoot === 'archive' || relFromRoot.startsWith('archive/'));
        if (isArchive && !includeArchive) {
          continue;
        }

        const stat = await fs.stat(realCandidate).catch(() => null);
        if (!stat) continue;

        if (stat.isDirectory()) {
          if (!visitedDirs.has(realCandidate)) {
            visitedDirs.add(realCandidate);
            await walk(realCandidate, depth + 1);
          }
          continue;
        }

        if (!stat.isFile()) continue;
        if (stat.size > MAX_MEMORY_SEARCH_FILE_BYTES) continue;
        if (visitedFiles.has(realCandidate)) continue;
        visitedFiles.add(realCandidate);

        let buf: Buffer;
        try {
          buf = await fs.readFile(realCandidate);
        } catch {
          continue;
        }
        if (buf.length > MAX_MEMORY_SEARCH_FILE_BYTES || buf.includes(0)) {
          continue;
        }

        const workspaceRelPath = path.relative(realWsRoot, realCandidate).split(path.sep).join('/');
        const hitScope: 'bot' | 'archive' | 'shared' =
          root.kind === 'shared' ? 'shared' : isArchive ? 'archive' : 'bot';

        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? '';
          const lineLower = line.toLowerCase();
          const exactIdx = lineLower.indexOf(qLower);
          const isExact = exactIdx >= 0;
          const isTermMatch =
            !isExact && terms.length > 1 && terms.every((t) => lineLower.includes(t));
          if (!isExact && !isTermMatch) continue;

          const matchIdx = isExact ? exactIdx : lineLower.indexOf(terms[0] ?? '');
          hits.push({
            path: workspaceRelPath,
            scope: hitScope,
            lineNumber: i + 1,
            snippet: formatSearchSnippet(line, Math.max(0, matchIdx)),
            exactMatch: isExact,
          });
        }
      }
    };

    await walk(root.realRoot, 0);
  }

  hits.sort((a, b) => {
    if (a.exactMatch !== b.exactMatch) return a.exactMatch ? -1 : 1;
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) return pathCmp;
    return a.lineNumber - b.lineNumber;
  });

  return {
    hits: hits.slice(0, limit).map(({ path: hitPath, scope: hitScope, lineNumber, snippet }) => ({
      path: hitPath,
      scope: hitScope,
      lineNumber,
      snippet,
    })),
  };
}

async function execSearchConversations(
  deps: HarnessControlPlaneDependencies,
  session: HarnessSessionContext,
  args: Record<string, unknown>,
): Promise<{
  hits: Array<{
    messageId: string;
    conversationId: string;
    conversationTitle: string;
    conversationKind: string;
    actorLabel: string;
    createdAt: string;
    snippet: string;
  }>;
}> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) {
    throw new Error('search_conversations requires a non-empty query');
  }
  const requestedConversationId =
    typeof args.conversationId === 'string' && args.conversationId.trim().length > 0
      ? args.conversationId.trim()
      : undefined;
  const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 8;
  const limit = Math.min(Math.max(Math.floor(rawLimit), 1), 20);

  const allConversations = await deps.storage.repos.conversations.list(session.workspaceId, {
    includeArchived: true,
  });

  const allowedConvIds: string[] = [];
  for (const conv of allConversations) {
    if (conv.kind === 'direct_chat') {
      if (conv.defaultResponderBotId === session.botId) {
        allowedConvIds.push(conv.id);
      }
      continue;
    }
    if (conv.defaultResponderBotId === session.botId) {
      allowedConvIds.push(conv.id);
      continue;
    }
    const members = await deps.storage.repos.conversations.listMembers(conv.id);
    if (members.some((m) => m.actorKind === 'bot' && m.actorId === session.botId)) {
      allowedConvIds.push(conv.id);
    }
  }

  if (allowedConvIds.length === 0) {
    return { hits: [] };
  }

  let targetConversationIds = allowedConvIds;
  if (requestedConversationId) {
    if (!allowedConvIds.includes(requestedConversationId)) {
      return { hits: [] };
    }
    targetConversationIds = [requestedConversationId];
  }

  const rawHits = await deps.storage.repos.messages.search(session.workspaceId, query, limit, {
    conversationIds: targetConversationIds,
  });

  return {
    hits: rawHits.map((hit) => ({
      messageId: hit.messageId,
      conversationId: hit.conversationId,
      conversationTitle: hit.conversationTitle,
      conversationKind: hit.conversationKind,
      actorLabel: hit.actor.displayName?.trim() || `${hit.actor.kind}:${hit.actor.id}`,
      createdAt: hit.createdAt,
      snippet: hit.snippet,
    })),
  };
}

export async function executeControlPlaneTool(
  deps: HarnessControlPlaneDependencies,
  session: HarnessSessionContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (toolName) {
    // -------------------------------------------------------------------------
    // Bots
    // -------------------------------------------------------------------------
    case 'get_bot': {
      const bot = await resolveTargetBot(deps, session.workspaceId, {
        botId: args.botId,
        botSlug: args.botSlug,
        defaultBotId: session.botId,
      });
      return { bot };
    }

    case 'create_bot': {
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const rawInput = {
        ...args,
        // A caller-supplied avatar is ignored so spawned Bots do not reuse one look.
        avatar: randomMascotHorizonAvatar(),
        defaultProviderProfileId:
          typeof args.defaultProviderProfileId === 'string' &&
          args.defaultProviderProfileId.trim().length > 0
            ? args.defaultProviderProfileId.trim()
            : requester.defaultProviderProfileId,
      };
      const parsed = CreateBotInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new Error(
          `Invalid create_bot input: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }

      const existingSlug = await deps.storage.repos.bots.getBySlug(
        session.workspaceId,
        parsed.data.slug,
      );
      if (existingSlug) {
        throw new Error(`Bot with slug "@${parsed.data.slug}" already exists`);
      }

      const profile = await deps.storage.repos.providerProfiles.getById(
        parsed.data.defaultProviderProfileId,
      );
      if (!profile || profile.workspaceId !== session.workspaceId) {
        throw new Error('Default provider profile not found');
      }
      if (parsed.data.defaultCodeProviderProfileId) {
        const codeProfile = await deps.storage.repos.providerProfiles.getById(
          parsed.data.defaultCodeProviderProfileId,
        );
        if (!codeProfile || codeProfile.workspaceId !== session.workspaceId) {
          throw new Error('Default Code Session provider profile not found');
        }
      }

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'create_bot',
        category: 'mcp_tool',
        title: `Create Bot @${parsed.data.slug} (${parsed.data.name})`,
        payload: {
          slug: parsed.data.slug,
          name: parsed.data.name,
          description: parsed.data.description ?? '',
          defaultProviderProfileId: parsed.data.defaultProviderProfileId,
          autonomyPolicy: parsed.data.autonomyPolicy,
          isolationEnabled: parsed.data.isolationEnabled ?? true,
        },
        // Ordinary creates follow Autonomy Policy. Only privilege escalation
        // (weaker isolation, higher autonomy, extra allow rules, dropping the
        // base prompt) forces a card, and an explicit allow rule still wins.
        forceAsk: createBotEscalatesPrivileges(requester, parsed.data),
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'create_bot', slug: parsed.data.slug };
      }

      const ws = await deps.storage.repos.workspaces.getById(session.workspaceId);
      const now = new Date().toISOString();
      const newBot: Bot = {
        id: `bot_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        slug: parsed.data.slug,
        name: parsed.data.name,
        description: parsed.data.description ?? '',
        avatar: parsed.data.avatar,
        defaultProviderProfileId: parsed.data.defaultProviderProfileId,
        defaultModel: parsed.data.defaultModel ?? null,
        defaultReasoningLevel: parsed.data.defaultReasoningLevel ?? null,
        defaultCodeProviderProfileId: parsed.data.defaultCodeProviderProfileId ?? null,
        defaultCodeModel: parsed.data.defaultCodeModel ?? null,
        defaultCodeReasoningLevel: parsed.data.defaultCodeReasoningLevel ?? null,
        instructions: parsed.data.instructions ?? '',
        overrideBasePrompt: parsed.data.overrideBasePrompt ?? false,
        autonomyPolicy: parsed.data.autonomyPolicy ?? AutonomyPolicySchema.parse({}),
        isolationEnabled: parsed.data.isolationEnabled ?? true,
        mcpOverrides: parsed.data.mcpOverrides ?? {},
        skillOverrides: parsed.data.skillOverrides ?? {},
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      };

      if (ws?.rootPath) {
        await initBotHomeDirectory(ws.rootPath, newBot.slug);
      }

      const saved = await deps.storage.repos.bots.upsert(newBot);
      await deps.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        actor,
        action: 'bot.created',
        targetType: 'bot',
        targetId: saved.id,
        detail: { slug: saved.slug, name: saved.name },
        createdAt: now,
      });
      await deps.onInvalidateSessions?.();
      deps.wsHub?.broadcast(session.workspaceId, 'bot.upserted', { bot: saved });
      return { status: 'ok', bot: saved };
    }

    case 'update_bot': {
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const target = await resolveTargetBot(deps, session.workspaceId, {
        botId: args.botId,
        botSlug: args.botSlug,
        defaultBotId: session.botId,
      });

      const { botId: _botId, botSlug: _botSlug, archived, ...patchCandidate } = args;
      const parsed = UpdateBotInputSchema.safeParse(patchCandidate);
      if (!parsed.success) {
        throw new Error(
          `Invalid update_bot input: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      if (archived !== undefined && typeof archived !== 'boolean') {
        throw new Error('archived must be a boolean');
      }

      if (parsed.data.slug && parsed.data.slug !== target.slug) {
        const conflict = await deps.storage.repos.bots.getBySlug(
          session.workspaceId,
          parsed.data.slug,
        );
        if (conflict && conflict.id !== target.id) {
          throw new Error(`Bot with slug "@${parsed.data.slug}" already exists`);
        }
      }

      if (parsed.data.defaultProviderProfileId) {
        const profile = await deps.storage.repos.providerProfiles.getById(
          parsed.data.defaultProviderProfileId,
        );
        if (!profile || profile.workspaceId !== session.workspaceId) {
          throw new Error('Default provider profile not found');
        }
      }
      if (parsed.data.defaultCodeProviderProfileId) {
        const codeProfile = await deps.storage.repos.providerProfiles.getById(
          parsed.data.defaultCodeProviderProfileId,
        );
        if (!codeProfile || codeProfile.workspaceId !== session.workspaceId) {
          throw new Error('Default Code Session provider profile not found');
        }
      }

      const isSelf = target.id === requester.id;
      const touchesSecurityFields =
        parsed.data.autonomyPolicy !== undefined ||
        parsed.data.isolationEnabled !== undefined ||
        parsed.data.overrideBasePrompt !== undefined ||
        archived !== undefined;
      const highRisk = !isSelf || touchesSecurityFields;

      const changedFields = [
        ...Object.keys(parsed.data),
        ...(archived !== undefined ? ['archived'] : []),
      ];

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'update_bot',
        category: 'mcp_tool',
        title: isSelf
          ? `Update own Bot settings (@${target.slug}): ${changedFields.join(', ') || 'no-op'}`
          : `Update peer Bot @${target.slug}: ${changedFields.join(', ') || 'no-op'}`,
        payload: {
          targetBotId: target.id,
          targetBotSlug: target.slug,
          isSelf,
          changedFields,
          patch: { ...parsed.data, ...(archived !== undefined ? { archived } : {}) },
        },
        forceAsk: highRisk,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'update_bot', botId: target.id, botSlug: target.slug };
      }

      const now = new Date().toISOString();
      const updated: Bot = {
        ...target,
        slug: parsed.data.slug ?? target.slug,
        name: parsed.data.name ?? target.name,
        description: parsed.data.description ?? target.description,
        avatar: parsed.data.avatar ?? target.avatar,
        defaultProviderProfileId:
          parsed.data.defaultProviderProfileId ?? target.defaultProviderProfileId,
        defaultModel:
          parsed.data.defaultModel !== undefined ? parsed.data.defaultModel : target.defaultModel,
        defaultReasoningLevel:
          parsed.data.defaultReasoningLevel !== undefined
            ? parsed.data.defaultReasoningLevel
            : (target.defaultReasoningLevel ?? null),
        defaultCodeProviderProfileId:
          parsed.data.defaultCodeProviderProfileId !== undefined
            ? parsed.data.defaultCodeProviderProfileId
            : (target.defaultCodeProviderProfileId ?? null),
        defaultCodeModel:
          parsed.data.defaultCodeModel !== undefined
            ? parsed.data.defaultCodeModel
            : (target.defaultCodeModel ?? null),
        defaultCodeReasoningLevel:
          parsed.data.defaultCodeReasoningLevel !== undefined
            ? parsed.data.defaultCodeReasoningLevel
            : (target.defaultCodeReasoningLevel ?? null),
        instructions: parsed.data.instructions ?? target.instructions,
        overrideBasePrompt: parsed.data.overrideBasePrompt ?? target.overrideBasePrompt,
        autonomyPolicy: parsed.data.autonomyPolicy ?? target.autonomyPolicy,
        isolationEnabled: parsed.data.isolationEnabled ?? target.isolationEnabled,
        mcpOverrides: parsed.data.mcpOverrides ?? target.mcpOverrides,
        skillOverrides: parsed.data.skillOverrides ?? target.skillOverrides,
        archivedAt: archived === true ? now : archived === false ? null : target.archivedAt,
        updatedAt: now,
      };

      const ws = await deps.storage.repos.workspaces.getById(session.workspaceId);
      if (ws?.rootPath && updated.slug !== target.slug) {
        await initBotHomeDirectory(ws.rootPath, updated.slug);
      }

      const saved = await deps.storage.repos.bots.upsert(updated);
      if (saved.name !== target.name) {
        const directChat = await deps.storage.repos.conversations.findDirectChat(
          saved.workspaceId,
          saved.id,
        );
        if (directChat) {
          await deps.storage.repos.conversations.upsert({
            ...directChat,
            title: saved.name,
            updatedAt: now,
          });
        }
      }

      await deps.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        actor,
        action: 'bot.updated',
        targetType: 'bot',
        targetId: saved.id,
        detail: { slug: saved.slug, changedFields },
        createdAt: now,
      });
      await deps.onInvalidateSessions?.(saved.id);
      deps.wsHub?.broadcast(session.workspaceId, 'bot.upserted', { bot: saved });
      return { status: 'ok', bot: saved };
    }

    case 'delete_bot': {
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      if (!args.botId && !args.botSlug) {
        throw new Error('delete_bot requires botId or botSlug');
      }
      const target = await resolveTargetBot(deps, session.workspaceId, {
        botId: args.botId,
        botSlug: args.botSlug,
      });
      const archive = args.archive === true;

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'delete_bot',
        category: 'mcp_tool',
        title: archive
          ? `Archive Bot @${target.slug} (${target.name})`
          : `Delete Bot @${target.slug} (${target.name})`,
        payload: {
          targetBotId: target.id,
          targetBotSlug: target.slug,
          archive,
        },
        forceAsk: true,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'delete_bot', botId: target.id };
      }

      const now = new Date().toISOString();
      await deps.onCloseBotSessions?.(target.id);
      if (archive) {
        const archivedBot = await deps.storage.repos.bots.upsert({
          ...target,
          archivedAt: now,
          updatedAt: now,
        });
        await deps.storage.repos.auditLogs.append({
          id: `audit_${crypto.randomUUID()}`,
          workspaceId: session.workspaceId,
          actor,
          action: 'bot.archived',
          targetType: 'bot',
          targetId: target.id,
          detail: { slug: target.slug },
          createdAt: now,
        });
        deps.wsHub?.broadcast(session.workspaceId, 'bot.upserted', { bot: archivedBot });
        return { status: 'ok', archived: true, bot: archivedBot };
      }

      await deps.storage.repos.bots.delete(target.id);
      await deps.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        actor,
        action: 'bot.deleted',
        targetType: 'bot',
        targetId: target.id,
        detail: { slug: target.slug },
        createdAt: now,
      });
      deps.wsHub?.broadcast(session.workspaceId, 'bot.deleted', { botId: target.id });
      return { status: 'ok', deleted: true, id: target.id };
    }

    // -------------------------------------------------------------------------
    // Conversations, Messages & Search
    // -------------------------------------------------------------------------
    case 'list_conversations': {
      const kind =
        args.kind === 'direct_chat' || args.kind === 'channel' || args.kind === 'thread'
          ? args.kind
          : undefined;
      const parentConversationId =
        typeof args.parentConversationId === 'string' && args.parentConversationId.trim()
          ? args.parentConversationId.trim()
          : undefined;
      const includeArchived = args.includeArchived === true;

      const all = await deps.storage.repos.conversations.list(session.workspaceId, {
        kind,
        parentConversationId,
        includeArchived,
      });
      const visible = all.filter(
        (c) => c.kind !== 'direct_chat' || c.defaultResponderBotId === session.botId,
      );
      return { conversations: visible };
    }

    case 'get_messages': {
      const convId =
        typeof args.conversationId === 'string' && args.conversationId.trim()
          ? args.conversationId.trim()
          : session.conversationId;
      const conv = await deps.storage.repos.conversations.getById(convId);
      if (!conv) {
        throw new Error(`Conversation not found: ${convId}`);
      }
      assertConversationAccessible(conv, session);

      const rawLimit = typeof args.limit === 'number' ? args.limit : 50;
      const limit = Math.min(Math.max(Math.floor(rawLimit) || 50, 1), 200);
      const beforeId =
        typeof args.beforeId === 'string' && args.beforeId.trim()
          ? args.beforeId.trim()
          : undefined;

      const fetched = await deps.storage.repos.messages.listByConversation(conv.id, {
        limit: limit + 1,
        beforeId,
      });
      const hasMore = fetched.length > limit;
      const messages = hasMore ? fetched.slice(fetched.length - limit) : fetched;
      const nextCursor = hasMore ? (messages[0]?.id ?? null) : null;
      return { conversationId: conv.id, messages, nextCursor };
    }

    case 'create_conversation': {
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const kind = args.kind === 'channel' || args.kind === 'thread' ? args.kind : null;
      if (!kind) {
        throw new Error('create_conversation requires kind: "channel" | "thread"');
      }
      let title = typeof args.title === 'string' ? args.title.trim() : '';
      const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
      const parentConversationId =
        typeof args.parentConversationId === 'string' && args.parentConversationId.trim()
          ? args.parentConversationId.trim()
          : null;
      const parentMessageId =
        typeof args.parentMessageId === 'string' && args.parentMessageId.trim()
          ? args.parentMessageId.trim()
          : null;

      let responderBotId: string | null = null;
      if (typeof args.defaultResponderBotSlug === 'string' && args.defaultResponderBotSlug.trim()) {
        const responder = await resolveTargetBot(deps, session.workspaceId, {
          botSlug: args.defaultResponderBotSlug,
        });
        responderBotId = responder.id;
      }

      const memberBotIds = new Set<string>([requester.id]);
      if (responderBotId) memberBotIds.add(responderBotId);
      if (Array.isArray(args.memberBotSlugs)) {
        for (const rawSlug of args.memberBotSlugs) {
          if (typeof rawSlug === 'string' && rawSlug.trim()) {
            const peer = await resolveTargetBot(deps, session.workspaceId, { botSlug: rawSlug });
            memberBotIds.add(peer.id);
          }
        }
      }

      if (kind === 'thread') {
        if (!parentConversationId) {
          throw new Error('parentConversationId is required when kind is "thread"');
        }
        const parent = await deps.storage.repos.conversations.getById(parentConversationId);
        if (!parent) {
          throw new Error('Parent conversation not found');
        }
        assertConversationAccessible(parent, session);
        if (!title) {
          title = `Thread in ${parent.title}`;
        }
        if (!responderBotId && parent.defaultResponderBotId) {
          responderBotId = parent.defaultResponderBotId;
        }
      } else if (!title) {
        throw new Error('title is required when kind is "channel"');
      }

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'create_conversation',
        category: 'mcp_tool',
        title: `Create ${kind} "${title}"`,
        payload: { kind, title, topic, parentConversationId },
        forceAsk: false,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'create_conversation', kind, title };
      }

      const now = new Date().toISOString();
      const conversation: Conversation = {
        id: `conv_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        kind,
        title,
        topic,
        parentConversationId,
        parentMessageId,
        defaultResponderBotId: responderBotId,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      };

      const saved = await deps.storage.repos.conversations.upsert(conversation);
      for (const botId of memberBotIds) {
        await deps.storage.repos.conversations.addMember({
          conversationId: saved.id,
          actorKind: 'bot',
          actorId: botId,
          role: 'member',
          joinedAt: now,
        });
      }

      await deps.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        actor,
        action: 'conversation.created',
        targetType: 'conversation',
        targetId: saved.id,
        detail: { kind: saved.kind, title: saved.title },
        createdAt: now,
      });
      return { status: 'ok', conversation: saved };
    }

    case 'update_conversation': {
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const convId = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
      if (!convId) {
        throw new Error('update_conversation requires conversationId');
      }
      const existing = await deps.storage.repos.conversations.getById(convId);
      if (!existing) {
        throw new Error(`Conversation not found: ${convId}`);
      }
      assertConversationAccessible(existing, session);
      if (existing.kind === 'direct_chat') {
        throw new Error('Direct Chats cannot be modified via update_conversation');
      }

      let nextResponderBotId = existing.defaultResponderBotId;
      if (args.defaultResponderBotSlug === null) {
        nextResponderBotId = null;
      } else if (
        typeof args.defaultResponderBotSlug === 'string' &&
        args.defaultResponderBotSlug.trim()
      ) {
        const responder = await resolveTargetBot(deps, session.workspaceId, {
          botSlug: args.defaultResponderBotSlug,
        });
        nextResponderBotId = responder.id;
      }

      const addBots: Bot[] = [];
      if (Array.isArray(args.addBotSlugs)) {
        for (const s of args.addBotSlugs) {
          if (typeof s === 'string' && s.trim()) {
            addBots.push(await resolveTargetBot(deps, session.workspaceId, { botSlug: s }));
          }
        }
      }
      const removeBots: Bot[] = [];
      if (Array.isArray(args.removeBotSlugs)) {
        for (const s of args.removeBotSlugs) {
          if (typeof s === 'string' && s.trim()) {
            removeBots.push(await resolveTargetBot(deps, session.workspaceId, { botSlug: s }));
          }
        }
      }

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'update_conversation',
        category: 'mcp_tool',
        title: `Update ${existing.kind} "${existing.title}"`,
        payload: {
          conversationId: existing.id,
          title: args.title,
          topic: args.topic,
          archived: args.archived,
          addBotSlugs: addBots.map((b) => b.slug),
          removeBotSlugs: removeBots.map((b) => b.slug),
        },
        forceAsk: false,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'update_conversation', conversationId: existing.id };
      }

      const now = new Date().toISOString();
      const updated: Conversation = {
        ...existing,
        title:
          typeof args.title === 'string' && args.title.trim() ? args.title.trim() : existing.title,
        topic: typeof args.topic === 'string' ? args.topic : existing.topic,
        defaultResponderBotId: nextResponderBotId,
        archivedAt:
          args.archived === true ? now : args.archived === false ? null : existing.archivedAt,
        updatedAt: now,
      };
      const saved = await deps.storage.repos.conversations.upsert(updated);
      for (const b of addBots) {
        await deps.storage.repos.conversations.addMember({
          conversationId: saved.id,
          actorKind: 'bot',
          actorId: b.id,
          role: 'member',
          joinedAt: now,
        });
      }
      for (const b of removeBots) {
        await deps.storage.repos.conversations.removeMember(saved.id, {
          kind: 'bot',
          id: b.id,
          displayName: b.name,
        });
      }

      await deps.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        actor,
        action: 'conversation.updated',
        targetType: 'conversation',
        targetId: saved.id,
        detail: { title: saved.title },
        createdAt: now,
      });
      return { status: 'ok', conversation: saved };
    }

    case 'delete_conversation': {
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const convId = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
      if (!convId) {
        throw new Error('delete_conversation requires conversationId');
      }
      const existing = await deps.storage.repos.conversations.getById(convId);
      if (!existing) {
        throw new Error(`Conversation not found: ${convId}`);
      }
      assertConversationAccessible(existing, session);
      if (existing.kind === 'direct_chat') {
        throw new Error('Direct Chats cannot be deleted');
      }

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'delete_conversation',
        category: 'mcp_tool',
        title: `Delete ${existing.kind} "${existing.title}"`,
        payload: { conversationId: existing.id, title: existing.title, kind: existing.kind },
        forceAsk: true,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'delete_conversation', conversationId: existing.id };
      }

      const deleted = await deps.storage.repos.conversations.deleteChannel(
        session.workspaceId,
        existing.id,
      );
      if (deleted.status !== 'deleted') {
        throw new Error(`Could not delete conversation: ${deleted.status}`);
      }
      await deps.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        actor,
        action: 'conversation.deleted',
        targetType: 'conversation',
        targetId: existing.id,
        detail: { title: existing.title, kind: existing.kind },
        createdAt: new Date().toISOString(),
      });
      return { status: 'ok', deleted: true, id: existing.id };
    }

    case 'post_message': {
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const convId = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
      const contentMd = typeof args.contentMd === 'string' ? args.contentMd.trim() : '';
      if (!convId || !contentMd) {
        throw new Error('post_message requires non-empty conversationId and contentMd');
      }
      const conv = await deps.storage.repos.conversations.getById(convId);
      if (!conv) {
        throw new Error(`Conversation not found: ${convId}`);
      }
      assertConversationAccessible(conv, session);

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'post_message',
        category: 'mcp_tool',
        title: `Post message to "${conv.title}"`,
        payload: {
          conversationId: conv.id,
          conversationTitle: conv.title,
          preview: contentMd.slice(0, 160),
        },
        forceAsk: false,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'post_message', conversationId: conv.id };
      }

      const now = new Date().toISOString();
      const message: Message = {
        id: `msg_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        conversationId: conv.id,
        actor,
        turnId: null,
        providerProfileId: requester.defaultProviderProfileId,
        status: 'completed',
        contentMd,
        blocks: [],
        traceId: session.traceId,
        hopCount: session.hopCount,
        parentDelegationId: null,
        createdAt: now,
        updatedAt: now,
      };
      const saved = await deps.storage.repos.messages.upsert(message);
      deps.wsHub?.broadcast(session.workspaceId, 'message.created', {
        conversationId: conv.id,
        message: saved,
      });
      return { status: 'ok', message: saved };
    }

    case 'search_workspace': {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) {
        throw new Error('search_workspace requires a non-empty query');
      }
      const rawLimit = typeof args.limit === 'number' ? args.limit : 12;
      const limit = Math.min(Math.max(Math.floor(rawLimit) || 12, 1), 50);
      const ws = await deps.storage.repos.workspaces.getById(session.workspaceId);

      const [rawMessages, bots, allConversations, routines, services, rawFiles] = await Promise.all(
        [
          deps.storage.repos.messages.search(session.workspaceId, query, limit * 2),
          deps.storage.repos.bots.list(session.workspaceId),
          deps.storage.repos.conversations.list(session.workspaceId),
          deps.storage.repos.routines.list(session.workspaceId),
          deps.storage.repos.services.list(session.workspaceId),
          ws?.rootPath
            ? searchWorkspaceFiles(ws.rootPath, query, { limit: limit * 2 })
            : Promise.resolve([]),
        ],
      );

      const accessibleConvIds = new Set(
        allConversations
          .filter((c) => c.kind !== 'direct_chat' || c.defaultResponderBotId === session.botId)
          .map((c) => c.id),
      );

      const qLower = query.toLowerCase();
      const messages = rawMessages
        .filter((m) => accessibleConvIds.has(m.conversationId))
        .slice(0, limit);
      const conversations = allConversations
        .filter(
          (c) =>
            accessibleConvIds.has(c.id) && `${c.title} ${c.topic}`.toLowerCase().includes(qLower),
        )
        .slice(0, limit);
      const botHits = bots
        .filter((b) => `${b.slug} ${b.name} ${b.description}`.toLowerCase().includes(qLower))
        .slice(0, limit)
        .map((b) => ({
          id: b.id,
          slug: b.slug,
          name: b.name,
          description: b.description,
        }));
      const routineHits = routines
        .filter((r) => `${r.name} ${r.trigger.kind}`.toLowerCase().includes(qLower))
        .slice(0, limit)
        .map((r) => ({ id: r.id, name: r.name, enabled: r.enabled, triggerKind: r.trigger.kind }));
      const serviceHits = services
        .filter((s) => `${s.slug} ${s.name} ${s.description}`.toLowerCase().includes(qLower))
        .slice(0, limit)
        .map((s) => ({
          id: s.id,
          slug: s.slug,
          name: s.name,
          runtimeStatus: s.runtimeStatus,
        }));

      // Filter out any peer Bot's private/ files
      const files = rawFiles
        .filter((f) => {
          const norm = f.path.replace(/\\/g, '/').replace(/^\/+/, '');
          const match = /^bots\/([^/]+)\/private(?:\/|$)/.exec(norm);
          if (match && match[1] !== session.botSlug) {
            return false;
          }
          return true;
        })
        .slice(0, limit);

      return {
        query,
        messages,
        bots: botHits,
        conversations,
        routines: routineHits,
        services: serviceHits,
        files,
      };
    }

    case 'search_memory':
      return execSearchMemory(deps, session, args);

    case 'search_conversations':
      return execSearchConversations(deps, session, args);

    // -------------------------------------------------------------------------
    // Routines
    // -------------------------------------------------------------------------
    case 'list_routines': {
      const routineId =
        typeof args.routineId === 'string' && args.routineId.trim() ? args.routineId.trim() : null;
      if (routineId) {
        const routine = await deps.storage.repos.routines.getById(routineId);
        if (!routine || routine.workspaceId !== session.workspaceId) {
          throw new Error(`Routine not found: ${routineId}`);
        }
        const includeRuns = args.includeRuns !== false;
        const runLimit = Math.min(
          Math.max(typeof args.runLimit === 'number' ? Math.floor(args.runLimit) : 20, 1),
          200,
        );
        const runs = includeRuns
          ? await deps.storage.repos.routines.listRuns(routine.id, runLimit)
          : undefined;
        return { routine, ...(runs ? { runs } : {}) };
      }
      const routines = await deps.storage.repos.routines.list(session.workspaceId);
      return { routines };
    }

    case 'manage_routine': {
      if (!deps.routineEngine || !deps.routineScheduler) {
        throw new Error('Routine dependencies are not attached to harness MCP server');
      }
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const action =
        args.action === 'create' ||
        args.action === 'update' ||
        args.action === 'delete' ||
        args.action === 'trigger'
          ? args.action
          : null;
      if (!action) {
        throw new Error(
          'manage_routine requires action: "create" | "update" | "delete" | "trigger"',
        );
      }

      if (action === 'trigger') {
        const routineId = typeof args.routineId === 'string' ? args.routineId.trim() : '';
        if (!routineId) throw new Error('routineId is required for trigger');
        const routine = await deps.storage.repos.routines.getById(routineId);
        if (!routine || routine.workspaceId !== session.workspaceId) {
          throw new Error(`Routine not found: ${routineId}`);
        }
        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_routine',
          category: 'mcp_tool',
          title: `Trigger Routine "${routine.name}"`,
          payload: { action: 'trigger', routineId: routine.id, name: routine.name },
          forceAsk: false,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'trigger', routineId: routine.id };
        }
        const run = await deps.routineEngine.fire(
          routine,
          args.payload ?? { source: 'bot_mcp', botId: requester.id },
        );
        return { status: 'ok', run };
      }

      if (action === 'create') {
        const { action: _a, routineId: _r, payload: _p, ...rawCreate } = args;
        const parsed = CreateRoutineInputSchema.safeParse(rawCreate);
        if (!parsed.success) {
          throw new Error(
            `Invalid Routine input: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          );
        }
        const now = new Date().toISOString();
        const overlapPolicy = resolveOverlapPolicy(parsed.data.overlapPolicy, parsed.data.trigger);
        const normalizedTrigger =
          parsed.data.trigger.kind === 'cron' || parsed.data.trigger.kind === 'interval'
            ? { ...parsed.data.trigger, overlapPolicy }
            : parsed.data.trigger;
        const routine: Routine = {
          id: `rtn_${crypto.randomUUID()}`,
          workspaceId: session.workspaceId,
          name: parsed.data.name,
          enabled: parsed.data.enabled,
          trigger: normalizedTrigger,
          preCheck: parsed.data.preCheck ?? null,
          target: parsed.data.target,
          overlapPolicy,
          retryPolicy: RoutineRetryPolicySchema.parse(parsed.data.retryPolicy ?? {}),
          unattendedApprovalMode: parsed.data.unattendedApprovalMode,
          approvalTimeoutMs: parsed.data.approvalTimeoutMs ?? null,
          scopedAllowlist: parsed.data.scopedAllowlist ?? [],
          lastRunAt: null,
          nextRunAt: null,
          createdAt: now,
          updatedAt: now,
        };
        const validationError = await validateRoutineDefinition(
          deps.storage,
          session.workspaceId,
          routine,
        );
        if (validationError) {
          throw new Error(validationError);
        }

        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_routine',
          category: 'mcp_tool',
          title: `Create Routine "${routine.name}" (${routine.trigger.kind})`,
          payload: { action: 'create', routine },
          forceAsk: false,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'create', name: routine.name };
        }

        const saved = await deps.storage.repos.routines.upsert(routine);
        const synced = await deps.routineScheduler.syncRoutine(saved);
        await deps.storage.repos.auditLogs.append({
          id: `audit_${crypto.randomUUID()}`,
          workspaceId: session.workspaceId,
          actor,
          action: 'routine.created',
          targetType: 'routine',
          targetId: synced.id,
          detail: { name: synced.name, triggerKind: synced.trigger.kind },
          createdAt: now,
        });
        deps.wsHub?.broadcast(session.workspaceId, 'routine.upserted', { routine: synced });
        return { status: 'ok', routine: synced };
      }

      if (action === 'update') {
        const routineId = typeof args.routineId === 'string' ? args.routineId.trim() : '';
        if (!routineId) throw new Error('routineId is required for update');
        const existing = await deps.storage.repos.routines.getById(routineId);
        if (!existing || existing.workspaceId !== session.workspaceId) {
          throw new Error(`Routine not found: ${routineId}`);
        }
        const { action: _a, routineId: _r, payload: _p, ...rawPatch } = args;
        const parsed = UpdateRoutineInputSchema.safeParse(rawPatch);
        if (!parsed.success) {
          throw new Error(
            `Invalid Routine patch: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          );
        }
        const nextTrigger = parsed.data.trigger ?? existing.trigger;
        const overlapPolicy = resolveOverlapPolicy(
          parsed.data.overlapPolicy,
          nextTrigger,
          existing.overlapPolicy,
        );
        const normalizedTrigger =
          nextTrigger.kind === 'cron' || nextTrigger.kind === 'interval'
            ? { ...nextTrigger, overlapPolicy }
            : nextTrigger;
        const now = new Date().toISOString();
        const updated: Routine = {
          ...existing,
          name: parsed.data.name ?? existing.name,
          enabled: parsed.data.enabled ?? existing.enabled,
          trigger: normalizedTrigger,
          preCheck: parsed.data.preCheck !== undefined ? parsed.data.preCheck : existing.preCheck,
          target: parsed.data.target ?? existing.target,
          overlapPolicy,
          retryPolicy: parsed.data.retryPolicy
            ? RoutineRetryPolicySchema.parse(parsed.data.retryPolicy)
            : existing.retryPolicy,
          unattendedApprovalMode:
            parsed.data.unattendedApprovalMode ?? existing.unattendedApprovalMode,
          approvalTimeoutMs:
            parsed.data.approvalTimeoutMs !== undefined
              ? parsed.data.approvalTimeoutMs
              : existing.approvalTimeoutMs,
          scopedAllowlist: parsed.data.scopedAllowlist ?? existing.scopedAllowlist,
          updatedAt: now,
        };
        const validationError = await validateRoutineDefinition(
          deps.storage,
          session.workspaceId,
          updated,
        );
        if (validationError) {
          throw new Error(validationError);
        }

        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_routine',
          category: 'mcp_tool',
          title: `Update Routine "${existing.name}"`,
          payload: { action: 'update', routineId: existing.id, patch: parsed.data },
          forceAsk: false,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'update', routineId: existing.id };
        }

        const saved = await deps.storage.repos.routines.upsert(updated);
        const synced = await deps.routineScheduler.syncRoutine(saved);
        await deps.storage.repos.auditLogs.append({
          id: `audit_${crypto.randomUUID()}`,
          workspaceId: session.workspaceId,
          actor,
          action: 'routine.updated',
          targetType: 'routine',
          targetId: synced.id,
          detail: { enabled: synced.enabled, name: synced.name },
          createdAt: now,
        });
        deps.wsHub?.broadcast(session.workspaceId, 'routine.upserted', { routine: synced });
        return { status: 'ok', routine: synced };
      }

      // delete
      const routineId = typeof args.routineId === 'string' ? args.routineId.trim() : '';
      if (!routineId) throw new Error('routineId is required for delete');
      const existing = await deps.storage.repos.routines.getById(routineId);
      if (!existing || existing.workspaceId !== session.workspaceId) {
        throw new Error(`Routine not found: ${routineId}`);
      }
      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'manage_routine',
        category: 'mcp_tool',
        title: `Delete Routine "${existing.name}"`,
        payload: { action: 'delete', routineId: existing.id, name: existing.name },
        forceAsk: false,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'delete', routineId: existing.id };
      }
      deps.routineScheduler.removeRoutine(existing.id);
      await deps.storage.repos.routines.delete(existing.id);
      await deps.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        actor,
        action: 'routine.deleted',
        targetType: 'routine',
        targetId: existing.id,
        detail: { name: existing.name },
        createdAt: new Date().toISOString(),
      });
      deps.wsHub?.broadcast(session.workspaceId, 'routine.deleted', { routineId: existing.id });
      return { status: 'ok', deleted: true, id: existing.id };
    }

    // -------------------------------------------------------------------------
    // Services
    // -------------------------------------------------------------------------
    case 'get_service_logs': {
      if (!deps.serviceManager) {
        throw new Error('ServiceManager is not attached to harness MCP server');
      }
      const ref = typeof args.service === 'string' ? args.service.trim() : '';
      if (!ref) throw new Error('get_service_logs requires service slug or ID');
      const svc =
        (await deps.storage.repos.services.getById(ref)) ??
        (await deps.storage.repos.services.getBySlug(session.workspaceId, ref));
      if (!svc || svc.workspaceId !== session.workspaceId) {
        throw new Error(`Service not found: ${ref}`);
      }
      const tail = Math.min(
        Math.max(typeof args.tail === 'number' ? Math.floor(args.tail) : 200, 1),
        1000,
      );
      const detail = await deps.serviceManager.getServiceDetail(session.workspaceId, svc.id);
      const logs = deps.serviceManager.getLogs(svc.id, tail);
      return { service: detail?.service ?? svc, logs };
    }

    case 'manage_service': {
      if (!deps.serviceManager) {
        throw new Error('ServiceManager is not attached to harness MCP server');
      }
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const ref = typeof args.service === 'string' ? args.service.trim() : '';
      const action =
        args.action === 'start' ||
        args.action === 'stop' ||
        args.action === 'restart' ||
        args.action === 'delete'
          ? args.action
          : null;
      if (!ref || !action) {
        throw new Error(
          'manage_service requires service and action ("start" | "stop" | "restart" | "delete")',
        );
      }
      const svc =
        (await deps.storage.repos.services.getById(ref)) ??
        (await deps.storage.repos.services.getBySlug(session.workspaceId, ref));
      if (!svc || svc.workspaceId !== session.workspaceId) {
        throw new Error(`Service not found: ${ref}`);
      }

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'manage_service',
        category: 'service_lifecycle',
        title: `Service ${action}: ${svc.name} (${svc.slug})`,
        payload: { action: `${action}:${svc.slug}`, service: svc.slug, serviceId: svc.id },
        forceAsk: true,
      });
      if (!approval.approved) {
        return { status: 'denied', action, service: svc.slug };
      }

      if (action === 'start') {
        const started = await deps.serviceManager.startService(session.workspaceId, svc.id, actor);
        return { status: 'ok', action, service: started };
      }
      if (action === 'stop') {
        const stopped = await deps.serviceManager.stopService(session.workspaceId, svc.id, actor);
        return { status: 'ok', action, service: stopped };
      }
      if (action === 'restart') {
        const restarted = await deps.serviceManager.restartService(
          session.workspaceId,
          svc.id,
          actor,
        );
        return { status: 'ok', action, service: restarted };
      }
      await deps.serviceManager.deleteService(session.workspaceId, svc.id, actor);
      return { status: 'ok', action: 'delete', deleted: true, id: svc.id };
    }

    // -------------------------------------------------------------------------
    // Plugins, MCP Servers, Skills & Rules
    // -------------------------------------------------------------------------
    case 'list_plugins_and_mcp': {
      if (!deps.pluginManager) {
        throw new Error('PluginManager is not attached to harness MCP server');
      }
      const includeList = Array.isArray(args.include)
        ? new Set(args.include.filter((v): v is string => typeof v === 'string'))
        : new Set(['plugins', 'mcp_servers', 'skills', 'rules']);

      const targetBot = await resolveTargetBot(deps, session.workspaceId, {
        botSlug: args.botSlug,
        defaultBotId: session.botId,
      });

      const result: Record<string, unknown> = {};
      if (includeList.has('plugins')) {
        result.plugins = await deps.pluginManager.listPlugins(session.workspaceId);
      }
      if (includeList.has('mcp_servers')) {
        result.mcpServers = await deps.pluginManager.listMcpServers(session.workspaceId);
      }
      if (includeList.has('skills')) {
        result.skills = await deps.pluginManager.listSkills(session.workspaceId, {
          botId: targetBot.id,
        });
      }
      if (includeList.has('rules')) {
        const [workspaceRules, botRules] = await Promise.all([
          deps.pluginManager.getRules(session.workspaceId),
          deps.pluginManager.getRules(session.workspaceId, { botId: targetBot.id }),
        ]);
        result.rules = { workspace: workspaceRules, bot: botRules };
      }
      return result;
    }

    case 'update_rules': {
      if (!deps.pluginManager) {
        throw new Error('PluginManager is not attached to harness MCP server');
      }
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const scope = args.scope === 'workspace' ? 'workspace' : 'bot';
      if (typeof args.content !== 'string') {
        throw new Error('update_rules requires string content');
      }

      let targetBot: Bot | null = null;
      if (scope === 'bot') {
        targetBot = await resolveTargetBot(deps, session.workspaceId, {
          botSlug: args.botSlug,
          defaultBotId: session.botId,
        });
      }

      const isSelfBotRules = scope === 'bot' && targetBot?.id === requester.id;
      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'update_rules',
        category: 'mcp_tool',
        title:
          scope === 'workspace'
            ? 'Update Workspace AGENTS.md rules'
            : `Update AGENTS.md rules for @${targetBot!.slug}`,
        payload: {
          scope,
          ...(targetBot ? { botId: targetBot.id, botSlug: targetBot.slug } : {}),
          contentLength: args.content.length,
        },
        forceAsk: !isSelfBotRules,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'update_rules', scope };
      }

      const doc = await deps.pluginManager.updateRules(
        session.workspaceId,
        {
          scope,
          ...(targetBot ? { botId: targetBot.id } : {}),
          content: args.content,
        },
        actor,
      );
      return { status: 'ok', document: doc };
    }

    case 'manage_plugin': {
      if (!deps.pluginManager) {
        throw new Error('PluginManager is not attached to harness MCP server');
      }
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const action =
        args.action === 'install' ||
        args.action === 'enable' ||
        args.action === 'disable' ||
        args.action === 'update' ||
        args.action === 'uninstall'
          ? args.action
          : null;
      if (!action) {
        throw new Error(
          'manage_plugin requires action: "install" | "enable" | "disable" | "update" | "uninstall"',
        );
      }

      if (action === 'install') {
        const rawUri = typeof args.sourceUri === 'string' ? args.sourceUri.trim() : '';
        const inferredSourceKind =
          args.sourceKind === 'local' ||
          args.sourceKind === 'git' ||
          args.sourceKind === 'marketplace'
            ? args.sourceKind
            : rawUri.startsWith('/') || rawUri.startsWith('.')
              ? 'local'
              : 'git';
        const parsed = InstallPluginInputSchema.safeParse({
          sourceKind: inferredSourceKind,
          sourceUri: rawUri,
          pluginId: typeof args.pluginId === 'string' ? args.pluginId.trim() : undefined,
          ref: typeof args.ref === 'string' ? args.ref.trim() : undefined,
          approvedCapabilities: true,
          enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
        });
        if (!parsed.success) {
          throw new Error(
            `Invalid plugin install input: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
          );
        }

        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_plugin',
          category: 'plugin_install',
          title: `Install Plugin from ${parsed.data.sourceUri}`,
          payload: {
            action: 'install',
            sourceKind: parsed.data.sourceKind,
            sourceUri: parsed.data.sourceUri,
            pluginId: parsed.data.pluginId,
            ref: parsed.data.ref,
          },
          forceAsk: true,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'install', sourceUri: parsed.data.sourceUri };
        }

        const result = await deps.pluginManager.installPlugin(
          session.workspaceId,
          parsed.data,
          actor,
        );
        return { status: 'ok', ...result };
      }

      const pluginId = typeof args.pluginId === 'string' ? args.pluginId.trim() : '';
      if (!pluginId) {
        throw new Error(`manage_plugin "${action}" requires pluginId`);
      }
      const existing = await deps.storage.repos.plugins.getPluginById(pluginId);
      if (!existing || existing.workspaceId !== session.workspaceId) {
        throw new Error(`Plugin not found: ${pluginId}`);
      }

      const pluginLabel = existing.manifest.name || existing.pluginId;
      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'manage_plugin',
        category: 'plugin_install',
        title: `${action[0]!.toUpperCase()}${action.slice(1)} Plugin "${pluginLabel}"`,
        payload: { action, pluginId: existing.id, name: pluginLabel },
        forceAsk: true,
      });
      if (!approval.approved) {
        return { status: 'denied', action, pluginId: existing.id };
      }

      if (action === 'enable' || action === 'disable') {
        const updated = await deps.pluginManager.updatePluginEnabled(
          session.workspaceId,
          existing.id,
          action === 'enable',
          actor,
        );
        return { status: 'ok', plugin: updated };
      }
      if (action === 'update') {
        const result = await deps.pluginManager.updateInstalledPlugin(
          session.workspaceId,
          existing.id,
          actor,
        );
        return { status: 'ok', ...result };
      }
      await deps.pluginManager.uninstallPlugin(session.workspaceId, existing.id, actor);
      return { status: 'ok', uninstalled: true, id: existing.id };
    }

    case 'manage_mcp_server': {
      if (!deps.pluginManager) {
        throw new Error('PluginManager is not attached to harness MCP server');
      }
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const action =
        args.action === 'create' ||
        args.action === 'update' ||
        args.action === 'delete' ||
        args.action === 'test'
          ? args.action
          : null;
      if (!action) {
        throw new Error(
          'manage_mcp_server requires action: "create" | "update" | "delete" | "test"',
        );
      }

      if (action === 'test') {
        const id = typeof args.mcpServerId === 'string' ? args.mcpServerId.trim() : '';
        if (!id) throw new Error('mcpServerId is required for test');
        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_mcp_server',
          category: 'mcp_tool',
          title: `Test MCP Server ${id}`,
          payload: { action: 'test', mcpServerId: id },
          forceAsk: false,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'test', mcpServerId: id };
        }
        const result = await deps.pluginManager.testMcpServer(session.workspaceId, id, actor);
        if (!result) throw new Error(`MCP Server not found: ${id}`);
        return { status: 'ok', ...result };
      }

      if (action === 'create') {
        const parsed = CreateMcpServerInputSchema.safeParse({
          name: args.name,
          config: args.config,
          enabled: args.enabled,
        });
        if (!parsed.success) {
          throw new Error(
            `Invalid MCP server input: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
          );
        }
        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_mcp_server',
          category: 'plugin_install',
          title: `Create MCP Server "${parsed.data.name}"`,
          payload: {
            action: 'create',
            name: parsed.data.name,
            config: redactMcpServerConfigSecrets(parsed.data.config),
          },
          forceAsk: true,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'create', name: parsed.data.name };
        }
        const saved = await deps.pluginManager.createMcpServer(
          session.workspaceId,
          parsed.data,
          actor,
        );
        return { status: 'ok', mcpServer: saved };
      }

      if (action === 'update') {
        const id = typeof args.mcpServerId === 'string' ? args.mcpServerId.trim() : '';
        if (!id) throw new Error('mcpServerId is required for update');
        const parsed = UpdateMcpServerInputSchema.safeParse({
          name: args.name,
          config: args.config,
          enabled: args.enabled,
        });
        if (!parsed.success) {
          throw new Error(
            `Invalid MCP server patch: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
          );
        }
        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_mcp_server',
          category: 'plugin_install',
          title: `Update MCP Server ${id}`,
          payload: {
            action: 'update',
            mcpServerId: id,
            patch: {
              ...parsed.data,
              ...(parsed.data.config
                ? { config: redactMcpServerConfigSecrets(parsed.data.config) }
                : {}),
            },
          },
          forceAsk: true,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'update', mcpServerId: id };
        }
        const updated = await deps.pluginManager.updateMcpServer(
          session.workspaceId,
          id,
          parsed.data,
          actor,
        );
        if (!updated) throw new Error(`MCP Server not found: ${id}`);
        return { status: 'ok', mcpServer: updated };
      }

      // delete
      const id = typeof args.mcpServerId === 'string' ? args.mcpServerId.trim() : '';
      if (!id) throw new Error('mcpServerId is required for delete');
      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'manage_mcp_server',
        category: 'plugin_install',
        title: `Delete MCP Server ${id}`,
        payload: { action: 'delete', mcpServerId: id },
        forceAsk: true,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'delete', mcpServerId: id };
      }
      const outcome = await deps.pluginManager.deleteMcpServer(session.workspaceId, id, actor);
      if (outcome === 'not_found') throw new Error(`MCP Server not found: ${id}`);
      if (outcome === 'owned_by_plugin') {
        throw new Error('Cannot delete MCP server owned by an installed plugin');
      }
      return { status: 'ok', deleted: true, id };
    }

    // -------------------------------------------------------------------------
    // Provider Profiles
    // -------------------------------------------------------------------------
    case 'list_providers': {
      const profiles = await deps.storage.repos.providerProfiles.list(session.workspaceId);
      const includeDetection = args.includeDetection === true;
      const drivers = deps.runtime
        ? await Promise.all(
            deps.runtime.listDrivers().map(async (driver) => {
              let detection: DetectionResult | undefined;
              if (includeDetection) {
                try {
                  detection = await driver.detectInstallation();
                } catch {
                  detection = { driverId: driver.id, installed: false };
                }
              }
              return {
                id: driver.id,
                displayName: driver.displayName,
                transport: driver.transport,
                ...(detection ? { detection } : {}),
              };
            }),
          )
        : [];
      return { drivers, profiles };
    }

    case 'manage_provider_profile': {
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const action =
        args.action === 'probe' ||
        args.action === 'create' ||
        args.action === 'update' ||
        args.action === 'delete'
          ? args.action
          : null;
      if (!action) {
        throw new Error(
          'manage_provider_profile requires action: "probe" | "create" | "update" | "delete"',
        );
      }

      if (action === 'probe') {
        if (!deps.runtime) throw new Error('ProviderRuntimeAdapter is not attached');
        const id = typeof args.profileId === 'string' ? args.profileId.trim() : '';
        if (!id) throw new Error('profileId is required for probe');
        const profile = await deps.storage.repos.providerProfiles.getById(id);
        if (!profile || profile.workspaceId !== session.workspaceId) {
          throw new Error(`Provider profile not found: ${id}`);
        }
        const driver = deps.runtime.getDriver(profile.driverId);
        if (!driver) throw new Error(`Driver not found: ${profile.driverId}`);

        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_provider_profile',
          category: 'mcp_tool',
          title: `Probe Provider Profile "${profile.name}"`,
          payload: { action: 'probe', profileId: profile.id },
          forceAsk: false,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'probe', profileId: profile.id };
        }

        let probe: DriverProbeResult;
        try {
          const resolvedEnv = deps.pluginManager
            ? await deps.pluginManager.resolveProviderProfileEnv(session.workspaceId, profile)
            : {};
          if (deps.runtime.probeProfile) {
            probe = await deps.runtime.probeProfile(driver, profile);
          } else if (driver.testConnection) {
            const res = await driver.testConnection(profile, { env: resolvedEnv });
            probe = {
              ok: res.ok,
              authStatus: res.authStatus,
              capabilities: res.capabilities,
              models: res.models,
              modelCatalog: res.modelCatalog,
              error: res.error,
            };
          } else {
            const authStatus: AuthStatus = await driver.checkAuth(profile);
            probe = { ok: authStatus === 'authenticated', authStatus };
          }
        } catch (err) {
          probe = {
            ok: false,
            authStatus: 'error',
            error: err instanceof Error ? err.message : String(err),
          };
        }
        if (probe.error && deps.pluginManager) {
          probe = { ...probe, error: deps.pluginManager.redactText(probe.error) };
        }

        const nowIso = new Date().toISOString();
        const existingCatalog = ProviderModelCatalogSchema.parse(profile.modelCatalog ?? {});
        const nextCatalog: ProviderModelCatalog = probe.modelCatalog
          ? ProviderModelCatalogSchema.parse(probe.modelCatalog)
          : probe.models && probe.models.length > 0
            ? ProviderModelCatalogSchema.parse({
                ...existingCatalog,
                models: probe.models.map((mid) => ({ id: mid, name: mid })),
                probedAt: nowIso,
              })
            : probe.ok
              ? { ...existingCatalog, probedAt: nowIso }
              : existingCatalog;
        const mergedCapabilities: DriverCapabilities = {
          ...(probe.capabilities ?? profile.capabilities),
          ...(nextCatalog.models.length > 0 ? { supportsModelSelection: true } : {}),
          ...(nextCatalog.reasoningLevels.length > 0 ? { supportsReasoningSelection: true } : {}),
        };
        const updated = await deps.storage.repos.providerProfiles.upsert({
          ...profile,
          authStatus: probe.authStatus,
          capabilities: mergedCapabilities,
          modelCatalog: nextCatalog,
          updatedAt: nowIso,
        });
        deps.wsHub?.broadcast(session.workspaceId, 'provider.updated', { profile: updated });
        return { status: 'ok', ok: probe.ok, profile: updated, error: probe.error };
      }

      if (action === 'create') {
        if (!deps.runtime) throw new Error('ProviderRuntimeAdapter is not attached');
        const { action: _a, profileId: _p, ...rawCreate } = args;
        const parsed = CreateProviderProfileInputSchema.safeParse(rawCreate);
        if (!parsed.success) {
          throw new Error(
            `Invalid provider profile input: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
          );
        }
        const driver = deps.runtime.getDriver(parsed.data.driverId);
        if (!driver) throw new Error(`Unknown driver: ${parsed.data.driverId}`);

        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_provider_profile',
          category: 'mcp_tool',
          title: `Create Provider Profile "${parsed.data.name}" (${parsed.data.driverId})`,
          payload: { action: 'create', ...parsed.data },
          forceAsk: true,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'create', name: parsed.data.name };
        }

        const ws = await deps.storage.repos.workspaces.getById(session.workspaceId);
        let validatedProviderDirs: string[] | null = null;
        if (parsed.data.providerDirs !== undefined && parsed.data.providerDirs !== null) {
          const deduped: string[] = [];
          const seen = new Set<string>();
          for (const rawDir of parsed.data.providerDirs) {
            const check = validateProviderDirPath(rawDir, {
              appInternalRoot: deps.appInternalRoot,
              workspaceRoot: ws?.rootPath,
            });
            if (!check.valid) {
              throw new Error(check.reason);
            }
            if (!seen.has(check.normalized)) {
              seen.add(check.normalized);
              deduped.push(check.normalized);
            }
          }
          validatedProviderDirs = deduped;
        }

        const now = new Date().toISOString();
        const profile: ProviderProfile = {
          id: `prof_${crypto.randomUUID()}`,
          workspaceId: session.workspaceId,
          driverId: parsed.data.driverId,
          name: parsed.data.name,
          commandOverride: parsed.data.commandOverride ?? null,
          args: parsed.data.args ?? [],
          defaultModel: parsed.data.defaultModel ?? null,
          defaultReasoningLevel: parsed.data.defaultReasoningLevel ?? null,
          childDefaultModel: parsed.data.childDefaultModel ?? null,
          childDefaultReasoningLevel: parsed.data.childDefaultReasoningLevel ?? null,
          providerDirs: validatedProviderDirs,
          envSecretRefs: parsed.data.envSecretRefs ?? {},
          capabilities: DriverCapabilitiesSchema.parse({}),
          modelCatalog: ProviderModelCatalogSchema.parse({}),
          authStatus: 'unknown',
          createdAt: now,
          updatedAt: now,
        };
        const saved = await deps.storage.repos.providerProfiles.upsert(profile);
        await deps.storage.repos.auditLogs.append({
          id: `audit_${crypto.randomUUID()}`,
          workspaceId: session.workspaceId,
          actor,
          action: 'provider_profile.created',
          targetType: 'provider_profile',
          targetId: saved.id,
          detail: { name: saved.name, driverId: saved.driverId },
          createdAt: now,
        });
        return { status: 'ok', profile: saved };
      }

      if (action === 'update') {
        const id = typeof args.profileId === 'string' ? args.profileId.trim() : '';
        if (!id) throw new Error('profileId is required for update');
        const existing = await deps.storage.repos.providerProfiles.getById(id);
        if (!existing || existing.workspaceId !== session.workspaceId) {
          throw new Error(`Provider profile not found: ${id}`);
        }
        const { action: _a, profileId: _p, driverId: _d, ...rawPatch } = args;
        const parsed = UpdateProviderProfileInputSchema.safeParse(rawPatch);
        if (!parsed.success) {
          throw new Error(
            `Invalid provider profile patch: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
          );
        }

        const approval = await requestControlPlaneApproval(deps, session, requester, {
          toolName: 'manage_provider_profile',
          category: 'mcp_tool',
          title: `Update Provider Profile "${existing.name}"`,
          payload: { action: 'update', profileId: existing.id, patch: parsed.data },
          forceAsk: true,
        });
        if (!approval.approved) {
          return { status: 'denied', action: 'update', profileId: existing.id };
        }

        const ws = await deps.storage.repos.workspaces.getById(session.workspaceId);
        let nextProviderDirs: string[] | null = existing.providerDirs ?? null;
        if (parsed.data.providerDirs !== undefined) {
          if (parsed.data.providerDirs === null) {
            nextProviderDirs = null;
          } else {
            const deduped: string[] = [];
            const seen = new Set<string>();
            for (const rawDir of parsed.data.providerDirs) {
              const check = validateProviderDirPath(rawDir, {
                appInternalRoot: deps.appInternalRoot,
                workspaceRoot: ws?.rootPath,
              });
              if (!check.valid) {
                throw new Error(check.reason);
              }
              if (!seen.has(check.normalized)) {
                seen.add(check.normalized);
                deduped.push(check.normalized);
              }
            }
            nextProviderDirs = deduped;
          }
        }

        const now = new Date().toISOString();
        const updated: ProviderProfile = {
          ...existing,
          name: parsed.data.name ?? existing.name,
          commandOverride:
            parsed.data.commandOverride !== undefined
              ? parsed.data.commandOverride
              : existing.commandOverride,
          args: parsed.data.args ?? existing.args,
          defaultModel:
            parsed.data.defaultModel !== undefined
              ? parsed.data.defaultModel
              : existing.defaultModel,
          defaultReasoningLevel:
            parsed.data.defaultReasoningLevel !== undefined
              ? parsed.data.defaultReasoningLevel
              : (existing.defaultReasoningLevel ?? null),
          childDefaultModel:
            parsed.data.childDefaultModel !== undefined
              ? parsed.data.childDefaultModel
              : (existing.childDefaultModel ?? null),
          childDefaultReasoningLevel:
            parsed.data.childDefaultReasoningLevel !== undefined
              ? parsed.data.childDefaultReasoningLevel
              : (existing.childDefaultReasoningLevel ?? null),
          providerDirs: nextProviderDirs,
          envSecretRefs: parsed.data.envSecretRefs ?? existing.envSecretRefs,
          updatedAt: now,
        };
        const saved = await deps.storage.repos.providerProfiles.upsert(updated);
        if (parsed.data.providerDirs !== undefined) {
          await deps.onInvalidateSessions?.();
        }
        deps.wsHub?.broadcast(session.workspaceId, 'provider.updated', { profile: saved });
        await deps.storage.repos.auditLogs.append({
          id: `audit_${crypto.randomUUID()}`,
          workspaceId: session.workspaceId,
          actor,
          action: 'provider_profile.updated',
          targetType: 'provider_profile',
          targetId: saved.id,
          detail: { name: saved.name },
          createdAt: now,
        });
        return { status: 'ok', profile: saved };
      }

      // delete
      const id = typeof args.profileId === 'string' ? args.profileId.trim() : '';
      if (!id) throw new Error('profileId is required for delete');
      const existing = await deps.storage.repos.providerProfiles.getById(id);
      if (!existing || existing.workspaceId !== session.workspaceId) {
        throw new Error(`Provider profile not found: ${id}`);
      }
      const bots = await deps.storage.repos.bots.list(session.workspaceId, {
        includeArchived: true,
      });
      const referencingBot = bots.find((b) => b.defaultProviderProfileId === id);
      if (referencingBot) {
        throw new Error(
          `Provider profile is still used as default by bot "@${referencingBot.slug}"`,
        );
      }

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'manage_provider_profile',
        category: 'mcp_tool',
        title: `Delete Provider Profile "${existing.name}"`,
        payload: { action: 'delete', profileId: existing.id, name: existing.name },
        forceAsk: true,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'delete', profileId: existing.id };
      }

      await deps.storage.repos.providerProfiles.delete(existing.id);
      await deps.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        actor,
        action: 'provider_profile.deleted',
        targetType: 'provider_profile',
        targetId: existing.id,
        detail: { name: existing.name },
        createdAt: new Date().toISOString(),
      });
      return { status: 'ok', deleted: true, id: existing.id };
    }

    // -------------------------------------------------------------------------
    // Workspace Settings
    // -------------------------------------------------------------------------
    case 'get_workspace_settings': {
      const ws = await deps.storage.repos.workspaces.getById(session.workspaceId);
      if (!ws) throw new Error('Workspace not initialized');
      return { workspace: ws };
    }

    case 'update_workspace_settings': {
      const { bot: requester, actor } = await getRequestingBot(deps, session);
      const ws = await deps.storage.repos.workspaces.getById(session.workspaceId);
      if (!ws) throw new Error('Workspace not initialized');

      const parsed = UpdateWorkspaceSettingsInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new Error(
          `Invalid workspace settings input: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        );
      }

      const approval = await requestControlPlaneApproval(deps, session, requester, {
        toolName: 'update_workspace_settings',
        category: 'mcp_tool',
        title: `Update Workspace settings (${Object.keys(parsed.data).join(', ') || 'no-op'})`,
        payload: { patch: parsed.data },
        forceAsk: true,
      });
      if (!approval.approved) {
        return { status: 'denied', action: 'update_workspace_settings' };
      }

      const now = new Date().toISOString();
      const updated: Workspace = {
        ...ws,
        name: parsed.data.name ?? ws.name,
        baseSystemPrompt: parsed.data.baseSystemPrompt ?? ws.baseSystemPrompt,
        maxAutonomousHops: parsed.data.maxAutonomousHops ?? ws.maxAutonomousHops,
        isolationGlobalEnabled: parsed.data.isolationGlobalEnabled ?? ws.isolationGlobalEnabled,
        settings: parsed.data.settings
          ? WorkspaceSettingsSchema.parse({ ...ws.settings, ...parsed.data.settings })
          : ws.settings,
        updatedAt: now,
      };
      const saved = await deps.storage.repos.workspaces.upsert(updated);
      await deps.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        actor,
        action: 'workspace.settings_updated',
        targetType: 'workspace',
        targetId: saved.id,
        detail: { changedFields: Object.keys(parsed.data) },
        createdAt: now,
      });
      await deps.onInvalidateSessions?.();
      return { status: 'ok', workspace: saved };
    }

    default:
      throw new Error(`Unknown control-plane tool: ${toolName}`);
  }
}
