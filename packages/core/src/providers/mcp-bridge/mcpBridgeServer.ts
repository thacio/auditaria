/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

import { HIVE_PEER_GUIDE } from '../../tools/hive-instructions.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { callerFromMeta, type BridgeCaller } from './agentBridgeContext.js';
import type { BridgeableToolSchema, ToolExecuteResponse } from './types.js';

// AUDITARIA: Tool invocations can legitimately run for many minutes (sub-agent
// Claude/Codex processing real work). Node's fetch (undici) defaults 300s
// header/body timeouts, which would make the bridge report "fetch failed" long
// before the sub-agent finishes — even though the work on the server side
// continues. Use a dispatcher with timeouts disabled so the bridge waits as
// long as the tool needs.
const longLivedDispatcher = new Agent({
  headersTimeout: 0,
  bodyTimeout: 0,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 600_000,
});

// Parse --port from CLI arguments
const portIdx = process.argv.indexOf('--port');
if (portIdx === -1 || !process.argv[portIdx + 1]) {
  process.stderr.write(
    'Usage: mcp-bridge --port <PORT> [--exclude <tool_name>]...\n',
  );
  process.exit(1);
}
const PORT = process.argv[portIdx + 1];
const BASE_URL = `http://127.0.0.1:${PORT}`;

// AUDITARIA_WORKFLOW: --call-id correlates this bridge with one workflow
// agent() call so the executor serves that call's StructuredOutput schema.
const callIdIdx = process.argv.indexOf('--call-id');
const CALL_ID =
  callIdIdx !== -1 && process.argv[callIdIdx + 1]
    ? process.argv[callIdIdx + 1]
    : undefined;

// AUDITARIA_AGENT_SESSION: Parse --exclude args (can appear multiple times)
const excludeSet = new Set<string>();
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '--exclude' && process.argv[i + 1]) {
    excludeSet.add(process.argv[++i]);
  }
}

// Fetch tool definitions from Auditaria's tool executor
async function fetchTools(): Promise<BridgeableToolSchema[]> {
  const res = await undiciFetch(
    `${BASE_URL}/tools${CALL_ID ? `?callId=${encodeURIComponent(CALL_ID)}` : ''}`, // AUDITARIA_WORKFLOW
    {
      dispatcher: longLivedDispatcher,
    },
  );
  if (!res.ok)
    throw new Error(`Failed to fetch tools: ${res.status} ${res.statusText}`);
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- API contract
  const allTools = (await res.json()) as BridgeableToolSchema[];
  // AUDITARIA_AGENT_SESSION: Filter out excluded tools
  return excludeSet.size > 0
    ? allTools.filter((t) => !excludeSet.has(t.name))
    : allTools;
}

// Execute a tool via Auditaria's tool executor
async function executeTool(
  toolName: string,
  params: Record<string, unknown>,
  caller?: BridgeCaller,
): Promise<ToolExecuteResponse> {
  const res = await undiciFetch(`${BASE_URL}/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: toolName, params, callId: CALL_ID, caller }), // AUDITARIA_WORKFLOW
    dispatcher: longLivedDispatcher,
  });
  if (!res.ok)
    throw new Error(`Tool execution failed: ${res.status} ${res.statusText}`);
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- API contract
  return res.json() as Promise<ToolExecuteResponse>;
}

async function main() {
  // Keep only the allow-list between calls. Refresh on every tools/list
  // so a long-lived stdio client sees new models and workspace metadata.
  let names: Set<string> | undefined;
  async function list() {
    const available = await fetchTools();
    // An older listener only exposes the shared host tools. Never claim
    // its identity from a standalone bridge during a rolling upgrade.
    const tools =
      !CALL_ID && !available.some((t) => t.name === 'hive_join_local')
        ? available.filter((t) => !t.name.startsWith('hive_'))
        : available;
    names = new Set(tools.map((tool) => tool.name));
    return tools;
  }

  const server = new Server(
    { name: 'auditaria-tools', version: '1.0.0' },
    {
      capabilities: { tools: {} },
      instructions: CALL_ID ? undefined : HIVE_PEER_GUIDE,
    },
  );

  // Register list_tools handler — returns tool schemas from Auditaria
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await list()).map((t) => ({
      name: t.name,
      description: t.description,
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- API contract
      inputSchema: t.inputSchema as Record<string, unknown>,
    })),
  }));

  // Register call_tool handler — delegates execution to Auditaria
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (!names) await list();
    if (!names?.has(name)) {
      return {
        content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    try {
      const result = await executeTool(
        name,
        args || {},
        callerFromMeta(request.params._meta),
      );
      return {
        content: [
          { type: 'text' as const, text: result.content },
          ...(result.hiveNotice
            ? [{ type: 'text' as const, text: result.hiveNotice }]
            : []),
        ],
        isError: result.isError,
      };
    } catch (e) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Bridge error: ${e instanceof Error ? e.message : String(e)}`,
          },
        ],
        isError: true,
      };
    }
  });

  // Connect via stdio (MCP transport)
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  process.stderr.write(`MCP bridge fatal error: ${e}\n`);
  process.exit(1);
});
