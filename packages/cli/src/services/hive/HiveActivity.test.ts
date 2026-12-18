/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: History is separate from the custody chain.
import { beforeEach, afterEach, it, expect } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { HiveActivity } from './HiveActivity.js';
import type { HiveEnvelope } from './types.js';

let dir: string;
let file: string;
let activity: HiveActivity;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-activity-'));
  file = path.join(dir, 'activity.json');
  activity = new HiveActivity(file, ['private-pass', 'secret-path']);
});
afterEach(() => {
  activity.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

const peer = (id: string) => ({ name: id, id, project: 'snail' });
function message(id: string): HiveEnvelope {
  return {
    id,
    from: 'leader',
    to: '*',
    kind: 'chat',
    body: 'draft ' + id,
    thread: 'handoff',
    ts: 0,
    hops: 0,
    ttlSec: 600,
  };
}

it('tracks a broadcast once, uses relay time and only advances matching recipients', () => {
  const env = message('one');
  activity.record(env, { a: 'delivered', b: 'queued' }, peer);
  const snapshot = activity.summary();
  const [m] = activity.read('', 0).messages;
  expect(m.at).toBeGreaterThan(0);
  expect(m.recipients[0].status).toBe('pending');
  expect(
    activity.read(snapshot.epoch, snapshot.revision).messages,
  ).toHaveLength(0);
  activity.receipt(env.id, 'other', 'processed');
  expect(activity.summary()).toEqual(snapshot);
  activity.receipt(env.id, 'a', 'delivered', 'leader');
  activity.receipt(env.id, 'a', 'processed');
  activity.receipt(env.id, 'a', 'delivered');
  activity.record(env, { a: 'delivered', b: 'queued' }, peer);
  activity.receipt(env.id, 'b', 'expired', 'leader');
  const patch = activity.read(snapshot.epoch, snapshot.revision);
  expect(patch.messages).toHaveLength(1);
  expect(patch.messages[0].recipients).toMatchObject([
    {
      status: 'processed',
      delivered: expect.any(Number),
      processed: expect.any(Number),
    },
    { status: 'expired' },
  ]);
  expect(fs.existsSync(file)).toBe(false);
});

it('omits structured payloads and masks Hive credentials before a saved restart', () => {
  const env = message('secret');
  env.body =
    'https://example.test/test#passphrase.inv_aabbccdd private-pass secret-path lease_token=abcd peer_key=efgh inv_9f2kq7x1';
  env.data = { hidden: 'structured-secret' };
  activity.record(env, { a: 'queued' }, peer);
  activity.configure('saved');
  activity.receipt(env.id, 'a', 'delivered', 'leader');
  activity.flush();
  const text = fs.readFileSync(file, 'utf8');
  for (const value of [
    'example.test',
    'private-pass',
    'secret-path',
    'abcd',
    'efgh',
    'inv_',
    'structured-secret',
  ])
    expect(text).not.toContain(value);
  const restored = new HiveActivity(file, []);
  expect(restored.read('', 0).messages[0].recipients[0].status).toBe(
    'delivered',
  );
  const old = restored.summary();
  restored.clear();
  expect(restored.summary().epoch).not.toBe(old.epoch);
  expect(new HiveActivity(file, []).summary().count).toBe(0);
  restored.configure('session');
  expect(fs.existsSync(file)).toBe(false);
});

it('does not retain messages when disabled or bring them back after clear', () => {
  activity.configure('saved');
  activity.record(message('erase'), { a: 'queued' }, peer);
  activity.configure('off');
  activity.record(message('ignore'), { b: 'delivered' }, peer);
  activity.flush();
  expect(new HiveActivity(file, []).summary()).toMatchObject({
    mode: 'off',
    count: 0,
  });
  activity.configure('session');
  expect(activity.summary().count).toBe(0);
});

it('bounds history by both count and byte size', () => {
  for (let i = 0; i < 1002; i++)
    activity.record(message(String(i)), { b: 'queued' }, peer);
  const page = activity.read('', 0);
  expect(page.count).toBe(1000);
  expect(page.messages[0].body).toBe('draft 2');
  for (let i = 0; i < 80; i++)
    activity.record(
      { ...message('big' + i), body: 'x'.repeat(61000) },
      { b: 'queued' },
      peer,
    );
  expect(activity.summary().count).toBeLessThan(80);
});
