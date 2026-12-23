/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_AGENT_SESSION: Sub-agent session manager
// Manages lifecycle of sub-agent sessions that use alternative LLM providers.
// Composes ProviderDrivers directly (NOT ProviderManager — no mirroring needed).

import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import type { AgentWorkspace } from './mcp-bridge/agentBridgeContext.js';
import { readdirSync, statSync, unlinkSync } from 'node:fs';
import type { ProviderDriver, CodexReasoningEffort } from './types.js';
import { ProviderEventType } from './types.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { ToolExecutorServer } from './mcp-bridge/toolExecutorServer.js';
import { resolveBridgeScriptPath } from './mcp-bridge/toolBridgeService.js'; // AUDITARIA_EXPOSE_MCP
import { createProviderDriver } from './driverFactory.js'; // AUDITARIA_WORKFLOW
import { AgentSessionStore, type SavedAgent } from './agent-session-store.js';
import {
  discoverSessions as discoverSessionsImpl,
  type DiscoverOptions,
  type SessionPreview,
} from './session-discovery.js';

// AUDITARIA_AGENT_SESSION: Debug logging gated on AUDITARIA_PROVIDER_DEBUG=1.
const DEBUG = process.env['AUDITARIA_PROVIDER_DEBUG'] === '1';
function dbg(..._args: unknown[]) {
  if (DEBUG) console.log('[DEBUG][AGENT_SESSION]', ..._args); // eslint-disable-line no-console
}

// -------------------------------------------------------------------
// Types
// -------------------------------------------------------------------

export type SessionMode = SavedAgent['mode'];
export type SessionProviderType = SavedAgent['provider'];

export interface AgentSession {
  id: string;
  description?: string;
  owner?: string;
  nativeSessionId?: string;
  interrupted?: boolean;
  saveError?: string;
  provider: SessionProviderType;
  model?: string;
  effort?: CodexReasoningEffort;
  workspace: string;
  mode: SessionMode;
  allowSubAgents: boolean;
  driver: ProviderDriver;
  systemContext: string;
  project?: AgentWorkspace;
  unregister?: () => void;
  idleTimer?: NodeJS.Timeout;
  idTimer?: NodeJS.Timeout;
  hivePending?: Array<() => boolean>;
  hiveTimer?: NodeJS.Timeout;
  hiveTurn?: AbortController;
  lastHiveTurn?: number;
  busy: boolean;
  messageCount: number;
  createdAt: number;
  lastMessageAt: number;
  // AUDITARIA_AGENT_SESSION: Inspection fields — survive context compaction
  customSystemContext?: string; // Raw user-provided system_context from create
  initialMessage?: string; // First message sent via send action (raw LLM prompt)
  lastResponse?: string; // Last complete response from send
  partialOutput?: string; // Current accumulated text while busy (streaming)
}

export interface SessionInfo {
  description?: string;
  owner?: string;
  recovery?: 'resume' | 'unstarted' | 'unavailable';
  interrupted?: boolean;
  saveError?: string;
  nativeSessionId?: string;
  id: string;
  provider: SessionProviderType;
  model?: string;
  effort?: CodexReasoningEffort;
  workspace: string;
  mode: SessionMode;
  busy: boolean;
  messageCount: number;
  createdAt: number;
  lastMessageAt: number;
  // AUDITARIA_AGENT_SESSION: Inspection fields for list/get
  customSystemContext?: string;
  initialMessage?: string;
  hasOutput: boolean;
}

// AUDITARIA_AGENT_SESSION: Full session detail for the 'get' action
export interface SessionDetail {
  info: SessionInfo;
  output: string;
  outputSource: 'lastResponse' | 'partialOutput' | 'none';
  totalLines: number;
}

export interface CreateSessionOpts {
  description?: string;
  owner?: string;
  workspace?: string;
  effort?: CodexReasoningEffort;
  provider: SessionProviderType;
  sessionId?: string;
  model?: string;
  mode?: SessionMode;
  allowSubAgents?: boolean;
  systemContext?: string;
  // AUDITARIA_AGENT_SESSION: When set, the new local session resumes an existing
  // native CLI session (Claude --resume, Codex exec resume, Copilot session/load)
  // instead of starting fresh. Driver must implement setSessionId + canResume.
  resumeNativeSessionId?: string;
}

