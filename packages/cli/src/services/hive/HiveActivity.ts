/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Host-only observation. Never read or acknowledge
// an inbox here. The history is disposable and independent of delivery.
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { shortHash } from './HiveCrypto.js';
import { readJsonFile, writeJsonFile } from './HiveStore.js';
import type { HiveEnvelope, SendState } from './types.js';

type Mode = 'session' | 'saved' | 'off';
interface Peer {
  id: string;
  name: string;
  project?: string;
  role?: string;
  temporary?: boolean;
}
type Outcome =
  | 'pending'
  | 'queued'
  | 'delivered'
  | 'processed'
  | 'expired'
  | 'failed';
interface Recipient extends Peer {
  status: Outcome;
  delivered?: number;
  processed?: number;
  expired?: number;
  reason?: string;
}
export interface Message {
  seq: number;
  updated: number;
  at: number;
  id: string;
  thread: string;
  kind: string;
  from: Peer;
  target: string;
  body: string;
  recipients: Recipient[];
}
const MAX_MESSAGES = 1000;
const MAX_BYTES = 4 * 1024 * 1024;
const mask = '[hidden]';

export class HiveActivity {
  private mode: Mode = 'session';
  private epoch = randomUUID();
  private revision = 0;
  private messages: Message[] = [];
  private bytes = 0;
  private timer?: NodeJS.Timeout;
  private warning?: string;

  constructor(
    private readonly file: string,
    private readonly secrets: string[],
  ) {
    if (!fs.existsSync(file)) return;
    const saved = readJsonFile<{ mode: Mode; messages: Message[] }>(file);
    if (saved?.mode === 'off') {
      this.mode = 'off';
      return;
    }
    try {
      if (saved?.mode !== 'saved' || !Array.isArray(saved.messages))
        throw new Error();
      for (const m of saved.messages.slice(-MAX_MESSAGES)) {
        if (
          !m?.from?.id ||
          !Array.isArray(m.recipients) ||
          !m.recipients.every((p) => p?.id) ||
          typeof m.body !== 'string' ||
          typeof m.thread !== 'string' ||
          !Number.isFinite(m.at)
        )
          throw new Error();
        m.seq = m.updated = ++this.revision;
        this.messages.push(m);
        this.bytes += this.size(m);
      }
      this.trim();
      this.mode = 'saved';
    } catch {
      this.messages = [];
      this.bytes = 0;
      this.warning =
        'Could not restore message history. Check activity.json on the host.';
    }
  }

  private redact(text: string) {
    let clean = text
      .replace(/(?:https?|wss?):\/\/[^\s#]+#[^\s]+/gi, mask)
      .replace(/\binv_[\w-]{8,}/g, mask)
      .replace(
        /\b(lease_token|peer_key|passphrase)["']?\s*[:=]\s*["']?[^\s"',}]+/gi,
        '$1=' + mask,
      );
    for (const secret of this.secrets)
      if (secret) clean = clean.replaceAll(secret, mask);
    return clean;
  }
  private size(m: Message) {
    return Buffer.byteLength(JSON.stringify(m));
  }
  private trim() {
    while (this.messages.length > MAX_MESSAGES || this.bytes > MAX_BYTES) {
      this.bytes -= this.size(this.messages.shift()!);
    }
  }

  record(
    env: HiveEnvelope,
    states: Record<string, SendState>,
    peer: (id: string) => Peer,
  ) {
    if (this.mode === 'off') return;
    const id = shortHash(env.id, 24);
    const existing = this.messages.find(
      (m) => m.id === id && m.from.id === env.from,
    );
    const seq = ++this.revision;
    const message: Message = existing ?? {
      seq,
      updated: seq,
      id,
      at: Date.now(),
      from: peer(env.from),
      target:
        env.to === '*' || env.to.startsWith('#')
          ? this.redact(env.to.slice(0, 80))
          : '',
      thread: this.redact(env.thread).slice(0, 256),
      kind:
        typeof env.kind === 'string'
          ? this.redact(env.kind.slice(0, 40))
          : 'chat',
      body: this.redact(env.body),
      recipients: [],
    };
    if (existing) this.bytes -= this.size(existing);
    else this.messages.push(message);
    // A retry can add recipients. Keep the original relay time and never
    // downgrade a confirmed recipient back to pending.
    const seen = new Map(message.recipients.map((r) => [r.id, r]));
    for (const [node, result] of Object.entries(states)) {
      const prior = seen.get(node);
      if (prior && prior.status !== 'failed') continue;
      const status =
        result === 'delivered'
          ? 'pending'
          : result === 'queued'
            ? 'queued'
            : 'failed';
      const item: Recipient = {
        ...peer(node),
        status,
        reason: status === 'failed' ? result : undefined,
      };
      if (prior) Object.assign(prior, item);
      else message.recipients.push(item);
    }
    message.updated = seq;
    this.bytes += this.size(message);
    this.trim();
    this.schedule();
  }

  receipt(
    rawId: string,
    node: string,
    level: 'expired' | 'delivered' | 'processed',
    sender?: string,
  ) {
    if (this.mode === 'off' || typeof rawId !== 'string') return;
    const id = shortHash(rawId, 24);
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.id !== id || (sender && m.from.id !== sender)) continue;
      const r = m.recipients.find((p) => p.id === node);
      if (!r) continue;
      if (
        r.status === 'processed' ||
        r.status === 'expired' ||
        r.status === 'failed' ||
        r.status === level
      )
        return;
      this.bytes -= this.size(m);
      r.status = level;
      r[level] = Date.now();
      m.updated = ++this.revision;
      this.bytes += this.size(m);
      this.trim();
      this.schedule();
      return;
    }
  }

  summary() {
    return {
      mode: this.mode,
      count: this.messages.length,
      epoch: this.epoch,
      revision: this.revision,
      warning: this.warning,
    };
  }
  // The epoch changes on clear and restart. Clients drop rows below the
  // oldest retained sequence and fetch only new or changed messages.
  read(epoch: string, after: number) {
    const since =
      epoch === this.epoch && after >= 0 && after <= this.revision ? after : 0;
    return {
      ...this.summary(),
      first: this.messages[0]?.seq ?? this.revision + 1,
      messages: this.messages.filter((m) => m.updated > since),
    };
  }
  configure(mode: Mode) {
    if (mode === this.mode) return;
    if (mode === 'session') fs.rmSync(this.file, { force: true });
    else
      writeJsonFile(this.file, {
        mode,
        messages: mode === 'saved' ? this.messages : [],
      });
    this.mode = mode;
    this.warning = undefined;
    if (mode === 'off') this.clear();
  }
  clear() {
    if (this.mode === 'saved')
      writeJsonFile(this.file, { mode: this.mode, messages: [] });
    this.messages = [];
    this.bytes = this.revision = 0;
    this.epoch = randomUUID();
    this.warning = undefined;
  }
  private schedule() {
    if (this.mode !== 'saved' || this.timer) return;
    this.timer = setTimeout(() => this.flush(), 5000);
    this.timer.unref();
  }
  flush() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.mode !== 'saved') return;
    try {
      writeJsonFile(this.file, { mode: this.mode, messages: this.messages });
      this.warning = undefined;
    } catch {
      this.warning =
        'Could not save recent message history. Check host storage.';
    }
  }
}
