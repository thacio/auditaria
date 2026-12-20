/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: This entire file is part of the Hive integration.
//
// hive-mcp shim (§6.2): a standalone stdio MCP server that lets FOREIGN
// agent CLIs (Claude Code, Codex, Gemini CLI, Copilot) join an Auditaria
// hive as first-class peers. Bundled to bundle/hive-mcp.js (like
// mcp-bridge.js).
//
// Untargeted clients select a saved profile before opening an inbox.
// --instance or --nickname pins a dedicated launch. Only a new identity
// can receive an unused slot. A busy profile is never substituted.
//
// Tools exposed:
//   hive_resume               reopen a saved profile and its queues
//   hive_connect              join/re-join with an invite line (runtime; persisted)
//   hive_status               roster + own identity + connection state
//   hive_send                 send/broadcast; optional wait_for_reply_sec
//   hive_check                non-blocking inbox drain (pull tier)
//   hive_wait                 BLOCKING park until messages arrive (park tier)
//   hive_describe             update the roster self-description
//   hive_leave                disconnect + disable auto-reconnect
//
// hive_wait exists ONLY here: foreign clients tolerate long tool calls
// (Claude Code ~28h stdio default; Codex/Gemini via timeout config; Copilot
// is documented as hive_check-only with its 60s cap).
//
// Registration needs NO arguments — e.g. for Claude Code:
//   claude mcp add --scope user hive -- node <auditaria>/bundle/hive-mcp.js
// then paste the /hive invite line into the agent's chat and it calls
// hive_connect. Legacy arg-based registration still works:
//   node hive-mcp.js [--url <https://…/token>] [--passphrase X | --passphrase-env VAR]
//        [--invite inv_…] [--nickname name] [--description text]
//        [--instance name] [--check]
//
// One-shot mode: `--check` prints "HIVE: N unread (nick: preview…)" and
// exits — wire it into a Stop/PostToolUse hook as a "you have mail" nudge.
// Safe beside a LIVE shim: it peeks the running instance's inbox read-only
// instead of stealing its identity (the hub displaces duplicate nodeIds).
//
// Watcher mode: `--watch [--instance key]` BLOCKS (silent, read-only inbox
// poll beside the live shim) and EXITS the moment any message/broadcast/vote
// lands, printing the unread summary. Exit-on-mail is the wake-up mechanism
// for agents whose harness notifies them when a background command finishes
// (e.g. Claude Code's Bash run_in_background / Monitor): start the watcher,
// keep working, get woken, hive_check, restart the watcher. It never claims
// the instance or touches the hub, and ends itself when the live shim goes
// away. The MCP server advertises this recipe via its `instructions` field.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  sanitizeExternalText,
  sanitizeInline,
} from '../services/hive/HiveCrypto.js';
import { releasePidLock } from '../services/hive/hivePaths.js';
import {
  acquireShimInstance,
  acquireWorkerInstance,
  legacyShimNotice,
  formatDiscovery,
  peekJsonlPending,
  shimInstanceHolder,
  shimInstanceKey,
  shimInstancePaths,
  type ShimInstance,
} from '../services/hive/hiveShim.js';
import type { InboxEntry } from '../services/hive/types.js';
import {
  claimProfile,
  profileStatus,
  selectProfile,
} from '../services/hive/hiveProfiles.js';
import {
  HIVE_PEER_GUIDE,
  HIVE_CAPABILITIES_GUIDE,
} from '../../../core/src/tools/hive-instructions.js';
import { createHivePeer, hivePeerTools } from '../services/hive/hivePeer.js';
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

// -------------------------------------------------------------------
// Args
// -------------------------------------------------------------------

interface ShimArgs {
  temporary?: boolean;
  url?: string;
  passphrase?: string;
  passphraseFromEnv: boolean;
  invite?: string;
  nickname?: string;
  description?: string;
  instance?: string;
  oneShotCheck: boolean;
  watch: boolean;
  loop: boolean;
}

