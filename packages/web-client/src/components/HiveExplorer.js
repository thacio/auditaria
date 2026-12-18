/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// WEB_INTERFACE_FEATURE: Explore relay messages without touching a peer inbox.
import {
  activityBuckets,
  interactions,
  mergeHistory,
  selectMessages,
} from './HiveActivityModel.js';

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function action(text, fn, cls) {
  const b = el('button', text, cls);
  b.type = 'button';
  b.addEventListener('click', fn);
  return b;
}
const time = (ts) => new Date(ts).toLocaleTimeString();
const stamp = (ts) => new Date(ts).toLocaleString();
const label = (p) =>
  [p.name, p.project, p.role, p.temporary ? 'temporary' : '']
    .filter(Boolean)
    .join(' · ');
const palette = [
  '#38b7ac',
  '#db9956',
  '#8098eb',
  '#cc80b8',
  '#91b653',
  '#49add5',
  '#ed8a78',
];
function color(p) {
  const hash = Array.from(p.project || p.id).reduce(
    (n, c) => (n * 31 + c.codePointAt(0)) >>> 0,
    0,
  );
  return palette[hash % palette.length];
}
function badge(p) {
  const b = el('span', p.name.slice(0, 2).toUpperCase(), 'ha-avatar');
  b.style.setProperty('--peer', color(p));
  b.title = label(p);
  return b;
}
function svg(tag, attrs = {}) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs))
    s.setAttribute(key, String(value));
  return s;
}
function drawNetwork(messages, selectAgent, selectPair) {
  const { peers, edges } = interactions(messages);
  if (!edges.length)
    return el(
      'p',
      'No messages between different peers match this view.',
      'ha-empty',
    );
  const graph = el('div', undefined, 'ha-network');
  const plot = el('div', undefined, 'ha-plot');
  const links = el('div', undefined, 'ha-links');
  graph.append(plot, links);
  const diagram = svg('svg', {
    viewBox: '0 0 660 430',
    role: 'group',
    'aria-label':
      'Interactions by agent. Select an agent or a connection to see messages.',
  });
  const nodes = [...peers.values()]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 12);
  // Keep every peer on the perimeter so no connection runs through
  // an unrelated peer. Group projects and stabilize the layout on updates.
  const maxWeight = nodes[0].weight;
  nodes.sort(
    (a, b) =>
      (a.project ?? '').localeCompare(b.project ?? '') ||
      a.name.localeCompare(b.name),
  );
  const positions = new Map();
  nodes.forEach((p, i) => {
    const angle =
      (i * 2 * Math.PI) / nodes.length - (nodes.length === 2 ? 0 : Math.PI / 2);
    positions.set(p.id, {
      x: 330 + 243 * Math.cos(angle),
      y: 210 + 150 * Math.sin(angle),
      radius: 17 + 8 * Math.sqrt(p.weight / maxWeight),
    });
  });
  const arrow = svg('marker', {
    id: 'ha-arrow',
    markerWidth: 10,
    markerHeight: 10,
    refX: 9,
    refY: 5,
    orient: 'auto-start-reverse',
    markerUnits: 'userSpaceOnUse',
  });
  arrow.append(
    svg('path', { d: 'M0 0L10 5L0 10L2 5Z', fill: 'var(--accent)' }),
  );
  const defs = svg('defs');
  defs.append(arrow);
  diagram.append(defs);
  const linkTitle = (e) =>
    peers.get(e.a).name +
    ' → ' +
    peers.get(e.b).name +
    ' · ' +
    e.ab +
    ' sent, ' +
    e.ba +
    ' returned';
  const addTitle = (group, text, fn) => {
    const title = svg('title');
    title.textContent = text;
    group.append(title);
    group.setAttribute('aria-label', text);
    group.setAttribute('role', 'button');
    group.setAttribute('tabindex', '0');
    group.addEventListener('click', fn);
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        fn();
      }
    });
  };
  for (const e of edges) {
    const a = positions.get(e.a),
      b = positions.get(e.b);
    if (!a || !b) continue;
    const g = svg('g', { class: 'ha-edge' });
    addTitle(g, linkTitle(e), () => selectPair(e));
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const dx = (b.x - a.x) / dist,
      dy = (b.y - a.y) / dist;
    const line = {
      x1: a.x + dx * (a.radius + 4),
      y1: a.y + dy * (a.radius + 4),
      x2: b.x - dx * (b.radius + 4),
      y2: b.y - dy * (b.radius + 4),
    };
    g.append(
      svg('line', { ...line, stroke: 'transparent', 'stroke-width': 16 }),
      svg('line', {
        ...line,
        'marker-start': e.ba ? 'url(#ha-arrow)' : 'none',
        'marker-end': e.ab ? 'url(#ha-arrow)' : 'none',
        'stroke-width': 1.4 + 4 * Math.sqrt(e.total / edges[0].total),
      }),
    );
    diagram.append(g);
  }
  for (const p of nodes) {
    const { x, y, radius } = positions.get(p.id);
    const g = svg('g', {
      class: 'ha-vertex',
      transform: 'translate(' + x + ' ' + y + ')',
    });
    addTitle(g, label(p) + ' · ' + p.weight + ' interactions', () =>
      selectAgent(p),
    );

    g.append(svg('circle', { r: radius, stroke: color(p), 'stroke-width': 2 }));
    const initials = svg('text', { y: 5, class: 'ha-initials' });
    initials.textContent = p.name.slice(0, 2).toUpperCase();
    const name = svg('text', { y: y < 175 ? -radius - 8 : radius + 17 });
    name.textContent = p.name.length > 15 ? p.name.slice(0, 14) + '…' : p.name;
    g.append(initials, name);
    diagram.append(g);
  }
  plot.append(
    diagram,
    el(
      'small',
      (nodes.length < peers.size
        ? 'Showing 12 of ' + peers.size + ' active peers. '
        : '') + 'Color groups projects. Thicker lines indicate more messages.',
    ),
  );
  links.append(el('h3', 'Connections'));
  for (const e of edges) {
    const a = peers.get(e.a),
      b = peers.get(e.b);
    const item = action('', () => selectPair(e), 'ha-link');
    item.title = linkTitle(e);
    item.append(
      el('strong', a.name + ' ↔ ' + b.name),
      el('small', a.name + ' sent ' + e.ab + ' · ' + b.name + ' sent ' + e.ba),
      el('b', e.total),
    );
    links.append(item);
  }
  return graph;
}

