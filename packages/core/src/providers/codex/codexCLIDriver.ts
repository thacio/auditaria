/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_CODEX_PROVIDER: CLI-based driver spawning codex subprocess

import {
  resolveSpawnSpec,
  spawnWithoutShell,
} from '../../utils/resolveExecutable.js'; // AUDITARIA_PROVIDER_AVAILABILITY
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  writeFileSync,
  readFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { Readable } from 'node:stream';
import type {
  ProviderDriver,
  ProviderEvent,
  AttachmentFile,
} from '../types.js';
import {
  ProviderEventType,
  clampCodexReasoningEffortForModel,
} from '../types.js';
import { killProcessGroup } from '../../utils/process-utils.js';
import {
  trackChildProcess,
  untrackChildProcess,
} from '../../utils/child-process-tracker.js';
import type {
  CodexStreamMessage,
  CodexItemEvent,
  CodexTurnEvent,
  CodexThreadEvent,
  CodexDriverConfig,
  CodexItem,
} from './types.js';
import { buildCodexMcpArgs } from './codexMcpConfig.js';

const DEBUG = false; // AUDITARIA_CODEX_PROVIDER: Debug logging disabled
function dbg(...args: unknown[]) {
  if (DEBUG) console.log('[CODEX_DRIVER]', ...args); // eslint-disable-line no-console
}

// AUDITARIA_CODEX_PROVIDER: Known non-fatal Codex CLI warnings to suppress from error display
const SUPPRESSED_WARNING_PATTERNS = [
  'Under-development features enabled',
  'suppress_unstable_features_warning',
];

// AUDITARIA_CODEX_PROVIDER: Coerce any value to string (Codex items may contain objects)
function toStr(val: unknown): string {
  if (typeof val === 'string') return val;
  if (val == null) return '';
  return JSON.stringify(val);
}

// AUDITARIA_CODEX_PROVIDER: Markers for MCP config injection in ~/.codex/config.toml
const MCP_MARKER_START = '# AUDITARIA_MCP_START';
const MCP_MARKER_END = '# AUDITARIA_MCP_END';

// AUDITARIA_CODEX_PROVIDER: Quote paths for shell invocation on Windows (unquoted spaces split args)
function shellQuote(p: string): string {
  return p.includes(' ') ? `"${p}"` : p;
}

function getShellOption(): boolean | string {
  return process.platform === 'win32' ? 'powershell.exe' : true;
}

function canSpawnWithoutShell(name: string): boolean {
  return resolveSpawnSpec(name) !== undefined;
}

export class CodexCLIDriver implements ProviderDriver {
  private threadId: string | undefined;
  private activeProcess: ChildProcess | null = null;
  private expectingCompactionSummary = false;
  /** Track accumulated text length per item ID for delta computation */
  private lastEmittedLength = new Map<string, number>();
  private currentPromptFilePath: string | null = null; // AUDITARIA_AGENT_SESSION: tracks prompt file for rename/cleanup
  /** Whether we've injected MCP config into ~/.codex/config.toml */
  private mcpConfigInjected = false;

  constructor(private readonly config: CodexDriverConfig) {
    dbg('constructor', { model: config.model, cwd: config.cwd });
  }

