/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// WEB_INTERFACE_FEATURE: Confirm counts in the graph and timeline agree.
import { it, expect } from 'vitest';
import {
  activityBuckets,
  interactions,
  mergeHistory,
  selectMessages,
} from './HiveActivityModel.js';
const a = { id: 'a', name: 'lead', project: 'snail', status: 'delivered' };
const b = { id: 'b', name: 'marketing', project: 'snail', status: 'processed' };
const c = { id: 'c', name: 'studio', project: 'music', status: 'queued' };
const mail = {
  seq: 1,
  at: 100,
  from: a,
  target: '*',
  recipients: [b, c],
  body: 'launch',
  kind: 'request',
  thread: 'demo',
};
const all = [
  mail,
  {
    ...mail,
    seq: 2,
    from: b,
    at: 200,
    recipients: [a],
    kind: 'response',
    body: 'ready',
  },
  {
    ...mail,
    seq: 3,
    at: 4000,
    from: c,
    recipients: [b],
    body: 'feedback',
    thread: 'training',
  },
];

it('counts messages once on the timeline and once per recipient in the graph', () => {
  expect(interactions(all).edges[0]).toMatchObject({
    a: 'a',
    b: 'b',
    ab: 1,
    ba: 1,
    total: 2,
  });
  const focus = selectMessages(all, { pair: ['a', 'b'] });
  expect(focus).toHaveLength(2);
  expect(interactions(focus).edges).toHaveLength(1);
  expect(
    selectMessages(all, { agent: 'c', thread: 'demo', status: 'queued' })[0]
      .recipients,
  ).toEqual([c]);
  expect(
    selectMessages(all, { project: 'music', search: 'LAUNCH' }),
  ).toHaveLength(1);
  expect(selectMessages(all, { agent: 'b', status: 'queued' })).toHaveLength(0);
  expect(selectMessages(all, { kind: 'response' })).toHaveLength(1);
});
it('uses nonoverlapping time buckets and a rolling range', () => {
  const bins = activityBuckets(all, 0, 5000, 10);
  expect(
    bins.flatMap((bin) =>
      selectMessages(all, { interval: [bin.start, bin.end] }),
    ),
  ).toEqual(all);
  expect(bins.reduce((n, b) => n + b.count, 0)).toBe(3);
  expect(selectMessages(all, { windowMs: 1000 }, 5000)).toEqual([all[2]]);
});
it('merges receipts, evicts old rows, and resets on a new epoch', () => {
  const patch = {
    epoch: 'one',
    first: 2,
    messages: [{ ...all[1], body: 'new' }],
  };
  const merged = mergeHistory({ epoch: 'one', messages: all }, patch);
  expect(merged.messages.map((m) => m.body)).toEqual(['new', 'feedback']);
  expect(
    mergeHistory(merged, { epoch: 'two', messages: [] }).messages,
  ).toHaveLength(0);
});
