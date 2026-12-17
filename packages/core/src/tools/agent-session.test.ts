/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Config } from '../config/config.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import { ArtifactService } from '../artifacts/artifactService.js';
import { AgentSessionManager } from '../providers/agent-session-manager.js';
import { ToolExecutorServer } from '../providers/mcp-bridge/toolExecutorServer.js';
import { createProviderDriver } from '../providers/driverFactory.js';
import { ProviderEventType } from '../providers/types.js';
import { resetCodexCatalogCache } from '../providers/codex/codexModelCatalog.js';
import { ExternalAgentSessionTool } from './agent-session.js';
import { ArtifactTool } from './artifact.js';
import type { ToolRegistry } from './tool-registry.js';

vi.mock('../providers/driverFactory.js', () => ({
  createProviderDriver: vi.fn(),
}));
vi.mock('../providers/codex/codexModelRefresh.js', () => ({
  refreshCodexModelsCache: async () => null,
}));
vi.mock('../providers/copilot/copilotCLIDriver.js', () => ({
  getCachedCopilotModels: () => [],
  refreshCopilotModelsCache: async () => null,
}));
vi.mock('../providers/agy/agyModelCatalog.js', () => ({
  getCachedAgyModels: () => undefined,
  refreshAgyModelsCache: async () => null,
}));

const uuid = '0199eaaa-8d3b-770e-a6fd-1234567890ab';

