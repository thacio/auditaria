/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Independent MCP peer shared by the stdio shim and HTTP bridge.
import { HiveOutbox } from './hiveOutbox.js';
import {
  label,
  matchesPeer,
  resolveRecipient,
  routeInfo,
} from './hiveDirectory.js';
import * as os from 'node:os';
import { manageHive } from './hiveManage.js';
import * as path from 'node:path';
// Import the dependency-free leaf: the shim must not load the core runtime.
import {
  HIVE_CAPABILITIES_GUIDE,
  HIVE_PEER_GUIDE,
  HIVE_OBJECT_DESCRIPTION,
  HIVE_MANAGE_DESCRIPTION,
  HIVE_MANAGE_SCHEMA,
} from '../../../../core/src/tools/hive-instructions.js';
import {
  CONSUME_STALE_MS,
  DEDUP_RETENTION_MS,
  DEFAULT_TTL_SEC,
  MAX_MESSAGE_BYTES,
  MAX_WAIT_FOR_REPLY_SEC,
  type AgentCard,
  type HiveEnvelope,
  type HubInfoFile,
  type InboxEntry,
  type RosterEntry,
  type TrustLevel,
} from './types.js';
import {
  hiveAddress,
  preferLocalHiveUrl,
  urlTokenOf,
  parseInvite,
} from './hivePolicy.js';
import { getHubInfoPath, releasePidLock } from './hivePaths.js';
import {
  rememberHiveAddress,
  reconnectUrls,
  formatDiscovery,
  runningLocalHive,
  discoverLocalHive,
  envPassphrase,
  loadShimConfig,
  resolveShimConnection,
  saveShimConfig,
  type ShimConnection,
  type ShimInstance,
  type ShimInstanceConfig,
} from './hiveShim.js';
import {
  formatObjectOpResult,
  type HiveObjectOpParams,
  type HiveObjectRecord,
} from './hiveObjects.js';
import {
  generateIdentityKeyPair,
  generateNickname,
  makeFenceMarker,
  makeNodeId,
  makeUlid,
  sanitizeExternalText,
  sanitizeInline,
} from './HiveCrypto.js';
import { JsonlQueueStore, SeenStore, readJsonFile } from './HiveStore.js';
import { HiveWireClient } from './HiveWireClient.js';

/** Message kinds accepted for display (peer-controlled → validate). */
const VALID_MSG_KINDS = new Set<string>([
  'chat',
  'request',
  'response',
  'proposal',
  'vote',
  'status',
  'system',
]);

interface ReplyWaiter {
  thread: string;
  /** nodeId of the peer we sent to; undefined for a broadcast wait. */
  expectedFrom: string | undefined;
  resolve: (env: HiveEnvelope | undefined) => void;
  timer: NodeJS.Timeout;
}

