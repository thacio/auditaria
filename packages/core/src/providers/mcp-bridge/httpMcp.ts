/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_EXPOSE_MCP: stateless Streamable HTTP on the existing loopback
// listener. Multiple clients can share the host without a stdio process each.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type {
  BridgeableToolSchema,
  ToolExecuteRequest,
  ToolExecuteResponse,
} from './types.js';
import { HIVE_PEER_GUIDE } from '../../tools/hive-instructions.js';
import { callerFromMeta } from './agentBridgeContext.js';

// Stateless transports cannot be reused. Their schema compiler can.
const jsonSchemaValidator = new AjvJsonSchemaValidator();

export async function serveMcp(
  req: IncomingMessage,
  res: ServerResponse,
  list: () => BridgeableToolSchema[],
  execute: (
    request: ToolExecuteRequest,
    signal: AbortSignal,
  ) => Promise<ToolExecuteResponse>,
  hasHivePeer = false,
): Promise<void> {
  // No cross-origin browser requests, DNS aliases or background SSE streams.
  const hosts = ['127.0.0.1', 'localhost'].map(
    (host) => host + ':' + req.socket.localPort,
  );
  if (
    !hosts.includes(req.headers.host ?? '') ||
    (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)
  ) {
    res.writeHead(403).end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }
  const server = new Server(
    { name: 'auditaria-tools', version: '1.0.0' },
    {
      capabilities: { tools: {} },
      jsonSchemaValidator,
      instructions: hasHivePeer ? HIVE_PEER_GUIDE : undefined,
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: list(),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const result = await execute(
      {
        tool: params.name,
        params: params.arguments ?? {},
        caller: callerFromMeta(params._meta),
      },
      extra.signal,
    );
    return {
      content: [
        { type: 'text', text: result.content },
        ...(result.hiveNotice
          ? [{ type: 'text' as const, text: result.hiveNotice }]
          : []),
      ],
      isError: result.isError,
    };
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.once('close', () => {
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}