function parseArgs(argv: string[]): ShimArgs {
  const args: ShimArgs = {
    oneShotCheck: false,
    passphraseFromEnv: false,
    watch: false,
    loop: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--url':
        args.url = next();
        break;
      case '--passphrase':
        args.passphrase = next();
        break;
      case '--passphrase-env': {
        const envName = next();
        const val = envName ? process.env[envName] : undefined;
        if (val) {
          args.passphrase = val;
          args.passphraseFromEnv = true;
        }
        break;
      }
      case '--invite':
        args.invite = next();
        break;
      case '--nickname':
        args.nickname = next();
        break;
      case '--description':
        args.description = next();
        break;
      case '--temporary':
        args.temporary = true;
        break;
      case '--instance':
        args.instance = next();
        break;
      case '--check':
        args.oneShotCheck = true;
        break;
      case '--watch':
        args.watch = true;
        break;
      case '--loop':
        args.loop = true;
        break;
      default:
        break;
    }
  }
  return args;
}

// -------------------------------------------------------------------
// Unread summary + watcher mode
// -------------------------------------------------------------------

/** One-line "you have mail" summary shared by --check and --watch. */
function unreadSummary(count: number, first?: InboxEntry, notices = 0): string {
  if (count === 0 || !first) {
    return notices > 0
      ? `HIVE: no unread messages (${notices} delivery notice(s) pending — hive_check reads them)`
      : 'HIVE: no unread messages';
  }
  const kindRaw = String(first.env?.kind ?? 'chat');
  const kind =
    VALID_MSG_KINDS.has(kindRaw) && kindRaw !== 'chat' ? ` [${kindRaw}]` : '';
  const preview = sanitizeExternalText(first.env?.body ?? '', 80).replace(
    /\n/g,
    ' ',
  );
  const from = sanitizeInline(first.fromNickname ?? '?', 60);
  const noteSuffix = notices > 0 ? ` (+${notices} notice(s))` : '';
  return `HIVE: ${count} unread${noteSuffix} (${from}${kind}: "${preview}") — call hive_check to read`;
}

/** Split pending entries into actionable mail vs status/system notices. */
function splitActionable(values: InboxEntry[]): {
  actionable: InboxEntry[];
  notices: number;
} {
  const actionable = values.filter(
    (v) => v.env?.kind !== 'status' && v.env?.kind !== 'system',
  );
  return { actionable, notices: values.length - actionable.length };
}

const WATCH_POLL_MS = 2_000;

/**
 * `--watch`: silent read-only poll of the LIVE shim's inbox; exits (printing
 * the summary) the instant anything is unread — a direct message, broadcast,
 * vote, anything. Never claims the instance, never touches the hub, and ends
 * itself when the live shim goes away (the messages stop landing locally).
 *
 * `--watch --loop`: stays ALIVE instead — prints one summary line whenever
 * new unread message IDs appear, so a harness
 * that can watch a background command's output for a pattern (e.g. Claude
 * Code's Monitor on "HIVE:") gets a wake-up per message without respawning
 * the watcher each time. Still ends itself when the live shim goes away.
 */
async function runWatch(instanceArg?: string, loop = false): Promise<never> {
  const key = shimInstanceKey(instanceArg);
  const paths = shimInstancePaths(key);
  let previousIds = new Set<string>();
  for (;;) {
    const holder = shimInstanceHolder(key);
    if (!holder || holder === process.pid) {
      process.stdout.write(
        `HIVE: watch ended — no live hive-mcp session holds instance "${key}" ` +
          `(messages stay queued at the relay until one connects; use --check to poll the relay directly)\n`,
      );
      process.exit(0);
    }
    const { values } = peekJsonlPending<InboxEntry>(paths.inboxPath);
    // Wake only on ACTIONABLE mail (a real message/vote for this agent) —
    // delivery/status notices don't justify interrupting work; they surface
    // at the next real drain and in the "+N notice(s)" suffix.
    const { actionable, notices } = splitActionable(values);
    if (actionable.length > 0 && !loop) {
      process.stdout.write(
        `${unreadSummary(actionable.length, actionable[0], notices)}\n`,
      );
      process.exit(0);
    }
    if (loop) {
      const newlyArrived = actionable.filter(
        (entry) => !previousIds.has(entry.env.id),
      );
      if (newlyArrived.length > 0) {
        process.stdout.write(
          `${unreadSummary(actionable.length, newlyArrived[0], notices)}\n`,
        );
      }
      previousIds = new Set(actionable.map((entry) => entry.env.id));
    }
    await new Promise((resolve) => setTimeout(resolve, WATCH_POLL_MS));
  }
}

