/* eslint-disable */
// AUDITARIA_CLAUDE_PROVIDER: HTTP API for executing bridgeable tools
// Runs in the Auditaria process. The MCP bridge script (spawned by Claude CLI)
// communicates with this server to list and execute tools.

import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from 'http';
import { randomUUID } from 'node:crypto';
import { bridgeContext, type AgentBridgeScope } from './agentBridgeContext.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import type { AnyDeclarativeTool } from '../../tools/tools.js';
import { partToString } from '../../utils/partUtils.js';
import type { ToolLiveOutput } from '../../tools/tools.js'; // AUDITARIA: For updateOutput callback type
import type {
  BridgeableToolSchema,
  ToolExecuteRequest,
  ToolExecuteResponse,
} from './types.js';
// AUDITARIA_WORKFLOW_START
import { STRUCTURED_OUTPUT_TOOL_NAME } from '../../tools/tool-names.js';
import {
  CALL_ID_PARAM,
  bridgeSchemaFor,
  structuredOutputSchemaFor,
} from '../../workflow/structuredOutputTool.js';

function readCallId(url: string | undefined): string | undefined {
  const query = url?.split('?')[1];
  if (!query) return undefined;
  const value = new URLSearchParams(query).get('callId');
  return value ?? undefined;
}
// AUDITARIA_WORKFLOW_END

// AUDITARIA_HIVE_FEATURE: scoped work and --expose-mcp HTTP clients.
import { createHiveMcpBridge, type HiveMcpBridge } from './hiveMcpBridge.js';
const BASE_PORT = 19751;
const MAX_PORT_ATTEMPTS = 20;

// AUDITARIA: Callback type for routing live tool output to the UI layer
type ToolOutputCallback = (toolName: string, output: string) => void;

// AUDITARIA: Display metadata for bridgeable tools (used by UI to show nice names/descriptions)
export interface ToolDisplayInfo {
  displayName: string;
  description: string;
  isOutputMarkdown: boolean;
}

// AUDITARIA_CLAUDE_PROVIDER: Hook-decision contract returned by registered drivers.
export interface HookDecision {
  decision: 'allow' | 'deny' | 'defer';
  /** Shown to Claude on deny (stderr) or via additionalContext on allow. */
  reason?: string;
  /** Inlined into Claude's prompt context on allow. Used by AskUserQuestion-via-hook. */
  additionalContext?: string;
  /** Optional raw stdout payload to forward (advanced — bypasses standard envelope). */
  stdout?: string;
}

// AUDITARIA_CLAUDE_PROVIDER: A registered driver handles incoming hook events
// from its own spawned claude process. The bridge routes by driverUuid.
export type HookEventHandler = (
  eventName: string,
  payload: Record<string, unknown>,
) => Promise<HookDecision>;

export class ToolExecutorServer {
  private server: Server | null = null;
  private port: number | null = null;
  private toolOutputHandler?: ToolOutputCallback; // AUDITARIA: Live tool output routing
  private lastReturnDisplays = new Map<string, string>(); // AUDITARIA: Store returnDisplay per tool
  // AUDITARIA_CLAUDE_PROVIDER: registered drivers awaiting hook callbacks
  private hookDrivers = new Map<string, HookEventHandler>();

  // AUDITARIA_AGENT_SESSION: only issued scope ids can select a project.
  private hive?: HiveMcpBridge;
  // Only the provider launched for the interactive host needs the native
  // transport (including hive_fetch). A bare --port is an external client.
  readonly nativeCallId = 'native-' + randomUUID();
  private readonly scopes = new Map<string, AgentBridgeScope>();

  constructor(
    private readonly registry: ToolRegistry,
    private readonly exposeMcp = false,
  ) {}

  registerAgent(id: string, scope: AgentBridgeScope): () => void {
    this.scopes.set(id, scope);
    if (scope.hivePeer && this.peerTools(scope).length) {
      scope.hivePeer.parent = bridgeContext.getStore()?.hiveParent;
      this.hive?.attach?.(undefined, scope.hivePeer);
    }
    return () => {
      this.scopes.delete(id);
      if (scope.hivePeer) this.hive?.release(scope.hivePeer.id);
    };
  }

  // AUDITARIA_CLAUDE_PROVIDER_START: Driver registration for /hook routing
  registerHookDriver(driverUuid: string, handler: HookEventHandler): void {
    this.hookDrivers.set(driverUuid, handler);
  }
  unregisterHookDriver(driverUuid: string): void {
    this.hookDrivers.delete(driverUuid);
  }
  // AUDITARIA_CLAUDE_PROVIDER_END

