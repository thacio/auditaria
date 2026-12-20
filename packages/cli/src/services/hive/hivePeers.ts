/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Isolate clients sharing one stateless HTTP listener.
import type { HiveMcpBridge } from '@google/gemini-cli-core';
import { randomUUID } from 'node:crypto';
import { createHivePeer, hivePeerTools } from './hivePeer.js';
import { shortHash } from './HiveCrypto.js';
import {
  acquireShimInstance,
  acquireWorkerInstance,
  type ShimConnection,
  formatDiscovery,
} from './hiveShim.js';
import { releasePidLock } from './hivePaths.js';

const tools = hivePeerTools.map((tool) => ({
  ...tool,
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      ...tool.inputSchema.properties,
      ...(['hive_join_local', 'hive_connect'].includes(tool.name)
        ? {
            temporary: {
              type: 'boolean',
              description:
                'Use true on first join for a one-off headless job. Retires on leave or after 5 minutes without Hive calls. Managed workers are automatically temporary.',
            },
          }
        : {}),
      peer_key: {
        type: 'string',
        description:
          'Only for clients without session metadata. Reuse the private peer_key returned by join on subsequent calls.',
      },
    },
  },
}));

type Caller = Parameters<HiveMcpBridge['execute']>[0]['caller'];
type Worker = NonNullable<Parameters<HiveMcpBridge['execute']>[1]>;
function sessionKey(caller?: Caller, managed?: Worker) {
  return (
    managed?.id ??
    (caller ? caller.provider + ':' + caller.nativeSessionId : undefined)
  );
}

interface Session {
  ready?: Promise<void>;
  announced?: boolean;
  initialized?: boolean;
  peer: ReturnType<typeof createHivePeer>;
  lastUsed: number;
  active: number;
  idleMs: number;
}

