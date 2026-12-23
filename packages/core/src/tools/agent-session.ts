/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_AGENT_SESSION: Tool for spawning and managing sub-agent sessions
// with alternative LLM providers. Follows the browser_agent pattern (action-based,
// session management, Bridgeable for MCP).

import type { FunctionDeclaration } from '@google/genai';
import { resolve } from 'node:path';
import { bridgeContext } from '../providers/mcp-bridge/agentBridgeContext.js';
import { MAX_AGENT_DESCRIPTION } from '../providers/agent-session-store.js';
import type { SessionInfo } from '../providers/agent-session-manager.js';
import { normalizePath } from '../utils/paths.js';
import {
  CODEX_REASONING_EFFORTS,
  CLAUDE_REASONING_EFFORTS,
  getSupportedCodexReasoningEfforts,
  type CodexReasoningEffort,
} from '../providers/types.js';
import type { Config } from '../config/config.js';
import { isRecord } from '../utils/markdownUtils.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { ExecuteOptions, ToolInvocation, ToolResult } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { EXTERNAL_AGENT_SESSION_TOOL_NAME } from './tool-names.js';
import {
  getAllProviderModelIds,
  getProviderModelIds,
  providerOfModelId,
  PROVIDER_MODEL_KEYS,
  type ProviderModelKey,
} from '../providers/providerModelIds.js'; // AUDITARIA_AGENT_SESSION: one live model list shared with /model
import { VALID_GEMINI_MODELS, DEFAULT_GEMINI_MODEL } from '../config/models.js'; // AUDITARIA_AGENT_SESSION

// -------------------------------------------------------------------
// Types
// -------------------------------------------------------------------

const ACTIONS = [
  'create',
  'send',
  'list',
  'describe',
  'get',
  'kill',
  'resume',
  'discover',
  'current',
] as const;
type Action = (typeof ACTIONS)[number];

// All valid model values the LLM can choose from. 'auto' is included once and
// means "use the provider's default" — for Claude this skips --model and lets
// Claude pick its 1M-context Opus when available.
// AUDITARIA_CODEX_PROVIDER: resolved per call rather than at module load, so
// the Codex slice tracks the user's own `models_cache.json` — a model Codex
// adds is offered AND accepted by validateToolParams without a code change.
const ids = (provider: Parameters<typeof getProviderModelIds>[0]): string =>
  getProviderModelIds(provider).join(', ');
const allModelIds = (): string[] => getAllProviderModelIds();
const asProviderModelKey = (v: string): ProviderModelKey | undefined =>
  PROVIDER_MODEL_KEYS.find((k) => k === v);

/** The `model` parameter, rebuilt from the live lists on every schema read. */
const buildModelProperty = () => ({
  type: 'string',
  description:
    'Model for the sub-agent. Use "auto" or omit to use the user\'s last-selected model in the underlying CLI — usually this is the preferred choice unless the user has instructed otherwise. ' +
    'Claude models: ' +
    ids('claude') +
    ' (all run with a 1M-token context window except haiku at 200K; opusplan uses Opus while planning and Sonnet while executing). ' +
    'Codex models: ' +
    ids('codex') +
    '. ' +
    'Copilot models: ' +
    (ids('copilot') || 'auto') +
    '. ' +
    'Antigravity (agy) models: ' +
    ids('agy') +
    '. ' +
    'Gemini models: ' +
    ids('auditaria') +
    ' (default: ' +
    DEFAULT_GEMINI_MODEL +
    ').',
  enum: allModelIds(),
});

// AUDITARIA_AGENT_SESSION: compactly describe exceptions to the full scale.
function buildEffortProperty() {
  const groups = new Map<string, string[]>();
  for (const model of getProviderModelIds('codex')) {
    const key = getSupportedCodexReasoningEfforts(model).join(', ');
    const models = groups.get(key) ?? [];
    models.push(model);
    groups.set(key, models);
  }
  return {
    type: 'string',
    enum: ['', ...CODEX_REASONING_EFFORTS],
    description: [
      'Optional on create/resume. Omit or leave empty to inherit the CLI default. xhigh means extra high.',
      'Claude Code supports ' +
        CLAUDE_REASONING_EFFORTS.join(', ') +
        ' (ultra enables ultracode).',
      ...Array.from(
        groups,
        ([levels, models]) =>
          'Codex ' + models.join(', ') + ' supports ' + levels + '.',
      ),
    ].join(' '),
  };
}

