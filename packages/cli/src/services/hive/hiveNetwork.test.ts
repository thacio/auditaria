/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Real loopback transports only, isolated homes and ephemeral ports.
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { startHiveHub, type HiveHubHandle } from './HiveHub.js';
import { HiveExposure, probeHive } from './HiveExposure.js';
import type { TunnelHandle } from './HiveTunnel.js';
import { createHivePeers } from './hivePeers.js';
import { writeJsonFile } from './HiveStore.js';
import {
  rememberHiveAddress,
  reconnectUrls,
  discoverHives,
  formatDiscovery,
} from './hiveShim.js';
import { registerHiveMcpBridge } from '../../../../core/src/providers/mcp-bridge/hiveMcpBridge.js';
import { ToolExecutorServer } from '../../../../core/src/providers/mcp-bridge/toolExecutorServer.js';
import type { ToolRegistry } from '../../../../core/src/tools/tool-registry.js';

vi.mock('../../../../core/src/utils/partUtils.js', () => ({
  partToString: String,
}));
vi.mock('../../../../core/src/workflow/structuredOutputTool.js', () => ({
  structuredOutputSchemaFor: () => undefined,
}));

let dir: string;
let hub: HiveHubHandle;
let server: ToolExecutorServer;
let port: number;
const pass = 'network-test-secret';
const address = () => 'http://127.0.0.1:' + hub.port + '/' + hub.urlToken;
function publish() {
  writeJsonFile(
    path.join(dir, '.auditaria', 'hive', 'instances', 'test', 'config.json'),
    { url: address(), passphrase: pass, relayFingerprint: hub.hubFingerprint },
  );
  writeJsonFile(path.join(dir, '.auditaria', 'hive', 'hub-info.json'), {
    url: address(),
    loopbackUrl: address(),
    urlToken: hub.urlToken,
    pid: process.pid,
    relayFingerprint: hub.hubFingerprint,
  });
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-network-'));
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, dir);
  for (const key of ['AUDITARIA_HIVE_PASSPHRASE', 'HIVE_PASS'])
    vi.stubEnv(key, '');
  expect(os.homedir()).toBe(dir);
  hub = await startHiveHub({
    dataDir: path.join(dir, 'relay'),
    passphrase: pass,
    port: 0,
  });
  publish();
  registerHiveMcpBridge(createHivePeers);
  const registry = {
    getAllTools: () => [
      {
        name: 'hive_connect',
        constructor: { Bridgeable: true },
        schema: { name: 'hive_connect' },
        buildAndExecute: async () => ({ llmContent: 'Native Auditaria inbox' }),
      },
      {
        name: 'delegate',
        constructor: { Bridgeable: true },
        schema: { name: 'delegate' },
        buildAndExecute: async () => {
          server.registerAgent('agent-team', {
            caller: () => undefined,
            excluded: new Set(),
            hivePeer: {
              id: 'agent-team',
              nickname: 'artist',
              provider: 'codex',
              cwd: dir,
            },
          });
          return { llmContent: 'opened' };
        },
      },
      {
        name: 'ordinary',
        constructor: { Bridgeable: true },
        schema: { name: 'ordinary' },
        buildAndExecute: async () => ({ llmContent: 'unchanged' }),
      },
    ],
  } as unknown as ToolRegistry;
  server = new ToolExecutorServer(registry, true);
  port = await server.start(0);
});
afterEach(async () => {
  server?.stop();
  registerHiveMcpBridge(undefined);
  await hub?.close();
  vi.unstubAllEnvs();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function client(id: string | undefined, scope = '') {
  return async (name: string, args: Record<string, unknown> = {}) => {
    const response = await fetch('http://127.0.0.1:' + port + '/mcp' + scope, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args, _meta: { threadId: id } },
      }),
    });
    if (!response.ok) return { isError: true, text: 'HTTP ' + response.status };
    const reply = (await response.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    return {
      isError: reply.result.isError,
      text: reply.result.content[0].text,
      notice: reply.result.content[1]?.text,
    };
  };
}