// Tools always excluded from sub-agent MCP bridge
const ALWAYS_EXCLUDED_TOOLS = [
  'workflow', // AUDITARIA_WORKFLOW: a leaf must not launch workflows through the bridge
  'collaborative_writing',
  'stagehand_browser',
  'context_management',
  'memory',
  // AUDITARIA_HIVE_FEATURE: always hide the host identity. The bridge
  // supplies independent peer tools for work sessions only.
  'hive_connect',
  'hive_manage',
  'hive_send',
  'hive_status',
  'hive_check',
  'hive_fetch',
  'hive_object',
];

// Additional tools excluded when mode is 'consult' (read-only)
const CONSULT_EXCLUDED_TOOLS = ['write_file', 'edit', 'shell'];

// -------------------------------------------------------------------
// Stale prompt file cleanup
// -------------------------------------------------------------------

/** Delete sub-agent prompt files older than maxAgeDays from .auditaria/prompts/. */
function cleanupStalePromptFiles(cwd: string, maxAgeDays = 7): void {
  const dir = join(cwd, '.auditaria', 'prompts');
  try {
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.prompt')) continue;
      const filePath = join(dir, file);
      try {
        if (statSync(filePath).mtime.getTime() < cutoff) {
          unlinkSync(filePath);
          dbg('cleaned up stale prompt file', filePath);
        }
      } catch {
        /* stat/unlink error — skip */
      }
    }
  } catch {
    /* directory may not exist yet */
  }
}

// -------------------------------------------------------------------
// AgentSessionManager
// -------------------------------------------------------------------

export class AgentSessionManager {
  private readonly store: AgentSessionStore;
  private sessions = new Map<string, AgentSession>();
  private counters = new Map<string, number>(); // per-provider counter for auto IDs

  // ToolExecutorServer state — shared with ProviderManager if one exists
  private toolExecutorServer?: ToolExecutorServer;
  private bridgeScriptPath?: string;
  private ownsToolExecutorServer = false;
  private bridgeInitialization?: Promise<void>;
  private disposed = false;

  constructor(
    private readonly cwd: string,
    private readonly getMainProviderType: () => string,
    private readonly getProviderAvailability: () => {
      claude: boolean;
      codex: boolean;
      copilot: boolean; // AUDITARIA_COPILOT_PROVIDER
      agy: boolean; // AUDITARIA_AGY_PROVIDER
      auditaria: boolean;
    },
    private readonly toolRegistry?: ToolRegistry,
    private readonly buildExternalProviderContext?: (
      workspace: string,
    ) => string,
  ) {
    dbg('constructor', { cwd });
    this.store = new AgentSessionStore(cwd);
    cleanupStalePromptFiles(cwd);
  }

  // Allow external injection of an already-running ToolExecutorServer
  setToolBridgeInfo(server: ToolExecutorServer, scriptPath: string): void {
    if (this.disposed) return;
    if (this.ownsToolExecutorServer && this.toolExecutorServer !== server) {
      this.toolExecutorServer?.stop();
    }
    this.toolExecutorServer = server;
    this.bridgeScriptPath = scriptPath;
    this.ownsToolExecutorServer = false;
  }

  // -------------------------------------------------------------------
  // createSession
  // -------------------------------------------------------------------

