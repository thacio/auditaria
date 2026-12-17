/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

/** Content block types emitted by Claude SDK/CLI */
export interface ClaudeTextBlock {
  type: 'text';
  text: string;
}

export interface ClaudeThinkingBlock {
  type: 'thinking';
  thinking: string;
}

export interface ClaudeToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ClaudeToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export type ClaudeContentBlock =
  | ClaudeTextBlock
  | ClaudeThinkingBlock
  | ClaudeToolUseBlock
  | ClaudeToolResultBlock;

/** SDK message types (from async generator) */
export interface ClaudeSystemMessage {
  type: 'system';
  session_id: string;
  [key: string]: unknown;
}

export interface ClaudeAssistantMessage {
  type: 'assistant';
  message: {
    type: 'message';
    content: ClaudeContentBlock[];
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
    [key: string]: unknown;
  };
  session_id?: string;
}

export interface ClaudeUserMessage {
  type: 'user';
  message: {
    role: 'user';
    content: ClaudeContentBlock[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ClaudeResultMessage {
  type: 'result';
  subtype?: string;
  session_id?: string;
  modelUsage?: Record<
    string,
    {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      cumulativeInputTokens?: number;
      cumulativeOutputTokens?: number;
      cumulativeCacheReadInputTokens?: number;
      cumulativeCacheCreationInputTokens?: number;
    }
  >;
  [key: string]: unknown;
}

// AUDITARIA_CLAUDE_PROVIDER: Emitted when Claude auto-compacts its context window
export interface ClaudeCompactBoundaryMessage {
  type: 'system';
  subtype: 'compact_boundary';
  session_id?: string;
  compact_metadata: {
    trigger: 'manual' | 'auto';
    pre_tokens: number;
  };
}

export type ClaudeStreamMessage =
  | ClaudeSystemMessage
  | ClaudeAssistantMessage
  | ClaudeUserMessage
  | ClaudeResultMessage
  | ClaudeCompactBoundaryMessage
  | { type: string; [key: string]: unknown };

/** Driver configuration for Claude providers */
export interface ClaudeDriverConfig {
  model?: string;
  reasoningEffort?: string; // AUDITARIA_PROVIDER_EFFORT: `claude --effort <level>`
  cwd: string;
  permissionMode?: string;
  allowedTools?: string[];
  disallowedTools?: string[]; // AUDITARIA_TOOL_RESTRICTION: Claude native tools to block via --disallowedTools flag
  resumeSessionId?: string;
  mcpServers?: Record<string, import('../types.js').ExternalMCPServerConfig>; // AUDITARIA_CLAUDE_PROVIDER: MCP passthrough
  /** AUDITARIA_AGENT_SESSION: scoped Streamable HTTP bridge for this agent. */
  toolBridgeUrl?: string;
  toolBridgePort?: number; // AUDITARIA_CLAUDE_PROVIDER: Port of the tool executor HTTP server
  toolBridgeScript?: string; // AUDITARIA_CLAUDE_PROVIDER: Path to the MCP bridge script
  toolBridgeExclude?: string[]; // AUDITARIA_AGENT_SESSION: Tools to exclude from MCP bridge
  toolBridgeCallId?: string; // AUDITARIA_WORKFLOW: per-call id so the bridge serves this call's StructuredOutput schema
  promptFileId?: string; // AUDITARIA_AGENT_SESSION: Unique ID for isolated system prompt file (sub-agents only)
  // AUDITARIA_PROVIDER_TERMINAL: false = do NOT mirror this driver's PTY to
  // the web terminal (headless contexts: sub-agent sessions, Teams threads).
  // Default (undefined) mirrors — main-session behavior.
  mirrorPty?: boolean;
}