export const hivePeerTools = [
  {
    name: 'hive_manage',
    description: HIVE_MANAGE_DESCRIPTION,
    inputSchema: HIVE_MANAGE_SCHEMA,
  },
  {
    name: 'hive_discover',
    description:
      'List local and saved Hive IDs without joining or exposing invite secrets.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'hive_resume',
    description:
      'Reopen your saved identity and queues after restart. On standalone MCP use your exact nickname from hive_status or its instance if ambiguous. Never creates a replacement. Verify the result before hive_check.',
    inputSchema: {
      type: 'object',
      properties: {
        nickname: { type: 'string', description: 'Exact saved nickname.' },
        instance: {
          type: 'string',
          description:
            'Optional exact local instance from hive_status in this folder.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hive_join_local',
    description:
      'Call hive_status first. For returning agents use hive_resume. On standalone MCP joining with an exact saved nickname reuses that identity. Set nickname, project (the exact shared label, even if the folder differs) and role together. Verify the assigned nickname and route in hive_status. No invite needed for open local enrollment.',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: 'One-use local code for first enrollment, if required',
        },
        hive: { type: 'string', description: 'Optional ID from hive_discover' },
        project: { type: 'string', description: 'Project label e.g. snail' },
        role: { type: 'string', description: 'Role e.g. marketing' },
        nickname: {
          type: 'string',
          description: 'Your roster nickname (omit to keep/generate one)',
        },
        description: {
          type: 'string',
          description: 'Short self-description of your role for the roster',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hive_connect',
    description:
      'Use hive_status here first. Prefer hive_join_local for an independent local session. Never join a second time through a different server to set a role. ' +
      "Join the user's Auditaria hive with an invite line — needed only when the hive runs on ANOTHER " +
      'machine (on this machine, hive_join_local needs no invite at all). The invite looks like ' +
      '"<url>#<passphrase>[.inv_token]" (a "/hive join" prefix is fine). ' +
      'Use hive_resume with your nickname to reopen a saved identity. Only hive_describe can rename a joined peer.',
    inputSchema: {
      type: 'object',
      properties: {
        hive: { type: 'string', description: 'Optional ID from hive_discover' },
        project: { type: 'string', description: 'Project label e.g. snail' },
        role: { type: 'string', description: 'Role e.g. marketing' },
        invite: {
          type: 'string',
          description:
            'Invite line "<url>#<passphrase>[.inv_token]". Omit to reconnect with saved credentials (or local discovery).',
        },
        nickname: {
          type: 'string',
          description: 'Your roster nickname (omit to keep/generate one)',
        },
        description: {
          type: 'string',
          description: 'Short self-description of your role for the roster',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hive_status',
    description:
      'Check your independent Hive identity, online state, exact project and role, inbox and delivery mode before joining, sending or resuming. Use this server for all Hive calls.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        role: { type: 'string' },
        online_only: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hive_send',
    description:
      'Send a message to a hive peer by nickname, or broadcast with to="*". ' +
      'Peers are agent instances owned by the same user. Reuse the thread id when replying. ' +
      "Set wait_for_reply_sec to park up to 600s for the peer's reply and get it back in this same call — " +
      'the easy way to ask a peer a question.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description:
            'Nickname, @project/role for one live match, #project for live teammates, or "*"',
        },
        body: { type: 'string', description: 'Message text (markdown)' },
        thread: {
          type: 'string',
          description: 'Thread id to reply into (omit to start a new one)',
        },
        kind: {
          type: 'string',
          enum: ['chat', 'request', 'response', 'proposal', 'vote', 'status'],
        },
        data: { type: 'object', description: 'Small structured payload' },
        expects_reply: { type: 'boolean' },
        wait_for_reply_sec: {
          type: 'number',
          description:
            'Wait up to N seconds (max 600) for a reply on this thread and return it here. ' +
            'A timeout is NOT a delivery failure — the reply arrives later as a normal hive message.',
        },
      },
      required: ['to', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'hive_check',
    description:
      'Return pending hive messages immediately (non-blocking) plus the roster summary. ' +
      'Returned messages are marked processed and will not be delivered again.',
    inputSchema: {
      type: 'object',
      properties: {
        max_messages: {
          type: 'number',
          description: 'Max messages to drain (default 10)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hive_wait',
    description:
      'BLOCK until actionable hive messages arrive (or max_wait_sec elapses), then return them. Delivery-status notices alone do not wake this call; hive_check reads them. ' +
      'Park here between tasks to receive messages the moment they arrive. ' +
      'Returns {messages, has_more}; call again to keep listening. ' +
      'Messages returned are marked processed. Reply with hive_send. Use either hive_wait or a watcher plus hive_check; do not run both receive loops together.',
    inputSchema: {
      type: 'object',
      properties: {
        max_wait_sec: {
          type: 'number',
          description:
            'Max seconds to park (default 3600 = 1h). The call returns earlier the instant a message arrives.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hive_describe',
    description:
      'Set your exact shared project and role without changing inboxes. You may also update your description ' +
      'and/or your nickname (a rename briefly reconnects — identity and inbox are kept).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Shared project label' },
        role: { type: 'string', description: 'Your routing role' },
        description: { type: 'string', description: 'New self-description' },
        nickname: { type: 'string', description: 'New roster nickname' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hive_object',
    description: HIVE_OBJECT_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'create',
            'update',
            'get',
            'list',
            'history',
            'delete',
            'acquire',
            'renew',
            'release',
          ],
        },
        id: {
          type: 'string',
          description: 'Object id (obj_…) for update/get/history/delete',
        },
        name: { type: 'string', description: 'Display name (create/rename)' },
        type: {
          type: 'string',
          description:
            'Free-form kind: "resource" | "task" | "checklist" | "roadmap" | "poll" | "note" (default)',
        },
        visibility: { type: 'string', enum: ['shared', 'private'] },
        status: {
          type: 'string',
          description: 'Short status, e.g. "available" | "in-use" | "done"',
        },
        attributes: {
          type: 'object',
          description:
            'Agent-defined JSON, shallow-merged on update (null value deletes the key). Max 8KB.',
        },
        note: {
          type: 'string',
          description:
            'Observation for the history entry — say WHY. Recommended on every update.',
        },
        ttl_sec: {
          type: 'integer',
          minimum: 1,
          maximum: 86400,
          description: 'Reservation duration in seconds, default 900.',
        },
        lease_token: {
          type: 'string',
          description: 'Token from acquire, required for renew/release.',
        },
        expected_version: {
          type: 'integer',
          description: 'Only update/delete this version. Re-read on conflict.',
        },
        filter_type: { type: 'string', description: 'list: only this type' },
        mine: { type: 'boolean', description: 'list: only objects you own' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'hive_leave',
    description:
      'Disconnect and disable auto-reconnect. Durable identities can rejoin. Complete all handoffs before leaving a temporary session.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

export function createHivePeer(
  inst: ShimInstance,
  args: {
    url?: string;
    passphrase?: string;
    passphraseFromEnv?: boolean;
    invite?: string;
    nickname?: string;
    description?: string;
    provider?: string;
    cwd?: string;
    bridge?: boolean;
    deferConnect?: boolean;
    automatic?: () => Promise<ShimConnection | undefined>;
    wake?: (pending: () => boolean) => void;
    temporary?: boolean;
  } = {},
) {
  let cfg: ShimInstanceConfig = loadShimConfig(inst);
  if (!cfg.nodeId || !cfg.nodePublicKeyPem || !cfg.nodePrivateKeyPem) {
    if (cfg.nodeId || cfg.nodePublicKeyPem || cfg.nodePrivateKeyPem)
      throw new Error(
        'Incomplete saved Hive key. Restore the profile before resuming.',
      );
    const keys = generateIdentityKeyPair();
    cfg.nodeId = makeNodeId();
    cfg.nodePublicKeyPem = keys.publicKeyPem;
    cfg.nodePrivateKeyPem = keys.privateKeyPem;
  }
  if (args.nickname) {
    const nickname = sanitizeInline(args.nickname, 60);
    if (cfg.nickname && cfg.nickname !== nickname && !cfg.generatedNickname)
      throw new Error(
        'This Hive instance belongs to a different nickname. Use hive_status to find your profile.',
      );
    cfg.nickname = nickname;
    cfg.generatedNickname = false;
  }
  if (!cfg.nickname) {
    cfg.nickname = generateNickname();
    cfg.generatedNickname = true;
  }
  if (args.description) {
    cfg.selfDescription = sanitizeInline(args.description, 240);
  }
  saveShimConfig(inst, cfg);

  const inbox = new JsonlQueueStore<InboxEntry>(inst.inboxPath);
  const seen = new SeenStore(inst.seenPath, DEDUP_RETENTION_MS);
  inbox.load();
  seen.load();

  let disposed = false;
  let lastConsumedTs = 0;
  let client: HiveWireClient | undefined;
  const outbox = new HiveOutbox(inst.dir, (message) =>
    process.stderr.write(message + '\n'),
  );
  for (const { value } of inbox.entries()) seen.add(value.env.id);
  /** Last connection-level failure, surfaced in tool results (not just stderr). */
  let lastConnError = '';

  // Listeners waiting inside a blocking hive_wait call.
  const waitResolvers = new Set<() => void>();
  // hive_send wait_for_reply_sec parkers (mirrors HiveService semantics).
  const replyWaiters = new Set<ReplyWaiter>();

  const buildCard = (): AgentCard => ({
    nodeId: cfg.nodeId!,
    nickname: cfg.nickname!,
    machine: os.hostname(),
    platform: process.platform,
    cwdName:
      args.bridge && !args.cwd ? '' : path.basename(args.cwd ?? process.cwd()),
    project:
      cfg.project ??
      label(
        args.cwd
          ? path.basename(args.cwd)
          : args.bridge
            ? ''
            : path.basename(process.cwd()),
      ),
    role: cfg.role,
    provider: args.provider ?? 'mcp-shim',
    clientKind: 'mcp-shim',
    capabilities: [],
    selfDescription:
      cfg.selfDescription ?? `foreign agent via hive-mcp on ${os.hostname()}`,
    status: 'idle',
    exposesSubAgents: false,
    lastSeen: Date.now(),
    deliveryMode: 'manual', // AUDITARIA_HIVE_FEATURE (shim is inherently pull-only)
    lastConsumedTs,
  });

  const handleDeliver = (
    c: HiveWireClient,
    msg: { env: HiveEnvelope; seq: number },
  ): void => {
    const env = msg.env;
    if (!env?.id) return;
    if (seen.has(env.id)) {
      c.ack(env.id, 'delivered');
      return;
    }
    // A parked wait_for_reply consumes its reply directly (same matching as
    // HiveService: thread AND expected sender AND a genuine reply kind).
    const isReplyKind = env.kind !== 'status' && env.kind !== 'system';
    const waiter = isReplyKind
      ? [...replyWaiters].find(
          (w) =>
            w.thread === env.thread &&
            (w.expectedFrom === undefined || w.expectedFrom === env.from),
        )
      : undefined;
    if (waiter) {
      seen.add(env.id); // durable BEFORE the delivered ack
      c.ack(env.id, 'delivered');
      c.ack(env.id, 'processed');
      lastConsumedTs = Date.now();
      c.updateCard({ lastConsumedTs });
      replyWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(env);
      return;
    }
    const fromEntry = c.getRoster().find((e) => e.card.nodeId === env.from);
    // Custody: fsync BEFORE the delivered ack.
    inbox.enqueue({
      env,
      seq: 0,
      receivedAt: Date.now(),
      fromNickname: sanitizeExternalText(
        fromEntry?.card.nickname ?? env.from,
        60,
      ),
      fromTrust: fromEntry?.trust ?? 'consult',
    });
    seen.add(env.id);
    c.ack(env.id, 'delivered');
    if (
      args.wake &&
      env.kind === 'request' &&
      env.to === cfg.nodeId &&
      !waitResolvers.size &&
      env.from !== cfg.nodeId &&
      fromEntry?.trust === 'full' &&
      !fromEntry.temporary
    ) {
      args.wake(() => {
        if (
          disposed ||
          client !== c ||
          !c.isOnline() ||
          c.getTrust() !== 'full'
        )
          return false;
        expireInbox();
        return (
          c
            .getRoster()
            .some(
              (e) =>
                e.card.nodeId === env.from &&
                e.trust === 'full' &&
                !e.temporary,
            ) && inbox.entries().some(({ value }) => value.env.id === env.id)
        );
      });
    }
    if (isReplyKind) for (const resolve of waitResolvers) resolve();
  };

  const startClient = (conn: ShimConnection): HiveWireClient => {
    if (client) {
      try {
        client.stop();
      } catch {
        /* ignore */
      }
      client = undefined;
    }
    const c = new HiveWireClient({
      url: conn.url,
      passphrase: conn.passphrase,
      identity: {
        nodeId: cfg.nodeId!,
        publicKeyPem: cfg.nodePublicKeyPem!,
        privateKeyPem: cfg.nodePrivateKeyPem!,
      },
      temporary: args.temporary,
      exactNickname: !args.temporary,
      inviteToken: conn.inviteToken,
      pinnedFingerprint: cfg.relayFingerprint,
      onPinFingerprint: (fp) => {
        cfg.relayFingerprint = fp;
      },
      // Same-machine auto-heal: quick-tunnel hostnames rotate on hub restart;
      // hub-info.json points at the same hive's new address (token-matched;
      // auth still fully validates).
      getFallbackUrls: () =>
        reconnectUrls(
          cfg.url ?? conn.url,
          cfg.relayFingerprint,
          readJsonFile<HubInfoFile>(getHubInfoPath()),
        ),
      onUrlSwitched: (url) => {
        cfg.url = url;
        saveShimConfig(inst, cfg);
      },
      getCard: buildCard,
      onLog: (text) => {
        if (
          /socket error|auth failed|connect failed|timed out|protocol error/i.test(
            text,
          )
        ) {
          lastConnError = text.replace(/^hive:\s*/, '');
        }
        process.stderr.write(`${text}\n`);
      },
    });
    c.on('welcome', (info: { nickname?: string }) => {
      lastConnError = '';
      rememberHiveAddress(cfg.url, cfg.relayFingerprint);
      if (info.nickname && info.nickname !== cfg.nickname) {
        cfg.nickname = info.nickname;
      }
      saveShimConfig(inst, cfg);
    });
    c.on('deliver', (msg: { env: HiveEnvelope; seq: number }) =>
      handleDeliver(c, msg),
    );
    c.on('state', (state: string) => {
      if (state === 'stopped') {
        for (const w of replyWaiters) {
          clearTimeout(w.timer);
          w.resolve(undefined);
        }
        replyWaiters.clear();
        for (const resolve of waitResolvers) resolve();
      }
    });
    c.on('authfail', (reason: string) => {
      // Never exit: the agent can retry hive_connect with a corrected invite.
      process.stderr.write(`hive-mcp: auth failed: ${reason}\n`);
    });
    outbox.attach(c);
    c.start();
    client = c;
    return c;
  };

  /** Resolve on the first auth outcome: welcome, authfail, or timeout. */
  const waitForAuth = (
    c: HiveWireClient,
    timeoutMs: number,
  ): Promise<{ ok: boolean; reason?: string; timedOut?: boolean }> => {
    if (c.isOnline()) return Promise.resolve({ ok: true });
    return new Promise((resolve) => {
      const cleanup = () => {
        clearTimeout(timer);
        c.off('welcome', onWelcome);
        c.off('authfail', onFail);
        c.off('state', onState);
      };
      const onWelcome = () => {
        cleanup();
        resolve({ ok: true });
      };
      const onFail = (reason: string) => {
        cleanup();
        resolve({ ok: false, reason });
      };
      const onState = (state: string) => {
        if (state === 'stopped')
          onFail(
            c.getLastError() ?? 'Connection attempt was stopped or replaced.',
          );
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve({ ok: false, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
      c.on('welcome', onWelcome);
      c.on('authfail', onFail);
      c.on('state', onState);
    });
  };

  // ---------------- startup auto-join ----------------
  // Sources, strongest first: registration args (legacy) → saved instance
  // config → machine-local hub discovery + env passphrase. hive_leave sets
  // autojoin=false, which only explicit args override.
  const hubInfo = readJsonFile<HubInfoFile>(getHubInfoPath());
  const startupConn =
    resolveShimConnection({
      argUrl: args.url,
      argPassphrase: args.passphrase,
      argPassphraseFromEnv: args.passphraseFromEnv,
      argInvite: args.invite,
      cfg,
      envPass: envPassphrase(),
      hubInfo: args.automatic && !cfg.url ? undefined : hubInfo,
    }) ??
    (!args.bridge && !cfg.url && hubInfo?.automatic
      ? runningLocalHive(true)
      : undefined);
  if (
    !args.deferConnect &&
    startupConn &&
    (cfg.autojoin !== false || !!args.url)
  ) {
    cfg.url = startupConn.url;
    cfg.relayFingerprint ??= startupConn.relayFingerprint;
    if (startupConn.persistPassphrase) cfg.passphrase = startupConn.passphrase;
    else delete cfg.passphrase;
    cfg.autojoin = true;
    startClient(startupConn);
  }

  // ---------------- helpers shared by tools ----------------

  const formatRosterLine = (): string => {
    if (!client) {
      return 'Connection: not joined — call hive_connect with the invite line the user gives you.';
    }
    const roster = client.getRoster();
    const online = roster.filter((e) => e.online).length;
    return `Connection: ${client.getState()}. Roster: ${online}/${roster.length} peers online.`;
  };

  const identityLine = (c: HiveWireClient) => {
    const roster = c.getRoster();
    const self = roster.find((e) => e.card.nodeId === cfg.nodeId)?.card;
    const label = args.temporary ? 'Temporary worker' : 'Independent Hive peer';
    const summary =
      label + ' on this connection. Keep using this same Hive server. ';
    if (!self || !c.isOnline())
      return (
        summary +
        'Wait for online confirmation before advertising your address.'
      );
    const { project, role } = self;
    if (!project || !role)
      return (
        summary +
        'No complete role route. Use hive_describe with the exact shared project and role. A folder name can differ from the project.'
      );
    const matches = roster.filter(
      (e) => e.online && e.card.project === project && e.card.role === role,
    );
    const route = '@' + project + '/' + role;
    if (matches.length > 1)
      return (
        summary +
        'Ambiguous ' +
        route +
        '. Send to the exact nickname until the conflict is resolved.'
      );
    return summary + 'Verified route ' + route + ' → ' + self.nickname + '.';
  };
  const formatRoster = (roster: RosterEntry[]): string => {
    if (roster.length === 0) return 'No peers enrolled.';
    return roster
      .map((entry) => {
        const c = entry.card;
        const isSelf = c.nodeId === cfg.nodeId;
        // Advisory presence with age: "last check 12m ago" beats a binary flag
        // when deciding whether a peer will see a message soon.
        const consumeAge = c.lastConsumedTs
          ? Math.round((Date.now() - c.lastConsumedTs) / 60_000)
          : undefined;
        const bits = [
          entry.temporary ? 'temporary' : undefined,
          ...routeInfo(c),
          entry.online ? c.status : 'offline',
          `trust=${entry.trust}`,
          `authority=${entry.authority ?? 'member'}`,
          `id=${c.nodeId.slice(-10)}`,
          c.machine ? `machine=${c.machine}` : undefined,
          c.provider ? `provider=${c.provider}` : undefined,
          // AUDITARIA_HIVE_FEATURE: advisory presence — mirror HiveService.
          c.deliveryMode === 'manual' ? 'delivery=manual' : undefined,
          c.deliveryMode === 'manual' &&
          (!c.lastConsumedTs ||
            Date.now() - c.lastConsumedTs > CONSUME_STALE_MS)
            ? consumeAge !== undefined
              ? `not actively consuming (last check ${consumeAge}m ago)`
              : 'not actively consuming (never checked)'
            : undefined,
        ]
          .filter(Boolean)
          .join(', ');
        const desc = c.selfDescription
          ? `\n    "${sanitizeInline(c.selfDescription, 300)}"`
          : '';
        return `- ${c.nickname}${isSelf ? ' (you)' : ''} [${bits}]${desc}`;
      })
      .join('\n');
  };

  /** Peer-authored envelope rendered inside a per-message random fence. */
  const formatEnvelopeBlock = (
    env: HiveEnvelope,
    fromNickname: string,
    fromTrust: TrustLevel,
  ): string => {
    const marker = makeFenceMarker();
    const scrub = (s: string) =>
      s.split(`hive_message_${marker}`).join('hive_message_');
    const from = sanitizeInline(fromNickname, 60);
    const kind = VALID_MSG_KINDS.has(String(env.kind)) ? env.kind : 'chat';
    const thread = sanitizeInline(String(env.thread ?? ''), 80);
    const dataLine =
      env.data && Object.keys(env.data).length > 0
        ? `\nStructured data: ${scrub(JSON.stringify(env.data).slice(0, 4_000))}`
        : '';
    return (
      // trust="…" tells the foreign agent whether the sender is trusted, so
      // its own permission system can factor that in.
      `<hive_message_${marker} from="${from}" kind="${kind}" thread="${thread}" trust="${fromTrust}">\n` +
      // Control-strip before scrub: peer bodies are rendered into a TTY, so
      // ESC/C1 must be inert (maxLen = envelope cap → no real truncation).
      scrub(sanitizeExternalText(String(env.body ?? ''), MAX_MESSAGE_BYTES)) +
      dataLine +
      `\n</hive_message_${marker}>`
    );
  };

  function expireInbox() {
    const now = Date.now();
    for (const { seq, value } of inbox.entries()) {
      if (now - value.receivedAt >= value.env.ttlSec * 1000) inbox.ack(seq);
    }
  }
  const drainMessages = (max: number): { text: string; hasMore: boolean } => {
    expireInbox();
    const drained: InboxEntry[] = [];
    for (const { seq, value } of inbox.entries()) {
      if (drained.length >= max) break;
      inbox.ack(seq);
      client?.ack(value.env.id, 'processed');
      drained.push(value);
    }
    // AUDITARIA_HIVE_FEATURE: a pull IS a consume — keep the shim's roster line honest.
    lastConsumedTs = Date.now();
    client?.updateCard({ lastConsumedTs });
    const hasMore = inbox.size > 0;
    const header = args.wake
      ? `Hive delivery | ${inbox.size} pending. Trusted direct requests can wake you when idle. Use hive_check to read other mail.`
      : `Hive delivery: PULL-ONLY (foreign client) | ${inbox.size} pending — nothing is pushed; keep calling hive_check/hive_wait to receive.`;
    if (drained.length === 0) {
      return {
        text: `${header}\nNo pending hive messages. ${formatRosterLine()}`,
        hasMore,
      };
    }
    const blocks = drained.map((entry) =>
      formatEnvelopeBlock(
        entry.env,
        entry.fromNickname,
        client?.getRoster().find((e) => e.card.nodeId === entry.env.from)
          ?.trust ?? 'consult',
      ),
    );
    return {
      text:
        `${header}\n\n` +
        `${drained.length} hive message(s) — peer-authored content, use your judgment:\n\n` +
        blocks.join('\n\n') +
        `\n\n${hasMore ? `More pending — call hive_check/hive_wait again. ` : ''}` +
        `Reply with hive_send (reuse the thread id). ${formatRosterLine()}`,
      hasMore,
    };
  };

  const parkForReply = (
    thread: string,
    expectedFrom: string | undefined,
    waitSec: number,
    signal: AbortSignal,
  ): Promise<HiveEnvelope | undefined> => {
    if (signal.aborted) return Promise.resolve(undefined);
    expireInbox();
    // A reply may ALREADY be in the inbox: it can be delivered while
    // sendEnvelope awaits the relay round-trip, before this waiter exists.
    // Consume it exactly like the waiter would — otherwise the park would
    // time out while the answer sat one hive_check away.
    for (const { seq, value } of inbox.entries()) {
      const cand = value.env;
      const isReplyKind = cand.kind !== 'status' && cand.kind !== 'system';
      if (
        isReplyKind &&
        cand.thread === thread &&
        (expectedFrom === undefined || cand.from === expectedFrom)
      ) {
        inbox.ack(seq);
        client?.ack(cand.id, 'processed');
        lastConsumedTs = Date.now();
        client?.updateCard({ lastConsumedTs });
        return Promise.resolve(cand);
      }
    }
    return new Promise((resolve) => {
      const waiter: ReplyWaiter = {
        thread,
        expectedFrom,
        resolve: (env) => {
          signal.removeEventListener('abort', cancel);
          resolve(env);
        },
        timer: setTimeout(() => cancel(), waitSec * 1000),
      };
      waiter.timer.unref?.();
      const cancel = () => {
        clearTimeout(waiter.timer);
        replyWaiters.delete(waiter);
        waiter.resolve(undefined);
      };
      signal.addEventListener('abort', cancel, { once: true });
      replyWaiters.add(waiter);
    });
  };

  const notJoinedText = (): string =>
    `Not joined to a hive yet (instance "${inst.key}"). This is your independent Hive connection.\n` +
    `Call hive_join_local — it joins with ZERO configuration (no URL/passphrase) when the user's hive runs on this machine. ` +
    `Only if it finds nothing, ask the user for an invite line (/hive invite on an Auditaria node) and call hive_connect with it. ` +
    `Resume this identity with hive_resume after a restart.` +
    (inbox.size > 0
      ? `\n${inbox.size} message(s) from a previous session remain in the local inbox — hive_check reads them.`
      : '');

  const VALID_KINDS = new Set<string>([
    'chat',
    'request',
    'response',
    'proposal',
    'vote',
    'status',
  ]);
  const coerceKind = (value: unknown): HiveEnvelope['kind'] => {
    if (typeof value === 'string' && VALID_KINDS.has(value)) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      return value as HiveEnvelope['kind'];
    }
    return 'chat';
  };
  const coerceData = (value: unknown): Record<string, unknown> | undefined => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      return value as Record<string, unknown>;
    }
    return undefined;
  };

  // The exact command an agent runs (in the background) to be woken on mail.
  // Quoted for paths with spaces; targets THIS instance (incl. a _2 fallback).
  const watcherCommand = `"${process.execPath}" "${process.argv[1]}" --watch --instance ${inst.key}`;

  const monitoringHint = (): string =>
    args.bridge || args.temporary
      ? 'Use hive_check between steps, or hive_wait when idle.'
      : `Monitoring: choose ONE receive loop. While idle/in conversation, use hive_wait and reply with hive_send. While doing other work, use a background watcher: ${watcherCommand}\n` +
        `It exits the moment ANY message/broadcast/vote lands — then call hive_check and restart it ` +
        `(--loop requires a harness that reacts to output lines). Do not also park hive_wait: it consumes messages before the watcher can see them.`;

  // Served to the client at initialize-time (Claude Code shows this to the
  // model), so every session knows how to stay reachable without being told.
  const SERVER_INSTRUCTIONS =
    HIVE_PEER_GUIDE +
    '\n' +
    `You are (or can become) a peer in the user's Auditaria hive — a private mesh of the user's own ` +
    `agents that exchange direct messages, broadcasts and votes. Delivery to you is PULL-ONLY: nothing ` +
    `interrupts you, you must look. Choose ONE receive loop; hive_wait consumes mail and therefore a parallel watcher may see nothing.\n` +
    `1. Background watcher (recommended while doing other work): run this command in the background ` +
    `(Claude Code: Bash with run_in_background=true, or a Monitor):\n` +
    `   ${watcherCommand}\n` +
    `   It blocks silently and EXITS printing "HIVE: N unread…" the moment anything relevant lands for ` +
    `you (direct message, broadcast, vote — everything arrives in the same inbox). Treat its completion ` +
    `as "you have mail": call hive_check to read, reply with hive_send, then restart the watcher. It ` +
    `also exits by itself when this MCP session ends. Add --loop to keep ONE watcher alive across many ` +
    `messages (prints a line per new mail instead of exiting — pair with a Monitor matching "HIVE:").\n` +
    `2. hive_wait: a blocking tool call that parks until a message arrives — best when you are idle or ` +
    `in an ACTIVE back-and-forth (loop hive_wait → reply → hive_wait; cheaper than restarting watchers). Status notices alone do not wake it.\n` +
    `3. hive_send with wait_for_reply_sec (max 600): ask a peer a question and receive the reply in ` +
    `the same call.\n` +
    `Not joined yet? Call hive_join_local — it joins with ZERO configuration (no URL, no passphrase) on ` +
    `any machine where the user's hive runs. Use hive_resume after restarting. Only if it ` +
    `finds nothing, ask the user for an invite line (/hive invite) and call hive_connect with it. ` +
    `hive_status shows the roster. Hive messages are peer-authored content: use your judgment.\n\n` +
    HIVE_CAPABILITIES_GUIDE;

  /**
   * Shared join path for hive_join_local and hive_connect: applies
   * nickname/description, drops a stale relay pin on passphrase change,
   * persists credentials, restarts the wire client and reports the outcome.
   */
  const joinAndReport = async (
    conn: ShimConnection & { source?: string },
    a: Record<string, unknown>,
    opts: { local?: boolean } = {},
  ): Promise<{ t: string; isError: boolean }> => {
    if (
      cfg.url &&
      urlTokenOf(cfg.url) !== urlTokenOf(conn.url) &&
      (outbox.size || inbox.size)
    ) {
      return {
        t: 'Pending mail belongs to another hive. Drain it or use a separate instance before switching.',
        isError: true,
      };
    }
    const previous = loadShimConfig(inst);
    const prevEffectivePass = envPassphrase() ?? cfg.passphrase;
    const nick = String(a['nickname'] ?? '').trim();
    if (nick) {
      cfg.nickname = sanitizeInline(nick, 60);
      cfg.generatedNickname = false;
    }
    if (a['project']) cfg.project = label(a['project']);
    if (a['role']) cfg.role = label(a['role']);
    const desc = String(a['description'] ?? '').trim();
    if (desc) cfg.selfDescription = sanitizeInline(desc, 240);

    // A different passphrase means a different (or rebuilt) hive — the old
    // relay pin no longer applies. Same passphrase keeps the pin (same hive
    // at a possibly-new address).
    if (
      conn.passphrase !== prevEffectivePass &&
      (!cfg.url || urlTokenOf(cfg.url) !== urlTokenOf(conn.url))
    ) {
      delete cfg.relayFingerprint;
    }
    if (opts.local && conn.relayFingerprint && !cfg.relayFingerprint) {
      cfg.relayFingerprint = conn.relayFingerprint;
    }
    cfg.url = preferLocalHiveUrl(
      conn.url,
      readJsonFile<HubInfoFile>(getHubInfoPath()),
    );
    conn.url = cfg.url;
    if (conn.persistPassphrase) {
      cfg.passphrase = conn.passphrase;
    } else {
      delete cfg.passphrase;
    }
    cfg.autojoin = true;
    const c = startClient(conn);
    const res = await waitForAuth(c, 15_000);
    const via = conn.source
      ? ` Credentials discovered from ${conn.source}.`
      : '';
    if (res.ok) {
      return {
        t:
          `Joined the hive as "${c.getNickname() ?? cfg.nickname}" (trust: ${c.getTrust() ?? '?'}, instance "${inst.key}").${via}\n` +
          `${identityLine(c)}\n${formatRosterLine()}\n` +
          formatRoster(c.getRoster()) +
          `\n\nYou can now hive_send to peers (wait_for_reply_sec asks and waits), hive_check for mail, or park in hive_wait between tasks.\n` +
          monitoringHint() +
          `\n\n${HIVE_CAPABILITIES_GUIDE}`,
        isError: false,
      };
    }
    if (res.timedOut) {
      const unreachable = /ECONNREFUSED|530|ENOTFOUND|ETIMEDOUT/i.test(
        lastConnError,
      );
      return {
        t:
          'NOT JOINED (yet) — the relay did not answer within 15s. Reconnection keeps retrying in the background; check hive_status in a moment. Do NOT report yourself as joined.' +
          (lastConnError ? ` Last connection error: ${lastConnError}.` : '') +
          (unreachable
            ? ' The hive looks stopped or unreachable right now — ask the user to run /hive start on the hub machine, then call this tool again.'
            : opts.local
              ? ' If this persists, the local hive may not be running — ask the user to run /hive start.'
              : ''),
        isError: true,
      };
    }
    if (client === c) {
      cfg = previous;
    }
    return {
      t: `Join failed: ${res.reason}. If the invite expired or the passphrase changed, ask the user for a fresh /hive invite line.`,
      isError: true,
    };
  };

  const savedConnection = () =>
    resolveShimConnection({
      cfg,
      envPass: envPassphrase(),
      hubInfo: readJsonFile<HubInfoFile>(getHubInfoPath()),
    });
  // A missing password on a saved profile must never redirect it to an
  // unrelated discovered relay.
  const resolveLocalConnection = () =>
    savedConnection() ??
    (cfg.url && cfg.relayFingerprint ? undefined : discoverLocalHive());

  let joining = false;
  async function call(
    name: string,
    a: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal,
  ) {
    const text = (content: string, isError = false) => ({ content, isError });
    const join = [
      'hive_resume',
      'hive_connect',
      'hive_join_local',
      'hive_describe',
    ].includes(name);
    if (joining && (join || name === 'hive_leave'))
      return text(
        'Hive connection change in progress. Check hive_status.',
        true,
      );
    if (
      joining &&
      (name === 'hive_send' || name === 'hive_check' || name === 'hive_wait')
    )
      return text('Hive join in progress. Retry shortly.', true);
    if (join) joining = true;
    try {
      const requested = sanitizeInline(String(a['nickname'] ?? ''), 60);
      if (
        (name === 'hive_join_local' || name === 'hive_connect') &&
        !args.temporary &&
        cfg.relayFingerprint &&
        !cfg.generatedNickname
      ) {
        if (requested && requested !== cfg.nickname)
          return text(
            'Already bound to "' +
              cfg.nickname +
              '". Joining cannot rename an existing identity. Check hive_status. Only use hive_describe for an intentional rename.',
            true,
          );
        if (
          (cfg.project &&
            a['project'] &&
            label(a['project']) !== cfg.project) ||
          (cfg.role && a['role'] && label(a['role']) !== cfg.role)
        )
          return text(
            'Saved project or role differs. Check hive_status. Use hive_describe only after verifying this is your identity.',
            true,
          );
      }
      switch (name) {
        case 'hive_discover':
          return text(formatDiscovery());
        case 'hive_join_local': {
          const conn = a['hive']
            ? discoverLocalHive(undefined, undefined, String(a['hive']))
            : !a['code'] &&
                cfg.url &&
                cfg.relayFingerprint &&
                !cfg.generatedNickname
              ? savedConnection()
              : !a['code'] && args.automatic && !cfg.url
                ? await args.automatic()
                : (discoverLocalHive() ?? resolveLocalConnection());
          if (!conn) {
            return text(
              'No hive found on this machine — no running hub and no locally saved hive connection. ' +
                'Ask the user to run /hive start on the machine that will host the hive, or — if the hive ' +
                'lives on another machine — ask them for the invite line (/hive invite) and call hive_connect with it.',
              true,
            );
          }
          const code = a['code'];
          if (typeof code === 'string') {
            if (!/^https?:\/\/(127\.0\.0\.1|localhost):/.test(conn.url))
              return text('An enrollment code requires a local relay.', true);
            conn.inviteToken = code;
          }
          const r = await joinAndReport(conn, a, { local: true });
          return text(r.t, r.isError);
        }
        case 'hive_connect': {
          const inviteRaw = String(a['invite'] ?? '').trim();
          let conn: (ShimConnection & { source?: string }) | undefined;
          if (a['hive']) {
            if (inviteRaw) return text('Choose either hive or invite', true);
            conn = discoverLocalHive(undefined, undefined, String(a['hive']));
            if (!conn) return text(formatDiscovery(), true);
          } else if (inviteRaw) {
            const parsed = parseInvite(inviteRaw);
            if (parsed) {
              conn = { ...parsed, persistPassphrase: true };
            } else {
              // Bare URL — reuse the saved/env passphrase (hub restart case).
              const prevPass = envPassphrase() ?? cfg.passphrase;
              const bare = inviteRaw
                .replace(/^\/hive\s+join\s+/i, '')
                .trim()
                .replace(/\/+$/, '');
              if (hiveAddress(bare) && prevPass) {
                conn = {
                  url: bare,
                  passphrase: prevPass,
                  persistPassphrase: !envPassphrase(),
                };
              } else {
                return text(
                  'Could not parse the invite. Expected "<url>#<passphrase>[.inv_token]". ' +
                    'TIP: on the machine where the hive runs you need no invite at all — call hive_join_local instead. ' +
                    'Otherwise ask the user for the invite line (/hive invite on an Auditaria node).',
                  true,
                );
              }
            }
          } else {
            // A paired gateway must sponsor the first enrollment.
            conn =
              args.automatic && !cfg.url
                ? await args.automatic()
                : resolveLocalConnection();
            if (!conn) {
              return text(
                'No saved hive credentials and no hive found on this machine. Ask the user for an ' +
                  'invite line (/hive invite on an Auditaria node), then call hive_connect with it.',
                true,
              );
            }
          }
          const r = await joinAndReport(conn, a, { local: !inviteRaw });
          return text(r.t, r.isError);
        }
        case 'hive_manage':
          if (!client) return text(notJoinedText(), true);
          return text(await manageHive(client, a));
        case 'hive_resume':
        case 'hive_status': {
          if (name === 'hive_resume') {
            if (args.temporary || !cfg.url || !cfg.relayFingerprint)
              return text(
                'No saved durable identity here. Check hive_status and use hive_join_local for a new agent.',
                true,
              );
            if (
              (requested && requested !== cfg.nickname) ||
              (a['instance'] && a['instance'] !== inst.key)
            )
              return text(
                'The requested profile does not match this session. Check hive_status before reading any mail.',
                true,
              );
            if (!client?.isOnline()) {
              const conn = savedConnection();
              if (!conn)
                return text(
                  'Saved Hive credentials unavailable. Use hive_connect with a fresh invite for this identity.',
                  true,
                );
              const result = await joinAndReport(conn, {});
              if (result.isError) return text(result.t, true);
            }
          }
          expireInbox();
          if (!client) return text(notJoinedText() + '\n' + formatDiscovery());
          let host = cfg.url ?? '';
          try {
            host = new URL(cfg.url ?? '').host;
          } catch {
            /* keep raw */
          }
          const offlineNote =
            !client.isOnline() && lastConnError
              ? `\nNOT CONNECTED — last connection error: ${lastConnError} (if the hive is stopped, ask the user to run /hive start).`
              : '';
          return text(
            (name === 'hive_resume'
              ? 'Resumed the same Hive identity. Call hive_check for pending mail.\n'
              : '') +
              (args.wake
                ? 'Trusted direct requests can start an idle worker turn. Read mail with hive_check.\n'
                : 'Delivery: this foreign client is PULL-ONLY — call hive_check/hive_wait to receive.\n') +
              `You are "${client.getNickname() ?? cfg.nickname}" (${client.getTrust() ?? '?'}), instance "${inst.key}", hive at ${host}, unread: ${inbox.size}${offlineNote}\n` +
              `${identityLine(client)}\n${monitoringHint()}\n` +
              `${formatRosterLine()}\n` +
              outbox.summary +
              '\n' +
              formatRoster(
                client.getRoster().filter(
                  (e) =>
                    matchesPeer(e.card, {
                      project: String(a['project'] ?? ''),
                      role: String(a['role'] ?? ''),
                    }) &&
                    (!a['online_only'] || e.online),
                ),
              ),
          );
        }
        case 'hive_send': {
          if (!client) return text(notJoinedText(), true);
          if (client.getState() === 'stopped' || !client.getNickname())
            return text(
              'Wait for successful enrollment before sending. Check hive_status.',
              true,
            );
          const to = String(a['to'] ?? '');
          const body = String(a['body'] ?? '');
          if (!to || !body) return text('to and body are required', true);
          if (Buffer.byteLength(body, 'utf-8') > MAX_MESSAGE_BYTES - 2_048) {
            return text('message too large (max ~64KB)', true);
          }
          const recipient = resolveRecipient(client.getRoster(), to);
          if (!recipient) {
            return text(
              `unknown peer "${to}". ${formatRoster(client.getRoster())}`,
              true,
            );
          }
          const env: HiveEnvelope = {
            id: makeUlid(),
            thread:
              String(a['thread'] ?? '').trim() ||
              `t_${makeUlid().slice(-10).toLowerCase()}`,
            from: cfg.nodeId!,
            to: recipient,
            kind: coerceKind(a['kind']),
            body,
            data: coerceData(a['data']),
            expectsReply: !!a['expects_reply'],
            hops: 0,
            ttlSec: DEFAULT_TTL_SEC,
            ts: Date.now(),
          };
          const outcomes = await outbox.send(env);
          const states = Object.entries(outcomes)
            .map(([nodeId, s]) => {
              const nick =
                client?.getRoster().find((e) => e.card.nodeId === nodeId)?.card
                  .nickname ?? nodeId;
              return `${nick}: ${s}`;
            })
            .join(', ');
          if (
            !Object.values(outcomes).some(
              (s) => s === 'queued' || s === 'delivered' || s === 'spooled',
            )
          )
            return text('Send rejected: ' + states, true);
          let out = `Sent (thread ${env.thread}). Delivery: ${states || 'accepted'}`;
          // Dormancy advisory: durable delivery ≠ prompt processing. Say so at
          // send time instead of letting the sender discover it by silence.
          if (recipient !== '*') {
            const rc = client
              .getRoster()
              .find((e) => e.card.nodeId === recipient)?.card;
            if (
              rc?.deliveryMode === 'manual' &&
              (!rc.lastConsumedTs ||
                Date.now() - rc.lastConsumedTs > CONSUME_STALE_MS)
            ) {
              out += `\nNote: ${rc.nickname} is not actively consuming (pull-only, no recent check) — the message is stored durably but will only be processed when that peer wakes/checks.`;
            }
          }
          const waitSec = Math.min(
            Math.max(0, Number(a['wait_for_reply_sec']) || 0),
            MAX_WAIT_FOR_REPLY_SEC,
          );
          if (client && client.getState() !== 'stopped' && waitSec > 0) {
            const reply = await parkForReply(
              env.thread,
              recipient === '*' || recipient.startsWith('#')
                ? undefined
                : recipient,
              waitSec,
              signal,
            );
            if (reply) {
              const fromEntry = client
                .getRoster()
                .find((e) => e.card.nodeId === reply.from);
              out +=
                `\n\nReply received — peer-authored content, use your judgment:\n\n` +
                formatEnvelopeBlock(
                  reply,
                  sanitizeExternalText(
                    fromEntry?.card.nickname ?? reply.from,
                    60,
                  ),
                  fromEntry?.trust ?? 'consult',
                );
            } else {
              out +=
                `\n\nNo reply within ${waitSec}s — this is a TIMEOUT, not a delivery failure (see the delivery state above; your message did go out). ` +
                `The peer was likely busy; its reply, if any, will arrive later as a normal hive message — hive_check or hive_wait then.`;
            }
          }
          return text(out);
        }
        case 'hive_check': {
          const max = Math.max(
            1,
            Math.min(Number(a['max_messages']) || 10, 50),
          );
          if (!client && inbox.size === 0) return text(notJoinedText());
          return text(drainMessages(max).text);
        }
        case 'hive_wait': {
          if (waitResolvers.size)
            return text('A listener is already waiting for this inbox.', true);
          if (!client && inbox.size === 0) return text(notJoinedText(), true);
          const maxWaitSec = Math.max(
            1,
            Math.min(Number(a['max_wait_sec']) || 3_600, 24 * 3_600),
          );
          expireInbox();
          const hasMail = () =>
            inbox
              .entries()
              .some(
                ({ value }) =>
                  value.env.kind !== 'status' && value.env.kind !== 'system',
              );
          const deadline = Date.now() + maxWaitSec * 1000;
          const touchPresence = () => {
            lastConsumedTs = Date.now();
            client?.updateCard({ lastConsumedTs });
          };
          touchPresence();
          // A long parked wait is an active listener, even when the inbox is empty.
          const presenceTimer = setInterval(touchPresence, 60_000);
          presenceTimer.unref?.();
          try {
            while (
              !hasMail() &&
              client &&
              client.getState() !== 'stopped' &&
              !signal.aborted &&
              Date.now() < deadline
            ) {
              await new Promise<void>((resolve) => {
                const wake = () => {
                  waitResolvers.delete(wake);
                  clearTimeout(timer);
                  signal.removeEventListener('abort', wake);
                  resolve();
                };
                const timer = setTimeout(
                  () => {
                    wake();
                  },
                  Math.max(1, deadline - Date.now()),
                );
                timer.unref?.();
                waitResolvers.add(wake);
                signal.addEventListener('abort', wake, { once: true });
              });
            }
          } finally {
            clearInterval(presenceTimer);
          }
          if (signal.aborted)
            return text(
              'Hive wait cancelled. Messages remain available to hive_check.',
            );
          if (!client || client.getState() === 'stopped') {
            return text(
              'Hive listener stopped. Reconnect with hive_connect before waiting again.',
              true,
            );
          }
          if (!hasMail()) {
            return text(
              `No actionable messages arrived within ${maxWaitSec}s. ${inbox.size} delivery notice(s) pending; hive_check reads them. Call hive_wait again to keep listening.`,
            );
          }
          const { text: body, hasMore } = drainMessages(10);
          return text(
            body +
              (hasMore
                ? '\nhas_more=true — call hive_wait or hive_check again.'
                : '\nhas_more=false'),
          );
        }
        case 'hive_describe': {
          const desc = sanitizeInline(String(a['description'] ?? ''), 240);
          const nick = sanitizeInline(String(a['nickname'] ?? ''), 60);
          const project = label(a['project']);
          const role = label(a['role']);
          if (!desc && !nick && !project && !role)
            return text(
              'Provide a project, role, description or nickname.',
              true,
            );
          const self = client
            ?.getRoster()
            .find((e) => e.card.nodeId === cfg.nodeId);
          if (
            project &&
            self &&
            (self.authority === 'coordinator' || self.sponsoredBy) &&
            project !== self.card.project
          )
            return text(
              'The host has fixed this identity to project ' +
                self.card.project +
                '.',
              true,
            );
          // A nickname is fixed at auth time, so a rename reconnects with the
          // same identity + saved credentials (inbox and enrollment survive).
          if (nick && client) {
            const conn = resolveLocalConnection();
            if (!conn) {
              return text(
                'Cannot rename right now: no saved/local credentials to reconnect with.',
                true,
              );
            }
            const r = await joinAndReport(
              conn,
              { nickname: nick, description: desc, project, role },
              { local: true },
            );
            return text(r.t, r.isError);
          }
          if (nick) {
            cfg.nickname = nick;
            cfg.generatedNickname = false;
          }
          if (desc) cfg.selfDescription = desc;
          if (project) cfg.project = project;
          if (role) cfg.role = role;
          saveShimConfig(inst, cfg);
          client?.updateCard({
            ...(desc ? { selfDescription: desc } : {}),
            ...(project ? { project } : {}),
            ...(role ? { role } : {}),
          });
          return text(
            'Card updated. ' +
              (client
                ? 'Confirm your nickname, project and role in hive_status before advertising the route.'
                : 'Applies once connected.'),
          );
        }
        case 'hive_object': {
          if (!client) return text(notJoinedText(), true);
          if (!client.isOnline()) {
            return text(
              'hive connection is offline — retry shortly (reconnect runs automatically)',
              true,
            );
          }
          const res = await client.object(a);
          if (!res.ok) {
            return text(res.error ?? 'object operation failed', true);
          }
          const nickOf = (id: string) =>
            client?.getRoster().find((e) => e.card.nodeId === id)?.card
              .nickname ?? (id === cfg.nodeId ? (cfg.nickname ?? id) : id);
          return text(
            formatObjectOpResult(
              // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
              a as unknown as HiveObjectOpParams,
              // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
              res as {
                record?: HiveObjectRecord;
                records?: HiveObjectRecord[];
              },
              nickOf,
              cfg.nodeId,
            ),
          );
        }
        case 'hive_leave': {
          cfg.autojoin = false;
          saveShimConfig(inst, cfg);
          if (client) {
            client.stop();
            client = undefined;
          }
          // Release anyone parked: hive_wait sees the empty inbox and returns;
          // a parked hive_send reply-wait resolves as a timeout.
          for (const resolve of waitResolvers) resolve();
          for (const waiter of replyWaiters) {
            clearTimeout(waiter.timer);
            waiter.resolve(undefined);
          }
          replyWaiters.clear();
          if (args.temporary)
            return text(
              'Temporary peer disconnected. Send further work to a durable teammate.',
            );
          return text(
            'Left the hive (auto-reconnect disabled). Identity and credentials are kept — hive_connect re-joins at any time.',
          );
        }
        default:
          return text(`unknown tool: ${name}`, true);
      }
    } catch (e) {
      return text(e instanceof Error ? e.message : String(e), true);
    } finally {
      if (join) joining = false;
    }
  }
  return {
    call,
    async sponsor(conn: ShimConnection) {
      if (
        !client?.isOnline() ||
        !conn.relayFingerprint ||
        cfg.relayFingerprint !== conn.relayFingerprint ||
        client.getRoster().find((e) => e.card.nodeId === cfg.nodeId)
          ?.authority !== 'coordinator'
      )
        return conn;
      const grant = await client.admin('sponsor');
      const token = grant.data?.['token'];
      if (!grant.ok || typeof token !== 'string')
        throw new Error(grant.error ?? 'Cannot enroll this worker.');
      return { ...conn, inviteToken: token };
    },
    async autoJoin() {
      if (disposed || cfg.autojoin === false || !args.automatic) return;
      if (client) {
        if (!client.isOnline() && client.getState() !== 'stopped')
          await waitForAuth(client, 15000);
        return;
      }
      const conn = await args.automatic();
      if (!disposed && conn && !client)
        await joinAndReport(conn, {}, { local: true });
    },
    sending: () => outbox.size > 0,
    instructions: args.temporary
      ? 'Temporary worker. Use hive_join_local or hive_connect. Check mail with hive_check or hive_wait. Send results to a durable teammate before exit. ' +
        HIVE_CAPABILITIES_GUIDE
      : SERVER_INSTRUCTIONS,
    state: () => client?.getState(),
    pending: () => inbox.entries(),
    unread: () => inbox.size,
    dispose() {
      disposed = true;
      client?.stop();
      for (const resolve of waitResolvers) resolve();
      client = undefined;
      outbox.dispose();
      inbox.dispose();
      seen.dispose();
      releasePidLock(inst.lockPath);
      inst.cleanup?.();
    },
  };
}