  async *sendMessage(
    prompt: string,
    signal: AbortSignal,
    systemContext?: string,
    attachmentFiles?: AttachmentFile[], // AUDITARIA_ATTACHMENTS: Image temp files
  ): AsyncGenerator<ProviderEvent> {
    const args = this.buildArgs();

    // AUDITARIA_CODEX_PROVIDER: Write system context to instructions file, pass via -c flag
    if (systemContext) {
      const filePath = this.writeInstructionsFile(systemContext);
      // AUDITARIA_PROVIDER_AVAILABILITY: without a shell the argument reaches
      // Codex verbatim (an unquoted path is not valid TOML, so Codex keeps it
      // as a literal string); the shell fallback still needs the quotes.
      args.push(
        '-c',
        `model_instructions_file=${canSpawnWithoutShell('codex') ? filePath : shellQuote(filePath)}`,
      );
    }

    // AUDITARIA_ATTACHMENTS: Pass image attachments via -i flags
    if (attachmentFiles?.length) {
      for (const f of attachmentFiles) {
        args.push('-i', f.filePath);
      }
    }

    dbg('sendMessage', {
      argsCount: args.length,
      promptLen: prompt.length,
      hasSystemContext: !!systemContext,
      imageCount: attachmentFiles?.length || 0,
    });

    const spawnOptions = {
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      cwd: this.config.cwd,
      // AUDITARIA_AGENT_SESSION: Custom CODEX_HOME env for concurrent session isolation
      ...(this.config.codexConfigHome && {
        env: { ...process.env, CODEX_HOME: this.config.codexConfigHome },
      }),
    };
    // AUDITARIA_PROVIDER_AVAILABILITY: spawn the resolved target directly
    // (no PowerShell — blocked on some corporate PCs); shell only as fallback.
    const mcpArgs = buildCodexMcpArgs(this.config);
    const directArgs = mcpArgs.length
      ? [...args, ...mcpArgs, '-c', 'tool_output_token_limit=10000']
      : args;
    let proc = spawnWithoutShell('codex', directArgs, spawnOptions);
    if (!proc) {
      // Shell fallback uses the file because shells can strip TOML quotes.
      if (this.config.toolBridgeUrl) {
        // Never write a session-scoped bridge into the shared config.
        args.push(
          ...buildCodexMcpArgs({
            toolBridgeUrl: this.config.toolBridgeUrl,
            codexConfigHome: this.config.codexConfigHome,
          }),
        );
      } else {
        this.injectMcpConfig();
      }
      proc = spawn('codex', args, {
        ...spawnOptions,
        shell: getShellOption(),
      });
    }
    this.activeProcess = proc;
    const spawnedPid = proc.pid;
    if (spawnedPid) trackChildProcess(spawnedPid);
    dbg('spawned', { pid: spawnedPid });

    // Pipe prompt through stdin (same Windows safety as Claude driver)
    proc.stdin?.write(prompt);
    proc.stdin?.end();

    proc.on('error', (err) => {
      dbg('proc error event', err);
    });

    // Handle abort — use killProcessGroup for proper Windows process tree termination
    const abortHandler = () => {
      dbg('abort handler triggered');
      if (proc.pid) {
        void killProcessGroup({ pid: proc.pid, escalate: true });
      }
    };
    signal.addEventListener('abort', abortHandler, { once: true });

    try {
      yield* this.readStream(proc, signal);
    } catch (e) {
      dbg('sendMessage ERROR', e);
      throw e;
    } finally {
      signal.removeEventListener('abort', abortHandler);
      this.activeProcess = null;
      if (spawnedPid) untrackChildProcess(spawnedPid);
      this.lastEmittedLength.clear();
      dbg('sendMessage FINALLY');
    }
  }

  async interrupt(): Promise<void> {
    if (this.activeProcess?.pid) {
      await killProcessGroup({ pid: this.activeProcess.pid, escalate: true });
    }
  }

  getSessionId(): string | undefined {
    return this.threadId;
  }

  // AUDITARIA_SESSION_MANAGEMENT: Set native session ID for cross-context resume
  setSessionId(id: string): void {
    this.threadId = id;
  }
  readonly canResume = true;

  resetSession(): void {
    this.threadId = undefined;
    this.expectingCompactionSummary = false;
  }

