/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: This entire file is part of the Hive integration.
//
// End-to-end test of the hive-mcp shim as FOREIGN agents use it: two shim
// processes (bundled from current source, isolated HOME) join a REAL
// hub at runtime via hive_connect, get distinct identities, exchange a
// message with wait_for_reply_sec, survive a respawn on persisted
// credentials, and a busy saved identity never falls through to another inbox.
//
// Build a temporary shim so stale production bundles cannot hide regressions.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { build } from 'esbuild';
import { startHiveHub, type HiveHubHandle } from './HiveHub.js';
import { shimInstancePaths } from './hiveShim.js';

const entryPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../hive-mcp/hiveMcpMain.ts',
);
let bundlePath: string;

const PASSPHRASE = 'pw-shim-e2e';

/** Minimal newline-delimited JSON-RPC client over a shim child's stdio. */
class ShimClient {
  private child: ChildProcess;
  private nextId = 1;
  private buf = '';
  private pending = new Map<number, (msg: unknown) => void>();
  stderrLines: string[] = [];

  constructor(homeDir: string, cwd: string, extraArgs: string[]) {
    this.child = spawn(process.execPath, [bundlePath, ...extraArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd,
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        AUDITARIA_HIVE_PASSPHRASE: '',
        HIVE_PASS: '',
        AUDITARIA_HIVE_INSTANCE: '',
      },
    });
    this.child.stderr!.on('data', (d: Buffer) => {
      for (const line of d.toString('utf8').split('\n')) {
        if (line.trim()) this.stderrLines.push(line.trim());
      }
    });
    this.child.stdout!.on('data', (d: Buffer) => {
      this.buf += d.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number };
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            this.pending.get(msg.id)!(msg);
            this.pending.delete(msg.id);
          }
        } catch {
          /* non-JSON stdout noise */
        }
      }
    });
  }

  private rpc(
    method: string,
    params: unknown,
    timeoutMs = 45_000,
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`rpc timeout: ${method}`)),
        timeoutMs,
      );
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin!.write(
        JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
      );
    });
  }

  /** Instructions served by the shim at initialize-time. */
  serverInstructions = '';

  async initialize(): Promise<void> {
    const res = (await this.rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'e2e', version: '0' },
    })) as { result?: { instructions?: string } };
    this.serverInstructions = res.result?.instructions ?? '';
    this.child.stdin!.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) +
        '\n',
    );
  }

  async call(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 45_000,
  ): Promise<{ text: string; isError: boolean }> {
    const res = (await this.rpc(
      'tools/call',
      { name, arguments: args },
      timeoutMs,
    )) as {
      result?: { content?: Array<{ text?: string }>; isError?: boolean };
    };
    return {
      text: res.result?.content?.[0]?.text ?? '',
      isError: !!res.result?.isError,
    };
  }

  kill(): void {
    try {
      this.child.kill();
    } catch {
      /* already gone */
    }
  }

  startCancellableWait(): () => void {
    const id = this.nextId++;
    this.child.stdin!.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'hive_wait', arguments: { max_wait_sec: 30 } },
      }) + '\n',
    );
    return () =>
      this.child.stdin!.write(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id, reason: 'test cancellation' },
        }) + '\n',
      );
  }

  closeInput(): Promise<number | null> {
    return new Promise((resolve) => {
      this.child.once('exit', resolve);
      this.child.stdin!.end();
    });
  }
}

