/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: This entire file is part of the Hive integration.
//
// Mode-A embedded relay (§3): roster registry, disk-persisted per-peer
// queues (restored on restart), fan-out, relay-side rate limits, TOFU
// identity binding and invite-token enrollment. Runs in-process on one
// Auditaria node, fronted by a cloudflared quick tunnel. The hub machine is
// also a normal peer: its own HiveService connects over loopback.
//
// Reliability rules implemented here (§5.2):
//  - a message is durably queued (fsync) BEFORE the sender sees 'queued'/'delivered'
//  - the queue entry is deleted only on the receiver's 'delivered' ack
//  - acks are idempotent — re-acking an already-deleted entry is a no-op
//  - TTL is enforced on the relay's clock; expiry produces a receipt to the sender
//  - per-peer queue depth cap; overflow is reported to the sender, never silent

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import {
  AUTH_TIMEOUT_MS,
  AUTH_FAIL_WINDOW_MS,
  DEFAULT_TTL_SEC,
  HIVE_PROTOCOL_VERSION,
  INVITE_TTL_MS,
  MAX_AUTH_FAILS,
  MAX_MESSAGE_BYTES,
  QUEUE_DEPTH_CAP,
  RATE_LIMIT_PER_MIN,
  type AckMsg,
  type AdminMsg,
  type AdminResultMsg,
  type AgentCard,
  type AuthMsg,
  type CardMsg,
  type ClientToHubMsg,
  type EventMsg,
  type HiveEnvelope,
  type HubToClientMsg,
  type ObjMsg,
  type ObjResultMsg,
  type RosterEntry,
  type SendMsg,
  type SendState,
  type HiveAuthority,
  type TrustLevel,
  type TrustPolicy,
} from './types.js';
import { resolveDeliveryMode } from './hivePolicy.js';
import {
  applyObjectOp,
  type HiveObjectOpParams,
  type HiveObjectRecord,
} from './hiveObjects.js';
import {
  CHALLENGE_LEN,
  PBKDF2_ITERATIONS,
  SALT_LEN,
  deriveAuthKey,
  deriveMaster,
  fingerprintOfPublicKey,
  fromB64,
  generateIdentityKeyPair,
  makeAuthProof,
  makeInviteTokenId,
  makeUrlToken,
  normalizeNickname,
  randomBytes,
  sanitizeExternalText,
  sanitizeInline,
  shortHash,
  signChallenge,
  toB64,
  verifyAuthResponse,
  verifyChallengeSignature,
} from './HiveCrypto.js';
import { label } from './hiveDirectory.js';
import { HiveActivity } from './HiveActivity.js';
import { JsonlQueueStore, readJsonFile, writeJsonFile } from './HiveStore.js';

// -------------------------------------------------------------------
// Persisted hub state
// -------------------------------------------------------------------

interface Enrollment {
  authority?: HiveAuthority;
  projectScope?: string;
  sponsoredBy?: string;
  fingerprint: string;
  nickname: string;
  card?: AgentCard;
  trust: TrustLevel;
  blocked?: boolean;
  enrolledAt: number;
  temporary?: boolean;
  retireAt?: number;
}

interface InviteRecord {
  issuer?: string;
  projectScope?: string;
  trust: TrustLevel;
  expiresAt: number;
  used?: boolean;
  localOnly?: boolean;
}

interface HubState {
  paused?: boolean;
  urlToken: string;
  saltB64: string;
  hubPublicKeyPem: string;
  hubPrivateKeyPem: string;
  enrollments: Record<string, Enrollment>;
  invites: Record<string, InviteRecord>;
}

interface QueuedEnvelope {
  env: HiveEnvelope;
  /** Relay-clock enqueue time — TTL is measured from here (§5.2). */
  enqueuedAt: number;
  /** Sender requested an end-to-end processed receipt. */
  wantsReceipt: boolean;
}

export interface HiveHubOptions {
  control?: (
    action: 'expose' | 'unexpose' | 'policy',
    policy?: TrustPolicy,
  ) => Promise<void>;
  passphrase: string;
  port?: number;
  /** New-enrollment posture. Default 'open' — see TrustPolicy in types.ts. */
  trustPolicy?: TrustPolicy;
  /** Allow a disconnected worker to resume before expiring its membership. */
  workerGraceMs?: number;
  dataDir?: string;
  /** Called for operational notices (shown as dim UI lines). */
  onLog?: (text: string) => void;
}

export interface HiveHubHandle {
  activity: HiveActivity;
  port: number;
  urlToken: string;
  hubFingerprint: string;
  /** Mint a single-use invite token with an embedded trust level. */
  mintInvite(trust: TrustLevel, localOnly?: boolean): string;
  revokeInvite(id: string): void;
  setPaused(paused: boolean): void;
  setLocalPolicy(policy: TrustPolicy): void;
  delegate(nodeId: string, authority?: HiveAuthority): void;
  managePeer(op: 'trust' | 'untrust' | 'remove', nodeId: string): void;
  inspect(): {
    paused: boolean;
    policy: TrustPolicy;
    deadLetters: number;
    invites: Array<{
      id: string;
      trust: TrustLevel;
      expiresAt: number;
      localOnly: boolean;
    }>;
    shared: Array<{
      id: string;
      type: string;
      name: string;
      status?: string;
      holder?: string;
      expiresAt?: number;
    }>;
  };
  listRoster(): RosterEntry[];
  /** Separate loopback listener for the tunnel. Applies remote enrollment policy regardless of headers. */
  openRemote(): Promise<number>;
  closeRemote(): void;
  close(): Promise<void>;
}

interface PeerConn {
  ws: WebSocket;
  nodeId: string;
  card: AgentCard;
  trust: TrustLevel;
  /** Token bucket for the relay-side rate limit. */
  tokens: number;
  lastRefill: number;
  /** seq of entries delivered but not yet 'delivered'-acked. */
  inFlight: Map<number, number>;
  lastTraffic: number;
}

function defaultDataDir(): string {
  return path.join(os.homedir(), '.auditaria', 'hive', 'hub');
}

