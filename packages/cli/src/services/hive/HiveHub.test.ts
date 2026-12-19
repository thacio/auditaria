/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE
//
// Integration tests: a real HiveHub on a loopback port + real HiveWireClient
// connections exercising the full handshake, TOFU binding, routing, acks,
// queue persistence and admin ops. PBKDF2 runs at full cost once per
// passphrase+salt (cached), so the suite stays fast enough.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startHiveHub, type HiveHubHandle } from './HiveHub.js';
import { HiveWireClient } from './HiveWireClient.js';
import { generateIdentityKeyPair, makeNodeId, makeUlid } from './HiveCrypto.js';
import type {
  AgentCard,
  DeliverMsg,
  HiveEnvelope,
  TrustPolicy,
} from './types.js';

const PASS = 'test-pass-phrase';

let dir: string;
let hub: HiveHubHandle | undefined;
const clients: HiveWireClient[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-hub-test-'));
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  if (hub) {
    await hub.close();
    hub = undefined;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* temp dir */
  }
});

function makeCard(nickname: string, nodeId: string): AgentCard {
  return {
    nodeId,
    nickname,
    machine: 'test-machine',
    platform: 'test',
    cwdName: 'proj',
    provider: 'test-model',
    clientKind: 'auditaria',
    capabilities: [],
    selfDescription: `${nickname} test node`,
    status: 'idle',
    exposesSubAgents: false,
    lastSeen: Date.now(),
  };
}

interface TestClient {
  client: HiveWireClient;
  nodeId: string;
  delivered: DeliverMsg[];
}

async function connectClient(
  hubHandle: HiveHubHandle,
  nickname: string,
  opts: {
    passphrase?: string;
    temporary?: boolean;
    project?: string;
    inviteToken?: string;
    identity?: ReturnType<typeof generateIdentityKeyPair> & { nodeId: string };
    autoAck?: boolean;
  } = {},
): Promise<TestClient> {
  const keys = opts.identity ?? {
    ...generateIdentityKeyPair(),
    nodeId: makeNodeId(),
  };
  const delivered: DeliverMsg[] = [];
  const client = new HiveWireClient({
    url: `http://127.0.0.1:${hubHandle.port}/${hubHandle.urlToken}`,
    passphrase: opts.passphrase ?? PASS,
    identity: {
      nodeId: keys.nodeId,
      publicKeyPem: keys.publicKeyPem,
      privateKeyPem: keys.privateKeyPem,
    },
    inviteToken: opts.inviteToken,
    temporary: opts.temporary,
    getCard: () => ({
      ...makeCard(nickname, keys.nodeId),
      project: opts.project,
    }),
  });
  clients.push(client);
  client.on('deliver', (msg: DeliverMsg) => {
    delivered.push(msg);
    if (opts.autoAck !== false) client.ack(msg.env.id, 'delivered');
  });
  const welcome = new Promise<void>((resolve, reject) => {
    client.once('welcome', () => resolve());
    client.once('authfail', (reason: string) =>
      reject(new Error(`authfail: ${reason}`)),
    );
    setTimeout(() => reject(new Error('welcome timeout')), 20_000);
  });
  client.start();
  await welcome;
  return { client, nodeId: keys.nodeId, delivered };
}

function envTo(from: string, to: string, body: string): HiveEnvelope {
  return {
    id: makeUlid(),
    thread: `t_test`,
    from,
    to,
    kind: 'chat',
    body,
    hops: 0,
    ttlSec: 3_600,
    ts: Date.now(),
  };
}

async function startHub(trustPolicy: TrustPolicy = 'open') {
  hub = await startHiveHub({
    passphrase: PASS,
    port: 0,
    trustPolicy,
    dataDir: dir,
  });
  return hub;
}