it('routes a standalone --port bridge to an independent inbox and reserves the native identity for the host provider', async () => {
  registerHiveMcpBridge(() =>
    createHivePeers(undefined, async () => discoverHives()[0]),
  );
  const origin = 'http://127.0.0.1:' + port;
  const caller = { provider: 'claude', nativeSessionId: randomUUID() };
  const list = async (callId = '') => {
    const res = await fetch(
      origin +
        '/tools' +
        (callId ? '?callId=' + encodeURIComponent(callId) : ''),
    );
    const tools = (await res.json()) as Array<{ name: string }>;
    return tools.map((t) => t.name);
  };
  const invoke = async (
    tool: string,
    params: Record<string, unknown> = {},
    callId?: string,
  ) => {
    const res = await fetch(origin + '/execute', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, params, caller, callId }),
    });
    return (await res.json()) as { content: string; isError: boolean };
  };
  expect(await list()).toContain('hive_join_local');
  await invoke('ordinary');
  expect(fs.existsSync(path.join(dir, '.auditaria', 'hive', 'shim'))).toBe(
    false,
  );
  expect(await list(server.nativeCallId)).not.toContain('hive_join_local');
  expect(await list('stale-provider')).not.toContain('hive_connect');
  expect((await invoke('hive_connect', {}, 'stale-provider')).isError).toBe(
    true,
  );
  expect((await invoke('hive_connect', {}, server.nativeCallId)).content).toBe(
    'Native Auditaria inbox',
  );
  expect(hub.listRoster()).toHaveLength(0);
  const result = await invoke('hive_connect', { nickname: 'game-dev' });
  expect(result.content).toContain('Independent Hive peer');
  expect(result.content).toContain('No complete role route');
  const dev = hub.listRoster()[0].card;
  expect(dev.clientKind).toBe('mcp-shim');
  expect(
    (await invoke('hive_describe', { project: 'game', role: 'development' }))
      .isError,
  ).toBe(false);
  await vi.waitFor(async () =>
    expect((await invoke('hive_status')).content).toContain(
      'Verified route @game/development',
    ),
  );
  expect(hub.listRoster().map((e) => e.card.nodeId)).toEqual([dev.nodeId]);
  const other = client(randomUUID());
  await other('hive_join_local', {
    nickname: 'other',
    project: 'game',
    role: 'development',
  });
  await vi.waitFor(async () =>
    expect((await invoke('hive_status')).content).toContain(
      'Ambiguous @game/development',
    ),
  );
  expect(
    (
      await invoke('hive_send', {
        to: '@game/development',
        body: 'wrong recipient',
      })
    ).isError,
  ).toBe(true);
  await other('hive_describe', { role: 'marketing' });
  await vi.waitFor(async () =>
    expect((await invoke('hive_status')).content).toContain(
      'Verified route @game/development',
    ),
  );
  await other('hive_send', {
    to: '@game/development',
    body: 'Review this brief',
  });
  await vi.waitFor(async () =>
    expect((await invoke('hive_check')).content).toContain('Review this brief'),
  );
}, 60000);

