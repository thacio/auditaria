/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Native slash commands against a real ephemeral hub and isolated home.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import express from 'express';
import { once } from 'node:events';
import { createHiveRouter } from '../web/http/hiveRoutes.js';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '@google/gemini-cli-core';
import type { CommandContext } from '../../ui/commands/types.js';
import {
  hiveCommand,
  autoConnectHive,
  initializeAutomaticHive,
  automaticHiveConnection,
  hiveOverview,
  stopHiveIfRunning,
} from '../../ui/commands/hiveCommand.js';
import {
  getActiveHiveService,
  saveHiveConfig,
  loadHiveConfig,
} from './HiveService.js';
import {
  discoverHives,
  acquireWorkerInstance,
  runningLocalHive,
} from './hiveShim.js';
import { createHivePeer } from './hivePeer.js';
import { getHubInfoPath } from './hivePaths.js';

vi.mock('@google/gemini-cli-core', () => ({
  registerHiveTransport: vi.fn(),
  registerHiveConnector: vi.fn(),
  HIVE_CAPABILITIES_GUIDE: 'guide',
  debugLogger: { debug: vi.fn(), error: vi.fn() },
}));
vi.mock('./HiveTunnel.js', () => ({
  startQuickTunnel: vi.fn(() => {
    throw new Error('No network in test');
  }),
}));
let home: string;
const config = { getGeminiClient: () => undefined } as unknown as Config;
async function command(name: string, args = '') {
  const action = hiveCommand.subCommands!.find((c) => c.name === name)!.action!;
  const res = await action(
    { services: { agentContext: { config } } } as unknown as CommandContext,
    args,
  );
  if (!res || res.type !== 'message')
    throw new Error('Missing command response');
  return res.content;
}
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'native-hive-'));
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home);
  for (const key of [
    'AUDITARIA_HIVE_PASSPHRASE',
    'HIVE_PASS',
    'AUDITARIA_HIVE_INSTANCE',
  ])
    vi.stubEnv(key, '');
  expect(os.homedir()).toBe(home);
  saveHiveConfig({ hub: { port: 0 } });
});
afterEach(async () => {
  await stopHiveIfRunning();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});