// -------------------------------------------------------------------
// Main
// -------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const legacyNote = legacyShimNotice();
  if (legacyNote) process.stderr.write(`${legacyNote}\n`);

  const pinned = !!(
    args.instance?.trim() || process.env['AUDITARIA_HIVE_INSTANCE']?.trim()
  );
  const selector = { nickname: args.nickname };
  const selectedKey =
    args.watch || args.oneShotCheck
      ? pinned
        ? shimInstanceKey(args.instance)
        : selectProfile(selector, true)?.key
      : undefined;

  // ---------------- watcher mode (blocks; exits on mail) ----------------
  if (args.watch) {
    await runWatch(selectedKey, args.loop); // never returns
  }

  // ---------------- one-shot --check beside a LIVE shim ----------------
  // The running MCP server owns the instance's identity + connection; a
  // second connection with the same nodeId would displace it at the hub.
  // Peek its durable inbox read-only instead (undrained == unread).
  if (args.oneShotCheck) {
    const baseKey = selectedKey!;
    const holder = shimInstanceHolder(baseKey);
    if (holder && holder !== process.pid) {
      const paths = shimInstancePaths(baseKey);
      const { count, first } = peekJsonlPending<InboxEntry>(paths.inboxPath);
      process.stdout.write(`${unreadSummary(count, first)}\n`);
      process.exit(0);
    }
  }

  // An unnamed stdio client has no stable session ID. Wait for the first
  // join/resume before opening private state, even when a local relay is up.
  let peer: ReturnType<typeof createHivePeer> | undefined;
  let inst: ShimInstance | undefined;
  function open(slot: ShimInstance | undefined, deferConnect = false) {
    if (!slot)
      throw new Error(
        'Hive instance already in use. Close the previous session before resuming it.',
      );
    try {
      const created = createHivePeer(slot, { ...args, deferConnect });
      inst = slot;
      return created;
    } catch (error) {
      releasePidLock(slot.lockPath);
      slot.cleanup?.();
      throw error;
    }
  }
  if (args.temporary) peer = open(acquireWorkerInstance());
  else if (pinned || selectedKey)
    peer = open(
      acquireShimInstance(selectedKey ?? shimInstanceKey(args.instance), 1),
    );
  else if (args.nickname || args.url)
    peer = open(claimProfile(selector, false));

  process.on('exit', () => {
    if (!inst) return;
    releasePidLock(inst.lockPath);
    inst.cleanup?.();
  });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => process.exit(0));
  }

  process.stdin.once('end', () => {
    peer?.dispose();
    process.exit(0);
  });
  if (args.oneShotCheck) {
    if (!peer?.state()) {
      process.stdout.write('HIVE: not joined\n');
      process.exit(0);
    }
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const entries = peer.pending();
    process.stdout.write(
      unreadSummary(entries.length, entries[0]?.value) + '\n',
    );
    peer.dispose();
    process.exit(0);
  }
  const server = new Server(
    { name: 'auditaria-hive', version: '1.2.0' },
    {
      capabilities: { tools: {} },
      instructions:
        peer?.instructions ??
        HIVE_PEER_GUIDE +
          '\nCheck hive_status for saved profiles. Use the exact --watch command returned after selecting your identity.\n' +
          HIVE_CAPABILITIES_GUIDE,
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: hivePeerTools,
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const reply = (content: string, isError = false) => ({
      content: [{ type: 'text' as const, text: content }],
      isError,
    });
    const name = params.name;
    const input = params.arguments ?? {};
    try {
      if (!peer) {
        if (name === 'hive_discover') return reply(formatDiscovery());
        if (!['hive_resume', 'hive_join_local', 'hive_connect'].includes(name))
          return reply(profileStatus(), name !== 'hive_status');
        peer = open(claimProfile(input, name === 'hive_resume'), true);
      }
      const current = peer;
      const result = await current.call(name, input, extra.signal);
      if (
        name === 'hive_leave' &&
        !result.isError &&
        !pinned &&
        !args.temporary &&
        !args.nickname &&
        !args.url
      ) {
        current.dispose();
        peer = undefined;
        inst = undefined;
      }
      return reply(result.content, result.isError);
    } catch (error) {
      return reply(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    `hive-mcp: connected stdio; instance "${inst?.key ?? 'unselected'}"; hive client state=${peer?.state() ?? 'not joined'}\n`,
  );
}

main().catch((e) => {
  process.stderr.write(
    `hive-mcp fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
  );
  process.exit(1);
});