it('enrolls identified sessions on ordinary calls, keeps inboxes independent and wakes managed workers for direct requests', async () => {
  registerHiveMcpBridge(() =>
    createHivePeers(undefined, async () => discoverHives()[0]),
  );
  const lead = client(randomUUID());
  expect((await client(undefined)('ordinary')).text).toBe('unchanged');
  expect(hub.listRoster()).toHaveLength(0);
  expect((await lead('ordinary')).text).toBe('unchanged');
  await vi.waitFor(() => expect(hub.listRoster()).toHaveLength(1), {
    timeout: 10000,
  });
  const leadName = hub.listRoster()[0].card.nickname;
  expect((await lead('hive_status')).text).toContain(leadName);
  const wake = vi.fn<(check: () => boolean) => void>();
  const release = server.registerAgent('agent-auto', {
    caller: () => undefined,
    excluded: new Set(),
    hivePeer: {
      id: 'agent-auto',
      nickname: 'dev',
      provider: 'codex',
      cwd: path.join(dir, 'snail'),
      wake,
    },
  });
  const dev = client(undefined, '/agent-auto');
  await vi.waitFor(
    () =>
      expect(hub.listRoster().find((e) => e.temporary)?.card.nickname).toBe(
        'dev',
      ),
    { timeout: 10000 },
  );
  const worker = hub.listRoster().find((e) => e.temporary)!;
  expect(() => hub.delegate(worker.card.nodeId, 'administrator')).toThrow();
  await lead('hive_send', {
    to: '#snail',
    kind: 'request',
    body: 'group task',
  });
  await vi.waitFor(async () =>
    expect((await dev('ordinary')).notice).toContain('unread'),
  );
  expect(wake).not.toHaveBeenCalled();
  await lead('hive_send', { to: 'dev', kind: 'request', body: 'direct task' });
  await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
  const pending = wake.mock.calls[0][0];
  expect(pending()).toBe(true);
  expect((await dev('hive_check')).text).toContain('direct task');
  expect(pending()).toBe(false);
  expect((await lead('ordinary')).notice ?? '').not.toContain('unread');
  await dev('hive_leave');
  await dev('ordinary');
  expect((await dev('hive_status')).text).not.toContain(leadName);
  release();
  await lead('hive_leave');
  await lead('ordinary');
  expect((await lead('hive_status')).text).not.toContain('You are "');
  await vi.waitFor(() =>
    expect(hub.listRoster().filter((e) => e.online)).toHaveLength(0),
  );
}, 60000);

it('sponsors managed work automatically for a delegated HTTP parent under invite-only enrollment', async () => {
  registerHiveMcpBridge(() =>
    createHivePeers(undefined, async () => discoverHives()[0]),
  );
  const lead = client(randomUUID());
  await lead('hive_join_local', { nickname: 'lead', project: 'snail' });
  const id = hub.listRoster()[0].card.nodeId;
  hub.delegate(id, 'coordinator');
  hub.setLocalPolicy('invite');
  await vi.waitFor(async () =>
    expect((await lead('hive_status')).text).toContain('authority=coordinator'),
  );
  expect((await lead('delegate')).text).toBe('opened');
  await vi.waitFor(
    () =>
      expect(hub.listRoster().find((e) => e.temporary)).toMatchObject({
        sponsoredBy: id,
        card: { project: 'snail', nickname: 'artist' },
        trust: 'full',
      }),
    { timeout: 10000 },
  );
  expect((await lead('hive_manage', { action: 'diagnose' })).text).toContain(
    'artist',
  );
  expect(
    (await lead('hive_manage', { action: 'remove', nickname: 'artist' }))
      .isError,
  ).toBe(false);
  expect(hub.listRoster()).toHaveLength(1);
}, 60000);

it('allows scoped local enrollment without a passphrase in the tool result', async () => {
  const lead = client(randomUUID());
  await lead('hive_join_local', { nickname: 'lead', project: 'snail' });
  expect((await lead('hive_manage', { action: 'invite' })).isError).toBe(true);
  hub.delegate(hub.listRoster()[0].card.nodeId, 'coordinator');
  hub.setLocalPolicy('invite');
  const invite = await lead('hive_manage', { action: 'invite' });
  expect(invite.text).not.toContain(pass);
  const { code } = JSON.parse(invite.text) as { code: string };
  const worker = client(randomUUID());
  const join = await worker('hive_join_local', {
    code,
    nickname: 'developer',
    project: 'other',
  });
  expect(join.text).toContain('Joined the hive');
  expect(
    hub.listRoster().find((e) => e.card.nickname === 'developer')?.card.project,
  ).toBe('snail');
  expect(
    (await lead('hive_manage', { action: 'trust', nickname: 'developer' }))
      .isError,
  ).toBe(false);
  expect((await lead('hive_manage', { action: 'sponsor' })).isError).toBe(true);
  expect((await lead('hive_manage', { action: 'expose' })).isError).toBe(true);
  expect((await worker('hive_manage', { action: 'pause' })).isError).toBe(true);
}, 60000);

