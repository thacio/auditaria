/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { ProviderEventType, type ProviderDriver } from './types.js';
import { AgentSessionManager } from './agent-session-manager.js';
import { Storage } from '../config/storage.js';
import type { AgentBridgeScope } from './mcp-bridge/agentBridgeContext.js';
import { ToolExecutorServer } from './mcp-bridge/toolExecutorServer.js';
import { resolveBridgeScriptPath } from './mcp-bridge/toolBridgeService.js';
import { createProviderDriver } from './driverFactory.js';

const { startServer, servers, registerAgent } = vi.hoisted(() => ({
  registerAgent: vi.fn<(_id: string, scope: AgentBridgeScope) => () => void>(
    () => vi.fn(),
  ),
  startServer: vi.fn<() => Promise<number>>(),
  servers: [] as Array<{ stop: ReturnType<typeof vi.fn> }>,
}));

vi.mock('./mcp-bridge/toolExecutorServer.js', () => ({
  ToolExecutorServer: class {
    private port: number | null = null;
    constructor() {
      servers.push(this);
    }
    async start() {
      this.port = await startServer();
      return this.port;
    }
    getPort() {
      return this.port;
    }
    registerAgent = registerAgent;
    stop = vi.fn(() => {
      this.port = null;
    });
  },
}));
vi.mock('./mcp-bridge/toolBridgeService.js', () => ({
  resolveBridgeScriptPath: vi.fn(),
}));
vi.mock('./driverFactory.js', () => ({ createProviderDriver: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('AgentSessionManager bridge lifecycle', () => {
  let cwd: string;
  let manager: AgentSessionManager;
  let openManager: (dir?: string) => AgentSessionManager;
  const registry = { getAllTools: () => [] } as unknown as ToolRegistry;

  beforeEach(() => {
    vi.clearAllMocks();
    servers.length = 0;
    startServer.mockReset().mockResolvedValue(19751);
    vi.mocked(resolveBridgeScriptPath).mockResolvedValue('bridge.js');
    cwd = mkdtempSync(join(tmpdir(), 'agent-session-lifecycle-'));
    vi.stubEnv('GEMINI_CLI_HOME', cwd);
    openManager = (dir = cwd) =>
      new AgentSessionManager(
        dir,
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
    manager = openManager();
  });

  afterEach(() => {
    manager.disposeAll();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('checkpoints a silent first turn before shutdown and resumes only on demand', async () => {
    const gate = deferred<void>();
    const sent: string[] = [];
    let nativeId: string | undefined;
    const restore = vi.fn((id: string) => {
      nativeId = id;
    });
    vi.mocked(createProviderDriver).mockImplementation(async () => ({
      async *sendMessage(message: string) {
        sent.push(message);
        nativeId = 'native-42';
        await gate.promise;
        yield { type: ProviderEventType.Content, text: 'private answer' };
      },
      async interrupt() {},
      getSessionId: () => nativeId,
      setSessionId: restore,
      canResume: true,
      dispose: vi.fn(),
    }));
    const { id } = await manager.createSession({
      provider: 'claude-cli',
      description: 'First pass',
      allowSubAgents: true,
    });
    const pending = manager.sendMessage(
      id,
      'private request',
      new AbortController().signal,
    );
    const base = join(Storage.getGlobalRuntimeDir(), 'external-agents');
    const folder = join(base, readdirSync(base)[0]);
    const file = join(folder, readdirSync(folder)[0]);
    await vi.waitFor(
      () => expect(readFileSync(file, 'utf8')).toContain('native-42'),
      { timeout: 4000 },
    );
    const snapshot = readFileSync(file, 'utf8');
    expect(snapshot).not.toContain('private request');
    expect(snapshot).not.toContain('External Agent Session Context');
    expect(snapshot).not.toContain('driver');
    manager.disposeAll();
    gate.resolve();
    await pending;
    expect(readFileSync(file, 'utf8')).not.toContain('private answer');
    // Simulate a hard reboot with the in-flight record and a reused PID.
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(snapshot), savedAt: 1 }),
    );
    writeFileSync(join(folder, 'broken.json'), '{');
    manager = openManager();
    nativeId = undefined;
    expect(manager.listSessions()).toMatchObject([
      { id, interrupted: true, busy: false, recovery: 'resume' },
    ]);
    expect(manager.getSessionDetail(id)?.info.nativeSessionId).toBe(
      'native-42',
    );
    expect(createProviderDriver).toHaveBeenCalledOnce();
    await manager.resumeSession(id);
    expect(restore).toHaveBeenCalledWith('native-42');
    expect(
      registerAgent.mock.calls
        .at(-1)![1]
        .excluded.has('external_agent_session'),
    ).toBe(false);
    expect(sent).toEqual(['private request']);
    await manager.sendMessage(
      id,
      'check progress',
      new AbortController().signal,
    );
    expect(sent).toEqual(['private request', 'check progress']);
    expect(manager.getSessionDetail(id)?.info.interrupted).toBe(false);
    expect(readFileSync(file, 'utf8')).not.toContain('private answer');
  });

  it('never turns unrecoverable history into a fresh chat and retains the saved entry on failure', async () => {
    const driver: ProviderDriver = {
      async *sendMessage() {
        yield { type: ProviderEventType.Content, text: 'done' };
      },
      async interrupt() {},
      getSessionId: () => 'native-id',
      dispose: vi.fn(),
      canResume: false,
    };
    vi.mocked(createProviderDriver).mockResolvedValue(driver);
    const { id } = await manager.createSession({ provider: 'codex-cli' });
    await manager.sendMessage(id, 'test', new AbortController().signal);
    manager.disposeAll();
    manager = openManager();
    await expect(
      manager.sendMessage(id, 'continue', new AbortController().signal),
    ).rejects.toThrow(/no resumable/);
    expect(createProviderDriver).toHaveBeenCalledOnce();
    expect(manager.listSessions()).toMatchObject([
      { id, recovery: 'unavailable' },
    ]);
    manager.killSession(id);
    expect(manager.listSessions()).toEqual([]);
  });

  it('isolates launch directories and detects a saved agent deleted while its driver loads', async () => {
    const driver = {
      async *sendMessage() {},
      async interrupt() {},
      getSessionId: () => undefined,
      dispose: vi.fn(),
      canResume: true,
      setSessionId: vi.fn(),
    };
    vi.mocked(createProviderDriver).mockResolvedValue(driver);
    const { id } = await manager.createSession({ provider: 'codex-cli' });
    const peer = openManager();
    const elsewhere = openManager(join(cwd, 'other-host'));
    try {
      expect(peer.listSessions()).toEqual([]);
      await expect(peer.resumeSession(id)).rejects.toThrow(
        /another Auditaria host/,
      );
      manager.disposeAll();
      manager = openManager();
      expect(elsewhere.listSessions()).toEqual([]);
      const gate = deferred<ProviderDriver>();
      vi.mocked(createProviderDriver).mockReturnValueOnce(gate.promise);
      const opening = manager.resumeSession(id);
      await vi.waitFor(() =>
        expect(createProviderDriver).toHaveBeenCalledTimes(2),
      );
      peer.killSession(id);
      gate.resolve(driver);
      await expect(opening).rejects.toThrow(/changed/);
      expect(manager.listSessions()).toEqual([]);
      expect(driver.dispose).toHaveBeenCalledTimes(2);
    } finally {
      peer.disposeAll();
      elsewhere.disposeAll();
    }
  });

  it('only releases an opted-in idle process, keeps the session and cancels release on kill', async () => {
    vi.stubEnv('AUDITARIA_AGENT_IDLE_MS', '2000');
    vi.useFakeTimers();
    try {
      const releaseIdleProcess = vi.fn();
      vi.mocked(createProviderDriver).mockResolvedValue({
        async *sendMessage() {},
        async interrupt() {},
        getSessionId: () => 'resumable',
        dispose: vi.fn(),
        canResume: true,
        releaseIdleProcess,
      });
      const { id } = await manager.createSession({ provider: 'claude-cli' });
      const send = () =>
        manager.sendMessage(id, 'message', new AbortController().signal);
      await send();
      vi.advanceTimersByTime(1500);
      await send();
      vi.advanceTimersByTime(1500);
      expect(releaseIdleProcess).not.toHaveBeenCalled();
      vi.advanceTimersByTime(500);
      expect(releaseIdleProcess).toHaveBeenCalledOnce();
      expect(manager.listSessions()[0].nativeSessionId).toBe('resumable');
      await send();
      manager.killSession(id);
      vi.advanceTimersByTime(3000);
      expect(releaseIdleProcess).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('wakes once after an initial turn, rechecks unread mail, and cancels a queued wake on kill', async () => {
    vi.useFakeTimers();
    try {
      const turns: string[] = [];
      const busy = deferred<void>();
      vi.mocked(createProviderDriver).mockResolvedValue({
        async *sendMessage(message: string) {
          turns.push(message);
          if (message === 'working') await busy.promise;
          yield { type: ProviderEventType.Content, text: 'done' };
        },
        async interrupt() {},
        getSessionId: () => 'test-session',
        dispose: vi.fn(),
        canResume: true,
      });
      const { id } = await manager.createSession({
        provider: 'claude-cli',
        mode: 'work',
      });
      const wake = registerAgent.mock.calls.at(-1)![1].hivePeer!.wake!;
      wake(() => true);
      await vi.advanceTimersByTimeAsync(2000);
      expect(turns).toHaveLength(0);
      const working = manager.sendMessage(
        id,
        'working',
        new AbortController().signal,
      );
      wake(() => true);
      await vi.advanceTimersByTimeAsync(2000);
      expect(turns).toEqual(['working']);
      busy.resolve();
      await working;
      await vi.advanceTimersByTimeAsync(1000);
      expect(turns).toHaveLength(2);
      expect(turns[1]).toContain('hive_check');
      wake(() => false);
      await vi.advanceTimersByTimeAsync(31000);
      expect(turns).toHaveLength(2);
      wake(() => true);
      manager.killSession(id);
      await vi.advanceTimersByTimeAsync(31000);
      expect(turns).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces cold concurrent requests and stops its owned listener once', async () => {
    const gate = deferred<number>();
    startServer.mockReturnValue(gate.promise);
    const requests = Array.from({ length: 4 }, () => manager.getToolBridge());
    await vi.waitFor(() => expect(startServer).toHaveBeenCalled());
    gate.resolve(19751);
    expect(await Promise.all(requests)).toEqual(
      Array.from({ length: 4 }, () => ({
        port: 19751,
        scriptPath: 'bridge.js',
      })),
    );
    expect(startServer).toHaveBeenCalledOnce();
    expect(servers).toHaveLength(1);
    manager.disposeAll();
    manager.disposeAll();
    expect(servers[0].stop).toHaveBeenCalledOnce();
    await expect(manager.getToolBridge()).resolves.toBeUndefined();
    expect(startServer).toHaveBeenCalledOnce();
  });

  it('closes a listener whose startup completes after disposal', async () => {
    const gate = deferred<number>();
    startServer.mockReturnValue(gate.promise);
    const pending = manager.getToolBridge();
    await vi.waitFor(() => expect(startServer).toHaveBeenCalledOnce());
    manager.disposeAll();
    gate.resolve(19751);
    await expect(pending).resolves.toBeUndefined();
    expect(servers[0].stop).toHaveBeenCalledOnce();
  });

  it('does not start a listener when disposal races script resolution', async () => {
    const gate = deferred<string | undefined>();
    vi.mocked(resolveBridgeScriptPath).mockReturnValue(gate.promise);
    const pending = manager.getToolBridge();
    manager.disposeAll();
    gate.resolve('bridge.js');
    await expect(pending).resolves.toBeUndefined();
    expect(startServer).not.toHaveBeenCalled();
  });

  it('keeps an injected shared listener and closes the displaced pending listener', async () => {
    const shared = new ToolExecutorServer(registry);
    await shared.start();
    const gate = deferred<number>();
    startServer.mockReturnValue(gate.promise);
    const pending = manager.getToolBridge();
    await vi.waitFor(() => expect(startServer).toHaveBeenCalledTimes(2));
    manager.setToolBridgeInfo(shared, 'shared-bridge.js');
    gate.resolve(19752);
    await expect(pending).resolves.toEqual({
      port: 19751,
      scriptPath: 'shared-bridge.js',
    });
    expect(servers[1].stop).toHaveBeenCalledOnce();
    manager.disposeAll();
    expect(servers[0].stop).not.toHaveBeenCalled();
  });

  it('releases a replaced owned listener without stopping the shared replacement', async () => {
    await manager.getToolBridge();
    const shared = new ToolExecutorServer(registry);
    await shared.start();
    manager.setToolBridgeInfo(shared, 'shared-bridge.js');
    expect(servers[0].stop).toHaveBeenCalledOnce();
    manager.disposeAll();
    expect(servers[1].stop).not.toHaveBeenCalled();
  });

  it('starts an owned listener when the borrowed server has been stopped by its owner', async () => {
    const shared = new ToolExecutorServer(registry);
    await shared.start();
    manager.setToolBridgeInfo(shared, 'shared-bridge.js');
    shared.stop();
    await expect(manager.getToolBridge()).resolves.toEqual({
      port: 19751,
      scriptPath: 'shared-bridge.js',
    });
    expect(startServer).toHaveBeenCalledTimes(2);
    manager.disposeAll();
    expect(servers[0].stop).toHaveBeenCalledOnce();
    expect(servers[1].stop).toHaveBeenCalledOnce();
  });

  it('allows a failed bridge startup to be retried', async () => {
    startServer.mockRejectedValueOnce(new Error('No available ports'));
    await expect(manager.getToolBridge()).resolves.toBeUndefined();
    await expect(manager.getToolBridge()).resolves.toMatchObject({
      port: 19751,
    });
    expect(startServer).toHaveBeenCalledTimes(2);
  });

  it('does not create a driver when disposal races bridge initialization', async () => {
    const gate = deferred<number>();
    startServer.mockReturnValue(gate.promise);
    const pending = manager.createSession({ provider: 'claude-cli' });
    await vi.waitFor(() => expect(startServer).toHaveBeenCalledOnce());
    manager.disposeAll();
    gate.resolve(19751);
    await expect(pending).rejects.toThrow('disposed');
    expect(createProviderDriver).not.toHaveBeenCalled();
  });

  it('disposes a driver that arrives after shutdown without registering its session', async () => {
    const gate = deferred<ProviderDriver>();
    vi.mocked(createProviderDriver).mockReturnValue(gate.promise);
    const pending = manager.createSession({ provider: 'claude-cli' });
    await vi.waitFor(() => expect(createProviderDriver).toHaveBeenCalledOnce());
    manager.disposeAll();
    const driver: ProviderDriver = {
      async *sendMessage() {},
      async interrupt() {},
      getSessionId: () => undefined,
      dispose: vi.fn(),
      canResume: false,
    };
    gate.resolve(driver);
    await expect(pending).rejects.toThrow('disposed');
    expect(driver.dispose).toHaveBeenCalledOnce();
    expect(manager.listSessions()).toEqual([]);
  });
});
