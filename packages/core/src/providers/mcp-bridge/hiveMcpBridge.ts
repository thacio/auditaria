/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Keep MCP peer lifetimes independent of the native transport.
import type {
  BridgeableToolSchema,
  ToolExecuteRequest,
  ToolExecuteResponse,
} from './types.js';

export interface ManagedHivePeer {
  id: string;
  cwd: string;
  provider: string;
  nickname?: string;
  parent?: ToolExecuteRequest['caller'];
  wake?: (pending: () => boolean) => void;
}

export interface HiveMcpBridge {
  tools: BridgeableToolSchema[];
  attach?(
    caller?: ToolExecuteRequest['caller'],
    managed?: ManagedHivePeer,
  ): void;
  notice?(
    caller?: ToolExecuteRequest['caller'],
    managed?: ManagedHivePeer,
  ): string | undefined;
  execute(
    request: ToolExecuteRequest,
    managed?: ManagedHivePeer,
    signal?: AbortSignal,
  ): Promise<ToolExecuteResponse>;
  release(id: string): void;
  dispose(): void;
}
let factory: (() => HiveMcpBridge) | undefined;
export function registerHiveMcpBridge(
  create: (() => HiveMcpBridge) | undefined,
): void {
  factory = create;
}
export function createHiveMcpBridge() {
  return factory?.();
}
