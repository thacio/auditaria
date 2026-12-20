/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Isolate clients sharing one stateless HTTP listener.
import type { HiveMcpBridge } from '@google/gemini-cli-core';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { readJsonFile, writeJsonFile } from './HiveStore.js';
import { createHivePeer, hivePeerTools } from './hivePeer.js';
import { shortHash } from './HiveCrypto.js';
import {
  acquireShimInstance,
  acquireWorkerInstance,
  loadShimConfig,
  shimInstancePaths,
  type ShimConnection,
  formatDiscovery,
} from './hiveShim.js';
import { releasePidLock } from './hivePaths.js';

const tools = hivePeerTools.map((tool) => ({
  ...tool,
  ...(tool.name === 'hive_resume'
    ? {
        description:
          'Resume the saved HTTP identity. If your chat ID changed, pass the private peer_key as your first Hive call. Only the key or the original session can reopen this inbox. On an existing session this also returns the private recovery key. Never share it.',
      }
    : {}),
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
          'Private recovery key from join or hive_resume. Without session metadata supply on every call. With a new chat ID supply once to hive_resume.',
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

// HTTP callers have no trustworthy cwd. A public nickname must never unlock
// a mailbox. Preserve legacy session and anonymous keys, adding private
// aliases only after the owner has authenticated.
function bridgeSlot(id: string) {
  return 'bridge_' + shortHash(id, 24);
}
function bindingFile(id: string) {
  return path.join(shimInstancePaths(bridgeSlot(id)).dir, 'binding.json');
}
function boundSlot(id: string) {
  const slot = readJsonFile<string>(bindingFile(id));
  if (slot && !/^bridge_[A-Za-z0-9_-]{24}$/.test(slot))
    throw new Error('Invalid Hive binding.');
  return slot ?? bridgeSlot(id);
}
function recoveryKey(slot: string) {
  const file = path.join(shimInstancePaths(slot).dir, 'recovery.json');
  const existing = readJsonFile<string>(file);
  if (
    existing &&
    keyPattern.test(existing) &&
    boundSlot('anonymous:' + existing) === slot
  )
    return existing;
  const key = randomUUID();
  writeJsonFile(file, key);
  writeJsonFile(bindingFile('anonymous:' + key), slot);
  return key;
}
const keyPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

interface Session {
  slot: string;
  temporary: boolean;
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
    resumeSlot?: string,
  ): Session {
    const existing = sessions.get(id);
    if (existing) {
      if (existing.temporary && resumeSlot)
        throw new Error('Temporary workers have no saved inbox.');
      if (resumeSlot && existing.slot !== resumeSlot)
        throw new Error(
          'A different Hive identity is already open. Use hive_leave first, then hive_resume.',
        );
      return existing;
    }
    if (sessions.size >= 128)
      throw new Error(
        'Hive session limit reached. Close unused peers with hive_leave.',
      );
    const inst = temporary
      ? acquireWorkerInstance()
      : acquireShimInstance(resumeSlot ?? boundSlot(id), 1);
    if (!inst)
      throw new Error(
        'This Hive identity is active on another session or bridge. Use hive_leave there before resuming.',
      );
    try {
      const peer = createHivePeer(inst, {
        bridge: true,
        deferConnect: !!resumeSlot,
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
        slot: inst.key,
        temporary,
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
      const key = params['peer_key'];
      if (
        key !== undefined &&
        (typeof key !== 'string' || !keyPattern.test(key))
      )
        return error('Use the private peer_key from your original session.');
      const resume = tool === 'hive_resume';
      const joining = tool === 'hive_join_local' || tool === 'hive_connect';
      if (managed && (key || resume))
        return error('Managed workers cannot resume durable identities.');
      if (!id) {
        if (!key && !joining)
          return error(
            'No session metadata. Use your private peer_key with hive_resume, or join once and keep the returned peer_key for all Hive calls.',
          );
        const token = key ?? randomUUID();
        id = 'anonymous:' + token;
        hint =
          'Private peer_key=' +
          token +
          '. Pass it on every Hive call. Never share it.\n';
      }
      try {
        const explicit = joining || resume;
        const temporary = !!managed || params['temporary'] === true;
        if (temporary && resume)
          return error('Temporary workers cannot resume saved identities.');
        const target = key ? boundSlot('anonymous:' + key) : undefined;
        if (caller && target && !resume && boundSlot(id) !== target)
          return error('Use hive_resume with this private peer_key first.');
        const slot = resume ? (target ?? boundSlot(id)) : target;
        if (slot && !sessions.has(id)) {
          const saved = loadShimConfig(shimInstancePaths(slot));
          if (
            !saved.nodeId ||
            !saved.relayFingerprint ||
            !saved.nodePrivateKeyPem ||
            !saved.nodePublicKeyPem ||
            (resume &&
              params['nickname'] &&
              params['nickname'] !== saved.nickname)
          )
            return error(
              'No matching saved Hive identity. Verify the original session or private peer_key. No replacement created.',
            );
        }
        // A status probe in a fresh chat must not register a new peer before
        // the agent can present its recovery key.
        if (
          caller &&
          tool === 'hive_status' &&
          !sessions.has(id) &&
          !loadShimConfig(shimInstancePaths(boundSlot(id))).nodeId
        )
          return {
            content:
              'No saved identity for this session. Use hive_resume with your private peer_key or hive_join_local for a new identity.',
            isError: false,
          };
        let adopting = !!caller && !!target && boundSlot(id) !== target;
        const session = getSession(
          id,
          caller,
          managed,
          temporary,
          resume ? slot : undefined,
        );
        if (!explicit && tool !== 'hive_leave' && (managed || caller))
          enroll(session, managed);
        session.active++;
        try {
          await session.ready;
          const result = await session.peer.call(tool, params, signal);
          if (explicit && managed && !result.isError) left.delete(managed);
          if (adopting && !result.isError) {
            writeJsonFile(bindingFile(id), session.slot);
            adopting = false;
          }
          if (explicit && caller && !session.temporary && !result.isError) {
            hint =
              'Private peer_key=' +
              recoveryKey(session.slot) +
              '. Save privately for hive_resume if your session ID changes. Never share it.\n';
          }
          if (tool === 'hive_leave' && !result.isError) {
            if (managed) left.add(managed);
            release(id);
          }
          return { ...result, content: hint + result.content };
        } finally {
          session.active--;
          session.lastUsed = Date.now();
          if (adopting) release(id);
        }
      } catch (e) {
        return error(e instanceof Error ? e.message : String(e));
      }
    },
  };
}