interface ExternalAgentSessionParams {
  effort?: CodexReasoningEffort | '';
  workspace?: string;
  action: Action;
  provider?: string;
  session_id?: string;
  description?: string;
  mine?: boolean;
  message?: string;
  model?: string;
  mode?: string;
  allow_sub_agents?: boolean;
  system_context?: string;
  // AUDITARIA_AGENT_SESSION: Pagination for 'get' action output
  output_offset?: number;
  output_limit?: number;
  // AUDITARIA_AGENT_SESSION: Resume a stored native CLI session.
  // Omit for resume by saved local session_id.
  native_session_id?: string;
  // AUDITARIA_AGENT_SESSION: Discover filters
  query?: string;
  limit?: number;
  all_projects?: boolean;
}

// -------------------------------------------------------------------
// Tool description
// -------------------------------------------------------------------

const buildDescription = (
  workspace: string,
) => `Manage sessions with alternative LLM providers as external sub-agents. Each sub-agent runs in its own session with its own conversation context and access to Auditaria's tools (file ops, search, browser, etc.).

Default workspace: ${workspace}. Set workspace on create/resume to run in another project, including outside this folder. Use an absolute path on the Auditaria host. Each session keeps that directory. Set effort only to override the Codex or Claude Code default.
After a restart, use list to recover your agents, then send with the original local session_id. No need to save native IDs. Check interrupted work before continuing. Use current for the calling chat's native_session_id.

Available providers:
- "claude" — Claude Code CLI (${ids('claude')})
- "codex" — OpenAI Codex CLI (${ids('codex')})
- "copilot" — GitHub Copilot CLI (${ids('copilot') || 'models load after Copilot runs once; "auto" always works'})
- "agy" — Google Antigravity CLI (${ids('agy')})
- "auditaria" — Auditaria/Gemini CLI (${ids('auditaria')})

IMAGE GENERATION & EDITING: Both "agy" and "codex" can generate AND edit images natively, and BOTH can save the result to a real file you can use afterward — just instruct the sub-agent to save into the workspace and report the absolute path.
- "agy" — Native "generate_image" tool. Saves a JPEG (~1024px) to disk and reports the path. Inputs: a text Prompt, an output filename (ImageName), and optionally UP TO 3 input images for editing/combining passed BY ABSOLUTE PATH (ImagePaths) — so reference-image edits are easy: give the sub-agent the file paths (e.g. "edit these images <abs paths> — change only Y"). High-fidelity single-attribute edits. No explicit size arg (describe orientation in the prompt). No API key needed — simplest path.
- "codex" — Native "image_gen" skill. Generates/edits and saves the asset into the workspace + reports the path (verified). Size by default is prompt-controlled ("wide landscape" → 1536×1024, "tall portrait" → 1024×1536, square ~1024²). For EXPLICIT or large sizes (up to 4K, e.g. 3840×2160), quality control, masks, or true transparency, Codex documents a CLI fallback (gpt-image-2 / gpt-image-1.5) that requires OPENAI_API_KEY (ask the user before using it). Can edit local image files (it loads them with view_image first) or reference images; built-in transparent-background via chroma-key removal.
Both work. Pick "agy" for the lightest path (no API key, file saved directly); pick "codex" when you need its extra control (explicit/4K sizes, masks, true transparency — those advanced options need OPENAI_API_KEY). Either way, tell the sub-agent to save the final image into the workspace and report the path.

You can spawn any provider, including the same one you are running on.

Actions:
- create: Start a new sub-agent session. Give it a short description of its task for later retrieval. Optionally set a memorable session_id or supply native_session_id to resume a CLI chat.
- send: Send a message to an existing session. Returns the sub-agent's full response. IMPORTANT: This blocks until the sub-agent finishes, which can take minutes. Prefer running send calls as background tasks so you can continue working. Use "get" to check on a busy session's progress without blocking.
- list: Active and saved agents on this host, newest activity first. Filter by mine=true (this calling chat), query, workspace, provider or limit. If your chat ID changed, omit mine and search by description.
- describe: Set or update a short description on a live or saved agent using session_id and description. This does not send it a message.
- get: Deep inspect a single session. Shows: full custom system context, full initial prompt, and paginated output with line numbers. Works on busy sessions too — shows live streaming output so you can check progress without waiting. Output uses tail mode by default (last 50 lines); use output_offset/output_limit to navigate. Use output_offset=0 to read from the start.
- kill: Terminate and remove a local agent from the roster. Its provider's transcript is unaffected.
- resume: Use just session_id to reopen a saved agent with its original settings, or provider + native_session_id to open a separate CLI chat. Claude, Codex, Copilot and Antigravity support native resume. Auditaria/Gemini history cannot be resumed.
- current: Return the caller’s native chat ID when available.
- discover: List stored CLI sessions on disk for workspace (default above), sorted newest-first. Returns native session IDs you can feed to resume. Optional filters: provider, query (substring of ID/title/prompts), limit (default 20), all_projects (default false).

Permission modes (set on create):
- "work" (default): Full access — sub-agent can read, write, edit files, run commands, and use all available tools. Use when delegating actual work.
- "consult": Read-only — sub-agent can only read files, search, and analyze. Cannot modify files or run destructive commands. Use when you want opinions, analysis, or code review without changes.

Sub-agent spawning:
- By default, sub-agents cannot spawn their own sub-agents.
- Set allow_sub_agents=true to enable recursive sub-agent chains.

Auditaria saves descriptions, custom system_context and session settings locally until kill. Use system_context for role instructions. Keep secrets out of descriptions and instructions.

IMPORTANT — Non-blocking usage pattern (recommended):
Calling "send" directly blocks the main thread and prevents parallel work.
Instead:
If are *Claude*:
1. create/list/get/kill — Call directly (they are instant).
2. send — Wrap inside a background Task tool call (run_in_background=true). Each background Task internally calls external_agent_session(action: "send"). This way multiple sub-agents run truly in parallel without blocking.
3. Use "get" to check progress on busy sessions at any time.`;