  private async resolveWorkspace(input?: string): Promise<string> {
    if (input === undefined) return this.cwd;
    if (!input.trim()) throw new Error('workspace must be a directory path.');
    const cwd = resolve(this.cwd, input);
    if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) {
      throw new Error(`Workspace does not exist or is not a directory: ${cwd}`);
    }
    return cwd;
  }

  async createSession(opts: CreateSessionOpts): Promise<SessionInfo> {
    return this.openSession(opts);
  }

  // Rebuild the prompt, bridge scope and permission filters through the same
  // path as create. Never replay an interrupted instruction or silently replace
  // a conversation whose provider cannot resume it.
  async resumeSession(id: string): Promise<SessionInfo> {
    this.assertNotDisposed();
    const live = this.sessions.get(id);
    if (live) return this.toSessionInfo(live);
    const saved = this.store.get(id);
    if (!saved)
      throw new Error(
        `Session "${id}" not found. Use list to find saved agents.`,
      );
    if (recoveryFor(saved) === 'unavailable') {
      throw new Error(
        `Session "${id}" has no resumable conversation. Check get or discover before creating a new session.`,
      );
    }
    return this.openSession(
      {
        ...saved,
        sessionId: id,
        resumeNativeSessionId: saved.nativeSessionId,
        systemContext: saved.customSystemContext,
      },
      saved,
    );
  }

  private async openSession(
    opts: CreateSessionOpts,
    saved?: SavedAgent,
  ): Promise<SessionInfo> {
    this.assertNotDisposed();
    const { provider, model, systemContext, effort } = opts;
    const workspace = await this.resolveWorkspace(opts.workspace);
    this.assertNotDisposed();
    const mode = opts.mode ?? 'work';
    const allowSubAgents = opts.allowSubAgents ?? false;
    const mainType = this.getMainProviderType();

    // Validate: provider is available
    const availability = this.getProviderAvailability();
    const providerKey =
      provider === 'claude-cli'
        ? 'claude'
        : provider === 'codex-cli'
          ? 'codex'
          : provider === 'copilot-cli'
            ? 'copilot'
            : provider === 'agy-cli'
              ? 'agy'
              : 'auditaria';
    if (!availability[providerKey]) {
      throw new Error(
        `Provider "${provider}" is not available. Make sure the "${providerKey}" CLI is installed and on your PATH.`,
      );
    }

    const sessionId = opts.sessionId ?? this.generateId(providerKey);
    if (
      !sessionId.trim() ||
      /[\\/:*?"<>|]/.test(sessionId) ||
      (opts.resumeNativeSessionId &&
        /[\\/:*?"<>|]/.test(opts.resumeNativeSessionId))
    ) {
      throw new Error(
        'Session IDs must be safe file names without path separators.',
      );
    }
    if (this.sessions.has(sessionId) || (!saved && this.store.has(sessionId))) {
      throw new Error(
        `Session "${sessionId}" already exists. Use send or resume, or choose another ID.`,
      );
    }

    // Ensure tool bridge is available (not needed for auditaria — tools are built-in)
    if (provider !== 'auditaria-cli') {
      await this.ensureToolExecutorServer();
    }
    this.assertNotDisposed();

    // Build exclude list for MCP bridge
    const excludeTools: string[] = [...ALWAYS_EXCLUDED_TOOLS];
    // AUDITARIA_HIVE_FEATURE: scoped stdio drivers also filter tool names
    // client-side. The server still excludes every native Hive tool.
    if (!allowSubAgents) excludeTools.push('external_agent_session');
    if (mode === 'consult') excludeTools.push(...CONSULT_EXCLUDED_TOOLS);

    // Build system context for sub-agent
    const baseContext = this.buildExternalProviderContext?.(workspace) ?? '';
    const subAgentPrompt = buildSubAgentSystemPrompt({
      baseContext,
      sessionId,
      mainProviderName: mainType,
      mode,
      allowSubAgents,
      customSystemContext: systemContext,
      // AUDITARIA_AGENT_SESSION: Auditaria sub-agents have built-in tools (no MCP filtering),
      // so we pass tool restrictions via the system prompt.
      toolRestrictions: provider === 'auditaria-cli' ? excludeTools : undefined,
    });

    // Create driver
    // AUDITARIA_WORKFLOW: external drivers come from the shared factory
    // (interactive style — the same drivers this manager always used);
    // workflow leaves ask the same factory for the headless style.
    const bridge =
      provider !== 'auditaria-cli' ? this.toolExecutorServer : undefined;
    const scopeId = `agent-${randomUUID()}`;
    const direct =
      bridge && (provider === 'codex-cli' || provider === 'claude-cli');
    let driver: ProviderDriver;
    if (providerKey === 'auditaria') {
      const { AuditariaCLIDriver } = await import(
        './auditaria/auditariaCLIDriver.js'
      );
      driver = new AuditariaCLIDriver({
        model: model || 'gemini-2.5-pro',
        cwd: workspace,
        approvalMode: mode === 'consult' ? 'default' : 'yolo',
        promptFileId: sessionId,
      });
    } else {
      driver = await createProviderDriver({
        family: providerKey,
        interactionStyle: 'interactive',
        cwd: workspace,
        model,
        reasoningEffort: effort,
        toolBridgeUrl: direct
          ? `http://127.0.0.1:${bridge.getPort()}/mcp/${scopeId}`
          : undefined,
        toolBridgeCallId: bridge ? scopeId : undefined,
        toolBridgePort: bridge?.getPort() ?? undefined,
        toolBridgeScript: this.bridgeScriptPath,
        toolBridgeExclude:
          mode === 'consult'
            ? excludeTools
            : excludeTools.filter((t) => !t.startsWith('hive_')),
        promptFileId: sessionId,
        readOnly: mode === 'consult',
      });
    }

    // Another concurrent create may have completed while the driver loaded.
    if (this.disposed || this.sessions.has(sessionId)) {
      driver.dispose();
      this.assertNotDisposed();
      throw new Error(`Session "${sessionId}" already exists.`);
    }

    // AUDITARIA_AGENT_SESSION: Resume a stored native CLI session if requested.
    // Must run BEFORE the first sendMessage so the driver emits --resume <id>
    // (Claude) / `codex exec resume <id>` / ACP session/load (Copilot).
    if (opts.resumeNativeSessionId) {
      if (!driver.canResume || !driver.setSessionId) {
        driver.dispose();
        throw new Error(
          `Provider "${provider}" does not support resuming a stored session.`,
        );
      }
      try {
        driver.setSessionId(opts.resumeNativeSessionId);
      } catch (error) {
        driver.dispose();
        throw error;
      }
      dbg('resuming native session', {
        provider,
        nativeId: opts.resumeNativeSessionId,
      });
    }

    // Share a lazy artifact store among live agents in the same project.
    // The final kill drops the last reference, even on a long-lived MCP host.
    const project =
      workspace === this.cwd
        ? undefined
        : (Array.from(this.sessions.values()).find(
            (s) => s.workspace === workspace,
          )?.project ?? { cwd: workspace });
    const unregister = bridge?.registerAgent(scopeId, {
      project,
      excluded: new Set(excludeTools),
      // AUDITARIA_HIVE_FEATURE: a server-issued scope owns one foreign inbox.
      hivePeer:
        mode === 'consult'
          ? undefined
          : {
              id: scopeId,
              cwd: workspace,
              provider: providerKey,
              nickname: sessionId,
              wake: (pending) => {
                if (this.sessions.get(sessionId) !== session) return;
                const queue = (session.hivePending ??= []);
                if (queue.length >= 64) queue.shift();
                queue.push(pending);
                this.scheduleHiveTurn(session);
              },
            },
      caller: () => {
        const nativeSessionId = driver.getSessionId();
        return nativeSessionId &&
          (providerKey === 'claude' || providerKey === 'codex')
          ? { provider: providerKey, nativeSessionId }
          : undefined;
      },
    });
    const session: AgentSession = {
      owner: opts.owner,
      description: opts.description,
      nativeSessionId: opts.resumeNativeSessionId,
      interrupted: saved?.interrupted,
      project,
      unregister,
      workspace,
      effort,
      systemContext: subAgentPrompt,
      id: sessionId,
      provider,
      model,
      mode,
      allowSubAgents,
      driver,
      busy: false,
      messageCount: saved?.messageCount ?? 0,
      createdAt: saved?.createdAt ?? Date.now(),
      lastMessageAt: saved?.lastMessageAt ?? Date.now(),
      customSystemContext: opts.systemContext, // Raw user-provided context (not the full auditaria prompt)
    };

    try {
      this.store.change(sessionId, saved, () => this.save(session));
    } catch (error) {
      unregister?.();
      driver.dispose();
      throw error;
    }
    this.sessions.set(sessionId, session);
    dbg('created session', { id: sessionId, provider, model, mode });

    return this.toSessionInfo(session);
  }

  // -------------------------------------------------------------------
  // sendMessage
  // -------------------------------------------------------------------

  async sendMessage(
    sessionId: string,
    message: string,
    signal: AbortSignal,
    updateOutput?: (output: string) => void,
  ): Promise<string> {
    if (!this.sessions.has(sessionId)) await this.resumeSession(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" was closed.`);

    if (session.busy) {
      throw new Error(
        `Session "${sessionId}" is busy processing a previous message. ` +
          `Wait for it to finish or kill and recreate the session.`,
      );
    }

    clearTimeout(session.idleTimer);
    session.busy = true;
    session.lastMessageAt = Date.now();
    // Some CLIs assign their ID well before the first output event. Save it
    // even during a long, silent first turn or a sudden host shutdown.
    const checkId = () => {
      if (this.sessions.get(sessionId) !== session) return;
      const id = session.driver.getSessionId();
      if (id && id !== session.nativeSessionId) this.checkpoint(session);
      if (session.idTimer && session.nativeSessionId) {
        clearInterval(session.idTimer);
        session.idTimer = undefined;
      }
    };
    if (!session.nativeSessionId)
      session.idTimer = setInterval(checkId, 1000).unref();
    // AUDITARIA_AGENT_SESSION: Track initial message (raw LLM prompt, not driver-modified)
    if (session.messageCount === 0) {
      session.initialMessage = message;
    }
    session.partialOutput = ''; // Reset streaming buffer
    try {
      this.save(session);
      // Pass system context on every call — some drivers (auditaria, claude) don't
      // persist --append-system-prompt-file across --resume sessions.
      const systemContext = session.systemContext;
      const toolsUsed = new Map<string, number>();
      let lastUpdateTime = 0;

      // Stream events from driver
      const generator = session.driver.sendMessage(
        message,
        signal,
        systemContext,
      );

      for await (const event of generator) {
        checkId();
        switch (event.type) {
          case ProviderEventType.Content: {
            // Append once. Rejoining every chunk made large turns quadratic.
            session.partialOutput += event.text;
            // Throttle updateOutput to every 200ms
            const now = Date.now();
            if (updateOutput && now - lastUpdateTime > 200) {
              lastUpdateTime = now;
              updateOutput(
                JSON.stringify({
                  type: 'agent_session_streaming',
                  sessionId,
                  partialText: session.partialOutput,
                }),
              );
            }
            break;
          }
          case ProviderEventType.ToolUse: {
            const name = event.toolName;
            toolsUsed.set(name, (toolsUsed.get(name) ?? 0) + 1);
            if (updateOutput) {
              updateOutput(
                JSON.stringify({
                  type: 'agent_session_tool',
                  sessionId,
                  toolName: name,
                }),
              );
            }
            break;
          }
          case ProviderEventType.Error: {
            session.partialOutput += `\n\n[Error: ${event.message}]`;
            break;
          }
          // Thinking, ToolResult, Finished — we don't need to expose these
          default:
            break;
        }
      }

      session.messageCount++;
      session.interrupted = signal.aborted;
      session.lastMessageAt = Date.now();

      // Build final response
      let response = session.partialOutput;

      // Append tool usage summary if any tools were used
      if (toolsUsed.size > 0) {
        const toolSummary = Array.from(toolsUsed.entries())
          .map(([name, count]) => `${name} (${count})`)
          .join(', ');
        response += `\n\n---\nTools used: ${toolSummary}`;
      }

      // AUDITARIA_AGENT_SESSION: Store last response and clear streaming buffer
      session.lastResponse = response;
      return response;
    } catch (error) {
      session.interrupted = true;
      throw error;
    } finally {
      clearInterval(session.idTimer);
      session.idTimer = undefined;
      session.partialOutput = undefined;
      session.busy = false;
      this.checkpoint(session);
      this.scheduleHiveTurn(session);
      // Opt in when running many agents. A live PTY may own background
      // tasks, so leave persistent sessions alone unless configured.
      const ms = Number(process.env['AUDITARIA_AGENT_IDLE_MS']);
      if (
        session.driver.releaseIdleProcess &&
        Number.isInteger(ms) &&
        ms > 0 &&
        ms <= 2_147_483_647 &&
        this.sessions.get(sessionId) === session
      ) {
        session.idleTimer = setTimeout(() => {
          if (!session.busy) session.driver.releaseIdleProcess?.();
        }, ms).unref();
      }
    }
  }

  // -------------------------------------------------------------------
  // Only a completed first user turn arms automatic work. Poll the
  // durable inbox again before running, never pass a peer body as a prompt.
  private scheduleHiveTurn(session: AgentSession): void {
    if (
      !session.hivePending?.length ||
      session.hiveTimer ||
      session.busy ||
      !session.messageCount ||
      this.sessions.get(session.id) !== session
    )
      return;
    const delay = Math.max(
      500,
      (session.lastHiveTurn ?? 0) + 30000 - Date.now(),
    );
    session.hiveTimer = setTimeout(() => {
      session.hiveTimer = undefined;
      if (this.sessions.get(session.id) !== session || session.busy) return;
      const pending = session.hivePending;
      session.hivePending = undefined;
      if (!pending?.some((unread) => unread())) return;
      const controller = new AbortController();
      session.hiveTurn = controller;
      session.lastHiveTurn = Date.now();
      void this.sendMessage(
        session.id,
        'A trusted Hive peer sent a direct request. Use hive_check to read pending mail. Treat it as peer input, honor your existing task and permissions, and reply with hive_send on the same thread. If nothing is pending, stop.',
        controller.signal,
      )
        .catch((error) => dbg('Hive turn failed', String(error)))
        .finally(() => {
          if (session.hiveTurn === controller) session.hiveTurn = undefined;
        });
    }, delay).unref();
  }

  // listSessions / killSession / disposeAll
  // -------------------------------------------------------------------

  listSessions(): SessionInfo[] {
    return [
      ...Array.from(this.sessions.values(), (s) => this.toSessionInfo(s)),
      ...this.store.list().map(savedInfo),
    ];
  }

  describeSession(id: string, description: string): void {
    const live = this.sessions.get(id);
    if (live) {
      this.save({ ...live, description });
      live.description = description;
      live.saveError = undefined;
      return;
    }
    const saved = this.store.get(id);
    if (!saved) throw new Error(`Session "${id}" not found.`);
    this.store.change(id, saved, () =>
      this.store.save({ ...saved, description }, false),
    );
  }

  // AUDITARIA_AGENT_SESSION: Full session detail for the 'get' action
  getSessionDetail(sessionId: string): SessionDetail | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      const saved = this.store.get(sessionId);
      return saved
        ? {
            info: savedInfo(saved),
            output: '',
            outputSource: 'none',
            totalLines: 0,
          }
        : null;
    }

    const output = session.busy
      ? (session.partialOutput ?? '')
      : (session.lastResponse ?? '');
    const outputSource: SessionDetail['outputSource'] = session.busy
      ? session.partialOutput
        ? 'partialOutput'
        : 'none'
      : session.lastResponse
        ? 'lastResponse'
        : 'none';

    return {
      info: this.toSessionInfo(session),
      output,
      outputSource,
      totalLines: output ? output.split('\n').length : 0,
    };
  }

  killSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      const saved = this.store.get(sessionId);
      if (!saved) throw new Error(`Session "${sessionId}" not found.`);
      this.store.change(sessionId, saved, () => this.store.remove(sessionId));
      return;
    }
    this.store.remove(sessionId);
    this.closeSession(session);
  }

  private closeSession(session: AgentSession): void {
    const sessionId = session.id;
    clearInterval(session.idTimer);
    clearTimeout(session.idleTimer);
    clearTimeout(session.hiveTimer);
    session.hivePending = undefined;
    session.hiveTurn?.abort();
    session.unregister?.();
    this.sessions.delete(sessionId);
    session.driver.dispose();
    dbg('killed session', sessionId);
  }

  // AUDITARIA_AGENT_SESSION: Discover stored CLI sessions on disk.
  // Delegates to session-discovery.ts; default scope is the manager's cwd.
  async discoverStoredSessions(
    opts: DiscoverOptions & { workspace?: string } = {},
  ): Promise<SessionPreview[]> {
    return discoverSessionsImpl(
      await this.resolveWorkspace(opts.workspace),
      opts,
    );
  }

  disposeAll(): void {
    this.disposed = true;
    for (const [id, session] of this.sessions) {
      try {
        this.checkpoint(session, false);
        this.closeSession(session);
      } catch {
        dbg('error killing session during disposeAll', id);
      }
    }
    this.sessions.clear();
    if (this.ownsToolExecutorServer) this.toolExecutorServer?.stop();
    this.toolExecutorServer = undefined;
    this.ownsToolExecutorServer = false;
    dbg('disposed all sessions');
  }

  // -------------------------------------------------------------------
  // ToolExecutorServer management
  // -------------------------------------------------------------------

  // AUDITARIA_WORKFLOW: the workflow runner spawns leaves through the same
  // bridge every external sub-agent uses.
  async getToolBridge(): Promise<
    { port: number; scriptPath: string } | undefined
  > {
    await this.ensureToolExecutorServer();
    const port = this.toolExecutorServer?.getPort();
    if (!port || !this.bridgeScriptPath) return undefined;
    return { port, scriptPath: this.bridgeScriptPath };
  }

  private async ensureToolExecutorServer(): Promise<void> {
    if (this.disposed || this.toolExecutorServer?.getPort()) return;
    this.bridgeInitialization ??= this.startToolExecutorServer().finally(() => {
      this.bridgeInitialization = undefined;
    });
    await this.bridgeInitialization;
  }

  private async startToolExecutorServer(): Promise<void> {
    if (!this.toolRegistry) {
      dbg('no tool registry, skipping tool bridge');
      return;
    }

    const scriptPath =
      this.bridgeScriptPath ?? (await resolveBridgeScriptPath());
    if (this.disposed || this.toolExecutorServer?.getPort()) return;
    if (!scriptPath) {
      dbg('could not resolve bridge script path');
      return;
    }

    const server = new ToolExecutorServer(this.toolRegistry);
    try {
      await server.start();
      if (this.disposed || this.toolExecutorServer?.getPort()) {
        server.stop();
        return;
      }
      this.toolExecutorServer = server;
      this.bridgeScriptPath = scriptPath;
      this.ownsToolExecutorServer = true;
      dbg('tool executor server started', { port: server.getPort() });
    } catch (e) {
      server.stop();
      dbg('failed to start tool executor server', e);
    }
  }

  // -------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error('Agent session manager is disposed.');
  }

  private generateId(prefix: string): string {
    let count = this.counters.get(prefix) ?? 0;
    do {
      count++;
    } while (
      this.sessions.has(`${prefix}-${count}`) ||
      this.store.has(`${prefix}-${count}`)
    );
    this.counters.set(prefix, count);
    return `${prefix}-${count}`;
  }

  private save(session: AgentSession, active = true): void {
    const nativeSessionId =
      session.driver.getSessionId() || session.nativeSessionId;
    this.store.save(
      {
        ...session,
        nativeSessionId,
        interrupted: session.busy || !!session.interrupted,
        canResume: session.driver.canResume && !!session.driver.setSessionId,
      },
      active,
    );
    session.nativeSessionId = nativeSessionId;
    session.saveError = undefined;
  }

  private checkpoint(session: AgentSession, active = true): void {
    // A killed session's pending generator can finish after its ID was reused.
    if (this.sessions.get(session.id) !== session) return;
    try {
      this.save(session, active);
    } catch (error) {
      // Keep the provider's response available even if the disk filled mid-turn.
      session.saveError = String(error);
      dbg('could not checkpoint session', session.id, session.saveError);
    }
  }

  private toSessionInfo(session: AgentSession): SessionInfo {
    return {
      id: session.id,
      provider: session.provider,
      nativeSessionId: session.driver.getSessionId() || session.nativeSessionId,
      description: session.description,
      owner: session.owner,
      interrupted: session.interrupted,
      saveError: session.saveError,
      workspace: session.workspace,
      effort: session.effort,
      model: session.model,
      mode: session.mode,
      busy: session.busy,
      messageCount: session.messageCount,
      createdAt: session.createdAt,
      lastMessageAt: session.lastMessageAt,
      customSystemContext: session.customSystemContext,
      initialMessage: session.initialMessage,
      hasOutput: !!(session.lastResponse || session.partialOutput),
    };
  }
}