const waitFor = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe('HiveHub', () => {
  it('stops a displaced identity instead of fighting its replacement', async () => {
    const h = await startHub();
    const identity = { ...generateIdentityKeyPair(), nodeId: makeNodeId() };
    const first = await connectClient(h, 'original', { identity });
    const second = await connectClient(h, 'renamed', { identity });
    await waitFor(() => first.client.getState() === 'stopped');
    expect(first.client.getLastError()).toContain(
      'replaced by another connection',
    );
    expect(second.client.isOnline()).toBe(true);
    expect(second.client.getNickname()).toBe('renamed');
    expect(h.listRoster().filter((peer) => peer.online)).toHaveLength(1);
  });

  it('keeps a replacement socket online across an immediate stop/start', async () => {
    const h = await startHub();
    const { client } = await connectClient(h, 'restart');
    client.stop();
    client.start();
    await client.waitUntilOnline();
    expect(client.isOnline()).toBe(true);
    expect(client.listenerCount('authfail')).toBe(1); // helper's original listener
  });

  it('authenticates with the right passphrase and rejects the wrong one', async () => {
    const h = await startHub();
    const a = await connectClient(h, 'alpha');
    expect(a.client.getNickname()).toBe('alpha');
    expect(a.client.getTrust()).toBe('full'); // trustPolicy 'open'

    const bad = new HiveWireClient({
      url: `http://127.0.0.1:${h.port}/${h.urlToken}`,
      passphrase: 'wrong-pass',
      identity: { ...generateIdentityKeyPair(), nodeId: makeNodeId() },
      getCard: () => makeCard('bad', 'n_bad'),
    });
    clients.push(bad);
    const failReason = await new Promise<string>((resolve) => {
      bad.once('authfail', (reason: string) => resolve(reason));
      bad.start();
      setTimeout(() => resolve('no authfail received'), 20_000);
    });
    expect(failReason).toContain('invalid passphrase');
  }, 40_000);

  it('heals a rotated hub address via getFallbackUrls and reports the switch', async () => {
    const h = await startHub();
    const liveUrl = `http://127.0.0.1:${h.port}/${h.urlToken}`;
    // Primary URL is dead (nothing listens on port 1) — simulates the saved
    // quick-tunnel hostname after a hub restart rotated it.
    const switched: string[] = [];
    const keys = { ...generateIdentityKeyPair(), nodeId: makeNodeId() };
    const client = new HiveWireClient({
      url: 'http://127.0.0.1:1/stale-token',
      passphrase: PASS,
      identity: {
        nodeId: keys.nodeId,
        publicKeyPem: keys.publicKeyPem,
        privateKeyPem: keys.privateKeyPem,
      },
      getCard: () => makeCard('healer', keys.nodeId),
      getFallbackUrls: () => [liveUrl],
      onUrlSwitched: (url) => switched.push(url),
    });
    clients.push(client);
    const welcome = new Promise<void>((resolve, reject) => {
      client.once('welcome', () => resolve());
      client.once('authfail', (reason: string) =>
        reject(new Error(`authfail: ${reason}`)),
      );
      setTimeout(() => reject(new Error('welcome timeout')), 20_000);
    });
    client.start();
    await welcome;
    expect(switched).toEqual([liveUrl]);
    expect(client.getNickname()).toBe('healer');
  }, 40_000);

  it('routes a direct message, deletes it on delivered-ack, forwards processed receipts', async () => {
    const h = await startHub();
    const a = await connectClient(h, 'alpha');
    const b = await connectClient(h, 'beta');

    const receipts: Array<{ id: string; level: string }> = [];
    a.client.on('receipt', (r: { id: string; level: string }) =>
      receipts.push(r),
    );

    const env = envTo(a.nodeId, b.nodeId, 'hello beta');
    env.ack = 'processed';
    const res = await a.client.sendEnvelope(env);
    expect(res.states[b.nodeId]).toBe('delivered');

    await waitFor(() => b.delivered.length === 1);
    expect(b.delivered[0].env.body).toBe('hello beta');
    expect(b.delivered[0].env.from).toBe(a.nodeId);

    b.client.ack(env.id, 'processed');
    await waitFor(() => receipts.length === 1);
    expect(receipts[0]).toMatchObject({ id: env.id, level: 'processed' });
  }, 40_000);

  it('queues for offline peers and replays on reconnect (dedup holds)', async () => {
    const h = await startHub();
    const a = await connectClient(h, 'alpha');
    const bIdentity = { ...generateIdentityKeyPair(), nodeId: makeNodeId() };
    // Enroll beta, then take it offline.
    const b1 = await connectClient(h, 'beta', { identity: bIdentity });
    b1.client.stop();
    await waitFor(() =>
      h.listRoster().every((e) => e.card.nickname !== 'beta' || !e.online),
    );

    const env = envTo(a.nodeId, bIdentity.nodeId, 'while you were away');
    const res = await a.client.sendEnvelope(env);
    expect(res.states[bIdentity.nodeId]).toBe('queued');

    // Reconnect: the queued envelope replays.
    const b2 = await connectClient(h, 'beta', { identity: bIdentity });
    await waitFor(() => b2.delivered.length === 1);
    expect(b2.delivered[0].env.body).toBe('while you were away');
  }, 40_000);

  it('restores undelivered queues across a hub restart (custody chain)', async () => {
    const h1 = await startHub();
    const a = await connectClient(h1, 'alpha');
    const bIdentity = { ...generateIdentityKeyPair(), nodeId: makeNodeId() };
    const b1 = await connectClient(h1, 'beta', { identity: bIdentity });
    b1.client.stop();
    await new Promise((r) => setTimeout(r, 100));

    const env = envTo(a.nodeId, bIdentity.nodeId, 'survive the crash');
    await a.client.sendEnvelope(env);

    // Hub dies and comes back with the same dataDir.
    a.client.stop();
    await h1.close();
    hub = undefined;
    const h2 = await startHub();

    const b2 = await connectClient(h2, 'beta', { identity: bIdentity });
    await waitFor(() => b2.delivered.length === 1);
    expect(b2.delivered[0].env.body).toBe('survive the crash');
  }, 40_000);

  it('broadcast fans out to everyone except the sender with a per-peer state map', async () => {
    const h = await startHub();
    const a = await connectClient(h, 'alpha');
    const b = await connectClient(h, 'beta');
    const c = await connectClient(h, 'gamma');

    const env = envTo(a.nodeId, '*', 'hello everyone');
    const res = await a.client.sendEnvelope(env);
    expect(Object.keys(res.states).sort()).toEqual([b.nodeId, c.nodeId].sort());
    await waitFor(() => b.delivered.length === 1 && c.delivered.length === 1);
    expect(a.delivered.length).toBe(0);
  }, 40_000);

  it('a broadcast with ack=processed yields one processed receipt PER peer', async () => {
    const h = await startHub();
    const a = await connectClient(h, 'alpha');
    const b = await connectClient(h, 'beta');
    const c = await connectClient(h, 'gamma');

    const receipts: Array<{ by: string; level: string }> = [];
    a.client.on('receipt', (r: { by: string; level: string }) =>
      receipts.push(r),
    );

    const env = envTo(a.nodeId, '*', 'all hands');
    env.ack = 'processed';
    await a.client.sendEnvelope(env);
    await waitFor(() => b.delivered.length === 1 && c.delivered.length === 1);

    // Both recipients process it and ack processed.
    b.client.ack(env.id, 'processed');
    c.client.ack(env.id, 'processed');

    await waitFor(
      () => receipts.filter((r) => r.level === 'processed').length === 2,
    );
    const processedBy = receipts
      .filter((r) => r.level === 'processed')
      .map((r) => r.by)
      .sort();
    expect(processedBy).toEqual([b.nodeId, c.nodeId].sort());
  }, 40_000);

  it('TOFU: rejects a connection claiming an enrolled nodeId with a different key', async () => {
    const h = await startHub();
    const original = await connectClient(h, 'alpha');

    const impostorKeys = generateIdentityKeyPair();
    const impostor = new HiveWireClient({
      url: `http://127.0.0.1:${h.port}/${h.urlToken}`,
      passphrase: PASS,
      identity: {
        nodeId: original.nodeId, // claims alpha's id…
        publicKeyPem: impostorKeys.publicKeyPem, // …with a different key
        privateKeyPem: impostorKeys.privateKeyPem,
      },
      getCard: () => makeCard('alpha', original.nodeId),
    });
    clients.push(impostor);
    const reason = await new Promise<string>((resolve) => {
      impostor.once('authfail', (r: string) => resolve(r));
      impostor.start();
      setTimeout(() => resolve('no authfail'), 20_000);
    });
    expect(reason).toContain('bound to a different key');
  }, 40_000);

  it('invite policy: enrollment without a token is refused; a token carries its trust level', async () => {
    const h = await startHub('invite');
    // No token → refused.
    const noToken = new HiveWireClient({
      url: `http://127.0.0.1:${h.port}/${h.urlToken}`,
      passphrase: PASS,
      identity: { ...generateIdentityKeyPair(), nodeId: makeNodeId() },
      getCard: () => makeCard('lonely', 'n_x'),
    });
    clients.push(noToken);
    const reason = await new Promise<string>((resolve) => {
      noToken.once('authfail', (r: string) => resolve(r));
      noToken.start();
      setTimeout(() => resolve('no authfail'), 20_000);
    });
    expect(reason).toContain('invite');
    expect(noToken.getState()).toBe('stopped');

    // Consult token → enrolled at consult level.
    const token = h.mintInvite('consult');
    const gated = await connectClient(h, 'gated', { inviteToken: token });
    expect(gated.client.getTrust()).toBe('consult');

    // The token is single-use.
    const reuse = new HiveWireClient({
      url: `http://127.0.0.1:${h.port}/${h.urlToken}`,
      passphrase: PASS,
      identity: { ...generateIdentityKeyPair(), nodeId: makeNodeId() },
      inviteToken: token,
      getCard: () => makeCard('reuser', 'n_y'),
    });
    clients.push(reuse);
    const reuseReason = await new Promise<string>((resolve) => {
      reuse.once('authfail', (r: string) => resolve(r));
      reuse.start();
      setTimeout(() => resolve('no authfail'), 20_000);
    });
    expect(reuseReason).toContain('invite');
  }, 60_000);

  it('admin trust/untrust changes a peer hive-wide; consult peers cannot administer', async () => {
    const h = await startHub();
    const a = await connectClient(h, 'alpha');
    const consultToken = h.mintInvite('consult');
    const b = await connectClient(h, 'beta', { inviteToken: consultToken });
    expect(b.client.getTrust()).toBe('consult');

    // Consult peer cannot administer.
    const denied = await b.client.admin('trust', { nickname: 'alpha' });
    expect(denied.ok).toBe(false);

    expect((await a.client.admin('trust', { nickname: 'beta' })).ok).toBe(
      false,
    );
    h.delegate(a.nodeId, 'administrator');
    // Only an explicitly delegated local administrator can promote beta.
    const promoted = await a.client.admin('trust', { nickname: 'beta' });
    expect(promoted.ok).toBe(true);
    await waitFor(
      () =>
        a.client.getRoster().find((e) => e.card.nickname === 'beta')?.trust ===
        'full',
    );
  }, 60_000);

  it('suffixes visually-colliding nicknames', async () => {
    const h = await startHub();
    await connectClient(h, 'amber-falcon');
    const second = await connectClient(h, 'Amber-Falcon');
    expect(second.client.getNickname()).not.toBe('Amber-Falcon');
    expect(second.client.getNickname()).toMatch(/-2$/);
  }, 40_000);

  it('nicknames with hostile card fields are sanitized', async () => {
    const h = await startHub();
    const keys = { ...generateIdentityKeyPair(), nodeId: makeNodeId() };
    const evilDesc = 'desc' + String.fromCharCode(27) + '[2Jwiped';
    const client = new HiveWireClient({
      url: `http://127.0.0.1:${h.port}/${h.urlToken}`,
      passphrase: PASS,
      identity: {
        nodeId: keys.nodeId,
        publicKeyPem: keys.publicKeyPem,
        privateKeyPem: keys.privateKeyPem,
      },
      getCard: () => ({
        ...makeCard('clean', keys.nodeId),
        selfDescription: evilDesc,
      }),
    });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
      client.once('welcome', () => resolve());
      client.once('authfail', (r: string) => reject(new Error(r)));
      client.start();
      setTimeout(() => reject(new Error('timeout')), 20_000);
    });
    const entry = hub!.listRoster().find((e) => e.card.nodeId === keys.nodeId);
    expect(entry?.card.selfDescription).not.toContain(String.fromCharCode(27));
  }, 40_000);

  // AUDITARIA_HIVE_FEATURE: guards the sanitizeCard drop-bug (the hub rebuilds
  // the card field-by-field) + the CardMsg.patch Pick — advisory delivery
  // presence must survive BOTH the auth card and a live updateCard patch.
  it('propagates advisory delivery presence (deliveryMode + lastConsumedTs)', async () => {
    const h = await startHub();
    const keys = { ...generateIdentityKeyPair(), nodeId: makeNodeId() };
    const consumedAt = Date.now() - 1_000;
    const client = new HiveWireClient({
      url: `http://127.0.0.1:${h.port}/${h.urlToken}`,
      passphrase: PASS,
      identity: {
        nodeId: keys.nodeId,
        publicKeyPem: keys.publicKeyPem,
        privateKeyPem: keys.privateKeyPem,
      },
      getCard: () => ({
        ...makeCard('router', keys.nodeId),
        deliveryMode: 'manual',
        lastConsumedTs: consumedAt,
      }),
    });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
      client.once('welcome', () => resolve());
      client.once('authfail', (r: string) => reject(new Error(r)));
      client.start();
      setTimeout(() => reject(new Error('timeout')), 20_000);
    });
    // Auth-card path: the fields survive the hub's sanitizeCard rebuild.
    const entry = hub!.listRoster().find((e) => e.card.nodeId === keys.nodeId);
    expect(entry?.card.deliveryMode).toBe('manual');
    expect(entry?.card.lastConsumedTs).toBe(consumedAt);

    // Live-patch path: updateCard({ deliveryMode, lastConsumedTs }) reaches an
    // observing peer's roster (exercises the CardMsg.patch Pick extension).
    const observer = await connectClient(h, 'observer');
    client.updateCard({ deliveryMode: 'auto', lastConsumedTs: consumedAt + 5 });
    await waitFor(() => {
      const c = observer.client
        .getRoster()
        .find((e) => e.card.nodeId === keys.nodeId)?.card;
      return c?.deliveryMode === 'auto' && c?.lastConsumedTs === consumedAt + 5;
    });
  }, 40_000);
});