it('isolates HTTP agents, routes by project and role, and limits managed sessions to work mode', async () => {
  const lead = client(randomUUID());
  const marketing = client(randomUUID());
  const training = client(randomUUID());
  const release = server.registerAgent('agent-worker', {
    caller: () => undefined,
    excluded: new Set(['hive_connect']),
    hivePeer: {
      id: 'agent-worker',
      provider: 'codex',
      cwd: path.join(dir, 'snail'),
    },
  });
  const worker = client(undefined, '/agent-worker');
  server.registerAgent('agent-consult', {
    caller: () => undefined,
    excluded: new Set(['hive_connect']),
  });
  expect(
    (await client(undefined, '/agent-consult')('hive_join_local')).isError,
  ).toBe(true);
  const discovery = await lead('hive_discover');
  expect(discovery.text).toContain('local hub');
  expect(discovery.text).not.toContain(pass);
  expect(discovery.text).not.toContain(hub.urlToken);
  const joins = await Promise.all([
    lead('hive_join_local', {
      nickname: 'lead',
      project: 'Snail',
      role: 'director',
    }),
    marketing('hive_connect', {
      nickname: 'ads',
      project: 'snail',
      role: 'marketing',
    }),
    training('hive_join_local', { nickname: 'trainer', project: 'music' }),
    worker('hive_join_local', { nickname: 'dev', role: 'engineer' }),
  ]);
  for (const join of joins) expect(join.text).toContain('Joined the hive');
  expect(hub.listRoster().filter((e) => e.online)).toHaveLength(4);
  const status = await marketing('hive_status', { project: 'snail' });
  expect(status.text).toContain('role=director');
  expect(status.text).not.toContain('trainer');
  expect(
    (
      await marketing('hive_send', {
        to: '@snail/director',
        body: 'launch date?',
      })
    ).text,
  ).toContain('lead: delivered');
  await vi.waitFor(async () =>
    expect((await lead('hive_check')).text).toContain('launch date?'),
  );
  expect((await worker('hive_check')).text).not.toContain('launch date?');
  await lead('hive_send', { to: '#snail', body: 'build ready' });
  for (const check of [worker, marketing])
    await vi.waitFor(async () =>
      expect((await check('hive_check')).text).toContain('build ready'),
    );
  expect((await training('hive_check')).text).not.toContain('build ready');
  const claims = await Promise.all(
    [training, worker].map((c) =>
      c('hive_object', { action: 'acquire', name: 'gpu0' }),
    ),
  );
  expect(claims.filter((c) => !c.isError)).toHaveLength(1);
  expect(claims.find((c) => c.isError)?.text).toContain('Busy');
  release();
  expect((await worker('hive_check')).text).toBe('HTTP 404');
  await vi.waitFor(() =>
    expect(
      hub.listRoster().find((e) => e.card.nickname === 'dev'),
    ).toBeUndefined(),
  );
});

it('gives metadata-free callers independent return keys and never guesses an inbox', async () => {
  const call = client(undefined);
  expect((await call('hive_check')).isError).toBe(true);
  const join = await call('hive_join_local', { nickname: 'guest' });
  const key = /peer_key=([a-f0-9-]+)/.exec(join.text)?.[1];
  expect(key).toBeTruthy();
  expect((await call('hive_status', { peer_key: key })).text).toContain(
    'You are "guest"',
  );
});

