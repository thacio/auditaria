/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Cancellable public access, separate from local hosting.
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { fingerprintOfPublicKey } from './HiveCrypto.js';
import type { HiveHubHandle } from './HiveHub.js';
import { startQuickTunnel, type TunnelHandle } from './HiveTunnel.js';
import { toWsUrl } from './HiveWireClient.js';

// The URL can print before Cloudflare registers a route. Require a real
// WebSocket greeting with our relay key. No credentials or enrollment.
export function probeHive(
  url: string,
  pin: string,
  signal: AbortSignal,
  onFailure?: (stage: string) => void,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const ws = new WebSocket(toWsUrl(url), {
      handshakeTimeout: 3000,
      maxPayload: 8192,
    });
    const done = (ok = false) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
      resolve(ok);
    };
    const abort = () => done();
    const timer = setTimeout(abort, 3500);
    signal.addEventListener('abort', abort, { once: true });
    ws.once('error', (error) => {
      if (
        'code' in error &&
        (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN')
      )
        onFailure?.('DNS resolution');
      abort();
    });
    ws.once('close', abort);
    ws.once('message', (raw: Buffer) => {
      try {
        const hello: unknown = JSON.parse(raw.toString());
        if (
          !hello ||
          typeof hello !== 'object' ||
          !('t' in hello) ||
          !('hubKey' in hello) ||
          typeof hello.hubKey !== 'string'
        ) {
          done();
          return;
        }
        done(
          hello?.t === 'hello' && fingerprintOfPublicKey(hello.hubKey) === pin,
        );
      } catch {
        done();
      }
    });
  });
}

export class HiveExposure {
  private current?: AbortController;
  private tunnel?: TunnelHandle;
  private address?: string;
  lastError?: string;
  progress?: string;
  constructor(
    private readonly hub: HiveHubHandle,
    private readonly changed: (url?: string, error?: string) => void,
    private readonly launch = startQuickTunnel,
    private readonly probe = probeHive,
    private readonly verificationMs = 60_000,
  ) {}
  get url() {
    return this.address;
  }
  get opening() {
    return !!this.current && !this.address;
  }

  async open() {
    if (this.current) return;
    this.lastError = undefined;
    const controller = (this.current = new AbortController());
    const { signal } = controller;
    try {
      const port = await this.hub.openRemote();
      if (signal.aborted) return;
      let stage = 'WebSocket verification';
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (signal.aborted) return;
        const prefix = 'Attempt ' + attempt + ' of 2. ';
        this.progress = prefix + 'Requesting a temporary address.';
        const tunnel = await this.launch(port, signal);
        if (signal.aborted) {
          tunnel.stop();
          return;
        }
        this.tunnel = tunnel;
        const exited = () => {
          if (!signal.aborted && this.tunnel === tunnel)
            this.close('Tunnel exited. Run /hive expose to retry.');
        };
        tunnel.proc.once('exit', exited);
        if (tunnel.proc.exitCode !== null || tunnel.proc.signalCode !== null) {
          exited();
          return;
        }
        const url = tunnel.url + '/' + this.hub.urlToken;
        const deadline = Date.now() + this.verificationMs;
        this.progress = prefix + 'Waiting for DNS and route registration.';
        // Let the route register before asking the OS, which can cache
        // negative DNS answers longer than the lifetime of the attempt.
        if (tunnel.url.endsWith('.trycloudflare.com'))
          await delay(attempt === 1 ? 20_000 : 32_000, undefined, { signal });
        do {
          stage = 'WebSocket verification';
          if (
            await this.probe(url, this.hub.hubFingerprint, signal, (s) => {
              stage = s;
            })
          ) {
            if (signal.aborted) return;
            this.progress = undefined;
            this.address = url;
            this.changed(url);
            return;
          }
          if (signal.aborted) return;
          this.progress = prefix + 'Waiting for ' + stage + '.';
          if (Date.now() >= deadline) break;
          await delay(2500, undefined, { signal });
        } while (!signal.aborted);
        // Withdraw a failed address before trying another. Never rotate
        // a verified route out from under an enrolled client.
        tunnel.proc.off('exit', exited);
        this.tunnel = undefined;
        tunnel.stop();
      }
      throw new Error(
        stage +
          ' failed after two addresses. Check network connectivity and retry. Local peers remain online.',
      );
    } catch (e) {
      if (!signal.aborted)
        this.close(e instanceof Error ? e.message : String(e));
    }
  }
  close(error?: string) {
    if (!this.current) return;
    this.progress = undefined;
    this.lastError = error;
    this.current.abort();
    this.current = undefined;
    this.hub.closeRemote();
    this.tunnel?.stop();
    this.tunnel = undefined;
    this.address = undefined;
    this.changed(undefined, error);
  }
}