it('requires single-use invites for new tunnel peers even on open hubs and retains enrolled trust', async () => {
  const h = await startHub();
  const remote = { ...h, port: await h.openRemote() };
  const identity = { ...generateIdentityKeyPair(), nodeId: makeNodeId() };
  const local = await connectClient(h, 'native');
  await expect(connectClient(remote, 'unknown')).rejects.toThrow(/invite/);
  const token = h.mintInvite('consult');
  const enrolled = await connectClient(remote, 'visitor', {
    identity,
    inviteToken: token,
  });
  expect(enrolled.client.getTrust()).toBe('consult');
  await expect(
    connectClient(remote, 'reused', { inviteToken: token }),
  ).rejects.toThrow(/invite/);
  await expect(
    connectClient(h, 'reused-local', { inviteToken: token }),
  ).rejects.toThrow(/invite/);
  enrolled.client.stop();
  const fresh = h.mintInvite('full');
  const returned = await connectClient(remote, 'visitor', {
    identity,
    inviteToken: fresh,
  });
  expect(h.inspect().invites).toHaveLength(0);
  expect(returned.client.getTrust()).toBe('consult');
  h.closeRemote();
  await waitFor(() => !returned.client.isOnline());
  expect(local.client.isOnline()).toBe(true);
});

it('does not queue a second copy on ambiguous send-state, including after a relay restart', async () => {
  const h = await startHub();
  const identity = { ...generateIdentityKeyPair(), nodeId: makeNodeId() };
  const a = await connectClient(h, 'sender', { identity });
  const b = await connectClient(h, 'recipient', { autoAck: false });
  const msg = envTo(a.nodeId, b.nodeId, 'stable message id');
  await a.client.sendEnvelope(msg);
  await a.client.sendEnvelope(msg);
  await waitFor(() => b.delivered.length > 0);
  expect(b.delivered).toHaveLength(1);
  a.client.stop();
  b.client.stop();
  await h.close();
  const restarted = await startHub();
  const rejoined = await connectClient(restarted, 'sender', { identity });
  await rejoined.client.sendEnvelope(msg);
  expect(
    restarted.listRoster().find((e) => e.card.nodeId === b.nodeId)?.queued,
  ).toBe(1);
});