// -------------------------------------------------------------------
// Tool class
// -------------------------------------------------------------------

export class ExternalAgentSessionTool extends BaseDeclarativeTool<
  ExternalAgentSessionParams,
  ToolResult
> {
  static readonly Name = EXTERNAL_AGENT_SESSION_TOOL_NAME;
  static readonly Bridgeable = true; // auto-bridge to external providers via MCP

  // All actions are parallel-safe — sessions are isolated
  // CLI subprocesses, same-session sends guarded by busy flag, creates use unique IDs.
  override get isReadOnly(): boolean {
    return true;
  }

  private cachedParameters?: { key: string; schema: object };

  // AUDITARIA_AGENT_SESSION: the tool instance lives for the whole session
  // but the Codex/Copilot model lists are refreshed in the background —
  // rebuild the advertised description and model enum on every read so
  // function declarations (and MCP tools/list) always carry the CURRENT
  // lists, the same ones the /model menu shows.
  override getSchema(modelId?: string): FunctionDeclaration {
    const model = buildModelProperty();
    const effort = buildEffortProperty();
    const key = JSON.stringify([model, effort]);
    // Ajv caches by object identity. Only replace the parameter schema when
    // the catalog changes, never for a different caller's workspace.
    if (this.cachedParameters?.key !== key) {
      const params = super.getSchema(modelId).parametersJsonSchema;
      const props =
        isRecord(params) && isRecord(params['properties'])
          ? params['properties']
          : {};
      this.cachedParameters = {
        key,
        schema: {
          ...(isRecord(params) ? params : {}),
          properties: { ...props, model, effort },
        },
      };
    }
    const cwd =
      bridgeContext.getStore()?.project?.cwd ?? this.config.getWorkingDir();
    return {
      name: this.name,
      description: buildDescription(cwd),
      parametersJsonSchema: this.cachedParameters.schema,
    };
  }

  constructor(
    private readonly config: Config,
    messageBus: MessageBus,
  ) {
    super(
      ExternalAgentSessionTool.Name,
      'ExternalAgentSession',
      buildDescription(config.getWorkingDir()),
      Kind.Other,
      {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description: 'The action to perform.',
            enum: [...ACTIONS],
          },
          provider: {
            type: 'string',
            description:
              'The provider to use. Required for "create". Options: "claude" (Claude CLI), "codex" (Codex CLI), "copilot" (GitHub Copilot CLI), "agy" (Google Antigravity CLI), "auditaria" (Auditaria/Gemini CLI).',
            enum: ['claude', 'codex', 'copilot', 'agy', 'auditaria'],
          },
          session_id: {
            type: 'string',
            description:
              'Local ID. Auto-generated on create. Use for send, get, describe, resume or kill.',
          },
          description: {
            type: 'string',
            description:
              'Short, searchable purpose of this agent, e.g. "Check payroll totals". Optional on create or native resume, required on describe.',
            maxLength: MAX_AGENT_DESCRIPTION,
          },
          mine: {
            type: 'boolean',
            description:
              'On list, only show agents created by this calling chat. Requires an identifiable caller. Defaults to false.',
          },
          message: {
            type: 'string',
            description:
              'The message to send to the sub-agent. Required for "send".',
          },
          model: buildModelProperty(),
          effort: buildEffortProperty(),
          workspace: {
            type: 'string',
            description:
              'Working directory for create, native resume or discover, or an exact workspace filter on list. Relative paths resolve from the default workspace.',
          },
          mode: {
            type: 'string',
            description:
              'Permission mode for the session. "work" (default) for full access, "consult" for read-only.',
            enum: ['work', 'consult'],
          },
          allow_sub_agents: {
            type: 'boolean',
            description:
              'Whether the sub-agent can spawn its own sub-agents. Default: false.',
          },
          system_context: {
            type: 'string',
            description:
              'Custom system context/instructions for the sub-agent session.',
          },
          // AUDITARIA_AGENT_SESSION: Pagination params for 'get' action
          output_offset: {
            type: 'number',
            description:
              'For "get" action only. Line offset (0-based) to start reading output from. When omitted, uses tail mode (shows last output_limit lines). When set, shows output_limit lines starting from this position.',
          },
          output_limit: {
            type: 'number',
            description:
              'For "get" action only. Number of output lines to return. Default: 50.',
          },
          // AUDITARIA_AGENT_SESSION: Resume / discover params
          native_session_id: {
            type: 'string',
            description:
              'Provider session ID from discover, list or get. Supply with provider for native resume or create. Omit to resume by local ID.',
          },
          query: {
            type: 'string',
            description:
              'Case-insensitive substring. Search list by ID, description, owner or workspace, or discover by native ID, title or prompts.',
          },
          limit: {
            type: 'number',
            description:
              'Maximum results for list (default all) or discover (default 20).',
          },
          all_projects: {
            type: 'boolean',
            description:
              'For "discover" action only. When true, scan sessions across all project directories instead of just the selected workspace. Default: false.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      messageBus,
      true, // isOutputMarkdown
      true, // canUpdateOutput — stream sub-agent responses
    );
  }

  protected override validateToolParamValues(
    params: ExternalAgentSessionParams,
  ): string | null {
    if (!params.action || !ACTIONS.includes(params.action)) {
      return `action must be one of: ${ACTIONS.join(', ')}`;
    }

    if (params.action === 'create' && !params.provider) {
      return 'provider is required for "create" action. Options: "claude", "codex", "copilot", "agy", "auditaria"';
    }

    const localResume = params.action === 'resume' && !params.native_session_id;
    if (localResume) {
      if (!params.session_id)
        return 'Use session_id to resume a saved agent or provider + native_session_id to resume a CLI chat.';
      if (
        params.provider ||
        params.workspace !== undefined ||
        params.effort ||
        params.model ||
        params.mode ||
        params.allow_sub_agents !== undefined ||
        params.system_context !== undefined ||
        params.description !== undefined
      ) {
        return 'Use only session_id to resume a saved agent with its original settings. Use describe to edit its description.';
      }
    }
    const starting = params.action === 'create' || params.action === 'resume';
    if (
      params.action === 'describe' &&
      (!params.session_id || !params.description)
    ) {
      return 'session_id and description are required for "describe".';
    }
    if (
      params.description !== undefined &&
      (!params.description.trim() ||
        (!starting && params.action !== 'describe'))
    ) {
      return 'Provide a nonblank description on create, native resume or describe.';
    }
    if (params.mine && params.action !== 'list')
      return 'mine is only supported on list.';
    if (
      (params.action === 'list' || params.action === 'discover') &&
      params.limit !== undefined &&
      (!Number.isInteger(params.limit) || params.limit < 1)
    )
      return 'limit must be a positive integer.';
    if (
      params.workspace !== undefined &&
      !starting &&
      params.action !== 'list' &&
      params.action !== 'discover'
    ) {
      return 'workspace is only supported on create, resume, list and discover.';
    }
    if (params.effort) {
      if (
        !starting ||
        (params.provider !== 'codex' && params.provider !== 'claude')
      ) {
        return 'effort is only supported on create or resume for codex and claude.';
      }
      const levels: readonly CodexReasoningEffort[] =
        params.provider === 'claude'
          ? CLAUDE_REASONING_EFFORTS
          : getSupportedCodexReasoningEfforts(params.model);
      if (!levels.includes(params.effort)) {
        return `Unsupported effort "${params.effort}" for ${params.provider} ${params.model ?? 'auto'}. Options: ${levels.join(', ')}.`;
      }
    }

    if (params.action === 'send') {
      if (!params.session_id) return 'session_id is required for "send" action';
      if (!params.message) return 'message is required for "send" action';
    }

    if (params.action === 'get') {
      if (!params.session_id) return 'session_id is required for "get" action';
      if (params.output_offset !== undefined && params.output_offset < 0)
        return 'output_offset must be >= 0';
      if (params.output_limit !== undefined && params.output_limit < 1)
        return 'output_limit must be >= 1';
    }

    if (params.action === 'kill' && !params.session_id) {
      return 'session_id is required for "kill" action';
    }

    if (params.action === 'resume' && !localResume && !params.provider) {
      return 'provider is required with native_session_id.';
    }

    // AUDITARIA_AGENT_SESSION: discover param sanity
    if (params.action === 'discover') {
      if (
        params.provider &&
        params.provider !== 'claude' &&
        params.provider !== 'codex'
      ) {
        return 'discover only supports provider="claude" or "codex" (or omit to scan both).';
      }
    }

    // AUDITARIA_AGENT_SESSION: native_session_id on create requires resumable provider
    if (
      starting &&
      params.native_session_id &&
      params.provider === 'auditaria'
    ) {
      return 'native_session_id is not supported for provider "auditaria" — Gemini sub-agent sessions are not resumable.';
    }

    if (params.mode && params.mode !== 'work' && params.mode !== 'consult') {
      return 'mode must be "work" or "consult"';
    }

    // Validate model matches provider — ONE rule over the shared live list
    // (AUDITARIA_AGENT_SESSION: the same ids /model offers).
    if (
      starting &&
      params.model &&
      params.model !== 'auto' &&
      params.provider
    ) {
      const provider = asProviderModelKey(params.provider);
      if (provider) {
        const offered =
          provider === 'auditaria'
            ? [...VALID_GEMINI_MODELS]
            : getProviderModelIds(provider);
        // Copilot's list is empty until its cache exists: accept any id then.
        if (offered.length > 0 && !offered.includes(params.model)) {
          const owner = providerOfModelId(params.model);
          return owner && owner !== provider
            ? `Model "${params.model}" is a ${owner} model, but provider is "${provider}". ${provider} models: ${offered.join(', ')}`
            : `Model "${params.model}" is not available for provider "${provider}". Options: ${offered.join(', ')} (or "auto").`;
        }
      }
    }

    return null;
  }

  protected createInvocation(
    params: ExternalAgentSessionParams,
    messageBus?: MessageBus,
    toolName?: string,
    displayName?: string,
  ): ToolInvocation<ExternalAgentSessionParams, ToolResult> {
    return new ExternalAgentSessionInvocation(
      this.config,
      params,
      messageBus ?? this.messageBus,
      toolName ?? this.name,
      displayName ?? this.displayName,
    );
  }
}

// -------------------------------------------------------------------
// Invocation class
// -------------------------------------------------------------------

class ExternalAgentSessionInvocation extends BaseToolInvocation<
  ExternalAgentSessionParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: ExternalAgentSessionParams,
    messageBus: MessageBus,
    toolName?: string,
    displayName?: string,
  ) {
    super(params, messageBus, toolName, displayName);
  }

  getDescription(): string {
    const { action, session_id, provider, native_session_id } = this.params;
    switch (action) {
      case 'create':
        return native_session_id
          ? `Create ${provider} sub-agent (resume ${native_session_id})`
          : `Create ${provider} sub-agent session`;
      case 'send':
        return `Send message to session ${session_id}`;
      case 'list':
        return 'List live and saved external agent sessions';
      case 'describe':
        return `Update description of session ${session_id}`;
      case 'get':
        return `Inspect session ${session_id}`;
      case 'kill':
        return `Kill session ${session_id}`;
      case 'resume':
        return native_session_id
          ? `Resume stored ${provider} session ${native_session_id}`
          : `Reopen agent ${session_id}`;
      case 'current':
        return 'Identify the calling chat session';
      case 'discover':
        return `Discover stored CLI sessions${provider ? ` (${provider})` : ''}`;
      default:
        return `External agent session: ${action}`;
    }
  }

  // A shared MCP host's own chat is never a fallback for an anonymous client.
  private get caller() {
    const bridge = bridgeContext.getStore();
    if (bridge) return bridge.caller;
    const type = this.config.getProviderConfig()?.type;
    const nativeSessionId = this.config
      .getProviderManager()
      ?.getDriverSessionId();
    if (!nativeSessionId || (type !== 'claude-cli' && type !== 'codex-cli'))
      return undefined;
    return {
      provider: type === 'claude-cli' ? 'claude' : 'codex',
      nativeSessionId,
    };
  }

  private get owner(): string | undefined {
    const caller = this.caller;
    return caller ? `${caller.provider}:${caller.nativeSessionId}` : undefined;
  }

  async execute(options: ExecuteOptions): Promise<ToolResult> {
    const { abortSignal: signal, updateOutput } = options;
    try {
      if (this.params.action === 'current') {
        const caller = this.caller;
        const text = caller
          ? `provider=${caller.provider}, native_session_id=${caller.nativeSessionId}`
          : 'Caller ID unavailable. The client did not supply a Codex thread or Claude Code session ID. Use discover with workspace and query to find stored chats.';
        return { llmContent: text, returnDisplay: text };
      }

      const manager = this.config.getAgentSessionManager();

      switch (this.params.action) {
        case 'create':
        case 'resume':
          if (
            this.params.action === 'resume' &&
            !this.params.native_session_id
          ) {
            const info = await manager.resumeSession(this.params.session_id!);
            const text = `Agent "${info.id}" is ready in ${info.workspace}. Use send to continue.${info.interrupted ? ' The previous turn was interrupted. Check its effects first.' : ''}`;
            return { llmContent: text, returnDisplay: text };
          }
          return await this.executeCreate(manager);
        case 'describe': {
          manager.describeSession(this.params.session_id!, this.description!);
          const text = `Updated ${this.params.session_id}: ${this.description}`;
          return { llmContent: text, returnDisplay: text };
        }
        case 'send':
          return await this.executeSend(manager, signal, updateOutput);
        case 'list':
          return this.executeList(manager);
        case 'get':
          return this.executeGet(manager);
        case 'kill':
          return this.executeKill(manager);
        case 'discover':
          return await this.executeDiscover(manager);
        default:
          return {
            llmContent: `Unknown action: ${this.params.action}`,
            returnDisplay: `Unknown action: ${this.params.action}`,
            error: {
              message: `Unknown action: ${this.params.action}`,
              type: ToolErrorType.INVALID_TOOL_PARAMS,
            },
          };
      }
    } catch (e) {
      const msg =
        e instanceof Error
          ? e.message
          : typeof e === 'object' && e !== null
            ? JSON.stringify(e)
            : String(e);
      return {
        llmContent: `Error: ${msg}`,
        returnDisplay: `Error: ${msg}`,
        error: { message: msg, type: ToolErrorType.EXECUTION_FAILED },
      };
    }
  }

  private async executeCreate(
    manager: import('../providers/agent-session-manager.js').AgentSessionManager,
  ): Promise<ToolResult> {
    const key = asProviderModelKey(this.params.provider!);
    if (!key) throw new Error('Unknown provider: ' + this.params.provider);
    const provider = `${key}-cli` as const;

    // Map 'auto' to undefined (let the CLI use its default)
    const model = this.params.model === 'auto' ? undefined : this.params.model;

    const info = await manager.createSession({
      provider,
      description: this.description,
      owner: this.owner,
      sessionId: this.params.session_id,
      workspace: this.workspace,
      effort: this.params.effort || undefined,
      model,
      mode: this.params.mode === 'consult' ? 'consult' : 'work',
      allowSubAgents: this.params.allow_sub_agents ?? false,
      systemContext: this.params.system_context,
      resumeNativeSessionId: this.params.native_session_id,
    });

    const resumed = !!this.params.native_session_id;
    const result = [
      resumed
        ? `Sub-agent session created and resumed stored session "${this.params.native_session_id}".`
        : `Sub-agent session created successfully.`,
      `- Session ID: ${info.id}`,
      ...(info.description ? [`- Description: ${info.description}`] : []),
      `- Workspace: ${info.workspace}`,
      `- Effort: ${info.effort ?? 'CLI default'}`,
      ...(info.nativeSessionId
        ? [`- native_session_id: ${info.nativeSessionId}`]
        : []),
      `- Provider: ${info.provider}`,
      `- Model: ${info.model || 'auto'}`,
      `- Mode: ${info.mode}`,
      ``,
      `Use action "send" with session_id="${info.id}" to send messages to this sub-agent.`,
    ].join('\n');

    return {
      llmContent: result,
      returnDisplay: resumed
        ? `Resumed ${info.provider} session: ${info.id}`
        : `Created session: ${info.id} (${info.provider})`,
    };
  }

  private get description(): string | undefined {
    return this.params.description?.trim().replace(/\s+/g, ' ');
  }

  private get workspace(): string | undefined {
    const parent = bridgeContext.getStore()?.project?.cwd;
    const path = this.params.workspace;
    if (!parent || path === undefined || !path.trim()) return path ?? parent;
    return resolve(parent, path);
  }

  // AUDITARIA_AGENT_SESSION: List stored CLI sessions on disk so the LLM can pick one to resume.
  private async executeDiscover(
    manager: import('../providers/agent-session-manager.js').AgentSessionManager,
  ): Promise<ToolResult> {
    const providerFilter =
      this.params.provider === 'claude' || this.params.provider === 'codex'
        ? this.params.provider
        : undefined;
    const previews = await manager.discoverStoredSessions({
      provider: providerFilter,
      workspace: this.workspace,
      limit: this.params.limit,
      query: this.params.query,
      allProjects: this.params.all_projects ?? false,
    });

    if (previews.length === 0) {
      const where = this.params.all_projects
        ? 'across all projects'
        : 'in this directory';
      return {
        llmContent: `No stored CLI sessions found ${where}.`,
        returnDisplay: 'No stored sessions found',
      };
    }

    const lines = previews.map((p, i) => {
      const ageHours = Math.round((Date.now() - p.modifiedAt) / 3600_000);
      const ageLabel =
        ageHours < 24
          ? `${ageHours}h ago`
          : `${Math.round(ageHours / 24)}d ago`;
      const head = `[${i + 1}] ${p.provider} ${p.nativeSessionId}  (${ageLabel}${p.gitBranch ? `, branch=${p.gitBranch}` : ''})`;
      const titleLine = p.title
        ? `\n     title: ${truncate(p.title, 120)}`
        : '';
      const firstLine =
        p.firstPrompt && p.firstPrompt !== p.title
          ? `\n     first: ${truncate(p.firstPrompt, 120)}`
          : '';
      const lastLine =
        p.lastPrompt && p.lastPrompt !== p.firstPrompt
          ? `\n     last:  ${truncate(p.lastPrompt, 120)}`
          : '';
      return (
        head +
        (p.cwd ? '\n     workspace: ' + p.cwd : '') +
        titleLine +
        firstLine +
        lastLine
      );
    });

    const result = [
      `Found ${previews.length} stored session(s):`,
      ...lines,
      ``,
      `Use action "resume" with provider + native_session_id to continue any of these.`,
    ].join('\n');

    return {
      llmContent: result,
      returnDisplay: `Found ${previews.length} stored session(s)`,
    };
  }

  private async executeSend(
    manager: import('../providers/agent-session-manager.js').AgentSessionManager,
    signal: AbortSignal,
    updateOutput?: (output: string) => void,
  ): Promise<ToolResult> {
    const response = await manager.sendMessage(
      this.params.session_id!,
      this.params.message!,
      signal,
      updateOutput,
    );

    return {
      llmContent: response,
      returnDisplay: `Response from ${this.params.session_id} (${response.length} chars)`,
    };
  }

  private executeList(
    manager: import('../providers/agent-session-manager.js').AgentSessionManager,
  ): ToolResult {
    const owner = this.owner;
    if (this.params.mine && !owner) {
      throw new Error(
        'Caller ID unavailable. Omit mine and filter list by query or workspace.',
      );
    }
    const query = this.params.query?.trim().toLowerCase();
    const workspace =
      this.params.workspace === undefined
        ? undefined
        : normalizePath(resolve(this.config.getWorkingDir(), this.workspace!));
    const matches = manager
      .listSessions()
      .filter((s) => {
        if (this.params.mine && s.owner !== owner) return false;
        if (
          this.params.provider &&
          s.provider !== `${this.params.provider}-cli`
        )
          return false;
        if (workspace && normalizePath(s.workspace) !== workspace) return false;
        return (
          !query ||
          [s.id, s.description, s.workspace, s.nativeSessionId, s.owner].some(
            (value) => value?.toLowerCase().includes(query),
          )
        );
      })
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    const sessions = matches.slice(0, this.params.limit);

    if (sessions.length === 0) {
      return {
        llmContent:
          'No matching external agent sessions. If the calling chat changed, omit mine or try discover for older CLI chats.',
        returnDisplay: 'No matching sessions',
      };
    }

    const lines = sessions.map((s) => {
      const age = Math.round((Date.now() - s.lastMessageAt) / 1000);
      let line = `- ${s.id}: ${s.description ? s.description + ' | ' : ''}status=${status(s)}, provider=${s.provider}, model=${s.model || 'auto'}, mode=${s.mode}, busy=${s.busy}, messages=${s.messageCount}, last activity=${age}s ago`;
      if (s.owner) line += `, owner=${s.owner === owner ? 'mine' : s.owner}`;
      line += `, workspace=${s.workspace}, effort=${s.effort ?? 'default'}`;
      if (s.nativeSessionId) line += `, native_session_id=${s.nativeSessionId}`;
      // AUDITARIA_AGENT_SESSION: Include truncated context/prompt so LLM can recall session purpose after compression
      if (!s.description && s.customSystemContext) {
        line += `\n  Role: ${truncate(s.customSystemContext, 150)}`;
      }
      if (!s.description && s.initialMessage) {
        line += `\n  Initial prompt: ${truncate(s.initialMessage, 150)}`;
      }
      if (s.hasOutput) {
        line += `\n  Has output: yes (use "get" action to inspect)`;
      }
      return line;
    });

    const result = `External agent sessions (${sessions.length} of ${matches.length}):\n${lines.join('\n')}`;
    return {
      llmContent: result,
      returnDisplay: `${sessions.length} of ${matches.length} session(s)`,
    };
  }

  // AUDITARIA_AGENT_SESSION: Inspect session details with paginated output
  private executeGet(
    manager: import('../providers/agent-session-manager.js').AgentSessionManager,
  ): ToolResult {
    const detail = manager.getSessionDetail(this.params.session_id!);
    if (!detail) {
      return {
        llmContent: `Session "${this.params.session_id}" not found.`,
        returnDisplay: `Session not found: ${this.params.session_id}`,
        error: {
          message: `Session not found: ${this.params.session_id}`,
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }

    const { info, output, outputSource, totalLines } = detail;
    const age = Math.round((Date.now() - info.createdAt) / 1000);
    const sections: string[] = [];

    // Session metadata
    sections.push(`Session: ${info.id}`);
    if (info.description) sections.push(`Description: ${info.description}`);
    if (info.owner) sections.push(`Owner: ${info.owner}`);
    sections.push(
      `Workspace: ${info.workspace}, Effort: ${info.effort ?? 'default'}`,
    );
    if (info.nativeSessionId)
      sections.push(`native_session_id: ${info.nativeSessionId}`);
    sections.push(
      `Provider: ${info.provider}, Model: ${info.model || 'auto'}, Mode: ${info.mode}`,
    );
    sections.push(
      `Status: ${status(info)}, Messages: ${info.messageCount}, Age: ${age}s`,
      `Last activity: ${new Date(info.lastMessageAt).toISOString()}`,
    );

    // Custom system context (the user-settable part only)
    if (info.customSystemContext) {
      sections.push(`\nCustom System Context:\n${info.customSystemContext}`);
    }

    // Initial message (raw LLM prompt)
    if (info.initialMessage) {
      sections.push(`\nInitial Message:\n${info.initialMessage}`);
    }

    // Paginated output
    if (outputSource === 'none') {
      sections.push(
        info.messageCount || info.interrupted
          ? '\nPrior output is not retained across restarts.'
          : '\nOutput: (none yet)',
      );
    } else {
      const lines = output.split('\n');
      const limit = this.params.output_limit ?? 50;

      let startLine: number;
      if (this.params.output_offset !== undefined) {
        // Explicit offset mode: start from given line
        startLine = Math.min(
          this.params.output_offset,
          Math.max(0, totalLines - 1),
        );
      } else {
        // Tail mode (default): show last N lines
        startLine = Math.max(0, totalLines - limit);
      }
      const endLine = Math.min(startLine + limit, totalLines);
      const slice = lines.slice(startLine, endLine);

      const sourceLabel =
        outputSource === 'partialOutput'
          ? ' (streaming — agent is still working)'
          : '';
      sections.push(
        `\nOutput${sourceLabel} [lines ${startLine}-${endLine - 1} of ${totalLines} total]:`,
      );
      // Number lines like Read tool for easy reference
      slice.forEach((line, i) => {
        sections.push(`${String(startLine + i).padStart(5)}  ${line}`);
      });

      if (endLine < totalLines) {
        sections.push(
          `\n... ${totalLines - endLine} more lines below. Use output_offset=${endLine} to continue.`,
        );
      }
      if (startLine > 0 && this.params.output_offset !== undefined) {
        sections.push(
          `... ${startLine} lines above. Use output_offset=0 to see from beginning.`,
        );
      }
    }

    return {
      llmContent: sections.join('\n'),
      returnDisplay: `Session ${info.id}: ${outputSource === 'partialOutput' ? 'streaming' : outputSource === 'lastResponse' ? `${totalLines} lines` : 'no output'}`,
    };
  }

  private executeKill(
    manager: import('../providers/agent-session-manager.js').AgentSessionManager,
  ): ToolResult {
    manager.killSession(this.params.session_id!);
    return {
      llmContent: `Session "${this.params.session_id}" has been terminated.`,
      returnDisplay: `Killed session: ${this.params.session_id}`,
    };
  }
}

const savedStatus = {
  resume: 'saved (send to resume)',
  unstarted: 'saved (send to start)',
  unavailable: 'saved (cannot resume)',
};

function status(info: SessionInfo): string {
  const state = info.recovery
    ? savedStatus[info.recovery]
    : info.busy
      ? 'BUSY (processing)'
      : 'idle';
  return (
    state +
    (info.interrupted ? ' [interrupted]' : '') +
    (info.saveError ? ` [save failed: ${info.saveError}]` : '')
  );
}

// AUDITARIA_AGENT_SESSION: One-line preview truncation for discover output.
function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}