  dispose(): void {
    if (this.activeProcess?.pid) {
      void killProcessGroup({ pid: this.activeProcess.pid, escalate: true });
    }
    this.activeProcess = null;
    this.expectingCompactionSummary = false;
    this.lastEmittedLength.clear();
    this.removeMcpConfig(); // AUDITARIA_CODEX_PROVIDER: Clean up injected MCP config
    // AUDITARIA_AGENT_SESSION: Clean up isolated prompt file for sub-agents
    if (this.currentPromptFilePath) {
      try {
        unlinkSync(this.currentPromptFilePath);
      } catch {
        /* ignore */
      }
      this.currentPromptFilePath = null;
    }
  }

  private buildArgs(): string[] {
    const args: string[] = [];
    // AUDITARIA_AGENT_SESSION: an omitted effort inherits the CLI's own settings.
    const effectiveReasoningEffort = this.config.reasoningEffort
      ? clampCodexReasoningEffortForModel(
          this.config.model,
          this.config.reasoningEffort,
        )
      : undefined;

    if (this.threadId) {
      // Resume: `codex exec [OPTIONS] resume [OPTIONS] <SESSION_ID>`
      // Prompt is piped via stdin (Codex reads from stdin when no PROMPT arg given).
      // AUDITARIA_CODEX_PROVIDER: Pass sandbox as an `exec` option before `resume`,
      // so it applies to resumed turns on Codex CLI versions where `resume` itself
      // rejects `-s/--sandbox`.
      // AUDITARIA_AGENT_SESSION: Configurable sandbox mode (default: danger-full-access)
      const sandbox = this.config.sandboxMode || 'danger-full-access';
      args.push('exec', '--json');
      args.push('-s', sandbox, 'resume', '--skip-git-repo-check');
      // AUDITARIA_CODEX_PROVIDER: Resume accepts its own -m/-c options.
      // Put these AFTER `resume` so they override ~/.codex/config.toml for resumed turns.
      if (this.config.model) {
        args.push('-m', this.config.model);
      }
      if (effectiveReasoningEffort) {
        args.push('-c', `model_reasoning_effort=${effectiveReasoningEffort}`);
      }
      args.push(this.threadId);
    } else {
      // New session: Use danger-full-access for file operations
      // AUDITARIA_CODEX_PROVIDER: workspace-write (used by --full-auto) refuses file writes.
      // danger-full-access is required for Codex to create/edit/delete files.
      // Prompt is piped via stdin (Codex reads from stdin when no PROMPT arg given).
      args.push('exec', '--json');
      if (this.config.model) {
        args.push('-m', this.config.model);
      }
      if (effectiveReasoningEffort) {
        args.push('-c', `model_reasoning_effort=${effectiveReasoningEffort}`);
      }
      // AUDITARIA_AGENT_SESSION: Configurable sandbox mode (default: danger-full-access)
      const sandboxNew = this.config.sandboxMode || 'danger-full-access';
      args.push('-s', sandboxNew, '--skip-git-repo-check');
    }

    return args;
  }

  // AUDITARIA_CODEX_PROVIDER: Write system context to file.
  // When promptFileId is set (sub-agents), writes to .auditaria/prompts/{id}.prompt for isolation.
  // Once a real thread ID is available, switches the filename to it (globally unique).
  // When not set (main provider), writes to .auditaria/.codex-instructions (unchanged behavior).
  private writeInstructionsFile(content: string): string {
    if (!this.config.promptFileId) {
      // Main provider — unchanged behavior
      const dir = join(this.config.cwd, '.auditaria');
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, '.codex-instructions');
      writeFileSync(filePath, content, 'utf-8');
      dbg('wrote instructions file', {
        path: filePath,
        length: content.length,
      });
      return filePath;
    }

    // Sub-agent — use real thread ID if available, otherwise short promptFileId
    const dir = join(this.config.cwd, '.auditaria', 'prompts');
    mkdirSync(dir, { recursive: true });
    const filename = `${this.threadId ?? this.config.promptFileId}.prompt`;
    const filePath = join(dir, filename);