it('queues messages during a host pause and resumes delivery', async () => {
  const h = await startHub();
  const a = await connectClient(h, 'sender');
  const b = await connectClient(h, 'recipient');
  h.setPaused(true);
  const result = await a.client.sendEnvelope(
    envTo(a.nodeId, b.nodeId, 'hold this'),
  );
  expect(result.states[b.nodeId]).toBe('queued');
  const observed = h.activity.read('', 0);
  expect(observed.messages[0]).toMatchObject({
    body: 'hold this',
    from: { name: 'sender' },
    recipients: [{ name: 'recipient', status: 'queued' }],
  });
  expect(b.delivered).toHaveLength(0);
  expect(h.listRoster().find((r) => r.card.nodeId === b.nodeId)?.queued).toBe(
    1,
  );
  h.setPaused(false);
  await waitFor(() => b.delivered.length === 1);
  await waitFor(
    () =>
      h.activity.read(observed.epoch, observed.revision).messages[0]
        ?.recipients[0].status === 'delivered',
  );
  b.client.ack(b.delivered[0].env.id, 'processed');
  await waitFor(
    () =>
      h.activity.read('', 0).messages[0].recipients[0].status === 'processed',
  );
  h.activity.clear();
  expect(h.activity.summary().count).toBe(0);
});
it('restricts local enrollment, revokes outstanding invites and denies remote administration even with full trust', async () => {
  const h = await startHub();
  const remote = { ...h, port: await h.openRemote() };
  const revoked = h.mintInvite('full');
  const [info] = h.inspect().invites;
  expect(JSON.stringify(info)).not.toContain(revoked);
  h.revokeInvite(info.id);
  await expect(
    connectClient(remote, 'revoked', { inviteToken: revoked }),
  ).rejects.toThrow(/invite/);
  await expect(
    connectClient(remote, 'local-only', {
      inviteToken: h.mintInvite('full', true),
    }),
  ).rejects.toThrow(/invite/);
  const a = await connectClient(remote, 'trusted', {
    inviteToken: h.mintInvite('full'),
  });
  expect((await a.client.admin('invite', { trust: 'full' })).ok).toBe(false);
});