describe('external_agent_session on a shared MCP host', () => {
  let dir: string;
  let host: string;
  let project: string;
  let manager: AgentSessionManager;
  let server: ToolExecutorServer;
  let tool: ExternalAgentSessionTool;
  let url: string;
  const clients: Client[] = [];
  const connect = async (endpoint: string) => {
    const client = new Client({ name: 'test', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint)));
    return client;
  };
  const send = (args: Parameters<typeof tool.build>[0]) =>
    tool.buildAndExecute(args, new AbortController().signal);
  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await mkdtemp(join(tmpdir(), 'agent-host-'));
    host = join(dir, 'dummy');
    project = join(dir, 'other project');
    await Promise.all([mkdir(host), mkdir(project)]);
    vi.stubEnv('CODEX_HOME', dir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
    resetCodexCatalogCache();
    const artifacts = new ArtifactService(join(host, '.auditaria'), dir);
    const config = {
      getWorkingDir: () => host,
      getAgentSessionManager: () => manager,
      getArtifactService: () => artifacts,
      getProviderConfig: () => ({ type: 'claude-cli' }),
      getProviderManager: () => ({
        getDriverSessionId: () => 'different-host-chat',
      }),
    } as unknown as Config;
    const bus = {} as MessageBus;
    tool = new ExternalAgentSessionTool(config, bus);
    const artifact = new ArtifactTool(config, bus);
    const registry = {
      getAllTools: () => [tool, artifact],
    } as unknown as ToolRegistry;
    server = new ToolExecutorServer(registry, true);
    const port = await server.start();
    url = 'http://127.0.0.1:' + port + '/mcp';
    manager = new AgentSessionManager(
      host,
      () => 'gemini',
      () => ({
        claude: true,
        codex: true,
        copilot: true,
        agy: true,
        auditaria: true,
      }),
      registry,
    );
    manager.setToolBridgeInfo(server, 'bridge.js');
    vi.mocked(createProviderDriver).mockImplementation(async () => {
      let id: string | undefined;
      return {
        async *sendMessage() {
          id = uuid;
          yield { type: ProviderEventType.Content, text: 'a' };
          yield { type: ProviderEventType.Content, text: 'b' };
        },
        canResume: true,
        getSessionId: () => id,
        setSessionId: (value) => {
          id = value;
        },
        async interrupt() {},
        dispose: vi.fn(),
      };
    });
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    manager.disposeAll();
    server.stop();
    vi.unstubAllEnvs();
    resetCodexCatalogCache();
    await rm(dir, { recursive: true, force: true });
  });

  it('reuses the validation schema until the catalog changes and refreshes tools/list', async () => {
    const client = await connect(url);
    expect(tool.schema.description).toContain(host);
    const initial = tool.schema.parametersJsonSchema;
    expect(tool.schema.parametersJsonSchema).toBe(initial);
    expect(JSON.stringify(await client.listTools())).toContain('gpt-6.3-astra');
    await writeFile(
      join(dir, 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'new-model',
            visibility: 'list',
            supported_reasoning_levels: [
              { effort: 'low' },
              { effort: 'persistent' },
            ],
          },
        ],
      }),
    );
    resetCodexCatalogCache();
    expect(tool.schema.parametersJsonSchema).not.toBe(initial);
    const list = JSON.stringify(await client.listTools());
    expect(list).toContain('new-model');
    expect(list).not.toContain('gpt-6.3-astra');
    expect(
      tool.validateToolParams({
        action: 'create',
        provider: 'codex',
        model: 'new-model',
        effort: 'medium',
      }),
    ).toMatch(/Unsupported effort/);
    expect(
      tool.validateToolParams({
        action: 'create',
        provider: 'codex',
        model: 'new-model',
        effort: 'persistent',
      }),
    ).toBeNull();
  });

  it('routes efforts, working directories and native IDs through create, send, get, list and resume', async () => {
    await send({
      action: 'create',
      session_id: 'a',
      provider: 'codex',
      workspace: '../other project',
      model: 'gpt-6.3-astra',
      effort: 'persistent',
    });
    expect(createProviderDriver).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: project, reasoningEffort: 'persistent' }),
    );
    expect(
      (await send({ action: 'send', session_id: 'a', message: 'hi' }))
        .llmContent,
    ).toBe('ab');
    for (const req of [
      { action: 'list' },
      { action: 'get', session_id: 'a' },
    ] as const) {
      const result = await send(req);
      expect(result.llmContent).toContain(uuid);
      expect(result.llmContent).toContain(project);
    }
    await send({
      action: 'resume',
      provider: 'claude',
      workspace: project,
      native_session_id: uuid,
      effort: 'max',
    });
    expect(createProviderDriver).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: project, reasoningEffort: 'max' }),
    );
    expect(manager.listSessions()[1].nativeSessionId).toBe(uuid);
    for (const provider of ['codex', 'claude']) {
      await send({ action: 'create', provider, effort: '' });
      expect(createProviderDriver).toHaveBeenLastCalledWith(
        expect.objectContaining({ cwd: host, reasoningEffort: undefined }),
      );
    }
  });

  it('rejects invalid efforts, workspace changes on send, and missing targets', async () => {
    expect(
      tool.validateToolParams({
        action: 'resume',
        provider: 'codex',
        native_session_id: uuid,
        model: 'gpt-6.2-sol',
        effort: 'persistent',
      }),
    ).toMatch(/Unsupported effort/);
    expect(
      tool.validateToolParams({
        action: 'create',
        provider: 'claude',
        effort: 'persistent',
      }),
    ).toMatch(/Unsupported effort/);
    expect(
      tool.validateToolParams({
        action: 'send',
        workspace: project,
        session_id: 'a',
        message: 'hi',
      }),
    ).toMatch(/workspace/);
    expect(
      (
        await send({
          action: 'create',
          provider: 'codex',
          workspace: 'missing',
        })
      ).error,
    ).toBeDefined();
    expect(createProviderDriver).not.toHaveBeenCalled();
  });

  it('separates calling chats by request and never guesses the MCP host chat', async () => {
    expect((await send({ action: 'current' })).llmContent).toContain(
      'different-host-chat',
    );
    const client = await connect(url);
    const query = async (_meta: Record<string, string>) =>
      JSON.stringify(
        await client.callTool({
          name: tool.name,
          arguments: { action: 'current' },
          _meta,
        }),
      );
    const answers = await Promise.all([
      query({ threadId: uuid, sessionId: 'different' }),
      query({ 'claudecode/sessionId': uuid }),
      query({}),
    ]);
    expect(answers[0]).toContain('provider=codex, native_session_id=' + uuid);
    expect(answers[1]).toContain('provider=claude, native_session_id=' + uuid);
    expect(answers[2]).toContain('unavailable');
    expect(answers[2]).not.toContain('different-host-chat');
  });

  it('isolates scoped tools and artifacts, inherits the nested workspace and revokes routes on kill', async () => {
    await send({
      action: 'create',
      provider: 'codex',
      workspace: project,
      session_id: 'child',
      allow_sub_agents: true,
    });
    const childUrl =
      vi.mocked(createProviderDriver).mock.calls[0][0].toolBridgeUrl!;
    const child = await connect(childUrl);
    const parent = await connect(url);
    const lists = await Promise.all([child.listTools(), parent.listTools()]);
    expect(lists[0].tools[0].description).toContain(project);
    expect(lists[1].tools[0].description).toContain(host);
    await child.callTool({
      name: tool.name,
      arguments: { action: 'create', provider: 'claude' },
    });
    expect(manager.listSessions()[1].workspace).toBe(project);
    const leaf = await connect(
      vi.mocked(createProviderDriver).mock.calls[1][0].toolBridgeUrl!,
    );
    expect((await leaf.listTools()).tools.map((t) => t.name)).not.toContain(
      tool.name,
    );
    expect(
      (await leaf.callTool({ name: tool.name, arguments: { action: 'list' } }))
        .isError,
    ).toBe(true);
    await writeFile(
      join(project, 'page.html'),
      '<title>Other</title><h1>Other</h1>',
    );
    const published = await child.callTool({
      name: 'artifact',
      arguments: { action: 'publish', file_path: 'page.html', favicon: '📝' },
    });
    expect(JSON.stringify(published)).toContain('Published');
    expect(
      JSON.stringify(
        await leaf.callTool({
          name: 'artifact',
          arguments: { action: 'list' },
        }),
      ),
    ).toContain('Other');
    expect(
      JSON.stringify(
        await parent.callTool({
          name: 'artifact',
          arguments: { action: 'list' },
        }),
      ),
    ).not.toContain('Other');
    await send({ action: 'kill', session_id: 'child' });
    expect((await fetch(childUrl)).status).toBe(404);
  });

  it('discovers only the requested workspace, including large Codex metadata lines', async () => {
    const day = join(dir, 'sessions', '2026', '12', '17');
    await mkdir(day, { recursive: true });
    const meta = {
      type: 'session_meta',
      payload: { id: uuid, cwd: project, instructions: 'x'.repeat(160000) },
    };
    await writeFile(
      join(day, 'rollout-2026-12-17T13-02-09-' + uuid + '.jsonl'),
      JSON.stringify(meta) + '\n',
    );
    expect((await send({ action: 'discover' })).llmContent).not.toContain(uuid);
    expect(
      (await send({ action: 'discover', workspace: project, query: uuid }))
        .llmContent,
    ).toContain(uuid);
  });
});