export function createHivePeers(
  startLocal?: () => Promise<void>,
  automatic?: () => Promise<ShimConnection | undefined>,
): HiveMcpBridge {
  const sessions = new Map<string, Session>();
  const left = new WeakSet<Worker>();
  function getSession(
    id: string,
    caller: Caller,
    managed: Worker | undefined,
    temporary: boolean,
  ): Session {
    const existing = sessions.get(id);
    if (existing) return existing;
    if (sessions.size >= 128)
      throw new Error(
        'Hive session limit reached. Close unused peers with hive_leave.',
      );
    const inst = temporary
      ? acquireWorkerInstance()
      : acquireShimInstance('bridge_' + shortHash(id, 24), 1);
    if (!inst)
      throw new Error(
        'This Hive identity is active on another Auditaria bridge.',
      );
    try {
      const peer = createHivePeer(inst, {
        bridge: true,
        automatic:
          automatic && (managed || caller)
            ? () => connection(managed)
            : undefined,
        nickname: managed?.nickname,
        wake:
          automatic && process.env['AUDITARIA_HIVE_WAKE'] !== '0'
            ? managed?.wake
            : undefined,
        temporary,
        cwd: managed?.cwd,
        provider: managed?.provider ?? caller?.provider ?? 'http-mcp',
      });
      const session: Session = {
        peer,
        active: 0,
        lastUsed: Date.now(),
        idleMs: managed ? Infinity : (temporary ? 5 : 30) * 60_000,
      };
      sessions.set(id, session);
      return session;
    } catch (e) {
      releasePidLock(inst.lockPath);
      inst.cleanup?.();
      throw e;
    }
  }

  async function connection(managed?: Worker) {
    const conn = await automatic?.();
    const parentId = sessionKey(managed?.parent);
    const parent = parentId && sessions.get(parentId);
    if (!conn || conn.inviteToken || !parent) return conn;
    await parent.ready;
    return parent.peer.sponsor(conn);
  }
  function enroll(s: Session, managed?: Worker) {
    if (
      !automatic ||
      s.initialized ||
      s.ready ||
      (managed && left.has(managed))
    )
      return;
    s.ready = s.peer
      .autoJoin()
      .then(() => {
        s.initialized = !!s.peer.state();
      })
      .finally(() => {
        s.ready = undefined;
      });
  }
  function attach(caller?: Caller, managed?: Worker) {
    const id = sessionKey(caller, managed);
    if (!automatic || !id || (managed && left.has(managed))) return;
    try {
      const s = getSession(id, caller, managed, !!managed);
      s.lastUsed = Date.now();
      enroll(s, managed);
      void s.ready?.catch(() => undefined);
    } catch {
      // A failed optional enrollment must never prevent ordinary tool calls.
    }
  }
  function release(id: string) {
    const session = sessions.get(id);
    sessions.delete(id);
    session?.peer.dispose();
  }
  // HTTP clients do not necessarily send a disconnect. Retain their durable
  // inbox on disk. A parked listener or pending send must stay connected.
  const timer = setInterval(() => {
    for (const [id, s] of sessions) {
      if (!s.active && !s.peer.sending() && Date.now() - s.lastUsed > s.idleMs)
        release(id);
    }
  }, 60_000);
  timer.unref?.();
  const error = (content: string) => ({ content, isError: true });
  return {
    tools: startLocal
      ? [
          ...tools,
          {
            name: 'hive_start_local',
            description:
              'Host the local Hive on loopback. Explicitly enabled by the operator. Join separately with hive_join_local.',
            inputSchema: {
              type: 'object',
              properties: {},
              additionalProperties: false,
            },
          },
        ]
      : tools,
    release,
    attach,
    notice(caller, managed) {
      if (!automatic) return;
      const id = sessionKey(caller, managed);
      const session = id ? sessions.get(id) : undefined;
      if (!session || session.peer.state() !== 'online') return;
      session.lastUsed = Date.now();
      const pending = session.peer.unread();
      if (pending)
        return 'Hive has ' + pending + ' unread message(s). Use hive_check.';
      if (!session.announced) {
        session.announced = true;
        return 'Hive connected. Use hive_status to find collaborators and hive_object to check shared work. Set your project and role with hive_join_local.';
      }
      return;
    },
    dispose() {
      clearInterval(timer);
      for (const id of sessions.keys()) release(id);
    },
    async execute({ tool, params, caller }, managed, signal) {
      if (tool === 'hive_start_local' && startLocal) {
        try {
          await startLocal();
          return {
            content: 'Local relay ready. Use hive_join_local.',
            isError: false,
          };
        } catch (e) {
          return error(e instanceof Error ? e.message : String(e));
        }
      }
      if (tool === 'hive_discover')
        return { content: formatDiscovery(), isError: false };
      let id = sessionKey(caller, managed);
      let hint = '';
      if (!id) {
        const key = params['peer_key'] ?? randomUUID();
        if (
          typeof key !== 'string' ||
          !/^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(
            key,
          )
        )
          return error(
            'Use the peer_key returned by hive_join_local or hive_connect.',
          );
        if (
          !params['peer_key'] &&
          tool !== 'hive_join_local' &&
          tool !== 'hive_connect'
        )
          return error(
            'No session metadata. Call hive_join_local or hive_connect once, then pass its private peer_key on every Hive call.',
          );
        id = 'anonymous:' + key;
        hint = 'Private peer_key=' + key + '. Pass it on every Hive call.\n';
      }
      try {
        const explicit = tool === 'hive_join_local' || tool === 'hive_connect';
        const temporary = !!managed || params['temporary'] === true;
        const session = getSession(id, caller, managed, temporary);
        if (!explicit && tool !== 'hive_leave' && (managed || caller))
          enroll(session, managed);
        session.active++;
        try {
          await session.ready;
          const result = await session.peer.call(tool, params, signal);
          if (explicit && managed && !result.isError) left.delete(managed);
          if (tool === 'hive_leave' && !result.isError) {
            if (managed) left.add(managed);
            release(id);
          }
          return { ...result, content: hint + result.content };
        } finally {
          session.active--;
          session.lastUsed = Date.now();
        }
      } catch (e) {
        return error(e instanceof Error ? e.message : String(e));
      }
    },
  };
}