it('resumes a durable HTTP inbox across chat IDs only with the private key and never displaces a live owner', async () => {
  const previous = client(randomUUID());
  const next = client(randomUUID());
  const sender = client(randomUUID());
  const join = await previous('hive_join_local', {
    nickname: 'old-role',
    project: 'shared',
    role: 'lead',
  });
  const key = /peer_key=([a-f0-9-]+)/.exec(join.text)?.[1];
  expect(key).toBeTruthy();
  const id = hub.listRoster()[0].card.nodeId;
  expect((await next('hive_status')).text).toContain('No saved identity');
  expect((await next('hive_resume', { nickname: 'old-role' })).isError).toBe(
    true,
  );
  expect((await next('hive_resume', { peer_key: randomUUID() })).isError).toBe(
    true,
  );
  expect((await next('hive_resume', { peer_key: key })).isError).toBe(true);
  expect(hub.listRoster()).toHaveLength(1);
  await sender('hive_join_local', { nickname: 'sender' });
  expect((await sender('hive_status')).text).not.toContain(key);
  expect(
    (await sender('hive_send', { to: 'old-role', body: 'saved private mail' }))
      .isError,
  ).toBe(false);
  await vi.waitFor(async () =>
    expect((await previous('hive_status')).text).toContain('unread: 1'),
  );
  await previous('hive_leave');
  expect(
    (await next('hive_resume', { peer_key: key, nickname: 'wrong' })).isError,
  ).toBe(true);
  expect(
    (await next('hive_resume', { peer_key: key, nickname: 'old-role' })).text,
  ).toContain('Resumed the same');
  expect((await next('hive_check')).text).toContain('saved private mail');
  expect(
    (await next('hive_join_local', { nickname: 'new-role' })).isError,
  ).toBe(true);
  await next('hive_leave');
  expect((await next('hive_resume')).text).toContain('You are "old-role"');
  expect(hub.listRoster()).toHaveLength(2);
  expect(
    hub.listRoster().find((e) => e.card.nickname === 'old-role')?.card.nodeId,
  ).toBe(id);
}, 60000);

it('rejects duplicate durable names at enrollment without creating a suffixed peer', async () => {
  const lead = client(randomUUID());
  const other = client(randomUUID());
  await lead('hive_join_local', { nickname: 'lead' });
  const conflict = await other('hive_join_local', { nickname: 'lead' });
  expect(conflict.isError).toBe(true);
  expect(conflict.text).toContain('Nickname unavailable');
  expect(hub.listRoster().map((e) => e.card.nickname)).toEqual(['lead']);
  expect(
    (await other('hive_join_local', { nickname: 'another' })).isError,
  ).toBe(false);
});

it('reconnects on a new port and drains spooled mail once, including after sender restart', async () => {
  const a = client(randomUUID());
  const b = client(randomUUID());
  await a('hive_join_local', { nickname: 'source' });
  await b('hive_join_local', { nickname: 'destination' });
  await vi.waitFor(async () =>
    expect((await a('hive_status')).text).toContain('destination'),
  );
  await hub.close();
  await vi.waitFor(async () =>
    expect((await a('hive_status')).text).not.toContain('Connection: online'),
  );
  expect(
    (await a('hive_send', { to: 'destination', body: 'queued while down' }))
      .text,
  ).toContain('spooled');
  server.stop();
  port = await server.start(0);
  hub = await startHiveHub({
    dataDir: path.join(dir, 'relay'),
    passphrase: pass,
    port: 0,
  });
  publish();
  await a('hive_status');
  await b('hive_status');
  await vi.waitFor(
    async () =>
      expect((await b('hive_check')).text).toContain('queued while down'),
    { timeout: 12000, interval: 150 },
  );
  expect((await b('hive_check')).text).not.toContain('queued while down');
  expect((await a('hive_status')).text).toContain('Outgoing: 0 pending');
});

it('checks the public WebSocket before advertising, withdraws on exit, and keeps local peers online', async () => {
  const proc = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
  });
  const stop = vi.fn();
  const changed = vi.fn();
  const exposure = new HiveExposure(
    hub,
    changed,
    async (p) =>
      ({ proc, stop, url: 'http://127.0.0.1:' + p }) as unknown as TunnelHandle,
  );
  const local = client(randomUUID());
  await local('hive_join_local', { nickname: 'local' });
  await exposure.open();
  expect(changed).toHaveBeenCalledWith(exposure.url);
  expect(
    await probeHive(address(), 'wrong', new AbortController().signal),
  ).toBe(false);
  proc.emit('exit', 1);
  expect(exposure.url).toBeUndefined();
  expect(stop).toHaveBeenCalled();
  expect((await local('hive_status')).text).toContain('Connection: online');
});