it('starts once and restores the explicitly joined host without opening a tunnel', async () => {
  await Promise.all([
    initializeAutomaticHive(config),
    initializeAutomaticHive(config),
  ]);
  const address = await automaticHiveConnection();
  expect(address?.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
  expect(hiveOverview().joined).toBe(false);
  await command('join');
  const host = getActiveHiveService()!;
  await host.connect({});
  const id = loadHiveConfig().nodeId;
  const worker = createHivePeer(acquireWorkerInstance(), { temporary: true });
  try {
    await vi.waitFor(() => expect(worker.state()).toBe('online'), {
      timeout: 10000,
    });
    const sent = await worker.call('hive_send', {
      to: host.getNickname(),
      body: 'Keep this until the host checks.',
    });
    expect(sent.isError).toBe(false);
    expect(sent.content).toContain('pull-only');
    await vi.waitFor(() => expect(host.getUnreadCount()).toBe(1));
  } finally {
    worker.dispose();
  }
  await stopHiveIfRunning();
  saveHiveConfig({ ...loadHiveConfig(), hub: { port: 0 } });
  await initializeAutomaticHive(config);
  const restored = getActiveHiveService()!;
  await restored.connect({});
  expect(restored.getDeliveryMode()).toBe('manual');
  expect(await restored.check({})).toContain(
    'Keep this until the host checks.',
  );
  expect(restored.getUnreadCount()).toBe(0);
  expect(hiveOverview().peers.map((p) => p.id)).toEqual([id]);
  expect((await automaticHiveConnection())?.relayFingerprint).toBe(
    address?.relayFingerprint,
  );
  expect(hiveOverview().connection).toBe('local');
}, 60000);

it('advertises manual by default and changes delivery without submitting a model prompt', async () => {
  expect(await command('delivery')).toContain('Current delivery: manual');
  await command('start');
  await command('join');
  const host = getActiveHiveService()!;
  await host.connect({});
  await vi.waitFor(() =>
    expect(host.getRoster()[0]?.card.deliveryMode).toBe('manual'),
  );
  expect(await command('delivery', 'auto')).toContain('set to auto');
  await stopHiveIfRunning();
  saveHiveConfig({ ...loadHiveConfig(), hub: { port: 0 } });
  await autoConnectHive(config);
  const resumed = getActiveHiveService()!;
  await resumed.connect({});
  expect(resumed.getDeliveryMode()).toBe('auto');
  expect(await command('delivery', 'manual')).toContain('set to manual');
  expect(loadHiveConfig().delivery).toBe('manual');
  await vi.waitFor(() =>
    expect(resumed.getRoster()[0]?.card.deliveryMode).toBe('manual'),
  );
}, 60000);

it('opts standalone agents in only on the automatic host and honors explicit leave', async () => {
  await command('start');
  expect(runningLocalHive(true)).toBeUndefined();
  await stopHiveIfRunning();
  saveHiveConfig({ ...loadHiveConfig(), hub: { port: 0 } });
  await initializeAutomaticHive(config);
  expect(runningLocalHive(true)?.url).toBe(loadHiveConfig().url);
  const worker = createHivePeer(acquireWorkerInstance(), { temporary: true });
  try {
    await vi.waitFor(() => expect(worker.state()).toBe('online'), {
      timeout: 10000,
    });
    await worker.call('hive_leave', {});
    expect(worker.state()).toBeUndefined();
  } finally {
    worker.dispose();
  }
}, 60000);

it('hosts locally, joins, leaves without stopping the relay and restarts with the same identity', async () => {
  expect(await command('start')).toContain('Local Hive is ready');
  expect(getActiveHiveService()).toBeUndefined();
  const [local] = discoverHives();
  expect(local.local).toBe(true);
  expect(await command('invite')).toContain('No public');
  expect(await command('status')).not.toContain(local.passphrase);
  await command('join');
  await getActiveHiveService()!.connect({});
  const original = loadHiveConfig();
  expect(original.joined).toBe(true);
  await command('leave');
  expect(getActiveHiveService()).toBeUndefined();
  expect(discoverHives()[0].local).toBe(true);
  await command('join');
  await getActiveHiveService()!.connect({});
  await command('stop');
  expect(fs.existsSync(getHubInfoPath())).toBe(false);
  saveHiveConfig({ ...loadHiveConfig(), hub: { port: 0 } });
  await autoConnectHive(config);
  await getActiveHiveService()!.connect({});
  expect(loadHiveConfig().nodeId).toBe(original.nodeId);
  expect(loadHiveConfig().relayFingerprint).toBe(original.relayFingerprint);
  expect(await command('status')).toContain('local only');
});

it('keeps the last verified native membership when a different address fails', async () => {
  await command('start');
  const [local] = discoverHives();
  vi.stubEnv('AUDITARIA_HIVE_INSTANCE', 'peer');
  saveHiveConfig({
    url: 'https://saved.example/old',
    relayFingerprint: 'known',
    passphrase: 'previous',
  });
  // An independent peer connects to the running relay with an invalid secret.
  const { HiveService } = await import('./HiveService.js');
  const peer = new HiveService(config, {
    url: local.url,
    passphrase: 'invalid',
    candidate: { url: local.url, passphrase: 'invalid' },
  });
  try {
    peer.start();
    await expect(peer.connect({})).rejects.toThrow(/passphrase/);
    expect(loadHiveConfig()).toMatchObject({
      url: 'https://saved.example/old',
      passphrase: 'previous',
      relayFingerprint: 'known',
    });
  } finally {
    await peer.stop();
    vi.stubEnv('AUDITARIA_HIVE_INSTANCE', '');
  }
});

it('controls a local host through the console without exposing credentials in status', async () => {
  const app = express();
  app.use('/api/hive', createHiveRouter());
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('No test port');
    const origin = 'http://127.0.0.1:' + address.port;
    const post = (
      action: string,
      headers: Record<string, string> = {},
      fields: Record<string, unknown> = {},
    ) =>
      fetch(origin + '/api/hive', {
        method: 'POST',
        headers: {
          origin,
          'Content-Type': 'application/json',
          'X-Auditaria-Hive': '1',
          ...headers,
        },
        body: JSON.stringify({ action, ...fields }),
      });
    expect(
      (await post('start', { origin: 'https://evil.example' })).status,
    ).toBe(403);
    expect((await post('start', { 'X-Auditaria-Hive': '' })).status).toBe(403);
    expect(
      (await post('start', { 'X-Forwarded-For': '127.0.0.1' })).status,
    ).toBe(403);
    expect((await post('start')).ok).toBe(true);
    expect((await post('reset')).status).toBe(409);
    await command('join');
    const service = getActiveHiveService()!;
    await service.connect({});
    const id = loadHiveConfig().nodeId;
    await expect(service.manage({ action: 'pause' })).rejects.toThrow(
      /delegate/,
    );
    expect((await post('grant-admin', {}, { id })).ok).toBe(true);
    await service.manage({ action: 'pause' });
    expect(hiveOverview().paused).toBe(true);
    await service.manage({ action: 'resume' });
    expect(hiveOverview().paused).toBe(false);
    await service.manage({ action: 'policy', policy: 'manual' });
    expect(loadHiveConfig().trustPolicy).toBe('manual');
    expect((await post('revoke-role', {}, { id })).ok).toBe(true);
    await expect(service.manage({ action: 'pause' })).rejects.toThrow(
      /delegate/,
    );
    await command('leave');
    expect(
      (await post('activity', { origin: 'https://evil.example' })).status,
    ).toBe(403);
    expect(
      await (await post('history-mode', {}, { id: 'saved' })).json(),
    ).toMatchObject({ state: { activity: { mode: 'saved' } } });
    expect(await (await post('activity')).json()).toMatchObject({
      messages: [],
    });
    expect((await post('clear-history')).ok).toBe(true);
    expect((await post('history-mode', {}, { id: 'unknown' })).status).toBe(
      409,
    );
    expect((await post('policy', {}, { id: 'unknown' })).status).toBe(409);
    expect(
      await (await post('policy', {}, { id: 'invite' })).json(),
    ).toMatchObject({ state: { policy: 'invite' } });
    expect(loadHiveConfig().trustPolicy).toBe('invite');
    expect((await post('invite')).status).toBe(409);
    const issued = (await (
      await post('invite', {}, { local: true })
    ).json()) as { invite: { id: string; line: string } };
    const pass = loadHiveConfig().passphrase!;
    expect(issued.invite.line).toContain(pass);
    const response = await post('status');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const status = await response.text();
    expect(status).not.toContain(pass);
    expect(status).not.toContain(issued.invite.line.split('.').at(-1));
    expect(status).toContain(issued.invite.id);
    expect((await post('revoke', {}, { id: issued.invite.id })).ok).toBe(true);
    expect(await (await post('status')).text()).not.toContain(issued.invite.id);
    expect(await (await post('pause')).json()).toMatchObject({
      state: { paused: true },
    });
    expect(await command('status')).toContain('paused');
    expect(await command('resume')).toContain('resumed');
    expect(await (await post('stop')).json()).toMatchObject({
      state: { hosting: false },
    });
    expect(loadHiveConfig().autoconnect).toBe(false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