  // AUDITARIA: Set callback for live tool output updates (browser agent steps, etc.)
  setToolOutputHandler(handler: ToolOutputCallback | undefined): void {
    this.toolOutputHandler = handler;
  }

  // AUDITARIA: Consume stored returnDisplay for a tool (returns and deletes)
  consumeReturnDisplay(toolName: string): string | undefined {
    const display = this.lastReturnDisplays.get(toolName);
    if (display) this.lastReturnDisplays.delete(toolName);
    return display;
  }

  getPort(): number | null {
    return this.port;
  }

  // AUDITARIA_EXPOSE_MCP: When `explicitPort` is provided (via --mcp-port /
  // AUDITARIA_MCP_PORT), bind exactly that port and throw on conflict — the user
  // pinned it deliberately. When omitted, walk BASE_PORT..BASE_PORT+MAX_PORT_ATTEMPTS-1.
  async start(explicitPort?: number): Promise<number> {
    if (this.server) return this.port!;

    const httpServer = createServer((req, res) => this.handleRequest(req, res));

    // AUDITARIA: Tool invocations (especially external_agent_session.send spawning
    // Claude/Codex sub-agents) can legitimately run for many minutes. Node's HTTP
    // server defaults (5-minute requestTimeout / 60s headersTimeout since Node 18)
    // would close the connection mid-tool, causing the bridge-side fetch to fail
    // with "fetch failed" even though the sub-agent is still working. Disable
    // these server-side timeouts so tool calls can run as long as they need.
    httpServer.requestTimeout = 0;
    httpServer.headersTimeout = 0;
    httpServer.timeout = 0;

    this.port =
      explicitPort !== undefined
        ? await this.bindPort(httpServer, explicitPort)
        : await this.findAvailablePort(httpServer);
    this.server = httpServer;
    return this.port;
  }