export async function startHiveHub(
  options: HiveHubOptions,
): Promise<HiveHubHandle> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const statePath = path.join(dataDir, 'hub.json');
  let trustPolicy: TrustPolicy = options.trustPolicy ?? 'open';
  const log = options.onLog ?? (() => {});

  // ---------------- persisted state ----------------
  let state = readJsonFile<HubState>(statePath);
  if (!state) {
    const keys = generateIdentityKeyPair();
    state = {
      urlToken: makeUrlToken(),
      saltB64: toB64(randomBytes(SALT_LEN)),
      hubPublicKeyPem: keys.publicKeyPem,
      hubPrivateKeyPem: keys.privateKeyPem,
      enrollments: {},
      invites: {},
    };
    writeJsonFile(statePath, state);
  }
  const saveState = () => writeJsonFile(statePath, state);

  // Prune expired invites on start.
  const nowMs = Date.now();
  const grace = options.workerGraceMs ?? 120_000;
  for (const e of Object.values(state.enrollments)) {
    if (e.temporary && !e.blocked) e.retireAt ??= nowMs + grace;
  }
  for (const [id, inv] of Object.entries(state.invites)) {
    if (inv.used || inv.expiresAt < nowMs) delete state.invites[id];
  }
  saveState();

  // KDF cost control (§7.1): static per-hive salt → derive once, cache.
  const salt = fromB64(state.saltB64);
  const master = await deriveMaster(
    options.passphrase,
    salt,
    PBKDF2_ITERATIONS,
  );
  const hubFingerprint = fingerprintOfPublicKey(state.hubPublicKeyPem);

  // ---------------- hive objects (shared/private state records) ----------------
  const objectsPath = path.join(dataDir, 'objects.json');
  let objects =
    readJsonFile<Record<string, HiveObjectRecord>>(objectsPath) ?? {};

  const activity = new HiveActivity(path.join(dataDir, 'activity.json'), [
    options.passphrase,
    state.urlToken,
  ]);
  function activityPeer(id: string) {
    const member = Object.hasOwn(state!.enrollments, id)
      ? state!.enrollments[id]
      : undefined;
    if (!member)
      return { id: 'unknown_' + shortHash(id), name: 'Unknown peer' };
    return {
      id,
      name: member.nickname,
      project: member.card?.project,
      role: member.card?.role,
      temporary: member.temporary,
    };
  }

  // ---------------- per-peer durable queues ----------------
  const queues = new Map<string, JsonlQueueStore<QueuedEnvelope>>();
  const dlq = new JsonlQueueStore<QueuedEnvelope>(
    path.join(dataDir, 'dlq.jsonl'),
  );
  dlq.load();

  const queueFor = (nodeId: string): JsonlQueueStore<QueuedEnvelope> => {
    let q = queues.get(nodeId);
    if (!q) {
      q = new JsonlQueueStore<QueuedEnvelope>(
        path.join(dataDir, 'queue', `${sanitizeFileName(nodeId)}.jsonl`),
      );
      q.load();
      queues.set(nodeId, q);
    }
    return q;
  };

  // Restore queues for all enrolled peers so counts are right immediately.
  for (const nodeId of Object.keys(state.enrollments)) {
    queueFor(nodeId);
  }

  // ---------------- runtime state ----------------
  const conns = new Map<string, PeerConn>(); // nodeId -> live connection
  const fails = new Map<string, { count: number; first: number }>();
  let unauthedCount = 0;
  const MAX_UNAUTHED = 32;
  const remoteRequests = new WeakSet<IncomingMessage>();
  const remoteSockets = new Set<WebSocket>();

  // ---------------- helpers ----------------

  function sanitizeFileName(name: string): string {
    return name.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  function send(ws: WebSocket, msg: HubToClientMsg): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      /* connection died mid-send; reconnect logic recovers */
      return false;
    }
  }

  function isLoopbackAddr(ip: string | undefined): boolean {
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  }

  /**
   * The lockout bucket key. Behind the tunnel every connection's socket
   * address is the Cloudflare edge (shared by all users — useless as a key),
   * so we bucket on cf-connecting-ip when present. This header is set by
   * Cloudflare and cannot be forged by a client going through the tunnel.
   * Direct connections (loopback peer, LAN) fall back to the socket address.
   */
  function lockoutKey(req: IncomingMessage): string {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return `cf:${cf}`;
    return `sock:${req.socket.remoteAddress ?? 'unknown'}`;
  }

  /**
   * Loopback exemption keys on the REAL TCP peer address, never a header —
   * a client-supplied `cf-connecting-ip: 127.0.0.1` must not exempt itself
   * from lockout. Only a genuine loopback socket (the hub's own peer) is
   * exempt.
   */
  function isLoopbackConn(req: IncomingMessage): boolean {
    return !remoteRequests.has(req) && isLoopbackAddr(req.socket.remoteAddress);
  }

  function isLockedOut(req: IncomingMessage): boolean {
    if (isLoopbackConn(req)) return false;
    const key = lockoutKey(req);
    const rec = fails.get(key);
    if (!rec) return false;
    if (Date.now() - rec.first > AUTH_FAIL_WINDOW_MS) {
      fails.delete(key);
      return false;
    }
    return rec.count >= MAX_AUTH_FAILS;
  }

  function noteFail(req: IncomingMessage): void {
    if (isLoopbackConn(req)) return;
    const key = lockoutKey(req);
    const rec = fails.get(key);
    if (!rec || Date.now() - rec.first > AUTH_FAIL_WINDOW_MS) {
      fails.set(key, { count: 1, first: Date.now() });
    } else {
      rec.count += 1;
    }
  }

  function rosterEntryFor(nodeId: string): RosterEntry | undefined {
    const enr = state!.enrollments[nodeId];
    if (!enr || enr.blocked) return undefined;
    const live = conns.get(nodeId);
    if (!live && enr.temporary) return undefined;
    const card: AgentCard = live
      ? live.card
      : {
          nodeId,
          nickname: enr.nickname,
          machine: '',
          platform: '',
          cwdName: '',
          provider: '',
          clientKind: 'auditaria',
          capabilities: [],
          selfDescription: '',
          status: 'offline',
          exposesSubAgents: false,
          lastSeen: 0,
          lastConsumedTs: 0, // AUDITARIA_HIVE_FEATURE
          ...enr.card,
          deliveryMode: resolveDeliveryMode(enr.card?.deliveryMode),
        };
    return {
      card: live ? card : { ...card, status: 'offline' },
      temporary: enr.temporary,
      authority: enr.authority,
      sponsoredBy: enr.sponsoredBy,
      remote: live ? remoteSockets.has(live.ws) : undefined,
      trust: enr.trust,
      online: !!live,
      queued: queueFor(nodeId).size,
    };
  }

  function fullRoster(): RosterEntry[] {
    return Object.keys(state!.enrollments)
      .map((id) => rosterEntryFor(id))
      .filter((e): e is RosterEntry => !!e);
  }

  function broadcastEvent(ev: EventMsg, exceptNodeId?: string): void {
    for (const [nodeId, conn] of conns) {
      if (nodeId === exceptNodeId) continue;
      send(conn.ws, ev);
    }
  }

  /** Sanitize every externally-authored card field before it goes anywhere. */
  function sanitizeCard(
    card: Partial<AgentCard> | undefined,
    nodeId: string,
  ): AgentCard {
    card = card ?? {};
    return {
      nodeId,
      // Single-line fields use the stricter inline sanitizer (no newlines /
      // quotes / angle brackets) so they can't inject adjacent lines into a
      // fence attribute or spoof a roster/feed row.
      nickname: sanitizeInline(String(card.nickname ?? ''), 60),
      project: label(card.project || card.cwdName),
      role: label(card.role),
      machine: sanitizeInline(String(card.machine ?? ''), 80),
      platform: sanitizeInline(String(card.platform ?? ''), 20),
      cwdName: sanitizeInline(String(card.cwdName ?? ''), 80),
      provider: sanitizeInline(String(card.provider ?? ''), 80),
      clientKind: card.clientKind === 'mcp-shim' ? 'mcp-shim' : 'auditaria',
      capabilities: Array.isArray(card.capabilities)
        ? card.capabilities
            .slice(0, 20)
            .map((c) => sanitizeInline(String(c), 60))
        : [],
      // selfDescription may span two sentences — keep newlines but it's only
      // ever rendered inside the fenced block / an indented quote line.
      selfDescription: sanitizeExternalText(
        String(card.selfDescription ?? ''),
        400,
      ),
      status:
        card.status === 'in-turn' || card.status === 'waiting-on-user'
          ? card.status
          : 'idle',
      exposesSubAgents: !!card.exposesSubAgents,
      lastSeen: Date.now(),
      // AUDITARIA_HIVE_FEATURE: whitelist the advisory presence fields
      // (validated) — the hub rebuilds the card field-by-field and drops
      // anything not listed here.
      deliveryMode: resolveDeliveryMode(card.deliveryMode),
      lastConsumedTs:
        typeof card.lastConsumedTs === 'number' &&
        Number.isFinite(card.lastConsumedTs)
          ? card.lastConsumedTs
          : 0,
    };
  }

  /** Suffix visually-colliding nicknames, not just exact duplicates (§4.2). */
  function resolveNicknameCollision(nickname: string, nodeId: string): string {
    const base =
      !nickname || /^[*#@]/.test(nickname) || /^n_/.test(nickname)
        ? 'peer'
        : nickname;
    const taken = new Set(
      Object.entries(state!.enrollments)
        .filter(([id, e]) => id !== nodeId && (!e.temporary || conns.has(id)))
        .map(([, e]) => normalizeNickname(e.nickname)),
    );
    if (!taken.has(normalizeNickname(base))) return base;
    for (let i = 2; i < 100; i++) {
      const candidate = `${base}-${i}`;
      if (!taken.has(normalizeNickname(candidate))) return candidate;
    }
    return `${base}-${nodeId.slice(-4)}`;
  }

  function nodeIdByNickname(nickname: string): string | undefined {
    const norm = normalizeNickname(nickname);
    for (const [id, enr] of Object.entries(state!.enrollments)) {
      if (
        (!enr.temporary || conns.has(id)) &&
        normalizeNickname(enr.nickname) === norm
      )
        return id;
    }
    return undefined;
  }

  // ---------------- TTL sweep (relay clock) ----------------

  function sweepExpired(): void {
    const now = Date.now();
    let dirty = false;
    for (const [key, invite] of Object.entries(state!.invites)) {
      if (invite.expiresAt <= now) {
        delete state!.invites[key];
        dirty = true;
      }
    }
    for (const [nodeId, q] of queues) {
      const e = state!.enrollments[nodeId];
      const retiring =
        e?.temporary &&
        !e.blocked &&
        !conns.has(nodeId) &&
        (e.retireAt ?? Infinity) <= now;
      const conn = conns.get(nodeId);
      for (const { seq, value } of q.entries()) {
        const ttlMs = (value.env.ttlSec || DEFAULT_TTL_SEC) * 1000;
        if (retiring || now - value.enqueuedAt > ttlMs) {
          // Don't expire a frame already delivered and awaiting its ack — the
          // receiver may still complete it, which would make an 'expired'
          // receipt to the sender a false custody signal.
          if (conn?.inFlight.has(seq)) continue;
          dlq.enqueue(value);
          q.ack(seq);
          activity.receipt(value.env.id, nodeId, 'expired', value.env.from);
          const senderConn = conns.get(value.env.from);
          if (senderConn) {
            send(senderConn.ws, {
              t: 'receipt',
              id: value.env.id,
              by: nodeId,
              level: 'expired',
              note: retiring
                ? 'temporary peer retired before delivery'
                : 'message expired in the relay queue before delivery',
            });
          }
        }
      }
      if (retiring) {
        q.discardEmpty();
        queues.delete(nodeId);
        delete state!.enrollments[nodeId];
        dirty = true;
      }
    }
    if (dirty) saveState();
    // DLQ pruned on its own TTL (keep 7 days).
    for (const { seq, value } of dlq.entries()) {
      if (now - value.enqueuedAt > 7 * 24 * 3_600_000) dlq.ack(seq);
    }
  }
  // Expire old backlog before any reconnect replay. Destroy half-open
  // connections and replay missed acks even when the socket stays open.
  sweepExpired();
  const watchdog = setInterval(() => {
    const now = Date.now();
    for (const conn of conns.values()) {
      if (now - conn.lastTraffic > 105_000) {
        conn.ws.terminate();
        continue;
      }
      if (conn.inFlight.size) tryDeliver(conn.nodeId);
    }
    for (const [key, entry] of fails)
      if (now - entry.first > AUTH_FAIL_WINDOW_MS) fails.delete(key);
  }, 5000);
  watchdog.unref?.();
  const sweepTimer = setInterval(() => {
    try {
      sweepExpired();
    } catch {
      log(
        'Hive storage error during cleanup. Check disk space and permissions.',
      );
    }
  }, 60_000);
  sweepTimer.unref?.();

  // ---------------- delivery ----------------

  function tryDeliver(nodeId: string): void {
    if (state!.paused) return;
    const conn = conns.get(nodeId);
    if (!conn) return;
    const q = queueFor(nodeId);
    for (const { seq, value } of q.entries()) {
      const lastSent = conn.inFlight.get(seq);
      if (lastSent !== undefined && Date.now() - lastSent < 15_000) continue;
      if (
        lastSent !== undefined &&
        Date.now() - value.enqueuedAt > value.env.ttlSec * 1000
      ) {
        conn.inFlight.delete(seq);
        continue;
      }
      if (Date.now() - value.enqueuedAt > value.env.ttlSec * 1000) continue;
      // Mark in-flight only if the frame actually went out. A failed write
      // (e.g. backpressure) otherwise strands the entry — skipped forever on
      // this connection until it reconnects.
      if (send(conn.ws, { t: 'deliver', env: value.env, seq })) {
        conn.inFlight.set(seq, Date.now());
      }
    }
  }

  /**
   * Queue an envelope for one recipient. Returns the sender-visible state.
   * The entry is fsynced before we report anything (custody chain).
   */
  function routeToPeer(env: HiveEnvelope, recipient: string): SendState {
    const enr = state!.enrollments[recipient];
    if (
      !Object.hasOwn(state!.enrollments, recipient) ||
      !enr ||
      enr.blocked ||
      (enr.temporary && !conns.has(recipient))
    )
      return 'unknown-peer';
    const q = queueFor(recipient);
    if (
      q
        .entries()
        .some(
          ({ value }) => value.env.id === env.id && value.env.from === env.from,
        )
    ) {
      return !state!.paused && conns.has(recipient) ? 'delivered' : 'queued';
    }
    if (q.size >= QUEUE_DEPTH_CAP) {
      dlq.enqueue(
        { env, enqueuedAt: Date.now(), wantsReceipt: env.ack === 'processed' },
        false,
      );
      return 'queue-full';
    }
    q.enqueue({
      env,
      enqueuedAt: Date.now(),
      wantsReceipt: env.ack === 'processed',
    });
    const online = !state!.paused && conns.has(recipient);
    if (online) tryDeliver(recipient);
    return online ? 'delivered' : 'queued';
  }

  // ---------------- rate limiting ----------------

  function takeTokens(conn: PeerConn, n: number): boolean {
    const now = Date.now();
    const elapsedMin = (now - conn.lastRefill) / 60_000;
    conn.tokens = Math.min(
      RATE_LIMIT_PER_MIN,
      conn.tokens + elapsedMin * RATE_LIMIT_PER_MIN,
    );
    conn.lastRefill = now;
    if (conn.tokens < n) return false;
    conn.tokens -= n;
    return true;
  }

  // ---------------- message handlers (post-auth) ----------------

  function handleSend(conn: PeerConn, msg: SendMsg): void {
    const raw = JSON.stringify(msg.env ?? {});
    if (
      !msg.env ||
      typeof msg.env.id !== 'string' ||
      !msg.env.id ||
      typeof msg.env.body !== 'string' ||
      typeof msg.env.to !== 'string' ||
      typeof msg.env.thread !== 'string'
    ) {
      send(conn.ws, {
        t: 'send-state',
        ref: msg.ref,
        states: {},
        error: 'invalid envelope',
      });
      return;
    }
    if (Buffer.byteLength(raw) > MAX_MESSAGE_BYTES) {
      send(conn.ws, {
        t: 'send-state',
        ref: msg.ref,
        states: {},
        error: `message exceeds the ${Math.floor(MAX_MESSAGE_BYTES / 1024)}KB cap — reference large artifacts by path instead of embedding them`,
      });
      return;
    }
    const env: HiveEnvelope = {
      ...msg.env,
      from: conn.nodeId, // never trust the sender-claimed origin
      hops: Math.min(Number(msg.env.hops ?? 0), 1),
      ttlSec: Math.min(
        Number(msg.env.ttlSec) || DEFAULT_TTL_SEC,
        DEFAULT_TTL_SEC,
      ),
      ts: Number(msg.env.ts) || Date.now(),
    };

    const recipients =
      env.to === '*' || env.to.startsWith('#')
        ? Object.keys(state!.enrollments).filter(
            (id) =>
              id !== conn.nodeId &&
              !state!.enrollments[id].blocked &&
              (!state!.enrollments[id].temporary || conns.has(id)) &&
              (env.to === '*' ||
                conns.get(id)?.card.project === env.to.slice(1)),
          )
        : [env.to];
    if (!recipients.length) {
      if (takeTokens(conn, 1)) activity.record(env, {}, activityPeer);
      send(conn.ws, {
        t: 'send-state',
        ref: msg.ref,
        states: {},
        error: 'no matching recipients',
      });
      return;
    }
    // Even a large roster must be able to broadcast from a full bucket.
    if (!takeTokens(conn, Math.min(RATE_LIMIT_PER_MIN, recipients.length))) {
      send(conn.ws, {
        t: 'send-state',
        ref: msg.ref,
        states: Object.fromEntries(
          recipients.map((r) => [r, 'rate-limited' as SendState]),
        ),
        error: `rate limit reached (${RATE_LIMIT_PER_MIN}/min) — pace messages, or address peers directly instead of broadcasting`,
      });
      return;
    }

    indexReceipt(env);
    const states = Object.fromEntries(
      recipients.map((recipient) => [recipient, routeToPeer(env, recipient)]),
    );
    activity.record(env, states, activityPeer);
    send(conn.ws, { t: 'send-state', ref: msg.ref, states });
  }

  function handleAck(conn: PeerConn, msg: AckMsg): void {
    const q = queueFor(conn.nodeId);
    if (msg.level === 'delivered') {
      // Find the queue entry by envelope id (idempotent — a repeat ack for
      // an already-deleted entry is a no-op).
      for (const { seq, value } of q.entries()) {
        if (value.env.id === msg.id) {
          q.ack(seq);
          conn.inFlight.delete(seq);
          activity.receipt(
            value.env.id,
            conn.nodeId,
            'delivered',
            value.env.from,
          );
          break;
        }
      }
    } else if (msg.level === 'processed') {
      // Forward the end-to-end receipt to the sender when one was requested.
      // The queue entry is usually gone by now (deleted at 'delivered') —
      // receipts route on the envelope's from field carried by the acker.
      // We look the original sender up from a small receipt index kept on
      // the queue entry when still present, else broadcast the receipt to
      // the sender if connected.
      for (const { value } of q.entries()) {
        if (value.env.id === msg.id) {
          // Still in queue (processed can arrive before delivered on
          // hive_check drains) — treat as delivered too.
          handleAck(conn, { t: 'ack', id: msg.id, level: 'delivered' });
          break;
        }
      }
      const origin = receiptIndex.get(msg.id);
      activity.receipt(msg.id, conn.nodeId, 'processed', origin);
      if (origin) {
        const senderConn = conns.get(origin);
        if (senderConn) {
          send(senderConn.ws, {
            t: 'receipt',
            id: msg.id,
            by: conn.nodeId,
            level: 'processed',
          });
        }
        // Do NOT delete the index here: a broadcast is processed by many
        // peers, each sending its own processed ack, and the sender wants a
        // receipt per peer. The size-bound + TTL pruner reclaims the entry.
      }
    }
  }

  // envelope id -> origin nodeId, for routing processed receipts after the
  // queue entry is gone. Bounded LRU-ish: pruned with the TTL sweep.
  const receiptIndex = new Map<string, string>();
  const receiptIndexTimes = new Map<string, number>();
  function indexReceipt(env: HiveEnvelope): void {
    if (env.ack !== 'processed') return;
    receiptIndex.set(env.id, env.from);
    receiptIndexTimes.set(env.id, Date.now());
    if (receiptIndex.size > 5_000) {
      // Drop the oldest half to bound memory.
      const sorted = [...receiptIndexTimes.entries()].sort(
        (a, b) => a[1] - b[1],
      );
      for (const [id] of sorted.slice(0, Math.floor(sorted.length / 2))) {
        receiptIndex.delete(id);
        receiptIndexTimes.delete(id);
      }
    }
  }

  // Restore receipt routing for mail queued before a restart.
  for (const q of queues.values()) {
    for (const { value } of q.entries()) indexReceipt(value.env);
  }
  function handleCard(conn: PeerConn, msg: CardMsg): void {
    const patch = msg.patch ?? {};
    const merged = sanitizeCard({ ...conn.card, ...patch }, conn.nodeId);
    const scope = state!.enrollments[conn.nodeId].projectScope;
    if (scope) merged.project = scope;
    // Nickname changes go through enrollment (collision handling), not here.
    merged.nickname =
      state!.enrollments[conn.nodeId]?.nickname ?? merged.nickname;
    conn.card = merged;
    const enrollment = state!.enrollments[conn.nodeId];
    if (
      merged.selfDescription !== enrollment.card?.selfDescription ||
      merged.project !== enrollment.card?.project ||
      merged.role !== enrollment.card?.role
    ) {
      enrollment.card = merged;
      saveState();
    }
    const entry = rosterEntryFor(conn.nodeId);
    if (entry) {
      // AUDITARIA_HIVE_FEATURE: echo the update to the ORIGINATOR too (no
      // exceptNodeId). Excluding it left the sender's rosterCache stuck on its
      // auth-time self entry — its own description/status updates were visible
      // to every peer except itself until reconnect.
      broadcastEvent({
        t: 'event',
        kind: patch.status ? 'status_changed' : 'card_updated',
        entry,
      });
    }
  }

  // AUDITARIA_HIVE_FEATURE: hive objects — hub-authoritative state records.
  function handleObj(conn: PeerConn, msg: ObjMsg): void {
    const reply = (r: Omit<ObjResultMsg, 't' | 'ref'>) =>
      send(conn.ws, { t: 'obj-result', ref: msg.ref, ...r });
    if (!takeTokens(conn, 1)) {
      reply({
        ok: false,
        error: 'rate limit reached — pace object operations',
      });
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    const params = (msg.params ?? {}) as unknown as HiveObjectOpParams;
    const writing = !['list', 'get', 'history'].includes(params.action);
    if (writing && state!.paused) {
      reply({
        ok: false,
        error:
          'The host has paused Hive. Shared writes and lease renewals are on hold.',
      });
      return;
    }
    if (
      params.visibility === 'private' &&
      state!.enrollments[conn.nodeId].temporary
    ) {
      reply({ ok: false, error: 'Private objects need a durable identity.' });
      return;
    }
    // Work on a copy until the replacement file is durable. In particular a
    // failed release must not make the device available to another peer.
    const next = writing ? structuredClone(objects) : objects;
    const res = applyObjectOp(next, params, {
      nodeId: conn.nodeId,
      trust: conn.trust,
    });
    if (res.changed) {
      try {
        writeJsonFile(objectsPath, next);
        objects = next;
      } catch {
        reply({
          ok: false,
          error: 'Could not persist object change. Check hub storage.',
        });
        return;
      }
    }
    reply({
      ok: res.ok,
      error: res.error,
      record: res.record,
      records: res.records,
    });
  }

  function mintInvite(trust: TrustLevel, localOnly = false, issuer?: string) {
    const owner = issuer ? state!.enrollments[issuer] : undefined;
    const token = makeInviteTokenId();
    state!.invites[token] = {
      issuer,
      projectScope:
        owner?.authority === 'coordinator' ? owner.projectScope : undefined,
      trust,
      localOnly,
      expiresAt: Date.now() + INVITE_TTL_MS,
    };
    saveState();
    return token;
  }

  function managePeer(op: 'trust' | 'untrust' | 'remove', nodeId: string) {
    if (!Object.hasOwn(state!.enrollments, nodeId) || !rosterEntryFor(nodeId))
      throw new Error('Unknown peer. Refresh the roster.');
    const e = state!.enrollments[nodeId];
    const live = conns.get(nodeId);
    if (op !== 'trust' && e.authority) revokeAuthority(nodeId);
    if (op === 'remove') {
      e.blocked = true;
      saveState();
      if (live) {
        send(live.ws, {
          t: 'authfail',
          reason: 'this node was removed from the hive',
        });
        live.ws.close();
      }
      broadcastEvent({ t: 'event', kind: 'removed', nodeId });
    } else {
      e.trust = op === 'trust' ? 'full' : 'consult';
      saveState();
      if (live) live.trust = e.trust;
      broadcastEvent({
        t: 'event',
        kind: 'trust_changed',
        entry: rosterEntryFor(nodeId),
      });
    }
  }

  // Authority comes only from a host grant against an enrolled key. A
  // self-reported project, nickname or job title can never confer rights.
  function revokeAuthority(id: string) {
    const e = state!.enrollments[id];
    delete e.authority;
    delete e.projectScope;
    for (const [token, invite] of Object.entries(state!.invites)) {
      if (invite.issuer === id) delete state!.invites[token];
    }
    for (const [childId, child] of Object.entries(state!.enrollments)) {
      if (child.sponsoredBy !== id || child.blocked) continue;
      if (rosterEntryFor(childId)) managePeer('remove', childId);
      else child.blocked = true;
    }
  }

  function delegate(id: string, authority?: HiveAuthority) {
    const e = state!.enrollments[id];
    const entry = Object.hasOwn(state!.enrollments, id) && rosterEntryFor(id);
    if (!entry) throw new Error('Unknown peer.');
    if (authority) {
      if (!entry.online || e.temporary || e.trust !== 'full' || e.sponsoredBy)
        throw new Error(
          'Choose a connected, trusted, independent durable peer.',
        );
      if (e.authority) throw new Error('Revoke the existing role first.');
      if (authority === 'administrator' && entry.remote)
        throw new Error('Administrator requires a local connection.');
      if (authority === 'coordinator') {
        if (!entry.card.project)
          throw new Error('Set a project before delegating.');
        e.projectScope = entry.card.project;
      }
      e.authority = authority;
    } else if (e.authority) revokeAuthority(id);
    saveState();
    broadcastEvent({
      t: 'event',
      kind: 'card_updated',
      entry: rosterEntryFor(id),
    });
  }

  function setPaused(paused: boolean) {
    state!.paused = paused;
    saveState();
    if (!paused) for (const id of conns.keys()) tryDeliver(id);
  }

  async function handleAdmin(conn: PeerConn, msg: AdminMsg): Promise<void> {
    const reply = (res: Omit<AdminResultMsg, 't' | 'ref'>) => {
      send(conn.ws, { t: 'admin-result', ref: msg.ref, ...res });
    };
    try {
      const actor = state!.enrollments[conn.nodeId];
      const admin =
        actor.authority === 'administrator' && !remoteSockets.has(conn.ws);
      const coordinator =
        actor.authority === 'coordinator' && !!actor.projectScope;
      if (actor.trust !== 'full' || actor.temporary || (!admin && !coordinator))
        throw new Error(
          'Ask the host to delegate a Hive role to this trusted durable identity.',
        );
      if (msg.op === 'diagnose') {
        const peers = fullRoster().filter(
          (e) => admin || e.sponsoredBy === conn.nodeId,
        );
        return reply({
          ok: true,
          data: {
            authority: actor.authority,
            project: actor.projectScope,
            paused: !!state!.paused,
            policy: trustPolicy,
            deadLetters: admin ? dlq.size : undefined,
            peers: peers.map(({ card, online, queued, trust }) => ({
              nickname: card.nickname,
              online,
              queued,
              trust,
            })),
          },
        });
      }
      if (msg.op === 'invite' || msg.op === 'sponsor') {
        if (msg.op === 'sponsor' && !coordinator)
          throw new Error('A paired coordinator is required.');
        const trust =
          msg.op === 'sponsor' || msg.trust === 'full' ? 'full' : 'consult';
        // Public tool codes only work locally. A paired gateway can obtain
        // a single-use code internally without exporting host credentials.
        const localOnly =
          msg.op === 'sponsor'
            ? !remoteSockets.has(conn.ws)
            : !admin || msg.localOnly === true;
        return reply({
          ok: true,
          data: {
            token: mintInvite(trust, localOnly, conn.nodeId),
            trust,
            localOnly,
          },
        });
      }
      if (msg.op === 'trust' || msg.op === 'untrust' || msg.op === 'remove') {
        const id =
          typeof msg.nickname === 'string' && nodeIdByNickname(msg.nickname);
        if (!id || !rosterEntryFor(id)) throw new Error('Unknown peer.');
        const target = state!.enrollments[id];
        if (
          target.authority ||
          (!admin &&
            (target.sponsoredBy !== conn.nodeId ||
              target.projectScope !== actor.projectScope))
        )
          throw new Error(
            'Outside delegated membership. Coordinators manage only their sponsored peers.',
          );
        managePeer(msg.op, id);
        return reply({ ok: true, data: { nodeId: id, trust: target.trust } });
      }
      if (!admin) throw new Error('Requires a local administrator.');
      if (msg.op === 'pause' || msg.op === 'resume')
        setPaused(msg.op === 'pause');
      else if (
        options.control &&
        (msg.op === 'expose' || msg.op === 'unexpose' || msg.op === 'policy')
      ) {
        await options.control(msg.op, msg.policy);
      } else throw new Error('Unavailable admin operation.');
      reply({
        ok: true,
        data: {
          action: msg.op,
          paused: !!state!.paused,
          policy: trustPolicy,
          ...(msg.op === 'expose'
            ? {
                status:
                  'Opening or already public. Verify in the host console.',
              }
            : {}),
        },
      });
    } catch (error) {
      reply({
        ok: false,
        error:
          error instanceof Error ? error.message : 'Hive management failed.',
      });
    }
  }

  function handleConnection(ws: WebSocket, req: IncomingMessage): void {
    if (isLockedOut(req)) {
      send(ws, { t: 'authfail', reason: 'locked out — too many attempts' });
      ws.close();
      return;
    }
    if (unauthedCount >= MAX_UNAUTHED) {
      // Cap concurrent unauthenticated connections (§7.1).
      ws.close();
      return;
    }
    unauthedCount++;

    const hkdfSalt = randomBytes(SALT_LEN);
    const challenge = randomBytes(CHALLENGE_LEN);
    let authed = false;
    let settledUnauth = false;
    const releaseUnauth = () => {
      if (!settledUnauth) {
        settledUnauth = true;
        unauthedCount--;
      }
    };

    const authTimer = setTimeout(() => {
      if (!authed) {
        send(ws, { t: 'authfail', reason: 'auth timeout' });
        ws.close();
      }
    }, AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    send(ws, {
      t: 'hello',
      v: HIVE_PROTOCOL_VERSION,
      salt: state!.saltB64,
      hkdfSalt: toB64(hkdfSalt),
      challenge: toB64(challenge),
      iterations: PBKDF2_ITERATIONS,
      hubKey: state!.hubPublicKeyPem,
    });

    const onMessage = async (data: Buffer, isBinary: boolean) => {
      if (authed || isBinary) return;
      let msg: AuthMsg;
      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        msg = JSON.parse(data.toString('utf8')) as AuthMsg;
      } catch {
        return;
      }
      if (msg?.t !== 'auth') return;

      const failAuth = (reason: string) => {
        noteFail(req);
        send(ws, { t: 'authfail', reason });
        ws.close();
      };

      try {
        // Layer 2: passphrase challenge-response (cached master key).
        const authKey = await deriveAuthKey(master, hkdfSalt);
        const passOk = await verifyAuthResponse(
          authKey,
          msg.response,
          challenge,
        );
        if (authed || ws.readyState !== WebSocket.OPEN) return;
        if (!passOk) {
          failAuth('invalid passphrase');
          return;
        }

        // Layer 3: node identity. The signature proves possession of the
        // private key matching the presented public key, for THIS challenge.
        const nodeId = String(msg.nodeId ?? '');
        const nodePub = String(msg.nodePub ?? '');
        if (
          !/^[a-zA-Z0-9_-]{1,80}$/.test(nodeId) ||
          nodeId in Object.prototype ||
          !nodePub
        ) {
          failAuth('missing node identity');
          return;
        }
        if (!verifyChallengeSignature(nodePub, challenge, msg.nodeSig)) {
          failAuth('invalid node key signature');
          return;
        }
        const fingerprint = fingerprintOfPublicKey(nodePub);

        const existing = state!.enrollments[nodeId];
        if (
          existing?.blocked ||
          Object.values(state!.enrollments).some(
            (e) => e.blocked && e.fingerprint === fingerprint,
          )
        ) {
          failAuth('this node was removed from the hive');
          return;
        }
        if (existing && existing.fingerprint !== fingerprint) {
          // TOFU: an enrolled identity stays bound to the key that enrolled it.
          failAuth(
            'node identity mismatch — this nodeId is bound to a different key',
          );
          return;
        }

        // A durable MCP client must be able to retry a name without silently
        // registering a suffixed identity or spending an invite.
        const requested = sanitizeInline(String(msg.card?.nickname ?? ''), 60);
        const nickname =
          requested || !existing
            ? resolveNicknameCollision(requested, nodeId)
            : existing.nickname;
        if (msg.exactNickname && nickname !== requested) {
          send(ws, {
            t: 'authfail',
            reason:
              'Nickname unavailable. Resume the original Hive identity or choose a distinct name.',
          });
          ws.close();
          return;
        }
        let trust: TrustLevel;
        const invite =
          typeof msg.inviteToken === 'string'
            ? state!.invites[msg.inviteToken]
            : undefined;
        const valid =
          invite &&
          !invite.used &&
          invite.expiresAt > Date.now() &&
          !(invite.localOnly && remoteRequests.has(req));
        // A returning key may present a new invite after a tunnel rotation.
        // Burn that token too, without changing its enrolled permissions.
        if (valid) delete state!.invites[msg.inviteToken!];
        if (existing) {
          trust = existing.trust;
          existing.nickname = nickname;
        } else {
          // New enrollment — trust assignment per policy (§6.1).
          if (valid) {
            trust = invite.trust;
          } else if (msg.inviteToken) {
            failAuth('invite token invalid, expired, or already used');
            return;
          } else if (remoteRequests.has(req)) {
            failAuth('this hive enrolls new nodes by invite over a tunnel');
            return;
          } else if (trustPolicy === 'open') {
            // Passphrase possession grants full trust — the configured
            // posture for private, same-user setups (e.g. local testing).
            trust = 'full';
          } else if (trustPolicy === 'invite') {
            failAuth(
              'this hive enrolls new nodes by invite — mint one with /hive invite',
            );
            return;
          } else {
            // 'manual': join gated; a trusted machine can /hive trust later.
            trust = 'consult';
          }
          state!.enrollments[nodeId] = {
            fingerprint,
            nickname,
            sponsoredBy:
              valid && invite.projectScope ? invite.issuer : undefined,
            projectScope: valid ? invite.projectScope : undefined,
            trust,
            temporary: msg.temporary === true,
            enrolledAt: Date.now(),
          };
        }
        const card = sanitizeCard(msg.card, nodeId);
        card.nickname = nickname;
        card.project = state!.enrollments[nodeId].projectScope ?? card.project;
        state!.enrollments[nodeId].card = card;
        if (state!.enrollments[nodeId].temporary)
          delete state!.enrollments[nodeId].retireAt;
        saveState();
        if (state!.enrollments[nodeId].temporary)
          state!.enrollments[nodeId].retireAt = Date.now() + grace;

        authed = true;
        clearTimeout(authTimer);
        releaseUnauth();
        fails.delete(lockoutKey(req));
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        ws.off('message', onMessage as never);

        const proof = await makeAuthProof(authKey, challenge);
        if (ws.readyState !== WebSocket.OPEN) return;
        const enrollment = state!.enrollments[nodeId];
        if (!enrollment || enrollment.blocked) {
          ws.close();
          return;
        }
        trust = enrollment.trust;
        const clientChallenge = fromB64(String(msg.clientChallenge ?? ''));
        const hubSig = signChallenge(state!.hubPrivateKeyPem, clientChallenge);

        // Displace any previous connection for this node (reconnect).
        const prev = conns.get(nodeId);
        if (prev) {
          send(prev.ws, {
            t: 'authfail',
            reason:
              'identity replaced by another connection — use a separate Hive instance for each agent',
          });
          try {
            prev.ws.close();
          } catch {
            /* ignore */
          }
          conns.delete(nodeId);
        }

        const conn: PeerConn = {
          ws,
          nodeId,
          card,
          trust,
          tokens: RATE_LIMIT_PER_MIN,
          lastRefill: Date.now(),
          inFlight: new Map(),
          lastTraffic: Date.now(),
        };
        conns.set(nodeId, conn);
        if (enrollment.temporary) delete enrollment.retireAt;

        send(ws, {
          t: 'authok',
          proof,
          hubSig,
          nickname,
          trust,
          roster: fullRoster(),
        });

        const entry = rosterEntryFor(nodeId);
        if (entry) {
          broadcastEvent({ t: 'event', kind: 'peer_joined', entry }, nodeId);
        }
        log(`hive: ${nickname} connected (${trust})`);

        // Post-auth message pump for this connection.
        ws.on('message', (raw: Buffer, bin: boolean) => {
          if (
            bin ||
            conns.get(nodeId) !== conn ||
            state!.enrollments[nodeId].blocked
          )
            return;
          conn.lastTraffic = Date.now();
          let m: ClientToHubMsg;
          try {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
            m = JSON.parse(raw.toString('utf8')) as ClientToHubMsg;
          } catch {
            return;
          }
          try {
            switch (m.t) {
              case 'ping':
                send(ws, { t: 'pong' });
                return;
              case 'msg':
                handleSend(conn, m);
                return;
              case 'ack':
                handleAck(conn, m);
                return;
              case 'card':
                handleCard(conn, m);
                return;
              case 'admin':
                void handleAdmin(conn, m);
                return;
              case 'obj':
                handleObj(conn, m);
                return;
              default:
                return;
            }
          } catch (e) {
            log(
              `hive: error handling ${String(m?.t)} from ${nickname}: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        });

        // Replay everything already queued for this peer.
        tryDeliver(nodeId);

        ws.on('close', () => {
          if (conns.get(nodeId) === conn) {
            conns.delete(nodeId);
            const enrollment = state!.enrollments[nodeId];
            if (enrollment?.temporary && !enrollment.blocked) {
              enrollment.retireAt = Date.now() + grace;
              try {
                saveState();
              } catch {
                log('Could not store worker expiration. Check Hive storage.');
              }
              broadcastEvent({ t: 'event', kind: 'removed', nodeId });
              return;
            }
            const offEntry = rosterEntryFor(nodeId);
            broadcastEvent({
              t: 'event',
              kind: 'peer_left',
              entry: offEntry,
              nodeId,
            });
            log(`hive: ${nickname} disconnected`);
          }
        });
      } catch (e) {
        failAuth(`auth error: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    ws.on('message', onMessage);
    ws.on('close', () => {
      clearTimeout(authTimer);
      releaseUnauth();
    });
    ws.on('error', () => {
      /* handled by close */
    });
  }

  // ---------------- HTTP + WS server ----------------

  const wsPath = `/${state.urlToken}/ws`;
  const listener = (remote = false) => {
    const http = createServer((req, res) => {
      // Zero pre-auth metadata: anything that isn't the exact WS path 404s.
      res.writeHead(404).end('Not found');
    });

    http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const url = (req.url ?? '').split('?')[0];
      if (url !== wsPath) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (remote) {
          remoteRequests.add(req);
          remoteSockets.add(ws);
          ws.on('close', () => remoteSockets.delete(ws));
        }
        handleConnection(ws, req);
      });
    });

    return http;
  };
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES * 2,
  });
  const http = listener();
  let remote: Server | undefined;
  function closeRemote() {
    remote?.close();
    remote?.closeAllConnections();
    remote = undefined;
    for (const ws of remoteSockets) ws.terminate();
  }
  const port = await listenWithFallback(http, options.port ?? 0);
  log(`hive: hub listening on 127.0.0.1:${port}`);

  return {
    port,
    urlToken: state.urlToken,
    hubFingerprint,
    activity,
    mintInvite,
    managePeer,
    revokeInvite(id) {
      const key = Object.keys(state.invites).find(
        (k) => shortHash(k, 16) === id,
      );
      if (!key) throw new Error('Invite was already used, revoked or expired.');
      delete state.invites[key];
      saveState();
    },
    setLocalPolicy(policy) {
      trustPolicy = policy;
    },
    setPaused,
    delegate,
    inspect() {
      return {
        paused: !!state.paused,
        policy: trustPolicy,
        deadLetters: dlq.size,
        invites: Object.entries(state.invites)
          .filter(([, v]) => v.expiresAt > Date.now())
          .map(([key, v]) => ({
            id: shortHash(key, 16),
            trust: v.trust,
            expiresAt: v.expiresAt,
            localOnly: !!v.localOnly,
          })),
        shared: Object.values(objects)
          .filter((r) => r.visibility === 'shared')
          .map(({ id, name, type, status, lease }) => ({
            id,
            name,
            type,
            status:
              type === 'resource' && lease && lease.expiresAt <= Date.now()
                ? 'lease expired'
                : status,
            ...(lease && lease.expiresAt > Date.now()
              ? { holder: lease.holder, expiresAt: lease.expiresAt }
              : {}),
          })),
      };
    },
    listRoster: fullRoster,
    async openRemote() {
      if (remote) throw new Error('Remote listener already open');
      const server = listener(true);
      remote = server;
      try {
        const port = await listenWithFallback(server, 0);
        if (remote !== server) {
          server.close();
          throw new Error('Exposure cancelled');
        }
        return port;
      } catch (e) {
        if (remote === server) closeRemote();
        throw e;
      }
    },
    closeRemote,
    async close(): Promise<void> {
      clearInterval(sweepTimer);
      activity.flush();
      clearInterval(watchdog);
      closeRemote();
      for (const ws of wss.clients) ws.terminate();
      http.closeAllConnections();
      for (const conn of conns.values()) {
        try {
          conn.ws.close();
        } catch {
          /* ignore */
        }
      }
      conns.clear();
      for (const q of queues.values()) q.dispose();
      dlq.dispose();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          http.close(() => resolve());
        });
        // Don't hang shutdown on lingering sockets.
        setTimeout(resolve, 2_000).unref?.();
      });
    },
  };
}

async function listenWithFallback(
  server: Server,
  requestedPort: number,
): Promise<number> {
  const tryPort = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('error', onError);
        reject(err);
      };
      server.on('error', onError);
      // Bind loopback ONLY. The relay is meant to be reachable exclusively
      // through the cloudflared tunnel (which connects to localhost) or by
      // the hub's own loopback peer — never directly on the LAN/WAN. Passing
      // no host would bind 0.0.0.0/:: and expose it on all interfaces.
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError);
        const addr = server.address();
        if (addr && typeof addr !== 'string') resolve(addr.port);
        else reject(new Error('could not determine hub port'));
      });
    });

  if (requestedPort === 0) return tryPort(0);
  const candidates = [
    requestedPort,
    requestedPort + 1,
    requestedPort + 2,
    requestedPort + 3,
    requestedPort + 4,
  ];
  for (const p of candidates) {
    try {
      return await tryPort(p);
    } catch (e) {
      const isAddrInUse =
        e != null &&
        typeof e === 'object' &&
        'code' in e &&
        e.code === 'EADDRINUSE';
      if (!isAddrInUse) throw e;
    }
  }
  return tryPort(0);
}