    // If thread ID just became available, clean up old file with short ID
    if (
      this.threadId &&
      this.currentPromptFilePath &&
      this.currentPromptFilePath !== filePath
    ) {
      try {
        unlinkSync(this.currentPromptFilePath);
      } catch {
        /* ignore */
      }
      dbg('renamed prompt file', {
        from: this.currentPromptFilePath,
        to: filePath,
      });
    }

    writeFileSync(filePath, content, 'utf-8');
    this.currentPromptFilePath = filePath;
    dbg('wrote instructions file', { path: filePath, length: content.length });
    return filePath;
  }

  // AUDITARIA_CODEX_PROVIDER: Inject MCP server config into ~/.codex/config.toml.
  // We write directly to the config file because shell invocation on Windows
  // can mangle double quotes in -c flag values, breaking TOML array syntax.
  // Uses markers so we can cleanly remove our block on dispose().
  private injectMcpConfig(): void {
    if (this.mcpConfigInjected) return; // Already injected

    const hasBridge =
      this.config.toolBridgePort && this.config.toolBridgeScript;
    const hasUserServers =
      this.config.mcpServers && Object.keys(this.config.mcpServers).length > 0;
    if (!hasBridge && !hasUserServers) return; // Nothing to inject

    const configPath = this.getCodexConfigPath();
    let existing = '';
    try {
      if (existsSync(configPath)) {
        existing = readFileSync(configPath, 'utf-8');
      }
    } catch {
      dbg('could not read existing config.toml');
    }

    // Strip any previous injection (stale from crashed session)
    const cleaned = existing.replace(
      new RegExp(`\\n?${MCP_MARKER_START}[\\s\\S]*?${MCP_MARKER_END}\\n?`, 'g'),
      '',
    );

    // Build two TOML blocks:
    // 1. Top-level keys (must come before any [section] in TOML) — prepended
    // 2. MCP [mcp_servers.*] sections — appended
    // Both wrapped with markers so cleanup can strip them cleanly.
    const topBlock = [
      MCP_MARKER_START,
      'tool_output_token_limit = 10000',
      MCP_MARKER_END,
    ].join('\n');

    const mcpLines: string[] = [];
    mcpLines.push(MCP_MARKER_START);

    if (hasBridge) {
      const nodePath = process.execPath.replace(/\\/g, '/');
      const bridgePath = this.config.toolBridgeScript!.replace(/\\/g, '/');
      // AUDITARIA_AGENT_SESSION: Build args with optional --exclude flags
      const bridgeArgs = [
        `"${bridgePath}"`,
        `"--port"`,
        `"${this.config.toolBridgePort}"`,
      ];
      for (const name of this.config.toolBridgeExclude ?? []) {
        bridgeArgs.push(`"--exclude"`, `"${name}"`);
      }
      // AUDITARIA_WORKFLOW: per-call StructuredOutput schema correlation
      if (this.config.toolBridgeCallId) {
        bridgeArgs.push(`"--call-id"`, `"${this.config.toolBridgeCallId}"`);
      }
      mcpLines.push('[mcp_servers.auditaria-tools]');
      mcpLines.push(`command = "${nodePath}"`);
      mcpLines.push(`args = [${bridgeArgs.join(', ')}]`);
    }

    const servers = this.config.mcpServers;
    for (const [name, server] of Object.entries(servers || {})) {
      if (server.command) {
        mcpLines.push(`[mcp_servers.${name}]`);
        mcpLines.push(`command = "${server.command.replace(/\\/g, '/')}"`);
        if (server.args?.length) {
          const argsToml = server.args
            .map((a) => `"${a.replace(/\\/g, '/')}"`)
            .join(', ');
          mcpLines.push(`args = [${argsToml}]`);
        }
      }
    }

    mcpLines.push(MCP_MARKER_END);

    // AUDITARIA_AGENT_SESSION: Ensure config directory exists (custom or default ~/.codex/)
    const configDir = this.config.codexConfigHome || join(homedir(), '.codex');
    mkdirSync(configDir, { recursive: true });

    // Prepend top-level keys, then user's config, then MCP sections at the end
    writeFileSync(
      configPath,
      topBlock + '\n' + cleaned + '\n' + mcpLines.join('\n') + '\n',
    );
    this.mcpConfigInjected = true;
    dbg('injected MCP config into', configPath);
  }

  // AUDITARIA_CODEX_PROVIDER: Remove injected MCP config block from ~/.codex/config.toml
  private removeMcpConfig(): void {
    if (!this.mcpConfigInjected) return;

    try {
      const configPath = this.getCodexConfigPath();
      if (existsSync(configPath)) {
        const content = readFileSync(configPath, 'utf-8');
        const cleaned = content.replace(
          new RegExp(
            `\\n?${MCP_MARKER_START}[\\s\\S]*?${MCP_MARKER_END}\\n?`,
            'g',
          ),
          '',
        );
        writeFileSync(configPath, cleaned);
        dbg('removed MCP config from', configPath);
      }
    } catch {
      dbg('could not clean up MCP config');
    }
    this.mcpConfigInjected = false;
  }

  private getCodexConfigPath(): string {
    // AUDITARIA_AGENT_SESSION: Support custom config home for concurrent session isolation
    if (this.config.codexConfigHome) {
      return join(this.config.codexConfigHome, 'config.toml');
    }
    return join(homedir(), '.codex', 'config.toml');
  }

  private async *readStream(
    proc: ChildProcess,
    signal: AbortSignal,
  ): AsyncGenerator<ProviderEvent> {
    if (!proc.stdout) {
      dbg('NO stdout!');
      yield {
        type: ProviderEventType.Error,
        message: 'Codex CLI: no stdout stream available',
      };
      return;
    }
    dbg('readStream starting, stdout available');

    const stdout: Readable = proc.stdout;
    const rl = createInterface({ input: stdout });
    const lines: string[] = [];
    let done = false;
    let resolveWait: (() => void) | null = null;

    rl.on('line', (line) => {
      dbg('raw line received', line.slice(0, 120));
      lines.push(line);
      resolveWait?.();
    });

    rl.on('close', () => {
      dbg('readline closed');
      done = true;
      resolveWait?.();
    });

    // Collect stderr for error reporting
    let stderrData = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      dbg('stderr:', text.trim());
      stderrData += text;
    });

    try {
      while (!done || lines.length > 0) {
        if (signal.aborted) {
          dbg('signal aborted in readStream loop');
          return;
        }

        if (lines.length === 0 && !done) {
          dbg('waiting for more lines...');
          await new Promise<void>((resolve) => {
            resolveWait = resolve;
          });
          continue;
        }

        const line = lines.shift();
        if (!line) continue;

        let message: CodexStreamMessage;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!isStreamMessage(parsed)) {
            dbg('skipping non-message line:', line.slice(0, 80));
            continue;
          }
          message = parsed;
        } catch {
          dbg('skipping non-JSON line:', line.slice(0, 80));
          continue;
        }

        dbg('parsed message type:', message.type);
        yield* this.processEvent(message);
      }

      // Check exit code
      const exitCode = await new Promise<number | null>((resolve) => {
        if (proc.exitCode !== null) {
          resolve(proc.exitCode);
        } else {
          proc.on('exit', (code) => resolve(code));
        }
      });
      dbg('exit code:', exitCode);

      if (exitCode && exitCode !== 0) {
        // AUDITARIA_CODEX_PROVIDER: Filter suppressed warnings from stderr before reporting
        const filteredStderr = stderrData
          .split('\n')
          .filter(
            (line) =>
              !SUPPRESSED_WARNING_PATTERNS.some((p) => line.includes(p)),
          )
          .join('\n')
          .trim();
        yield {
          type: ProviderEventType.Error,
          message: `Codex CLI exited with code ${exitCode}${filteredStderr ? `: ${filteredStderr}` : ''}`,
        };
      }

      yield { type: ProviderEventType.Finished };
    } finally {
      rl.close();
      dbg('readStream FINALLY');
    }
  }

  private *processEvent(message: CodexStreamMessage): Generator<ProviderEvent> {
    // Thread started — capture thread_id for session resume
    if (isThreadEvent(message)) {
      this.threadId = message.thread_id;
      dbg('thread started, id:', this.threadId);
      return;
    }

    // Turn lifecycle events
    if (isTurnEvent(message) && message.type === 'turn.completed') {
      const turnMsg = message;
      dbg('turn completed', { usage: turnMsg.usage });

      // AUDITARIA_CODEX_PROVIDER: Read session JSONL for accurate per-turn token count.
      // The stdout turn.completed only has cumulative values. The session file has
      // last_token_usage with per-turn breakdown including reasoning_output_tokens.
      const contextTokensUsed = this.readSessionTokenUsage();

      if (turnMsg.usage) {
        yield {
          type: ProviderEventType.Finished,
          usage: {
            inputTokens: turnMsg.usage.input_tokens,
            outputTokens: turnMsg.usage.output_tokens,
          },
          contextTokensUsed,
        };
      } else {
        yield {
          type: ProviderEventType.Finished,
          contextTokensUsed,
        };
      }
      return;
    }

    if (isTurnEvent(message) && message.type === 'turn.failed') {
      const turnMsg = message;
      dbg('turn failed', { error: turnMsg.error });
      yield {
        type: ProviderEventType.Error,
        message: turnMsg.error || 'Codex turn failed',
      };
      return;
    }

    if (message.type === 'turn.started') {
      return; // No-op, just informational
    }

    // Item lifecycle events
    if (isItemEvent(message)) {
      yield* this.processItemEvent(message);
      return;
    }

    dbg('unknown event type:', message.type);
  }

  private *processItemEvent(event: CodexItemEvent): Generator<ProviderEvent> {
    const item = event.item;
    if (!item) return;

    switch (item.type) {
      case 'agent_message':
        yield* this.processAgentMessage(event, item);
        break;
      case 'reasoning':
        yield* this.processReasoning(event, item);
        break;
      case 'command_execution':
        yield* this.processCommandExecution(event, item);
        break;
      case 'file_change':
        yield* this.processFileChange(event, item);
        break;
      case 'mcp_tool_call':
        yield* this.processMcpToolCall(event, item);
        break;
      case 'contextCompaction':
        yield* this.processContextCompaction(event);
        break;
      case 'error':
        if (event.type === 'item.completed' || event.type === 'item.started') {
          // AUDITARIA_CODEX_PROVIDER: Suppress known non-fatal warnings
          const isSuppressed = SUPPRESSED_WARNING_PATTERNS.some((p) =>
            item.message?.includes(p),
          );
          if (!isSuppressed) {
            yield {
              type: ProviderEventType.Error,
              message: item.message,
            };
          } else {
            dbg('suppressed warning:', item.message?.slice(0, 80));
          }
        }
        break;
      // web_search, todo_list — no ProviderEvent mapping needed
      default:
        break; // todo_list, contextCompaction, error… handled elsewhere or ignored
    }
  }

  private *processAgentMessage(
    event: CodexItemEvent,
    item: CodexItem & { type: 'agent_message' },
  ): Generator<ProviderEvent> {
    // AUDITARIA_CODEX_PROVIDER: After compaction, check if this is a summary
    const text = toStr(item.text);
    if (
      this.expectingCompactionSummary &&
      event.type === 'item.completed' &&
      text
    ) {
      this.expectingCompactionSummary = false;
      dbg('captured compaction summary', { length: text.length });
      yield {
        type: ProviderEventType.CompactionSummary,
        summary: text,
      };
      // Also emit as Content so the UI shows it
    }

    if (event.type === 'item.updated' || event.type === 'item.completed') {
      const delta = this.computeTextDelta(item.id, text);
      if (delta) {
        yield {
          type: ProviderEventType.Content,
          text: delta,
        };
      }
    }
  }

  private *processReasoning(
    event: CodexItemEvent,
    item: CodexItem & { type: 'reasoning' },
  ): Generator<ProviderEvent> {
    if (event.type === 'item.updated' || event.type === 'item.completed') {
      const text = toStr(item.text) || toStr(item.summary);
      const delta = this.computeTextDelta(item.id, text);
      if (delta) {
        yield {
          type: ProviderEventType.Thinking,
          text: delta,
        };
      }
    }
  }

  private *processCommandExecution(
    event: CodexItemEvent,
    item: CodexItem & { type: 'command_execution' },
  ): Generator<ProviderEvent> {
    if (event.type === 'item.started') {
      yield {
        type: ProviderEventType.ToolUse,
        toolName: 'command_execution',
        toolId: `codex-${item.id}`,
        input: {
          command: item.command,
          ...(item.cwd && { cwd: item.cwd }),
        },
      };
    } else if (event.type === 'item.completed') {
      const output = toStr(item.aggregated_output);
      const exitInfo =
        item.exit_code !== undefined ? ` (exit code: ${item.exit_code})` : '';
      yield {
        type: ProviderEventType.ToolResult,
        toolId: `codex-${item.id}`,
        output: output + exitInfo,
        isError: item.exit_code !== undefined && item.exit_code !== 0,
      };
    }
  }

  private *processFileChange(
    event: CodexItemEvent,
    item: CodexItem & { type: 'file_change' },
  ): Generator<ProviderEvent> {
    if (event.type === 'item.started') {
      const paths = item.changes?.map((c) => c.path).join(', ') || 'unknown';
      yield {
        type: ProviderEventType.ToolUse,
        toolName: 'file_change',
        toolId: `codex-${item.id}`,
        input: { paths, changes: item.changes },
      };
    } else if (event.type === 'item.completed') {
      yield {
        type: ProviderEventType.ToolResult,
        toolId: `codex-${item.id}`,
        output: `File changes: ${item.status}`,
      };
    }
  }

  private *processMcpToolCall(
    event: CodexItemEvent,
    item: CodexItem & { type: 'mcp_tool_call' },
  ): Generator<ProviderEvent> {
    if (event.type === 'item.started') {
      yield {
        type: ProviderEventType.ToolUse,
        toolName: `mcp__${item.server}__${item.tool}`,
        toolId: `codex-${item.id}`,
        input: item.arguments || {},
      };
    } else if (event.type === 'item.completed') {
      yield {
        type: ProviderEventType.ToolResult,
        toolId: `codex-${item.id}`,
        output:
          toStr(item.result) ||
          toStr(item.error) ||
          `MCP tool ${item.tool}: ${item.status}`,
        isError: !!item.error,
      };
    }
  }

  private *processContextCompaction(
    event: CodexItemEvent,
  ): Generator<ProviderEvent> {
    if (event.type === 'item.completed') {
      dbg('contextCompaction detected');
      yield {
        type: ProviderEventType.Compacted,
        preTokens: 0, // Codex doesn't report pre-compaction tokens
        trigger: 'auto' as const,
      };
      this.expectingCompactionSummary = true;
    }
  }

  // AUDITARIA_CODEX_PROVIDER: Read session JSONL for accurate per-turn token usage.
  // Returns context_used = last_input + last_output - last_reasoning (tokens that
  // persist in context; reasoning is ephemeral and discarded between turns).
  private readSessionTokenUsage(): number | undefined {
    if (!this.threadId) return undefined;

    try {
      // Session files: ~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<threadId>.jsonl
      const sessionsDir = join(homedir(), '.codex', 'sessions');
      const sessionFile = this.findSessionFile(sessionsDir, this.threadId);
      if (!sessionFile) {
        dbg('session file not found for thread', this.threadId);
        return undefined;
      }

      const content = readFileSync(sessionFile, 'utf-8');
      // Find the last token_count event (most recent turn's data)
      let lastTokenCount: string | undefined;
      for (const line of content.split('\n')) {
        if (
          line.includes('"token_count"') &&
          line.includes('last_token_usage')
        ) {
          lastTokenCount = line;
        }
      }
      if (!lastTokenCount) return undefined;

      const parsed: unknown = JSON.parse(lastTokenCount);
      const payload = asRecord(asRecord(parsed)?.['payload']);
      const info = asRecord(payload?.['info']);
      const last = asRecord(info?.['last_token_usage']);
      if (!last) return undefined;

      const input = numberField(last, 'input_tokens');
      const output = numberField(last, 'output_tokens');
      const contextUsed = input + output;
      dbg(
        `[SESSION_TOKENS] input=${input} + output=${output} = ${contextUsed} (output becomes next turn's input)`,
      );
      return contextUsed;
    } catch (e) {
      dbg('failed to read session token usage', e);
      return undefined;
    }
  }

  // Find session JSONL file matching the thread ID in date-organized directory
  private findSessionFile(
    sessionsDir: string,
    threadId: string,
  ): string | undefined {
    if (!existsSync(sessionsDir)) return undefined;

    // Walk YYYY/MM/DD directories (most recent first for speed)
    try {
      const years = readdirSync(sessionsDir).sort().reverse();
      for (const year of years) {
        const yearPath = join(sessionsDir, year);
        const months = readdirSync(yearPath).sort().reverse();
        for (const month of months) {
          const monthPath = join(yearPath, month);
          const days = readdirSync(monthPath).sort().reverse();
          for (const day of days) {
            const dayPath = join(monthPath, day);
            const files = readdirSync(dayPath);
            const match = files.find(
              (f) => f.includes(threadId) && f.endsWith('.jsonl'),
            );
            if (match) return join(dayPath, match);
          }
        }
      }
    } catch {
      dbg('error scanning sessions directory');
    }
    return undefined;
  }

  /**
   * Codex item.updated contains accumulated text, not deltas.
   * Track emitted length per item ID and yield only the new portion.
   */
  private computeTextDelta(itemId: string, text: string): string {
    if (!text) return '';
    const lastLen = this.lastEmittedLength.get(itemId) || 0;
    if (text.length <= lastLen) return '';
    const delta = text.slice(lastLen);
    this.lastEmittedLength.set(itemId, text.length);
    return delta;
  }
}

// ─── Runtime guards (AUDITARIA_CODEX_PROVIDER: no unsafe assertions) ───────

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>) // eslint-disable-line @typescript-eslint/no-unsafe-type-assertion -- checked above
    : undefined;
}

function isStreamMessage(v: unknown): v is CodexStreamMessage {
  const r = asRecord(v);
  if (r === undefined) return false;
  const type = r['type'];
  return typeof type === 'string';
}

function isThreadEvent(m: CodexStreamMessage): m is CodexThreadEvent {
  if (m.type !== 'thread.started') return false;
  const id = asRecord(m)?.['thread_id'];
  return typeof id === 'string';
}

function numberField(r: Record<string, unknown>, key: string): number {
  const v = r[key];
  return typeof v === 'number' ? v : 0;
}

function isTurnEvent(m: CodexStreamMessage): m is CodexTurnEvent {
  return (
    m.type === 'turn.completed' ||
    m.type === 'turn.failed' ||
    m.type === 'turn.started'
  );
}

function isItemEvent(m: CodexStreamMessage): m is CodexItemEvent {
  return (
    m.type === 'item.started' ||
    m.type === 'item.updated' ||
    m.type === 'item.completed'
  );
}
