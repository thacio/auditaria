/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_AGENT_SESSION: scope tool calls to the agent that made them.
// Never change process.cwd() or the host Config while serving another project.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ArtifactService } from '../../artifacts/artifactService.js';

export interface AgentWorkspace {
  cwd: string;
  artifacts?: ArtifactService;
}

export interface BridgeCaller {
  provider: 'codex' | 'claude';
  nativeSessionId: string;
}

export interface AgentBridgeScope {
  // AUDITARIA_HIVE_FEATURE: only regular work sessions receive their own peer.
  hivePeer?: import('./hiveMcpBridge.js').ManagedHivePeer;
  project?: AgentWorkspace;
  excluded: ReadonlySet<string>;
  caller: () => BridgeCaller | undefined;
}

export const bridgeContext = new AsyncLocalStorage<{
  project?: AgentWorkspace;
  caller?: BridgeCaller;
  hiveParent?: BridgeCaller;
}>();

/** Only use an explicit caller identifier. An MCP connection id, the host
 * provider and the newest file on disk may all belong to different chats. */
export function callerFromMeta(
  meta?: Record<string, unknown>,
): BridgeCaller | undefined {
  const thread = meta?.['threadId'] ?? meta?.['thread_id'];
  const claude = meta?.['claudecode/sessionId'];
  const id = thread ?? claude;
  if (
    typeof id !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
  )
    return undefined;
  return { provider: thread ? 'codex' : 'claude', nativeSessionId: id };
}