it('lists distinct saved hives without credentials and groups rotating addresses', () => {
  for (const [key, url] of [
    ['old', 'https://old.example/' + hub.urlToken],
    ['other', 'https://other.example/otherToken'],
  ]) {
    writeJsonFile(
      path.join(dir, '.auditaria', 'hive', 'instances', key, 'config.json'),
      { url, passphrase: pass },
    );
  }
  expect(discoverHives()).toHaveLength(2);
  expect(formatDiscovery()).not.toContain('otherToken');
});

it('shares verified tunnel changes only with local peers pinned to that relay and token', () => {
  const old = 'https://old.example/token';
  const next = 'https://fresh.example/token';
  rememberHiveAddress(next, 'known', dir);
  expect(reconnectUrls(old, 'known', undefined, dir)).toEqual([next]);
  expect(reconnectUrls(old, 'other', undefined, dir)).toEqual([]);
  expect(reconnectUrls(old + '2', 'known', undefined, dir)).toEqual([]);
  rememberHiveAddress('http://127.0.0.1:1/token', 'known', dir);
  expect(reconnectUrls(old, 'known', undefined, dir)).toEqual([next]);
});

it('discards a temporary HTTP worker and retains durable teammates', async () => {
  const worker = client(randomUUID());
  const lead = client(randomUUID());
  await lead('hive_join_local', { nickname: 'durable' });
  const join = await worker('hive_join_local', {
    nickname: 'once',
    temporary: true,
  });
  expect(join.isError).toBe(false);
  expect(
    hub.listRoster().find((e) => e.card.nickname === 'once')?.temporary,
  ).toBe(true);
  await worker('hive_leave');
  await vi.waitFor(() => expect(hub.listRoster()).toHaveLength(1));
  expect(
    fs.readdirSync(path.join(dir, '.auditaria', 'hive', 'workers')),
  ).toHaveLength(0);
  expect((await lead('hive_status')).text).not.toContain('once');
  expect((await lead('hive_start_local')).isError).toBe(true);
});

it('retries a failed public address once and ignores expiry of the old process', async () => {
  const procs = [new EventEmitter(), new EventEmitter()];
  let attempts = 0;
  const stop = vi.fn();
  const changed = vi.fn();
  const exposure = new HiveExposure(
    hub,
    changed,
    async (p) =>
      ({
        url: 'http://127.0.0.1:' + p,
        proc: Object.assign(procs[attempts++], {
          exitCode: null,
          signalCode: null,
        }),
        stop,
      }) as unknown as TunnelHandle,
    async (url, pin, signal, fail) => {
      if (attempts === 1) {
        fail?.('DNS resolution');
        return false;
      }
      return probeHive(url, pin, signal);
    },
    0,
  );
  try {
    await exposure.open();
    expect(attempts).toBe(2);
    expect(stop).toHaveBeenCalledTimes(1);
    procs[0].emit('exit', 1);
    expect(exposure.url).toBeTruthy();
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    exposure.close();
  }
  expect(stop).toHaveBeenCalledTimes(2);
});

it('only offers local startup when explicitly enabled and ignores extra request arguments', async () => {
  const start = vi.fn(async () => {});
  const peers = createHivePeers(start);
  try {
    expect(peers.tools.map((t) => t.name)).toContain('hive_start_local');
    expect(
      (
        await peers.execute({
          tool: 'hive_start_local',
          params: { public: true, port: 9999 },
        })
      ).isError,
    ).toBe(false);
    expect(start.mock.calls).toEqual([[]]);
    expect(peers.tools.map((t) => t.name)).not.toContain('hive_expose');
  } finally {
    peers.dispose();
  }
});