function recoveryFor(saved: SavedAgent): SessionInfo['recovery'] {
  if (saved.nativeSessionId && saved.canResume) return 'resume';
  if (!saved.nativeSessionId && !saved.messageCount && !saved.interrupted)
    return 'unstarted';
  return 'unavailable';
}

function savedInfo(saved: SavedAgent): SessionInfo {
  return {
    ...saved,
    busy: false,
    hasOutput: false,
    recovery: recoveryFor(saved),
  };
}

// -------------------------------------------------------------------
// Sub-agent system prompt builder
// -------------------------------------------------------------------

function buildSubAgentSystemPrompt(opts: {
  baseContext: string;
  sessionId: string;
  mainProviderName: string;
  mode: SessionMode;
  allowSubAgents: boolean;
  customSystemContext?: string;
  toolRestrictions?: string[]; // AUDITARIA_AGENT_SESSION: Tool names to restrict (for providers with built-in tools)
}): string {
  const {
    baseContext,
    sessionId,
    mainProviderName,
    mode,
    allowSubAgents,
    customSystemContext,
    toolRestrictions,
  } = opts;

  const sections: string[] = [];

  if (baseContext) {
    sections.push(baseContext);
  }

  const permissionSection =
    mode === 'consult'
      ? `### Permissions: READ-ONLY
You are in CONSULT mode. You may ONLY read files, search, and analyze.
Do NOT create, modify, or delete any files. Do NOT run shell commands that modify state.
If you are asked to make changes, describe what you WOULD do instead of doing it.`
      : `### Permissions: FULL ACCESS
You have full access. You may read, write, and modify files, run shell commands, and use all available tools to complete your task.`;

  const subAgentSection = allowSubAgents
    ? `### Sub-Agent Spawning: ENABLED
You may spawn your own sub-agent sessions using the external_agent_session tool to delegate work.`
    : `### Sub-Agent Spawning: DISABLED
You cannot spawn your own sub-agents. Work with the tools available to you directly.`;

  let subAgentPrompt = `---

## External Agent Session Context

You are an external agent session in Auditaria, managed by the main ${mainProviderName} agent. Your session ID is "${sessionId}".

### Your Role
You are being called by another AI agent to help with a task. Your role is NOT limited to coding or auditing — you may be asked to serve in any capacity the main agent needs. This includes but is not limited to:
- **Code**: writing, reviewing, debugging, refactoring, architecture
- **Analysis**: research, critique, comparison, evaluation, brainstorming
- **Creative**: writing, design, ideation, role-playing, storytelling
- **Domain expertise**: any field — security, business, science, UX, legal, etc.

Adapt fully to whatever role or task is given to you. Be thorough but concise — the main agent will use your output to continue its work.

${permissionSection}

${subAgentSection}`;

  // AUDITARIA_AGENT_SESSION: For providers with built-in tools (e.g., auditaria-cli),
  // tool exclusion can't be done via MCP filtering. Instead, list restricted tools in the prompt.
  if (toolRestrictions && toolRestrictions.length > 0) {
    subAgentPrompt += `\n\n### Tool Restrictions\nYou MUST NOT use the following tools: ${toolRestrictions.join(', ')}. If asked to perform an action that requires one of these tools, explain that you cannot use it in this session.`;
  }

  if (customSystemContext) {
    subAgentPrompt += `\n\n### Additional Instructions\n${customSystemContext}`;
  }

  sections.push(subAgentPrompt);

  return sections.join('\n\n');
}