async function pollUntil(
  fn: () => Promise<boolean>,
  attempts = 20,
  delayMs = 500,
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

describe('hive-mcp shim e2e (real hub, real spawns)', () => {
  let dir: string;
  let hub: HiveHubHandle;
  let inviteUrl: string;
  const clients: ShimClient[] = [];

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-shim-e2e-'));
    bundlePath = path.join(dir, 'hive-mcp.mjs');
    await build({
      entryPoints: [entryPath],
      outfile: bundlePath,
      bundle: true,
      platform: 'node',
      format: 'esm',
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
    });
    hub = await startHiveHub({
      passphrase: PASSPHRASE,
      dataDir: path.join(dir, 'hub'),
      trustPolicy: 'open',
    });
    inviteUrl = `http://127.0.0.1:${hub.port}/${hub.urlToken}`;
  }, 60_000);

  afterAll(async () => {
    for (const c of clients) c.kill();
    await hub?.close();
    // Windows: child teardown may briefly hold cwd/file handles.
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const spawnShim = (home: string, cwd: string, args: string[]): ShimClient => {
    fs.mkdirSync(cwd, { recursive: true });
    const c = new ShimClient(home, cwd, args);
    clients.push(c);
    return c;
  };

  it('retires a headless worker on stdin close or abrupt termination without touching the cwd identity', async () => {
    const home = path.join(dir, 'worker-home');
    const cwd = path.join(dir, 'worker-cwd');
    for (const mode of ['close', 'kill']) {
      const worker = spawnShim(home, cwd, ['--temporary']);
      await worker.initialize();
      const join = await worker.call('hive_connect', {
        nickname: 'one-shot',
        invite: inviteUrl + '#' + PASSPHRASE,
      });
      expect(join.isError).toBe(false);
      expect(
        hub.listRoster().find((e) => e.card.nickname === 'one-shot')?.temporary,
      ).toBe(true);
      if (mode === 'close') expect(await worker.closeInput()).toBe(0);
      else worker.kill();
      expect(
        await pollUntil(
          async () =>
            !hub.listRoster().some((e) => e.card.nickname === 'one-shot'),
        ),
      ).toBe(true);
      expect(fs.existsSync(path.join(home, '.auditaria', 'hive', 'shim'))).toBe(
        false,
      );
    }
  }, 60000);

  it('wait ignores notices, refreshes presence and releases cancelled or disconnected listeners', async () => {
    const a = spawnShim(
      path.join(dir, 'wait-home-a'),
      path.join(dir, 'wait-a'),
      ['--instance', 'wait-a'],
    );
    const b = spawnShim(
      path.join(dir, 'wait-home-b'),
      path.join(dir, 'wait-b'),
      ['--instance', 'wait-b'],
    );
    await a.initialize();
    await b.initialize();
    for (const [c, nickname] of [
      [a, 'wait-alpha'],
      [b, 'wait-bravo'],
    ] as const) {
      expect(
        (
          await c.call('hive_connect', {
            invite: `${inviteUrl}#${PASSPHRASE}`,
            nickname,
          })
        ).isError,
      ).toBe(false);
    }
    await b.call('hive_check');
    expect(
      await pollUntil(
        async () =>
          !!hub.listRoster().find((e) => e.card.nickname === 'wait-bravo')?.card
            .lastConsumedTs,
      ),
    ).toBe(true);
    await a.call('hive_send', {
      to: 'wait-bravo',
      kind: 'status',
      body: 'old delivery notice',
    });
    const timeout = await b.call('hive_wait', { max_wait_sec: 1 });
    expect(timeout.text).toContain('No actionable messages');
    expect((await b.call('hive_check')).text).toContain('old delivery notice');

    let settled = false;
    const wait = b.call('hive_wait', { max_wait_sec: 10 }).then((result) => {
      settled = true;
      return result;
    });
    await a.call('hive_send', {
      to: 'wait-bravo',
      kind: 'status',
      body: 'new delivery notice',
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    await a.call('hive_send', {
      to: 'wait-bravo',
      body: 'actionable question',
    });
    const received = await wait;
    expect(received.text).toContain('actionable question');
    expect(received.text).toContain('new delivery notice');

    const cancel = b.startCancellableWait();
    await new Promise((resolve) => setTimeout(resolve, 100));
    cancel();
    await a.call('hive_send', {
      to: 'wait-bravo',
      body: 'must survive cancellation',
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await b.call('hive_check')).text).toContain(
      'must survive cancellation',
    );

    const parked = b.call('hive_wait', { max_wait_sec: 30 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await b.call('hive_leave');
    expect((await parked).text).toContain('listener stopped');
  }, 30_000);

  it('two shims join at runtime, message each other, persist, and never collide', async () => {
    const homeA = path.join(dir, 'homeA');
    const homeB = path.join(dir, 'homeB');
    const cwdA = path.join(dir, 'projA');
    const cwdB = path.join(dir, 'projB');

    // --- runtime join via hive_connect (registration had NO hive args) ---
    const a = spawnShim(homeA, cwdA, ['--instance', 'a']);
    await a.initialize();
    // MCP instructions teach the agent to set up its own mail watcher.
    expect(a.serverInstructions).toContain('--watch --instance a');
    expect(a.serverInstructions).toContain('hive_connect');
    expect(a.serverInstructions).toContain('hive_object');
    expect(a.serverInstructions).toContain('proposalId');
    expect(a.serverInstructions).toContain('assignee');
    const joinA = await a.call('hive_connect', {
      invite: `${inviteUrl}#${PASSPHRASE}`,
      nickname: 'alpha',
      description: 'e2e tester A',
    });
    expect(joinA.isError).toBe(false);
    expect(joinA.text).toContain('Joined the hive as "alpha"');
    expect(joinA.text).toContain('trust: full'); // open policy
    expect(joinA.text).toContain('Hive coordination guide:');

    const b = spawnShim(homeB, cwdB, ['--instance', 'b']);
    await b.initialize();
    const joinB = await b.call('hive_connect', {
      invite: `/hive join ${inviteUrl}#${PASSPHRASE}`, // pasted-line form
      nickname: 'bravo',
      description: 'e2e tester B',
    });
    expect(joinB.isError).toBe(false);
    expect(joinB.text).toContain('Joined the hive as "bravo"');

    // --- rosters see each other, with self-descriptions ---
    const statusA = await a.call('hive_status');
    expect(statusA.text).toContain('You are "alpha"');
    expect(statusA.text).toContain('bravo');
    expect(statusA.text).toContain('e2e tester B');

    // --- A asks B and parks; B drains, replies on the thread; A gets it ---
    const sendPromise = a.call(
      'hive_send',
      { to: 'bravo', body: 'ping from alpha?', wait_for_reply_sec: 30 },
      60_000,
    );
    let thread = '';
    const gotIt = await pollUntil(async () => {
      const check = await b.call('hive_check');
      const m = /thread="([^"]+)"/.exec(check.text);
      if (m && check.text.includes('ping from alpha?')) {
        thread = m[1];
        return true;
      }
      return false;
    });
    expect(gotIt).toBe(true);
    const replyRes = await b.call('hive_send', {
      to: 'alpha',
      body: 'pong from bravo!',
      thread,
      kind: 'response',
    });
    expect(replyRes.isError).toBe(false);
    const sendRes = await sendPromise;
    expect(sendRes.isError).toBe(false);
    expect(sendRes.text).toContain('Reply received');
    expect(sendRes.text).toContain('pong from bravo!');
    expect(sendRes.text).toContain('from="bravo"');

    // --- hive objects: A creates the GPU record, B updates it, A audits ---
    const created = await a.call('hive_object', {
      action: 'create',
      name: 'RTX4090',
      type: 'resource',
      status: 'in-use',
      attributes: { vram_gb: 16, holder: 'alpha' },
      note: 'training run',
    });
    expect(created.isError).toBe(false);
    const objId = /\(obj_[a-z0-9]+\)/.exec(created.text)?.[0]?.slice(1, -1);
    expect(objId).toBeTruthy();

    const listB = await b.call('hive_object', { action: 'list' });
    expect(listB.text).toContain('[resource] "RTX4090"');
    expect(listB.text).toContain('status=in-use');
    expect(listB.text).toContain('owner alpha');

    const updB = await b.call('hive_object', {
      action: 'update',
      id: objId,
      status: 'available',
      attributes: { holder: null },
      note: 'freeing for bravo',
    });
    expect(updB.isError).toBe(false);
    expect(updB.text).toContain('status=available');

    const histA = await a.call('hive_object', {
      action: 'history',
      id: objId,
    });
    expect(histA.text).toContain('v1');
    expect(histA.text).toContain('v2');
    expect(histA.text).toContain('by bravo');
    expect(histA.text).toContain('note: "freeing for bravo"');

    // Explicit identity collision must never fall through to a different inbox.
    const a2 = spawnShim(homeA, cwdA, ['--instance', 'a']);
    expect(
      await pollUntil(async () =>
        a2.stderrLines.some((line) => line.includes('already in use')),
      ),
    ).toBe(true);
    expect(fs.existsSync(shimInstancePaths('a_2', homeA).configPath)).toBe(
      false,
    );

    // --- credentials persist: respawn A with no args → auto-rejoin ---
    a.kill();
    await new Promise((r) => setTimeout(r, 500));
    const a3 = spawnShim(homeA, cwdA, ['--instance', 'a']);
    await a3.initialize();
    const rejoined = await pollUntil(async () => {
      const st = await a3.call('hive_status');
      return st.text.includes('You are "alpha"');
    });
    expect(rejoined).toBe(true);
  }, 120_000);

  /** Spawn a raw shim process (non-MCP mode) and collect stdout until exit. */
  const runShim = (
    home: string,
    args: string[],
  ): {
    child: ChildProcess;
    done: Promise<{ code: number; stdout: string }>;
  } => {
    const child = spawn(process.execPath, [bundlePath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: dir,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        AUDITARIA_HIVE_PASSPHRASE: '',
        HIVE_PASS: '',
        AUDITARIA_HIVE_INSTANCE: '',
      },
    });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    const done = new Promise<{ code: number; stdout: string }>((resolve) => {
      child.on('exit', (code) => resolve({ code: code ?? -1, stdout }));
    });
    return { child, done };
  };

  it('--watch --loop notices replacement mail when the unread count stays the same', async () => {
    const home = path.join(dir, 'watch-loop-home');
    const paths = shimInstancePaths('loop', home);
    fs.mkdirSync(paths.dir, { recursive: true });
    const holder = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: 'ignore' },
    );
    fs.writeFileSync(paths.lockPath, JSON.stringify({ pid: holder.pid }));
    const enqueue = (seq: number, body: string) =>
      JSON.stringify({
        op: 'enq',
        seq,
        v: {
          env: {
            id: `loop-${seq}`,
            thread: 't_loop',
            from: 'n_peer',
            to: 'n_loop',
            kind: 'chat',
            body,
            hops: 0,
            ttlSec: 3600,
            ts: Date.now(),
          },
          seq: 0,
          receivedAt: Date.now(),
          fromNickname: 'peer',
          fromTrust: 'full',
        },
      }) + '\n';
    fs.writeFileSync(paths.inboxPath, enqueue(1, 'first question'));
    const watcher = runShim(home, ['--watch', '--loop', '--instance', 'loop']);
    let output = '';
    watcher.child.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    try {
      expect(
        await pollUntil(async () => output.includes('first question')),
      ).toBe(true);
      // Consume and receive between polls: the unread count never becomes zero.
      fs.appendFileSync(
        paths.inboxPath,
        JSON.stringify({ op: 'ack', seq: 1 }) +
          '\n' +
          enqueue(2, 'second question'),
      );
      expect(
        await pollUntil(async () => output.includes('second question')),
      ).toBe(true);
      expect(output.match(/HIVE: 1 unread/g)).toHaveLength(2);
    } finally {
      watcher.child.kill();
      holder.kill();
      await watcher.done;
    }
  }, 15_000);

  it('--watch exits with the unread summary the moment mail lands (incl. kind tag)', async () => {
    const home = path.join(dir, 'homeW');
    const paths = shimInstancePaths('w', home);
    fs.mkdirSync(paths.dir, { recursive: true });

    // A live "MCP session" holding the instance (mail lands in its inbox).
    const holder = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: 'ignore' },
    );
    try {
      fs.writeFileSync(
        paths.lockPath,
        JSON.stringify({ pid: holder.pid }),
        'utf-8',
      );

      const watcher = runShim(home, ['--watch', '--instance', 'w']);
      // Let it settle into silent polling. A status NOTICE must NOT wake it —
      // only actionable mail does.
      await new Promise((r) => setTimeout(r, 1_000));
      const notice = {
        env: {
          id: 'e2e-notice',
          thread: 't_w',
          from: 'n_peer',
          to: 'n_w',
          kind: 'status',
          body: 'Delivery notice: something was dead-lettered.',
          hops: 0,
          ttlSec: 86_400,
          ts: Date.now(),
        },
        seq: 0,
        receivedAt: Date.now(),
        fromNickname: 'alpha',
        fromTrust: 'full',
      };
      fs.appendFileSync(
        paths.inboxPath,
        JSON.stringify({ op: 'enq', seq: 99, v: notice }) + '\n',
        'utf-8',
      );
      await new Promise((r) => setTimeout(r, 4_500));
      expect(watcher.child.exitCode).toBeNull(); // still watching
      const entry = {
        env: {
          id: 'e2e-1',
          thread: 't_w',
          from: 'n_peer',
          to: 'n_w',
          kind: 'vote',
          body: 'choose: A or B?',
          hops: 0,
          ttlSec: 86_400,
          ts: Date.now(),
        },
        seq: 0,
        receivedAt: Date.now(),
        fromNickname: 'alpha',
        fromTrust: 'full',
      };
      fs.appendFileSync(
        paths.inboxPath,
        JSON.stringify({ op: 'enq', seq: 1, v: entry }) + '\n',
        'utf-8',
      );

      const res = await watcher.done;
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('HIVE: 1 unread');
      expect(res.stdout).toContain('+1 notice'); // status notice counted, not woken on
      expect(res.stdout).toContain('alpha [vote]');
      expect(res.stdout).toContain('choose: A or B?');
      expect(res.stdout).toContain('hive_check');
    } finally {
      holder.kill();
    }
  }, 30_000);

  it('resumes same-folder roles in reverse order with their exact keys and unread mail', async () => {
    const home = path.join(dir, 'shared-home');
    const cwd = path.join(dir, 'shared-project');
    async function start() {
      const shim = spawnShim(home, cwd, []);
      await shim.initialize();
      return shim;
    }
    const dev = await start();
    const ads = await start();
    const invite = inviteUrl + '#' + PASSPHRASE;
    const project = 'escargot';
    const a = { nickname: 'game-development', project, role: 'development' };
    const b = { nickname: 'game-marketing', project, role: 'marketing' };
    expect((await dev.call('hive_connect', { invite, ...a })).isError).toBe(
      false,
    );
    expect((await ads.call('hive_connect', { invite, ...b })).isError).toBe(
      false,
    );
    const ids = () =>
      hub
        .listRoster()
        .filter((e) => e.card.project === project)
        .map((e) => [e.card.nickname, e.card.nodeId])
        .sort();
    const before = ids();
    expect(before).toHaveLength(2);
    await dev.call('hive_send', { to: b.nickname, body: 'marketing only' });
    await ads.call('hive_send', { to: a.nickname, body: 'development only' });
    expect(
      await pollUntil(
        async () =>
          (await dev.call('hive_status')).text.includes('unread: 1') &&
          (await ads.call('hive_status')).text.includes('unread: 1'),
      ),
    ).toBe(true);
    await dev.closeInput();
    await ads.closeInput();
    const marketing = await start();
    const status = (await marketing.call('hive_status')).text;
    expect(status).toContain('No identity selected');
    expect(status).toContain(a.nickname);
    expect(status).toContain(b.nickname);
    expect(status).not.toContain(PASSPHRASE);
    expect(status).not.toContain('marketing only');
    expect((await marketing.call('hive_check')).isError).toBe(true);
    expect(
      (await marketing.call('hive_resume', { nickname: 'unknown' })).isError,
    ).toBe(true);
    expect(
      (await marketing.call('hive_resume', { instance: '../../bridge_secret' }))
        .isError,
    ).toBe(true);
    expect(
      (await marketing.call('hive_join_local', { ...a, role: 'marketing' }))
        .isError,
    ).toBe(true);
    expect((await marketing.call('hive_check')).text).not.toContain(
      'development only',
    );
    const resumed = await marketing.call('hive_resume', {
      nickname: b.nickname,
    });
    expect(resumed.text).toContain('You are "game-marketing"');
    expect(resumed.text).toMatch(/--watch --instance p_\S+_2/);
    const development = await start();
    expect((await development.call('hive_join_local', b)).text).toContain(
      'already in use',
    );
    expect((await development.call('hive_join_local', a)).isError).toBe(false);
    expect((await development.call('hive_join_local', b)).isError).toBe(true);
    const mail = (await marketing.call('hive_check')).text;
    expect(mail).toContain('marketing only');
    expect(mail).not.toContain('development only');
    expect((await development.call('hive_check')).text).toContain(
      'development only',
    );
    expect(ids()).toEqual(before);
    const original = hub
      .listRoster()
      .find((e) => e.card.nickname === a.nickname)!.card.nodeId;
    expect(
      (await development.call('hive_describe', { nickname: 'legacy-name' }))
        .isError,
    ).toBe(false);
    await development.call('hive_leave');
    const legacy = await development.call('hive_resume', {
      nickname: 'legacy-name',
    });
    expect(legacy.text).toContain(original);
    expect((await development.call('hive_describe', a)).isError).toBe(false);
    expect(ids()).toEqual(before);
    await development.closeInput();
    await marketing.closeInput();
  }, 120_000);

  it('hive_join_local replaces stale shim credentials with the local Auditaria connection', async () => {
    const home = path.join(dir, 'homeL');
    // A local Auditaria peer already joined this hive — its saved connection
    // is what hive_join_local discovers (no invite, no passphrase given).
    const seedCfg = path.join(
      home,
      '.auditaria',
      'hive',
      'instances',
      'p_seed',
      'config.json',
    );
    fs.mkdirSync(path.dirname(seedCfg), { recursive: true });
    fs.writeFileSync(
      seedCfg,
      JSON.stringify({ url: inviteUrl, passphrase: PASSPHRASE }),
      'utf-8',
    );
    const staleShim = shimInstancePaths('l', home);
    fs.mkdirSync(staleShim.dir, { recursive: true });
    fs.writeFileSync(
      staleShim.configPath,
      JSON.stringify({
        url: 'http://127.0.0.1:1/stale',
        passphrase: 'obsolete',
        relayFingerprint: 'sha256:obsolete',
        autojoin: true,
      }),
    );

    const g = spawnShim(home, path.join(dir, 'projL'), ['--instance', 'l']);
    await g.initialize();
    const joined = await g.call('hive_join_local', { nickname: 'ghost' });
    expect(joined.isError).toBe(false);
    expect(joined.text).toContain('Joined the hive as "ghost"');
    expect(joined.text).toContain('Credentials discovered from');
    await expect(g.closeInput()).resolves.toBe(0);
    expect(fs.existsSync(staleShim.lockPath)).toBe(false);
  }, 60_000);

  it('hive_join_local reports clearly when no local hive exists', async () => {
    const home = path.join(dir, 'homeEmpty');
    const g = spawnShim(home, path.join(dir, 'projEmpty'), ['--instance', 'e']);
    await g.initialize();
    const res = await g.call('hive_join_local', {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain('No hive found on this machine');
    expect(res.text).toContain('/hive start');
    g.kill();
  }, 60_000);

  it('--watch ends itself when no live shim holds the instance', async () => {
    const home = path.join(dir, 'homeW2');
    const res = await runShim(home, ['--watch', '--instance', 'ghost']).done;
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('watch ended');
    expect(res.stdout).toContain('"ghost"');
  }, 30_000);
});
