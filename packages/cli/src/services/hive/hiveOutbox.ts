/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: One ordered, persistent sender for native and MCP peers.

import * as path from 'node:path';
import { JsonlQueueStore } from './HiveStore.js';
import type { HiveWireClient } from './HiveWireClient.js';
import {
  MAX_MESSAGE_BYTES,
  type HiveEnvelope,
  type SendResult,
} from './types.js';

type States = SendResult['states'];

export class HiveOutbox {
  private readonly queue: JsonlQueueStore<HiveEnvelope>;
  private readonly failed: JsonlQueueStore<{
    env: HiveEnvelope;
    reason: string;
  }>;
  private flushing = false;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private client?: HiveWireClient;

  constructor(
    dir: string,
    private readonly notify: (message: string) => void,
  ) {
    this.queue = new JsonlQueueStore(path.join(dir, 'outbox.jsonl'));
    this.failed = new JsonlQueueStore(path.join(dir, 'failed-sends.jsonl'));
    this.queue.load();
    this.failed.load();
  }

  get size() {
    return this.queue.size;
  }
  get summary() {
    return (
      'Outgoing: ' + this.size + ' pending, ' + this.failed.size + ' failed'
    );
  }

  attach(client: HiveWireClient): void {
    this.client = client;
    client.on('welcome', () => {
      void this.flush();
    });
  }

  async send(env: HiveEnvelope): Promise<States> {
    if (this.closed) throw new Error('Hive stopped');
    if (Buffer.byteLength(JSON.stringify(env)) > MAX_MESSAGE_BYTES)
      throw new Error('Message too large including structured data');
    // Acquire durable custody BEFORE the first write to the socket. A lost
    // send-state or process exit replays the same id, never a fresh message.
    const seq = this.queue.enqueue(env);
    return (await this.flush(seq)) ?? { [env.to]: 'spooled' };
  }

  private async flush(requested?: number): Promise<States | undefined> {
    if (this.closed || this.flushing || !this.client?.isOnline()) return;
    this.flushing = true;
    let result: States | undefined;
    try {
      while (!this.closed && this.client?.isOnline()) {
        const head = this.queue.peek();
        if (!head) break;
        const { seq, value: env } = head;
        let reason: string | undefined;
        let states: States = {};
        if (Date.now() - env.ts >= env.ttlSec * 1000)
          reason = 'expired before relay acceptance';
        else {
          const res = await this.client.sendEnvelope(env);
          if (this.closed) break;
          states = res.states;
          const outcomes = Object.values(states);
          if (outcomes.includes('rate-limited')) break;
          if (
            res.error ||
            !outcomes.length ||
            outcomes.some((s) => s !== 'delivered' && s !== 'queued')
          ) {
            reason = res.error || outcomes.join(', ') || 'no recipients';
          }
        }
        if (reason) {
          this.failed.enqueue({ env, reason });
          this.notify('Hive send ' + env.id + ' failed: ' + reason);
          if (!Object.keys(states).length) states = { [env.to]: 'rejected' };
        }
        this.queue.ack(seq);
        if (seq === requested) result = states;
      }
    } catch (e) {
      if (!this.closed)
        this.notify(
          'Hive send remains queued: ' +
            (e instanceof Error ? e.message : String(e)),
        );
    } finally {
      this.flushing = false;
      // A transient limit or timeout can happen on a perfectly live socket.
      if (
        !this.closed &&
        this.queue.size &&
        !this.timer &&
        this.client?.isOnline()
      ) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void this.flush();
        }, 3500);
        this.timer.unref?.();
      }
    }
    return result;
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.queue.dispose();
    this.failed.dispose();
  }
}