it('pairs a remote coordinator with a fixed project, restricts sponsorship and revokes the grant tree', async () => {
  const h = await startHub();
  const remote = { ...h, port: await h.openRemote() };
  const lead = await connectClient(remote, 'lead', {
    project: 'music',
    inviteToken: h.mintInvite('full'),
  });
  const stranger = await connectClient(h, 'other', { project: 'music' });
  expect(() => h.delegate(lead.nodeId, 'administrator')).toThrow(/local/);
  h.delegate(lead.nodeId, 'coordinator');
  const admin = lead.client.admin.bind(lead.client);
  expect((await admin('pause')).ok).toBe(false);
  expect((await admin('remove', { nickname: 'other' })).ok).toBe(false);
  expect((await admin('invite')).data?.['localOnly']).toBe(true);
  const inviteToken = String((await admin('sponsor')).data?.['token']);
  const child = await connectClient(remote, 'trainer', {
    inviteToken,
    project: 'other',
  });
  const entry = () =>
    h.listRoster().find((e) => e.card.nodeId === child.nodeId);
  expect(entry()?.card.project).toBe('music');
  child.client.updateCard({ project: 'fake', role: 'administrator' });
  await waitFor(() => entry()?.card.role === 'administrator');
  expect(entry()?.card.project).toBe('music');
  expect((await child.client.admin('pause')).ok).toBe(false);
  expect(() => h.delegate(child.nodeId, 'coordinator')).toThrow();
  expect((await admin('untrust', { nickname: 'trainer' })).ok).toBe(true);
  expect(entry()?.trust).toBe('consult');
  expect((await admin('trust', { nickname: 'trainer' })).ok).toBe(true);
  const pending = String((await admin('sponsor')).data?.['token']);
  h.delegate(lead.nodeId);
  expect(entry()).toBeUndefined();
  expect(h.listRoster().some((e) => e.card.nodeId === stranger.nodeId)).toBe(
    true,
  );
  expect((await admin('sponsor')).ok).toBe(false);
  await expect(
    connectClient(remote, 'revoked', { inviteToken: pending }),
  ).rejects.toThrow(/invite/);
}, 60000);

it('hides disconnected workers, retains their key during a flap and expires it on cleanup', async () => {
  const h = await startHub('invite');
  const identity = { ...generateIdentityKeyPair(), nodeId: makeNodeId() };
  const first = await connectClient(h, 'worker', {
    identity,
    temporary: true,
    inviteToken: h.mintInvite('consult'),
  });
  first.client.stop();
  await waitFor(() => h.listRoster().length === 0);
  const resumed = await connectClient(h, 'worker', {
    identity,
    temporary: true,
  });
  expect(resumed.client.getTrust()).toBe('consult');
  expect(h.listRoster()[0].temporary).toBe(true);
  resumed.client.stop();
  await waitFor(() => h.listRoster().length === 0);
  await h.close();
  const file = path.join(dir, 'hub.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    enrollments: Record<string, { retireAt: number }>;
  };
  state.enrollments[identity.nodeId].retireAt = Date.now() - 1;
  fs.writeFileSync(file, JSON.stringify(state));
  const next = await startHub('invite');
  expect(fs.readFileSync(file, 'utf8')).not.toContain(identity.nodeId);
  await expect(
    connectClient(next, 'expired', { identity, temporary: true }),
  ).rejects.toThrow(/invite/);
});
