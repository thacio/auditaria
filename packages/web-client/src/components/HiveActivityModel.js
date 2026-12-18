/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// WEB_INTERFACE_FEATURE: Filter a broadcast by its actual recipients.
// One timeline entry may contribute several edges to the interaction graph.
const describes = (p) =>
  [p.name, p.project, p.role, p.id].join(' ').toLowerCase();

export function mergeHistory(current, patch) {
  const rows = new Map();
  if (current?.epoch === patch.epoch) {
    for (const m of current.messages)
      if (m.seq >= patch.first) rows.set(m.seq, m);
  }
  for (const m of patch.messages) rows.set(m.seq, m);
  return {
    ...patch,
    messages: [...rows.values()].sort((a, b) => a.seq - b.seq),
  };
}

export function selectMessages(messages, filters, now = Date.now()) {
  const { agent, project, kind, status, windowMs, pair, thread, interval } =
    filters;
  const q = filters.search?.trim().toLowerCase();
  const result = [];
  for (const m of messages) {
    if (thread && m.thread !== thread) continue;
    if (windowMs && m.at < now - windowMs) continue;
    if (interval && (m.at < interval[0] || m.at >= interval[1])) continue;
    if (kind && m.kind !== kind) continue;
    const searchReceivers =
      q &&
      ![m.body, m.target, m.thread, m.kind, describes(m.from)].some((s) =>
        s.toLowerCase().includes(q),
      );
    const matches = (r) =>
      (!agent || agent === m.from.id || agent === r?.id) &&
      (!project || project === m.from.project || project === r?.project) &&
      (!pair ||
        (m.from.id !== r?.id &&
          pair.includes(m.from.id) &&
          pair.includes(r?.id))) &&
      (!status || status === (r?.status ?? 'failed')) &&
      (!searchReceivers || (r && describes(r).includes(q)));
    const recipients = m.recipients.filter(matches);
    if (recipients.length || (!m.recipients.length && matches()))
      result.push({ ...m, recipients });
  }
  return result;
}

export function activityBuckets(
  messages,
  windowMs,
  now = Date.now(),
  count = 32,
) {
  const end =
    Math.max(
      windowMs || !messages.length ? now : 0,
      ...messages.map((m) => m.at),
    ) + 1;
  const start = windowMs
    ? end - windowMs - 1
    : Math.min(end - 3000, ...messages.map((m) => m.at));
  const width = (end - start) / count;
  const buckets = Array.from({ length: count }, (_, i) => ({
    start: start + width * i,
    end: start + width * (i + 1),
    count: 0,
  }));
  for (const m of messages) {
    const b = buckets[Math.floor((m.at - start) / width)];
    if (b) b.count++;
  }
  return buckets;
}

export function interactions(messages) {
  const peers = new Map();
  const pairs = new Map();
  function touch(p) {
    const prev = peers.get(p.id);
    peers.set(p.id, { ...p, weight: (prev?.weight ?? 0) + 1 });
  }
  for (const m of messages) {
    for (const r of m.recipients) {
      if (m.from.id === r.id || r.status === 'failed') continue;
      touch(m.from);
      touch(r);
      const [a, b] = [m.from.id, r.id].sort();
      const key = JSON.stringify([a, b]);
      const edge = pairs.get(key) ?? { a, b, ab: 0, ba: 0, total: 0 };
      if (m.from.id === a) edge.ab++;
      else edge.ba++;
      edge.total++;
      pairs.set(key, edge);
    }
  }
  return {
    peers,
    edges: [...pairs.values()].sort((a, b) => b.total - a.total),
  };
}