  // AUDITARIA_EXPOSE_MCP: Bind a single explicit port, throwing on EADDRINUSE.
  private async bindPort(server: Server, port: number): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const bound = server.address();
    return bound && typeof bound !== 'string' ? bound.port : port;
  }

  stop(): void {
    this.hive?.dispose();
    this.hive = undefined;
    this.scopes.clear();
    this.lastReturnDisplays.clear();
    if (this.server) {
      this.server.close();
      this.server = null;
      this.port = null;
    }
  }

  getBridgeableTools(scope?: AgentBridgeScope): BridgeableToolSchema[] {
    return bridgeContext.run({ project: scope?.project }, () =>
      this.registry
        .getAllTools()
        .filter(
          (tool) =>
            (tool.constructor as unknown as Record<string, unknown>)
              .Bridgeable === true && !scope?.excluded.has(tool.name),
        )
        .map((tool) => {
          const schema = tool.schema;
          return {
            name: schema.name ?? tool.name,
            description: schema.description ?? '',
            inputSchema: schema.parametersJsonSchema,
          };
        }),
    );
  }

  // AUDITARIA: Get display metadata for a bridgeable tool (displayName, description, isOutputMarkdown).
  // Builds the tool invocation to get a rich description from getDescription() instead of raw args JSON.
  getToolDisplayInfo(
    toolName: string,
    args: Record<string, unknown>,
  ): ToolDisplayInfo | undefined {
    const tool = this.registry
      .getAllTools()
      .find(
        (t) =>
          t.name === toolName &&
          (t.constructor as unknown as Record<string, unknown>).Bridgeable ===
            true,
      );
    if (!tool) return undefined;

    let description: string;
    try {
      const invocation = tool.build(args as never);
      description = invocation.getDescription();
    } catch {
      // Validation failed — fall back to a simple key:value summary
      description = Object.entries(args)
        .map(
          ([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`,
        )
        .join(', ');
    }

    return {
      displayName: tool.displayName,
      description,
      isOutputMarkdown: tool.isOutputMarkdown,
    };
  }

  private async findAvailablePort(server: Server): Promise<number> {
    for (let i = 0; i < MAX_PORT_ATTEMPTS; i++) {
      const port = BASE_PORT + i;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve();
          });
        });
        return port;
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      }
    }
    throw new Error(
      `No available port found in range ${BASE_PORT}-${BASE_PORT + MAX_PORT_ATTEMPTS - 1}`,
    );
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (req.url === '/mcp' || req.url?.startsWith('/mcp/')) {
      const scope = this.scopes.get(req.url.slice('/mcp/'.length));
      if (!scope && !(this.exposeMcp && req.url === '/mcp')) {
        res.writeHead(404).end();
        return;
      }
      void import('./httpMcp.js')
        .then(({ serveMcp }) =>
          serveMcp(
            req,
            res,
            () => this.listTools(undefined, scope, true),
            (request, signal) => this.dispatch(request, scope, true, signal),
            this.peerTools(scope).length > 0,
          ),
        )
        .catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
    } else if (req.method === 'GET' && req.url?.split('?')[0] === '/tools') {
      this.handleListTools(res, readCallId(req.url)); // AUDITARIA_WORKFLOW
    } else if (req.method === 'POST' && req.url === '/execute') {
      this.handleExecuteTool(req, res);
    } else if (req.method === 'POST' && req.url === '/hook') {
      // AUDITARIA_CLAUDE_PROVIDER: route hook events to registered driver
      void this.handleHook(req, res);
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    }
  }

  // AUDITARIA_CLAUDE_PROVIDER_START: /hook endpoint
  //
  // The hook relay (spawned by the claude subprocess) POSTs:
  //   { driverUuid, eventName, payload }
  // We look up the registered handler by driverUuid and BLOCK on its
  // returned promise so the relay (and therefore Claude) waits for the
  // user's response. The reply body is { decision, reason?, additionalContext?, stdout? }
  // which the relay translates to Claude's hook output contract.
  private async handleHook(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const body = await this.readBody(req);
      const parsed = JSON.parse(body) as {
        driverUuid?: string;
        eventName?: string;
        payload?: Record<string, unknown>;
      };
      const driverUuid = parsed.driverUuid;
      const eventName = parsed.eventName;
      if (!driverUuid || !eventName) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ decision: 'defer' }));
        return;
      }
      const handler = this.hookDrivers.get(driverUuid);
      if (!handler) {
        // Driver disposed or never registered — defer so claude proceeds.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ decision: 'defer' }));
        return;
      }
      const decision = await handler(eventName, parsed.payload ?? {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(decision));
    } catch (e: unknown) {
      // On any error, defer so claude doesn't hang.
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          decision: 'defer',
          reason: e instanceof Error ? e.message : String(e),
        }),
      );
    }
  }
  // AUDITARIA_CLAUDE_PROVIDER_END

  // AUDITARIA_HIVE_FEATURE: never fall back to the host identity on /mcp.
  private peerTools(scope?: AgentBridgeScope) {
    if (scope && !scope.hivePeer) return [];
    if (!this.registry.getAllTools().some((t) => t.name === 'hive_connect'))
      return [];
    this.hive ??= createHiveMcpBridge();
    return this.hive?.tools ?? [];
  }

  private listTools(
    callId?: string,
    scope?: AgentBridgeScope,
    http = false,
  ): BridgeableToolSchema[] {
    // AUDITARIA_WORKFLOW: StructuredOutput is served only to a bridge that
    // names a workflow call with a registered schema — with THAT schema.
    const native = !http && !scope && callId === this.nativeCallId;
    const schema =
      callId && !native ? structuredOutputSchemaFor(callId) : undefined;
    const tools = this.getBridgeableTools(scope);
    const visible = native
      ? tools
      : [
          ...tools.filter((t) => !t.name.startsWith('hive_')),
          ...(http || scope || !callId ? this.peerTools(scope) : []),
        ];
    return visible.flatMap((t) => {
      if (t.name !== STRUCTURED_OUTPUT_TOOL_NAME) return [t];
      return schema ? [{ ...t, inputSchema: bridgeSchemaFor(schema) }] : [];
    });
  }

  private handleListTools(res: ServerResponse, callId?: string): void {
    const scope = callId ? this.scopes.get(callId) : undefined;
    if (callId?.startsWith('agent-') && !scope) {
      res.writeHead(404).end();
      return;
    }
    const tools = this.listTools(callId, scope);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(tools));
  }

  private async handleExecuteTool(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const body = await this.readBody(req);
      const request: ToolExecuteRequest = JSON.parse(body);

      const scope = request.callId
        ? this.scopes.get(request.callId)
        : undefined;
      // Never let a stale stdio bridge fall back to the host project.
      if (request.callId?.startsWith('agent-') && !scope) {
        res.writeHead(404).end();
        return;
      }
      const result = await this.dispatch(request, scope);
      res.writeHead(result.status ?? 200, {
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify(result));
    } catch (e: unknown) {
      const response: ToolExecuteResponse = {
        content: `Execution error: ${e instanceof Error ? e.message : String(e)}`,
        isError: true,
      };
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
    }
  }

  private async dispatch(
    request: ToolExecuteRequest,
    scope?: AgentBridgeScope,
    http = false,
    signal?: AbortSignal,
  ): Promise<ToolExecuteResponse & { status?: number }> {
    // An unscoped workflow call must not inherit the host's Hive identity.
    const native = !http && !scope && request.callId === this.nativeCallId;
    const independent = !scope && (http || !request.callId);
    if (!native && !independent && !scope && request.tool.startsWith('hive_')) {
      return {
        status: 404,
        isError: true,
        content: 'Hive unavailable for unscoped workflow calls',
      };
    }
    if (!native && request.tool.startsWith('hive_')) {
      if (
        !this.peerTools(scope).some((t) => t.name === request.tool) ||
        !this.hive
      )
        return {
          status: 404,
          isError: true,
          content: 'Hive peer unavailable in this session',
        };
      return this.hive.execute(request, scope?.hivePeer, signal);
    }
    const tool = this.registry
      .getAllTools()
      .find(
        (t) =>
          t.name === request.tool &&
          (t.constructor as unknown as Record<string, unknown>).Bridgeable ===
            true,
      );
    if (
      !tool ||
      scope?.excluded.has(tool.name) ||
      (tool.name === STRUCTURED_OUTPUT_TOOL_NAME && (!request.callId || native))
    ) {
      return {
        status: 404,
        content: "Tool '" + request.tool + "' not found or not bridgeable",
        isError: true,
      };
    }
    const params =
      request.callId && tool.name === STRUCTURED_OUTPUT_TOOL_NAME
        ? { ...request.params, [CALL_ID_PARAM]: request.callId }
        : request.params;
    const peer =
      (independent || scope) && this.peerTools(scope).length
        ? this.hive
        : undefined;
    // A standalone stdio client often also runs hive-mcp. Only a Hive
    // call should create a second inbox there. HTTP keeps --hive opt-in.
    if (http || scope) peer?.attach?.(request.caller, scope?.hivePeer);
    const result = await bridgeContext.run(
      {
        project: scope?.project,
        caller: scope?.caller() ?? request.caller,
        hiveParent: independent ? request.caller : undefined,
      },
      () => this.executeTool(tool, params),
    );
    const notice = peer?.notice?.(request.caller, scope?.hivePeer);
    return notice ? { ...result, hiveNotice: notice } : result;
  }

  private async executeTool(
    tool: AnyDeclarativeTool,
    params: Record<string, unknown>,
  ): Promise<ToolExecuteResponse> {
    try {
      const ac = new AbortController();
      const toolName = tool.name;

      // AUDITARIA: Create updateOutput callback for live updates (browser agent steps, etc.)
      const updateOutput =
        tool.canUpdateOutput && this.toolOutputHandler
          ? (output: ToolLiveOutput) => {
              if (typeof output === 'string') {
                this.toolOutputHandler!(toolName, output);
              }
            }
          : undefined;

      const result = await tool.buildAndExecute(
        params,
        ac.signal,
        updateOutput,
      );

      // Return the raw response parts directly if it's an array or complex object,
      // so providerManager can extract the rich structure for the RAW viewer.
      // Otherwise fallback to stringified content.

      // AUDITARIA: Store returnDisplay for providerManager to consume
      const returnDisplayStr =
        typeof result.returnDisplay === 'string'
          ? result.returnDisplay
          : result.returnDisplay?.toString();
      if (returnDisplayStr) {
        this.lastReturnDisplays.set(toolName, returnDisplayStr);
      }

      let contentToReturn = '';
      if (Array.isArray(result.llmContent)) {
        contentToReturn = JSON.stringify(result.llmContent);
      } else if (
        typeof result.llmContent === 'object' &&
        result.llmContent !== null
      ) {
        contentToReturn = JSON.stringify([result.llmContent]);
      } else {
        contentToReturn =
          partToString(result.llmContent, { verbose: true }) ||
          returnDisplayStr ||
          'Tool completed with no output';
      }

      return {
        content: contentToReturn,
        isError: !!result.error,
        returnDisplay: returnDisplayStr,
      };
    } catch (e: unknown) {
      return {
        content: `Tool error: ${e instanceof Error ? e.message : String(e)}`,
        isError: true,
      };
    }
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        data += chunk;
      });
      req.on('end', () => resolve(data));
      req.on('error', reject);
    });
  }
}