export function createHiveExplorer(dialog, control) {
  const root = dialog.querySelector('#hive-activity');
  const overview = dialog.querySelector('#hive-overview');
  const tabs = dialog.querySelector('#hive-tabs');
  const scroll = dialog.querySelector('.hive-scroll');
  root.innerHTML = `
 <div class="ha-filters">
  <input data-filter="search" type="search" aria-label="Search Hive messages" placeholder="Search messages, agents or threads">
  <select data-filter="project" aria-label="Filter by project"></select>
  <select data-filter="agent" aria-label="Filter by agent"></select>
  <select data-filter="kind" aria-label="Filter by message kind"></select>
  <select data-filter="status" aria-label="Filter by receipt">
   <option value="">All receipts</option><option value="pending">Awaiting receipt</option><option value="queued">Queued</option><option value="delivered">Delivered</option><option value="processed">Processed</option><option value="expired">Expired</option><option value="failed">Failed</option>
  </select>
  <select data-filter="windowMs" aria-label="Filter by time">
   <option value="0">All retained</option><option value="900000">Last 15 min</option><option value="3600000">Last hour</option><option value="86400000">Last 24 hours</option><option value="604800000">Last 7 days</option>
  </select>
  <button class="ha-reset">Reset</button>
 </div>
 <div class="ha-error" role="alert" hidden></div>
 <div class="ha-warning" role="status" hidden></div>
 <div class="ha-context"></div>
 <div class="ha-content"></div>
 <footer>
  <label>History <select aria-label="Message history storage" class="ha-mode">
  <option value="session">In memory</option><option value="saved">Save on host</option><option value="off">Off</option>
  </select></label>
  <small>Up to 1,000 messages or 4 MiB · local host only</small>
  <button class="ha-clear">Clear history</button>
 </footer>`;
  const get = (cls) => root.querySelector('.ha-' + cls);
  const inputs = Object.fromEntries(
    [...root.querySelectorAll('[data-filter]')].map((e) => [
      e.dataset.filter,
      e,
    ]),
  );
  let view = 'overview',
    data,
    summary,
    loading;
  let pair,
    thread,
    interval,
    selected,
    limit = 40;
  const content = get('content');
  const context = get('context');
  function reset() {
    for (const input of Object.values(inputs))
      input.value = input === inputs.windowMs ? '0' : '';
    pair = thread = interval = selected = undefined;
    limit = 40;
  }
  function focus(project, agent) {
    reset();
    if (project) inputs.project.value = project;
    if (agent) inputs.agent.value = agent;
    choose('timeline');
  }
  function choose(next) {
    view = next;
    dialog.classList.toggle('hive-wide', view !== 'overview');
    for (const b of tabs.querySelectorAll('button'))
      b.setAttribute('aria-pressed', String(b.dataset.view === view));
    root.hidden = view === 'overview';
    overview.hidden = !root.hidden;
    scroll.scrollTop = 0;
    if (root.hidden) {
      loading?.abort();
      loading = undefined;
      data = undefined;
      reset();
      content.replaceChildren();
      context.replaceChildren();
    } else {
      render();
      void refresh();
    }
  }
  function options(input, placeholder, choices) {
    const value = input.value;
    const opts = [
      new Option(placeholder, ''),
      ...choices.map(([k, v]) => new Option(v, k)),
    ];
    input.replaceChildren(...opts);
    if (choices.some(([k]) => k === value)) input.value = value;
  }
  function updateMenus() {
    const peers = new Map(),
      projects = new Set(),
      kinds = new Set();
    for (const m of data.messages) {
      kinds.add(m.kind);
      for (const p of [m.from, ...m.recipients]) {
        peers.set(p.id, p);
        if (p.project) projects.add(p.project);
      }
    }
    const names = new Set();
    const duplicates = new Set();
    for (const p of peers.values()) {
      if (names.has(p.name)) duplicates.add(p.name);
      names.add(p.name);
    }
    options(
      inputs.agent,
      'All agents',
      [...peers.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((p) => [
          p.id,
          p.name + (duplicates.has(p.name) ? ' · ' + p.id.slice(-5) : ''),
        ]),
    );
    options(
      inputs.project,
      'All projects',
      [...projects].sort().map((x) => [x, x]),
    );
    options(
      inputs.kind,
      'All kinds',
      [...kinds].sort().map((x) => [x, x]),
    );
  }
  async function refresh() {
    if (!summary || view === 'overview' || loading) return;
    if (data?.epoch === summary.epoch && data.revision === summary.revision) {
      if (Number(inputs.windowMs.value)) refreshVisible();
      return;
    }
    const controller = new AbortController();
    loading = controller;
    try {
      const response = await fetch('/api/hive', {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-Auditaria-Hive': '1',
        },
        body: JSON.stringify({
          action: 'activity',
          epoch: data?.epoch,
          after: data?.revision,
        }),
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15000),
        ]),
      });
      const patch = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw Error(patch.error || 'Unable to read history.');
      if (data && patch.epoch !== data.epoch) reset();
      data = mergeHistory(data, patch);
      updateMenus();
      get('error').hidden = true;
      refreshVisible();
    } catch (e) {
      if (!controller.signal.aborted) {
        get('error').hidden = false;
        get('error').textContent = 'History unavailable. ' + e.message;
      }
    } finally {
      if (loading === controller) loading = undefined;
    }
  }
  function sync(next) {
    if (!next || summary?.epoch !== next.epoch) {
      loading?.abort();
      loading = undefined;
      data = undefined;
      reset();
      content.replaceChildren();
      context.replaceChildren();
    }
    summary = next;
    tabs.hidden = !summary;
    if (!summary) {
      if (view !== 'overview') choose('overview');
      return;
    }
    get('mode').value = summary.mode;
    get('clear').disabled = !summary.count;
    get('warning').hidden = !summary.warning;
    get('warning').textContent = summary.warning ?? '';
    void refresh();
  }

  function timeline(messages, windowMs) {
    const chart = el('div', undefined, 'ha-chart');
    const buckets = activityBuckets(messages, windowMs);
    const max = Math.max(...buckets.map((b) => b.count), 1);
    const bars = el('div', undefined, 'ha-bars');
    for (const b of buckets) {
      const bar = action('', () => {
        interval = [b.start, b.end];
        selected = undefined;
        limit = 40;
        render();
      });
      bar.title =
        stamp(b.start) + ' – ' + time(b.end) + ' · ' + b.count + ' messages';
      bar.setAttribute('aria-label', bar.title);
      bar.disabled = !b.count;
      const fill = el('span');
      fill.style.height =
        (b.count ? Math.max(8, (100 * b.count) / max) : 3) + '%';
      bar.append(fill);
      bars.append(bar);
    }
    const axis = el('div', undefined, 'ha-axis');
    axis.append(
      el('small', stamp(buckets[0].start)),
      el('small', 'Select a time slice'),
      el('small', stamp(buckets.at(-1).end)),
    );
    chart.append(bars, axis);
    return chart;
  }
  function receipt(r) {
    const s = el(
      'span',
      r.status === 'pending' ? 'awaiting receipt' : r.status,
      'ha-receipt',
    );
    s.dataset.state = r.status;
    return s;
  }
  function messageRow(m, active) {
    const b = action(
      '',
      () => {
        selected = m.seq;
        render();
        if (window.innerWidth < 720)
          get('inspector')?.scrollIntoView({ block: 'nearest' });
      },
      'ha-message',
    );
    b.setAttribute('aria-pressed', String(active));
    const text = el('span');
    const dest = m.target || m.recipients[0]?.name || 'No recipients';
    text.append(
      el('strong', m.from.name + ' → ' + dest),
      el('span', m.body || '(' + m.kind + ')', 'ha-preview'),
    );
    const t = el('span', time(m.at), 'ha-time');
    t.title = stamp(m.at);
    if (m.recipients.length === 1) t.append(receipt(m.recipients[0]));
    else if (!m.recipients.length) t.append(receipt({ status: 'failed' }));
    else t.append(el('small', m.recipients.length + ' peers'));
    b.append(badge(m.from), text, t);
    return b;
  }
  function inspect(m) {
    const panel = el('div', undefined, 'ha-inspector');
    const heading = el('div', undefined, 'ha-heading');
    heading.append(badge(m.from));
    const sender = el('div');
    sender.append(
      el('strong', label(m.from)),
      el('small', stamp(m.at) + ' · ' + m.kind),
    );
    heading.append(sender);
    panel.append(
      heading,
      el('div', m.body || 'No text in this message.', 'ha-body'),
    );
    const related = data.messages.filter((row) => row.thread === m.thread);
    if (m.thread) {
      const link = action(
        (thread ? 'Close thread' : 'Open thread') + ' · ' + related.length,
        () => {
          const next = thread ? undefined : m.thread;
          reset();
          thread = next;
          selected = m.seq;
          render();
        },
        'ha-thread',
      );
      panel.append(link, el('small', m.thread, 'ha-id'));
    }
    const full = data.messages.find((row) => row.seq === m.seq);
    panel.append(el('h3', 'Delivery' + (m.target ? ' · ' + m.target : '')));
    if (!full.recipients.length)
      panel.append(el('p', 'No matching recipients.'));
    for (const r of full.recipients) {
      const item = el('div', undefined, 'ha-recipient');
      const who = el('div');
      who.append(el('strong', label(r)));
      const events = [
        r.delivered && 'Inbox ' + stamp(r.delivered),
        r.processed && 'Consumed ' + stamp(r.processed),
        r.expired && 'Expired ' + stamp(r.expired),
        r.reason,
      ].filter(Boolean);
      for (const event of events) who.append(el('small', event));
      item.append(who, receipt(r));
      panel.append(item);
    }
    panel.append(
      el(
        'small',
        'Delivered means the inbox saved a copy. Processed means the peer consumed it. Neither confirms the task is finished.',
      ),
    );
    return panel;
  }
  function refreshVisible() {
    const offsets = ['list', 'inspector', 'links'].map((name) => [
      name,
      get(name)?.scrollTop,
    ]);
    render();
    for (const [name, top] of offsets) {
      const target = get(name);
      if (top && target) target.scrollTop = top;
    }
  }
  function render() {
    if (view === 'overview') return;
    content.replaceChildren();
    context.replaceChildren();
    if (!data) {
      content.append(el('p', 'Loading activity…', 'ha-empty'));
      return;
    }
    const filters = Object.fromEntries(
      Object.entries(inputs).map(([k, v]) => [k, v.value]),
    );
    filters.windowMs = Number(filters.windowMs);
    const rows = selectMessages(data.messages, {
      ...filters,
      pair: pair?.ids,
      thread,
      interval,
    });
    context.append(
      el('strong', rows.length + ' of ' + data.messages.length + ' messages'),
    );
    if (pair)
      context.append(
        action(
          pair.title + ' ×',
          () => {
            pair = undefined;
            render();
          },
          'ha-chip',
        ),
      );
    if (thread)
      context.append(
        action(
          'Thread · ' + thread.slice(0, 20) + ' ×',
          () => {
            thread = undefined;
            render();
          },
          'ha-chip',
        ),
      );
    if (interval)
      context.append(
        action(
          stamp(interval[0]) + ' – ' + time(interval[1]) + ' ×',
          () => {
            interval = undefined;
            render();
          },
          'ha-chip',
        ),
      );
    if (!rows.length) {
      const empty = !data.messages.length
        ? summary?.mode === 'off'
          ? 'History is off. Choose a storage setting below to observe new messages.'
          : 'Waiting for messages. The relay records activity from the time history is enabled.'
        : 'No matching messages. Adjust the filters or reset the view.';
      content.append(el('p', empty, 'ha-empty'));
      return;
    }
    if (view === 'network') {
      content.append(
        drawNetwork(
          rows,
          (p) => focus(undefined, p.id),
          (edge) => {
            const a = inputs.agent.querySelectorAll('option');
            const name = (id) =>
              [...a].find((option) => option.value === id)?.text || id;
            pair = {
              ids: [edge.a, edge.b],
              title: name(edge.a) + ' ↔ ' + name(edge.b),
            };
            selected = undefined;
            limit = 40;
            choose('timeline');
          },
        ),
      );
      return;
    }
    if (!interval && !thread) content.append(timeline(rows, filters.windowMs));
    const columns = el('div', undefined, 'ha-columns');
    const list = el('div', undefined, 'ha-list');
    const active = rows.find((m) => m.seq === selected) ?? rows.at(-1);
    const ordered = thread ? rows : [...rows].reverse();
    const shown = Math.max(limit, ordered.indexOf(active) + 1);
    const buttons = ordered
      .slice(0, shown)
      .map((m) => messageRow(m, m === active));
    list.append(...buttons);
    if (shown < rows.length)
      list.append(
        action(
          'Load more',
          () => {
            limit = shown + 40;
            render();
          },
          'ha-more',
        ),
      );
    columns.append(list, inspect(active));
    content.append(columns);
    const chosen = buttons[ordered.indexOf(active)];
    if (chosen && chosen.offsetTop > list.clientHeight)
      list.scrollTop = chosen.offsetTop - list.clientHeight / 2;
  }
  for (const input of Object.values(inputs)) {
    input.addEventListener('input', () => {
      if (input === inputs.windowMs) interval = undefined;
      selected = undefined;
      limit = 40;
      render();
    });
  }
  get('reset').addEventListener('click', () => {
    reset();
    render();
  });
  get('mode').addEventListener('change', () => {
    const mode = get('mode').value;
    get('mode').value = summary.mode;
    const prompt =
      mode === 'saved'
        ? 'Save the current and future message history as plain text on this host? Messages may contain sensitive information.'
        : mode === 'off'
          ? 'Turn off history and erase all retained history? Peer inboxes and queued mail stay intact.'
          : summary.mode === 'saved'
            ? 'Delete the saved history file and keep the current history in memory?'
            : '';
    if (!prompt || confirm(prompt)) void control('history-mode', mode);
  });
  get('clear').addEventListener('click', () => {
    if (
      confirm(
        'Erase all retained Hive history? Queued mail and peer inboxes stay intact.',
      )
    )
      void control('clear-history');
  });
  for (const b of tabs.querySelectorAll('button'))
    b.addEventListener('click', () => choose(b.dataset.view));
  return { sync, close: () => choose('overview') };
}
