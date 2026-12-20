/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: This entire file is part of the Hive integration.
//
// /hive — manage the Auditaria Hive (multi-machine agent messaging, §8.1):
//   start | join | invite | status | send | describe | mode | trust |
//   untrust | remove | deliver | leave | stop

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type SlashCommand,
  type CommandContext,
  type SlashCommandActionReturn,
  CommandKind,
} from './types.js';
import { type Config, registerHiveConnector } from '@google/gemini-cli-core';
import {
  loadHiveConfig,
  saveHiveConfig,
  effectivePassphrase,
  parseInvite,
  getActiveHiveService,
  setActiveHiveService,
  getHiveInstanceDir,
  HiveService,
} from '../../services/hive/HiveService.js';
import {
  getHiveHubDir,
  getHubInfoPath,
  getHubLockPath,
  checkPidLock,
  acquirePidLock,
  releasePidLock,
} from '../../services/hive/hivePaths.js';
import {
  hiveAddress,
  urlTokenOf,
  preferLocalHiveUrl,
} from '../../services/hive/hivePolicy.js';
import {
  isHiveProcessing,
  pushHiveToCliDisplay,
} from '../../services/hive/HiveBridge.js';
import { readJsonFile, writeJsonFile } from '../../services/hive/HiveStore.js';
import type { HiveHubHandle } from '../../services/hive/HiveHub.js';
import { HiveExposure } from '../../services/hive/HiveExposure.js';
import { label } from '../../services/hive/hiveDirectory.js';
import type { TrustLevel, HubInfoFile } from '../../services/hive/types.js';
import { HIVE_HUB_BASE_PORT } from '../../services/hive/types.js';
import {
  makeStrongPassphrase,
  shortHash,
} from '../../services/hive/HiveCrypto.js';
import {
  type ShimConnection,
  runningLocalHive,
  discoverLocalHive,
  formatDiscovery,
  peekJsonlPending,
} from '../../services/hive/hiveShim.js';

// -------------------------------------------------------------------
// Module state + single-instance lock
// -------------------------------------------------------------------

let activeHub: HiveHubHandle | undefined;
let exposure: HiveExposure | undefined;
let starting: Promise<void> | undefined;

// Two PID-file locks:
//  - INSTANCE lock (per instance key): prevents two processes sharing the same
//    hive identity + queue files. Different instances (different cwd, or
//    AUDITARIA_HIVE_INSTANCE) are independent — many peers per machine are fine.
//  - HUB lock (machine-wide): only one node hosts the relay at a time.
function getInstanceLockPath(): string {
  return path.join(getHiveInstanceDir(), 'instance.lock');
}

// Lock primitives live in hivePaths.ts (shared with the hive-mcp shim).
const checkLock = (): number | undefined => checkPidLock(getInstanceLockPath());
const acquireFileLock = (): boolean => acquirePidLock(getInstanceLockPath());
function releaseFileLock(): void {
  releasePidLock(getInstanceLockPath());
}

function msg(
  messageType: 'info' | 'error',
  content: string,
): SlashCommandActionReturn {
  return { type: 'message', messageType, content };
}

function getConfig(context: CommandContext): Config | undefined {
  return context.services.agentContext?.config;
}

function composeInvite(baseUrl: string, passphrase: string, token?: string) {
  return `/hive join ${baseUrl}#${passphrase}${token ? `.${token}` : ''}`;
}

// -------------------------------------------------------------------
// Start / join internals (shared with autoconnect)
// -------------------------------------------------------------------

/** Publish loopback immediately. Never re-open Internet access on launch. */
let automatic = false;
function startHubOnly(): Promise<void> {
  if (starting) return starting;
  starting = startLocalHub().finally(() => {
    starting = undefined;
  });
  return starting;
}

async function startLocalHub(): Promise<void> {
  const saved = loadHiveConfig();
  // The relay belongs to this machine. Hosting from a different project
  // must never reuse an unrelated remote hive's password or rotate ours.
  const hostPath = path.join(getHiveHubDir(), 'host.json');
  const host = readJsonFile<{
    passphrase?: string;
    trustPolicy?: typeof saved.trustPolicy;
    env?: boolean;
  }>(hostPath);
  const previous = readJsonFile<{ urlToken: string }>(
    path.join(getHiveHubDir(), 'hub.json'),
  );
  const sameHub =
    !!previous && !!saved.url && urlTokenOf(saved.url) === previous.urlToken;
  if (saved.url && !sameHub && hasPendingMail())
    throw new Error(
      'Drain pending mail before hosting a different hive or use a separate instance.',
    );
  const envPass = process.env['AUDITARIA_HIVE_PASSPHRASE'];
  if (host?.env && !envPass)
    throw new Error(
      'Restore AUDITARIA_HIVE_PASSPHRASE before restarting this relay.',
    );
  const passphrase =
    envPass ||
    host?.passphrase ||
    (sameHub ? saved.passphrase : undefined) ||
    makeStrongPassphrase();
  saved.trustPolicy = host?.trustPolicy ?? saved.trustPolicy ?? 'open';
  if (!process.env['AUDITARIA_HIVE_PASSPHRASE']) saved.passphrase = passphrase;
  else delete saved.passphrase;
  const { startHiveHub } = await import('../../services/hive/HiveHub.js');
  const hub = await startHiveHub({
    passphrase,
    port: saved.hub?.port ?? HIVE_HUB_BASE_PORT,
    trustPolicy: saved.trustPolicy ?? 'open',
    control: async (action, policy) => {
      await controlHive(action, policy);
    },
  });
  activeHub = hub;
  writeJsonFile(hostPath, {
    passphrase: saved.passphrase,
    trustPolicy: saved.trustPolicy,
    env: !!envPass,
  });
  const loopbackUrl = 'http://127.0.0.1:' + hub.port + '/' + hub.urlToken;
  const startedAt = Date.now();
  const publish = (url = loopbackUrl) =>
    writeJsonFile(getHubInfoPath(), {
      url,
      loopbackUrl,
      urlToken: hub.urlToken,
      port: hub.port,
      pid: process.pid,
      automatic,
      startedAt,
      relayFingerprint: hub.hubFingerprint,
    } satisfies HubInfoFile);
  saved.url = loopbackUrl;
  saved.relayFingerprint = hub.hubFingerprint;
  saved.hub = { port: hub.port };
  saved.autoconnect = true;
  saved.joined ??= false;
  saveHiveConfig(saved);
  publish();
  exposure = new HiveExposure(hub, (url, error) => {
    try {
      publish(url);
    } catch {
      pushHiveToCliDisplay({
        type: 'error',
        text: 'Could not update Hive discovery. Check local storage.',
      });
    }
    if (error)
      pushHiveToCliDisplay({
        type: 'error',
        text: 'Hive is local only. ' + error,
      });
    if (url)
      pushHiveToCliDisplay({
        type: 'info',
        text: 'Public Hive route verified. Run /hive invite for a single-use consult invite, or /hive invite --full for a trusted machine. Use /hive unexpose to disconnect remote peers.',
      });
  });
}

/**
 * Prefer this machine's loopback address for a URL that points at the LOCAL
 * hub (token-matched via hub-info.json) — no tunnel hairpin, immune to
 * quick-tunnel rotation. Any other URL passes through unchanged.
 */
function preferLocalUrl(url: string): string {
  return preferLocalHiveUrl(url, readJsonFile<HubInfoFile>(getHubInfoPath()));
}

async function joinHive(
  config: Config,
  invite: {
    url: string;
    passphrase: string;
    inviteToken?: string;
    persistPassphrase?: boolean;
    relayFingerprint?: string;
  },
  extras?: {
    nickname?: string;
    description?: string;
    project?: string;
    role?: string;
  },
): Promise<HiveService> {
  const saved = loadHiveConfig();
  const sameRelay =
    saved.url && urlTokenOf(saved.url) === urlTokenOf(invite.url);
  if (!sameRelay && invite.passphrase !== effectivePassphrase(saved))
    delete saved.relayFingerprint;
  if (invite.relayFingerprint && !saved.relayFingerprint)
    saved.relayFingerprint = invite.relayFingerprint;
  saved.url = invite.url;
  if (
    !process.env['AUDITARIA_HIVE_PASSPHRASE'] &&
    invite.persistPassphrase !== false
  ) {
    saved.passphrase = invite.passphrase;
  } else {
    delete saved.passphrase;
  }
  if (extras?.project) saved.project = label(extras.project);
  if (extras?.role) saved.role = label(extras.role);
  if (extras?.nickname) saved.nickname = extras.nickname;
  if (extras?.description) saved.selfDescription = extras.description;
  // Connecting (explicitly, or via autoconnect which only runs when already
  // enabled) means we want this hive back next launch.
  saved.autoconnect = true;
  saved.joined = true; // participation is explicit — set by join, not by start
  if (!activeHub) delete saved.hub; // hosting elsewhere → plain peer now
  // Persist the candidate only after successful authentication.
  const service = new HiveService(config, {
    candidate: saved,
    url: invite.url,
    passphrase: invite.passphrase,
    inviteToken: invite.inviteToken,
    nickname: extras?.nickname,
    description: extras?.description,
  });
  service.start();
  setActiveHiveService(service);
  return service;
}

// -------------------------------------------------------------------
// Subcommand actions
// -------------------------------------------------------------------

async function startAction(): Promise<SlashCommandActionReturn> {
  if (activeHub || starting)
    return msg(
      'info',
      'Hive is already hosting or starting. Use /hive join to participate.',
    );
  if (getActiveHiveService())
    return msg('error', 'Leave your current hive before hosting.');
  if (!acquirePidLock(getHubLockPath()))
    return msg('error', 'A hub is already running or locked. Use /hive join.');
  const holder = checkLock();
  if (holder && holder !== process.pid) {
    releasePidLock(getHubLockPath());
    return msg(
      'error',
      'Another session holds this identity. Use a separate AUDITARIA_HIVE_INSTANCE.',
    );
  }
  try {
    await startHubOnly();
    return msg(
      'info',
      'Local Hive is ready. Keep this host unjoined for relay-only use. Independent agents should check hive_status and use hive_join_local on the same server with their nickname, shared project and role. /hive join enrolls this host. /hive expose enables remote access.',
    );
  } catch (e) {
    await teardown();
    releasePidLock(getHubLockPath());
    return msg(
      'error',
      'Could not start Hive: ' + (e instanceof Error ? e.message : String(e)),
    );
  }
}

// Narrow web/host API. Do not accept arbitrary slash commands or return
// credentials in the dashboard, including previously minted invites.
let managing = false;
export function hiveOverview() {
  const hub = activeHub;
  const pid = checkPidLock(getHubLockPath());
  return {
    hosting: !!hub,
    busy: !!starting || managing,
    elsewhere: !!pid && pid !== process.pid,
    joined: !!getActiveHiveService(),
    port: hub?.port,
    connection: exposure?.url
      ? 'public'
      : exposure?.opening
        ? 'opening'
        : 'local',
    error: exposure?.lastError,
    progress: exposure?.progress,
    ...hub?.inspect(),
    activity: hub?.activity.summary(),
    peers:
      hub
        ?.listRoster()
        .map(
          ({
            card,
            online,
            trust,
            queued,
            temporary,
            authority,
            sponsoredBy,
            remote,
          }) => ({
            authority,
            sponsoredBy,
            remote,
            clientKind: card.clientKind,
            id: card.nodeId,
            nickname: card.nickname,
            project: card.project,
            role: card.role,
            provider: card.provider,
            machine: card.machine,
            status: card.status,
            online,
            trust,
            queued,
            temporary: !!temporary,
          }),
        ) ?? [],
  };
}

// Keep message content out of the routine host snapshot.
export function readHiveActivity(epoch: string, after: number) {
  if (!activeHub) throw new Error('The Hive host is offline.');
  return activeHub.activity.read(epoch, after);
}

export async function controlHive(
  action: string,
  id = '',
  full = false,
  local = false,
) {
  if (managing || starting)
    throw new Error('Hive is busy. Refresh in a moment.');
  managing = true;
  try {
    if (action === 'start') {
      const result = await startAction();
      if (result.type === 'message' && result.messageType === 'error')
        throw new Error(result.content);
      return;
    }
    const hub = activeHub;
    if (!hub)
      throw new Error(
        'Open the web console of the Auditaria instance hosting this Hive.',
      );
    switch (action) {
      case 'stop':
        await stopAction();
        saveHiveConfig({ ...loadHiveConfig(), autoconnect: false });
        break;
      case 'history-mode':
        if (id !== 'session' && id !== 'saved' && id !== 'off')
          throw new Error('Unknown history setting.');
        hub.activity.configure(id);
        break;
      case 'clear-history':
        hub.activity.clear();
        break;
      case 'policy': {
        if (id !== 'open' && id !== 'manual' && id !== 'invite')
          throw new Error('Unknown local enrollment policy.');
        const hostPath = path.join(getHiveHubDir(), 'host.json');
        const host = readJsonFile<Record<string, unknown>>(hostPath);
        if (!host) throw new Error('Host configuration unavailable.');
        writeJsonFile(hostPath, { ...host, trustPolicy: id });
        hub.setLocalPolicy(id);
        saveHiveConfig({ ...loadHiveConfig(), trustPolicy: id });
        break;
      }
      case 'pause':
      case 'resume':
        hub.setPaused(action === 'pause');
        break;
      case 'expose':
        await exposeAction();
        break;
      case 'unexpose':
        await unexposeAction();
        break;
      case 'invite': {
        const pass = effectivePassphrase(loadHiveConfig());
        const base = local
          ? 'http://127.0.0.1:' + hub.port + '/' + hub.urlToken
          : exposure?.url;
        if (!pass || !base)
          throw new Error(
            'Wait for a verified public route or choose local enrollment.',
          );
        const token = hub.mintInvite(full ? 'full' : 'consult', local);
        return {
          id: shortHash(token, 16),
          line: composeInvite(base, pass, token),
        };
      }
      case 'revoke':
        hub.revokeInvite(id);
        break;
      case 'grant-coordinator':
        hub.delegate(id, 'coordinator');
        break;
      case 'grant-admin':
        hub.delegate(id, 'administrator');
        break;
      case 'revoke-role':
        hub.delegate(id);
        break;
      case 'trust':
      case 'untrust':
      case 'remove':
        hub.managePeer(action, id);
        break;
      default:
        throw new Error('Unknown Hive control.');
    }
  } finally {
    managing = false;
  }
}

async function exposeAction(): Promise<SlashCommandActionReturn> {
  if (!exposure) return msg('error', 'Run /hive start on the host first.');
  if (exposure.url) return msg('info', 'Already exposed. Use /hive invite.');
  if (exposure.opening) return msg('info', 'Verifying the public route.');
  void exposure.open();
  return msg(
    'info',
    'Opening and verifying a temporary Hive tunnel. Local peers stay connected.',
  );
}

async function pauseAction(pause: boolean) {
  try {
    await controlHive(pause ? 'pause' : 'resume');
    return msg(
      'info',
      pause
        ? 'Relay paused. Mail queues and leases still expire. Running jobs continue.'
        : 'Relay resumed.',
    );
  } catch (e) {
    return msg('error', e instanceof Error ? e.message : String(e));
  }
}

async function unexposeAction(): Promise<SlashCommandActionReturn> {
  if (!exposure)
    return msg('error', 'Run /hive unexpose on the hosting session.');
  exposure.close();
  return msg('info', 'Hive is local only. Remote connections closed.');
}

async function joinAction(
  context: CommandContext,
  args: string,
): Promise<void | SlashCommandActionReturn> {
  const config = getConfig(context);
  if (!config) return msg('error', 'Config not available yet.');
  return joinWithConfig(config, args);
}

function hasPendingMail() {
  return ['outbox.jsonl', 'inbox.jsonl', 'dlq.jsonl'].some(
    (file) => peekJsonlPending(path.join(getHiveInstanceDir(), file)).count > 0,
  );
}

async function joinWithConfig(
  config: Config,
  args: string,
  extras?: {
    nickname?: string;
    description?: string;
    project?: string;
    role?: string;
    hive?: string;
  },
): Promise<SlashCommandActionReturn> {
  if (starting) await starting;
  const saved = loadHiveConfig();
  const savedPass = effectivePassphrase(saved);
  let invite:
    | (NonNullable<ReturnType<typeof parseInvite>> & {
        persistPassphrase?: boolean;
        relayFingerprint?: string;
      })
    | undefined = parseInvite(args);
  // No-argument form: join the saved/local hive — the natural follow-up to
  // /hive start on this machine (start hosts, join participates). Prefers
  // the loopback address when the URL points at this machine's own hub.
  if (!invite && !args.trim()) {
    if (extras?.hive) {
      invite = discoverLocalHive(undefined, undefined, extras.hive);
      if (!invite) return msg('error', formatDiscovery());
    } else if (saved.url && savedPass) {
      invite = { url: preferLocalUrl(saved.url), passphrase: savedPass };
    } else {
      invite = discoverLocalHive();
      if (!invite)
        return msg(
          'error',
          'No saved hive on this machine. Usage: /hive join <url>#<passphrase>[.<token>]\n' +
            '(On the hub machine, /hive start first — then a bare /hive join works.)',
        );
    }
  }
  // URL-only form: an enrolled peer can re-point at the hive's NEW address
  // (quick-tunnel hostnames rotate on every hub restart) with just
  // "/hive join <url>" — the saved passphrase is reused.
  if (!invite && savedPass) {
    const bare = args
      .trim()
      .replace(/^\/hive\s+join\s+/i, '')
      .replace(/\/+$/, '');
    if (hiveAddress(bare)) {
      invite = { url: bare, passphrase: savedPass };
    }
  }
  if (!invite) {
    return msg(
      'error',
      'Could not parse the invite. Expected: /hive join <url>#<passphrase>[.<token>]' +
        (savedPass
          ? '\nAlready enrolled here — a bare "/hive join" (or with just the url) also works (reuses saved credentials).'
          : ''),
    );
  }
  if (
    activeHub &&
    (urlTokenOf(invite.url) !== activeHub.urlToken ||
      invite.passphrase !== savedPass)
  )
    return msg(
      'error',
      'This session hosts a different hive. Join from another instance.',
    );
  if (
    saved.url &&
    urlTokenOf(saved.url) !== urlTokenOf(invite.url) &&
    hasPendingMail()
  )
    return msg(
      'error',
      'Pending mail belongs to another hive. Use a separate instance or drain the queues first.',
    );
  const samePass = !!savedPass && invite.passphrase === savedPass;
  let active = getActiveHiveService();
  // A failed first enrollment has no pinned membership to preserve. Let the
  // agent correct its invite without requiring a manual /hive leave.
  if (
    active &&
    !activeHub &&
    (!saved.relayFingerprint || active.getConnectionState() === 'stopped') &&
    active.getConnectionState() !== 'online'
  ) {
    await active.stop();
    setActiveHiveService(undefined);
    active = undefined;
  }
  if (active) {
    if (!samePass) {
      return msg(
        'error',
        'This node is already connected to a different hive. Use /hive leave before switching hives.',
      );
    }
    if (activeHub) {
      return msg(
        'info',
        'Already hosting and joined. ' +
          'Use /hive invite to mint invites, or /hive leave first to join a different hive.',
      );
    }
    if (isHiveProcessing())
      return msg(
        'error',
        'Wait for the current Hive turn to finish before changing its connection.',
      );
    // Same passphrase → same hive at a new address (hub restart rotated the
    // tunnel URL). Re-point in place: swap the connection but keep the
    // instance lock, identity, trust, queues AND the relay-fingerprint pin —
    // the pin then cryptographically verifies it IS the same hub.
    await active.stop().catch(() => {});
    setActiveHiveService(undefined);
    try {
      invite.url = preferLocalUrl(invite.url);
      const service = await joinHive(config, invite, extras);

      return msg(
        'info',
        `Hive address updated — reconnecting to ${invite.url} as "${service.getNickname()}" (identity and queues kept).`,
      );
    } catch (e) {
      await teardown();
      releaseFileLock();
      return msg(
        'error',
        `Failed to re-point: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  if (!acquireFileLock()) {
    return msg(
      'error',
      `Another Auditaria session (PID ${checkLock()}) is using this Hive identity. Start from a different directory or set a distinct AUDITARIA_HIVE_INSTANCE for each session.`,
    );
  }
  try {
    invite.url = preferLocalUrl(invite.url);
    const service = await joinHive(config, invite, extras);

    return msg(
      'info',
      `Joining the hive at ${invite.url} — connection runs in the background.\n` +
        `You will appear as "${service.getNickname()}" once connected. Watch for the "hive: connected" line; /hive status shows the roster.`,
    );
  } catch (e) {
    // joinHive may have partially started a service (timers/WS/registered
    // transport) before throwing — tear it down before freeing the lock.
    await teardown();
    releaseFileLock();
    return msg(
      'error',
      `Failed to join: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

async function inviteAction(
  _context: CommandContext,
  args: string,
): Promise<void | SlashCommandActionReturn> {
  const service = getActiveHiveService();
  // Minting works joined OR hub-only (the hub mints directly).
  if (!service && !activeHub) {
    return msg(
      'error',
      'The hive is not running. /hive start or /hive join first.',
    );
  }
  const wantsConsult = /(^|\s)--consult(\s|$)/.test(args);
  const wantsMcp = /(^|\s)--mcp(\s|$)/.test(args);
  const local = /(^|\s)--local(\s|$)/.test(args);
  const full = /(^|\s)--full(\s|$)/.test(args);
  const trust: TrustLevel =
    wantsConsult || wantsMcp || !full ? 'consult' : 'full';

  const saved = loadHiveConfig();
  const passphrase = effectivePassphrase(saved);
  const info = readJsonFile<HubInfoFile>(getHubInfoPath());
  const matching =
    !!info?.urlToken && !!saved.url && urlTokenOf(saved.url) === info.urlToken;
  const baseUrl = activeHub
    ? local
      ? saved.url
      : exposure?.url
    : matching
      ? local
        ? info?.loopbackUrl
        : info?.url
      : saved.url;
  if (!baseUrl || (!local && !/^https:|^wss:/.test(baseUrl)))
    return msg(
      'error',
      'No public Hive route. Run /hive expose on the host, or use hive_join_local here.',
    );
  if (local && !matching)
    return msg('error', 'Run /hive invite --local on the hub machine.');
  if (!passphrase || !baseUrl) {
    return msg('error', 'Hive credentials not available — re-join the hive.');
  }

  let token: string;
  if (activeHub) {
    token = activeHub.mintInvite(trust, local);
  } else if (!service) {
    return msg('error', 'The hive is not running.');
  } else {
    try {
      const res = await serviceAdmin(service, 'invite', {
        trust,
        localOnly: local,
      });
      if (!local && res['localOnly'])
        throw new Error(
          'Remote invitations require a local administrator or the host.',
        );
      token = String(res['token'] ?? '');
      if (!token)
        return msg('error', 'The relay did not return an invite token.');
    } catch (e) {
      return msg(
        'error',
        `Could not mint an invite: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  const inviteLine = composeInvite(baseUrl, passphrase, token);
  let content =
    (local ? 'Same machine only. ' : 'Remote. ') +
    `Invite (single-use, ${trust === 'full' ? 'full trust' : 'consult — state-changing tools gated'}, 24h):\n` +
    `  ${inviteLine}`;
  if (wantsMcp) {
    content +=
      `\n\nForeign CLI setup (hive-mcp shim — hive_connect / hive_send / hive_check / blocking hive_wait):\n` +
      `  1) Register once, NO arguments needed (works for every project after that):\n` +
      `       Claude Code:  claude mcp add --scope user hive -- node <auditaria>/bundle/hive-mcp.js\n` +
      `       Codex:        same command under [mcp_servers.hive] in config.toml, plus tool_timeout_sec = 86400\n` +
      `       Gemini CLI:   settings.json mcpServers entry with "timeout": 86400000\n` +
      `       Copilot CLI:  works with hive_check only (60s tool cap — no hive_wait parking)\n` +
      `  2) On THIS machine: just ask the agent to "join the hive" — it calls hive_join_local,\n` +
      `     which discovers the local hive automatically (no invite/passphrase to paste).\n` +
      `     On OTHER machines: paste the invite line above into the agent's chat (hive_connect).\n` +
      `     Credentials persist per project directory (each directory = its own hive peer;\n` +
      `     future sessions reconnect automatically).\n` +
      `  Note: an agent session already running when the MCP server is added must be RESTARTED\n` +
      `  to see the hive tools. The HTTP /mcp bridge also gives each caller its own inbox.\n` +
      `  One-shot hook nudge ("you have mail"): node <auditaria>/bundle/hive-mcp.js --check`;
  }
  return msg('info', content);
}

/** Run a hive-wide admin op through the active service. */
async function serviceAdmin(
  service: HiveService,
  op: 'trust' | 'untrust' | 'remove' | 'invite',
  fields: { nickname?: string; trust?: TrustLevel; localOnly?: boolean } = {},
): Promise<Record<string, unknown>> {
  return service.admin(op, fields);
}

async function statusAction(): Promise<void | SlashCommandActionReturn> {
  const service = getActiveHiveService();
  const saved = loadHiveConfig();
  const hubLine = activeHub
    ? 'Hub on 127.0.0.1:' +
      activeHub.port +
      (activeHub.inspect().paused ? ' (paused)' : '') +
      ' · ' +
      (exposure?.url
        ? 'public route verified, use /hive invite'
        : exposure?.opening
          ? (exposure.progress ?? 'opening tunnel')
          : 'local only') +
      '\n'
    : '';
  if (!service) {
    if (!activeHub) return msg('info', 'Hive is stopped. ' + formatDiscovery());
    const roster = activeHub.listRoster();
    return msg(
      'info',
      hubLine +
        'Hosting only. Use /hive join to participate.\n' +
        roster
          .map(({ card, online, trust, queued }) =>
            [
              card.nickname,
              card.project,
              card.role,
              online ? 'online' : 'offline',
              trust,
              queued + ' queued',
            ]
              .filter(Boolean)
              .join(' · '),
          )
          .join('\n'),
    );
  }
  const roster = await service.status({});
  // AUDITARIA_HIVE_FEATURE: surface delivery posture + unread for the human.
  const deliveryMode = service.getDeliveryMode();
  const modeLine = `Mode: ${saved.mode ?? 'main'} | delivery: ${deliveryMode} (${service.getUnreadCount()} unread) | trust policy: ${saved.trustPolicy ?? 'open'}\n`;
  return msg('info', hubLine + modeLine + roster);
}

async function sendAction(
  _context: CommandContext,
  args: string,
): Promise<void | SlashCommandActionReturn> {
  const service = getActiveHiveService();
  if (!service) return msg('error', 'The hive is not running.');
  const trimmed = args.trim();
  const spaceIdx = trimmed.indexOf(' ');
  if (spaceIdx <= 0) {
    return msg('error', 'Usage: /hive send <nickname|*> <message>');
  }
  const to = trimmed.slice(0, spaceIdx);
  const body = trimmed.slice(spaceIdx + 1).trim();
  if (!body) return msg('error', 'Usage: /hive send <nickname|*> <message>');
  try {
    const result = await service.sendMessage({ to, body, kind: 'chat' });
    const states = Object.values(result.states);
    const summary =
      to === '*'
        ? `broadcast to ${states.length} peer(s)`
        : String(states[0] ?? 'sent');
    return msg(
      'info',
      `[Hive] you → ${to}: ${summary} (thread ${result.thread})`,
    );
  } catch (e) {
    return msg('error', e instanceof Error ? e.message : String(e));
  }
}

async function describeAction(
  _context: CommandContext,
  args: string,
): Promise<void | SlashCommandActionReturn> {
  const service = getActiveHiveService();
  if (!service) return msg('error', 'The hive is not running.');
  const desc = args.trim();
  if (!desc) {
    return msg(
      'error',
      'Usage: /hive describe <1–2 sentence self-description>',
    );
  }
  await service.status({ update_description: desc });
  return msg(
    'info',
    "Self-description updated (visible in every peer's roster).",
  );
}

async function modeAction(
  _context: CommandContext,
  args: string,
): Promise<void | SlashCommandActionReturn> {
  const value = args.trim();
  if (value !== 'main' && value !== 'approve') {
    const saved = loadHiveConfig();
    return msg(
      'info',
      `Current mode: ${saved.mode ?? 'main'}\n` +
        'Usage: /hive mode <main|approve>\n' +
        '  main    — hive messages are handed to the model at turn boundaries, hands-free\n' +
        '  approve — each inbound message waits for /hive deliver',
    );
  }
  const service = getActiveHiveService();
  if (service) service.setApprovalMode(value);
  else saveHiveConfig({ ...loadHiveConfig(), mode: value });
  return msg('info', `Hive delivery mode set to "${value}".`);
}

// AUDITARIA_HIVE_FEATURE_START
async function deliveryAction(
  context: CommandContext,
  args: string,
): Promise<void | SlashCommandActionReturn> {
  const value = args.trim().toLowerCase();
  const service = getActiveHiveService();
  if (value !== 'auto' && value !== 'manual') {
    const current =
      service?.getDeliveryMode() ?? loadHiveConfig().delivery ?? 'auto';
    return msg(
      'info',
      `Current delivery: ${current}\n` +
        'Usage: /hive delivery <auto|manual>\n' +
        '  auto   — peer messages are auto-pushed to the model at turn boundaries (default)\n' +
        '  manual — messages wait in the inbox; the model/user pulls them with hive_check',
    );
  }
  if (!service) {
    const saved = loadHiveConfig();
    saved.delivery = value;
    saveHiveConfig(saved);
    return msg(
      'info',
      `Delivery mode saved as "${value}" (applies when the hive next starts).`,
    );
  }
  service.setDeliveryMode(value);
  const unread = service.getUnreadCount();
  // Human-facing confirmation (UI only).
  context.ui.addItem(
    {
      type: 'info',
      text: `[Hive] delivery set to ${value}${value === 'manual' && unread > 0 ? ` (${unread} unread waiting)` : ''}.`,
    },
    Date.now(),
  );
  // Push the instruction to the HEADLESS session AI as a real turn. The turn
  // is intentional (the AI must know the mode AND act on it: set up polling in
  // manual, tear it down in auto) — but its reply is constrained to one
  // sentence so the switch doesn't trigger an open-ended conversational
  // response ("what would you like to work on?").
  const aiInstruction =
    value === 'manual'
      ? `[Hive delivery mode changed by the user — not a task request.] Automatic hive push is now OFF — peer messages will NOT be delivered to you automatically. To receive them you must actively check: call hive_check to pull pending messages, or (foreign shim) hive_wait to park and monitor. If you are coordinating with peers right now, set up a monitoring pattern (e.g. a periodic hive_check).${unread > 0 ? ` ${unread} message(s) are already waiting — call hive_check now.` : ''} Then acknowledge in ONE short sentence stating the new mode and what (if anything) you set up. Do not ask the user anything.`
      : `[Hive delivery mode changed by the user — not a task request.] Automatic hive push is ON again — peer messages arrive automatically at the start of your next turn. If you previously set up a hive polling pattern (a cron/loop calling hive_check), tear it down now — it is no longer needed. Then acknowledge in ONE short sentence. Do not ask the user anything.`;
  return { type: 'submit_prompt', content: aiInstruction };
}
// AUDITARIA_HIVE_FEATURE_END

async function deliverAction(): Promise<void | SlashCommandActionReturn> {
  const service = getActiveHiveService();
  if (!service) return msg('error', 'The hive is not running.');
  const pending = service.getUnreadCount();
  if (pending === 0) return msg('info', 'No hive messages waiting.');
  service.approveDelivery(pending);
  return msg(
    'info',
    `Delivering ${pending} pending message(s) to the model at the next turn boundary.`,
  );
}

function makeTrustAction(op: 'trust' | 'untrust' | 'remove') {
  return async (
    _context: CommandContext,
    args: string,
  ): Promise<void | SlashCommandActionReturn> => {
    const service = getActiveHiveService();
    if (!service && !activeHub) return msg('error', 'The hive is not running.');
    const nickname = args.trim();
    if (!nickname) return msg('error', `Usage: /hive ${op} <nickname>`);
    try {
      if (activeHub) {
        const entry = activeHub
          .listRoster()
          .find(({ card }) => card.nickname === nickname);
        if (!entry) throw new Error('Unknown peer.');
        activeHub.managePeer(op, entry.card.nodeId);
      } else if (service) await serviceAdmin(service, op, { nickname });
      const text =
        op === 'trust'
          ? `${nickname} is now trusted hive-wide (state-changing tools run hands-free for it).`
          : op === 'untrust'
            ? `${nickname} is now consult-level hive-wide (state-changing tools are declined).`
            : `${nickname}'s key is now blocked — it can't reconnect with that identity.\n` +
              `IMPORTANT: this does NOT revoke the passphrase. Under the default 'open' policy a machine that still holds the ` +
              `hive passphrase can re-enroll with a fresh key. To fully lock out a lost/compromised machine, rotate the ` +
              `passphrase (set AUDITARIA_HIVE_PASSPHRASE on the hub and re-invite your machines).`;
      return msg('info', text);
    } catch (e) {
      return msg('error', e instanceof Error ? e.message : String(e));
    }
  };
}

async function leaveAction(): Promise<void | SlashCommandActionReturn> {
  const service = getActiveHiveService();
  if (!service && !activeHub) return msg('info', 'The hive is not running.');
  if (service) {
    await service.stop();
    setActiveHiveService(undefined);
  }
  const saved = loadHiveConfig();
  saved.autoconnect = !!activeHub;
  saved.joined = false;
  saveHiveConfig(saved);
  releaseFileLock();
  return msg(
    'info',
    activeHub
      ? 'Left as a peer. Hub still running. /hive stop shuts it down.'
      : 'Left the hive (autoconnect disabled). Identity and queues are kept — /hive join or /hive start reconnects.',
  );
}

async function stopAction(): Promise<void | SlashCommandActionReturn> {
  if (!getActiveHiveService() && !activeHub && !starting) {
    return msg('info', 'The hive is not running.');
  }
  await teardown();
  releaseFileLock();
  return msg(
    'info',
    'Hive stopped. Queued messages are safe on disk; autoconnect will bring it back next launch (or /hive leave to disable).',
  );
}

/** Delete this instance's durable queue files (inbox/outbox/dlq/seen/processed). */
function purgeInstanceQueues(): void {
  const dir = getHiveInstanceDir();
  for (const f of [
    'inbox.jsonl',
    'outbox.jsonl',
    'failed-sends.jsonl',
    'dlq.jsonl',
    'seen.jsonl',
    'processed.jsonl',
  ]) {
    try {
      fs.rmSync(path.join(dir, f), { force: true });
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Destroy the current hive and start clean. Two-step (destructive): a bare
 * "/hive reset" explains and requires "/hive reset confirm" to proceed.
 * Deletes the machine's hub state (new url token + relay key + passphrase on
 * the next /hive start = a genuinely NEW hive that old peers can't rejoin),
 * clears this instance's hive membership, and purges its queues. "--hard"
 * also regenerates this node's identity (new nodeId/nickname).
 */
async function resetAction(
  _context: CommandContext,
  args: string,
): Promise<void | SlashCommandActionReturn> {
  const arg = args.trim();
  const confirmed = /^confirm\b/.test(arg);
  const hard = /(^|\s)(--hard|hard)(\s|$)/.test(arg);
  if (!confirmed) {
    return msg(
      'info',
      'This DESTROYS the current hive and starts clean. It will:\n' +
        '  • stop the hive and delete this machine’s hub state (new URL token, relay key and passphrase next time)\n' +
        '  • forget this hive on this instance and purge its message queues (inbox/outbox/dead-letter)\n' +
        '  • old peers can NOT rejoin the new hive (new fingerprint) — they must be re-invited\n\n' +
        'To proceed: /hive reset confirm   (keeps this node’s identity/nickname)\n' +
        'Full wipe:  /hive reset confirm --hard   (also a new identity)\n' +
        'Then /hive start to create the brand-new hive.',
    );
  }
  if (
    (checkLock() ?? process.pid) !== process.pid ||
    (checkPidLock(getHubLockPath()) ?? process.pid) !== process.pid
  )
    return msg(
      'error',
      'Another session is using this hive. Reset from the host after stopping other sessions.',
    );
  // Stop everything and release both locks.
  await teardown();
  releasePidLock(getHubLockPath());
  releaseFileLock();
  // Delete the machine-wide hub state (identity of the hive lives here).
  try {
    fs.rmSync(getHiveHubDir(), { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
  // And the hub-info discovery file — its urlToken belongs to the dead hive.
  try {
    fs.rmSync(getHubInfoPath(), { force: true });
  } catch {
    /* best-effort */
  }
  // Forget this hive on this instance; purge its queues.
  const saved = loadHiveConfig();
  delete saved.url;
  delete saved.passphrase;
  delete saved.relayFingerprint;
  delete saved.hub;
  saved.autoconnect = false;
  saved.joined = false;
  if (hard) {
    delete saved.nodeId;
    delete saved.nodePublicKeyPem;
    delete saved.nodePrivateKeyPem;
    delete saved.nickname;
    delete saved.selfDescription;
  }
  saveHiveConfig(saved);
  purgeInstanceQueues();
  return msg(
    'info',
    `Hive reset${hard ? ' (hard — new identity)' : ''}. Everything from the old hive is gone.\n` +
      'Run /hive start for a brand-new hive, or /hive join <invite> to join a different one.',
  );
}

// AUDITARIA_HIVE_FEATURE: human view of the hive's shared objects.
async function objectsAction(): Promise<void | SlashCommandActionReturn> {
  const service = getActiveHiveService();
  if (!service) {
    return msg(
      'error',
      'Not joined to a hive — objects are read through your peer connection. /hive join first.',
    );
  }
  try {
    return msg('info', await service.object({ action: 'list' }));
  } catch (e) {
    return msg('error', e instanceof Error ? e.message : String(e));
  }
}

async function teardown(): Promise<void> {
  await starting?.catch(() => {});
  const service = getActiveHiveService();
  if (service) {
    await service.stop().catch(() => {});
    setActiveHiveService(undefined);
  }
  exposure?.close();
  exposure = undefined;
  if (activeHub) {
    await activeHub.close().catch(() => {});
    activeHub = undefined;
    try {
      fs.rmSync(getHubInfoPath(), { force: true });
    } catch {
      /* best effort */
    }
    // We hosted the relay — free the machine-wide hub lock so another node
    // can host next (no-op if we didn't hold it).
    releasePidLock(getHubLockPath());
  }
}

async function defaultAction(
  _context: CommandContext,
  _args: string,
): Promise<void | SlashCommandActionReturn> {
  const running = !!getActiveHiveService() || !!activeHub;
  return msg(
    'info',
    'Auditaria Hive — hands-free messaging between your own agent instances\n\n' +
      'Usage:\n' +
      '  /hive start                     Host a local hub (no tunnel)\n  /hive expose | unexpose          Open or close remote access\n' +
      '  /hive join [invite]             Enroll this Auditaria node. External agents use hive_join_local on their own server.\n' +
      '  /hive invite [--full|--mcp|--local] Mint an invite (default consult)\n' +
      '  /hive status                    Roster, queues, connection state\n' +
      '  /hive send <nick|*> <message>   Message a peer; * = hive-wide chat\n' +
      '  /hive objects                   List shared hive objects (resources, checklists, roadmaps)\n' +
      '  /hive describe <text>           Set your roster self-description\n' +
      '  /hive failed [message_id]        Review failed host deliveries without retrying\n' +
      '  /hive mode <main|approve>       Hands-free delivery vs per-message approval\n' +
      // AUDITARIA_HIVE_FEATURE
      '  /hive delivery <auto|manual>    Auto-push peer messages, or hold them for hive_check\n' +
      '  /hive deliver                   Hand pending messages to the model (approve mode)\n' +
      "  /hive trust|untrust <nick>      Change a peer's trust hive-wide\n" +
      '  /hive remove <nick>             Revoke a node (lost machine)\n' +
      '  /hive leave                     Disconnect and disable autoconnect\n' +
      '  /hive stop                      Stop (autoconnect stays on)\n' +
      '  /hive reset [confirm] [--hard]  Destroy this hive and start clean\n\n' +
      'The agent itself can join with the hive_connect tool (paste an invite in chat) and use hive_send / hive_status / hive_check.\n\n' +
      (running ? 'Hive is currently RUNNING.' : 'Hive is currently STOPPED.'),
  );
}

// -------------------------------------------------------------------
// Autoconnect + cleanup (wired in gemini.tsx)
// -------------------------------------------------------------------

/** Register before joining so the agent can enroll its own Auditaria node. */
export function initializeHiveConnector(config: Config): void {
  let connecting = false;
  registerHiveConnector(
    async (params) => {
      if (connecting)
        throw new Error(
          'A Hive join is already in progress. Check hive_status shortly.',
        );
      connecting = true;
      try {
        const active = getActiveHiveService();
        if (
          active &&
          !params.invite &&
          !params.hive &&
          active.getConnectionState() !== 'stopped'
        ) {
          return await active.connect(params);
        }
        const result = await joinWithConfig(
          config,
          params.invite ?? '',
          params,
        );
        if (result.type === 'message' && result.messageType === 'error') {
          throw new Error(result.content);
        }
        const service = getActiveHiveService();
        if (!service)
          throw new Error('Hive join did not start. Check /hive status.');
        return await service.connect({});
      } finally {
        connecting = false;
      }
    },
    () =>
      'Auditaria host is not participating. A relay can host without joining. Independent sessions should use hive_join_local on their own server.\n' +
      formatDiscovery(),
  );
}

/**
 * Reconnects the saved hive on launch (quiet best-effort, like Telegram
 * autostart). Hub machines restart locally; peers just reconnect.
 */
export async function autoConnectHive(config: Config): Promise<void> {
  if (getActiveHiveService()) return;
  const saved = loadHiveConfig();
  if (saved.autoconnect === false) return;
  const passphrase = effectivePassphrase(saved);
  if (!passphrase) return;
  // Hosting and participating are independent intents: `hub` says re-host
  // the relay; `joined` (grandfathered true when undefined, for configs
  // predating the start/join split) says re-enroll as a peer.
  const wantHub = !!saved.hub && !activeHub;
  const wantJoin = !!saved.url && saved.joined !== false;
  if (!wantHub && !wantJoin) return;
  const gotHubLock = wantHub && acquirePidLock(getHubLockPath());
  if (wantHub && !gotHubLock && !wantJoin) return; // hosted elsewhere already
  if (wantJoin && !acquireFileLock()) {
    if (gotHubLock) releasePidLock(getHubLockPath());
    return;
  }
  try {
    if (gotHubLock) {
      await startHubOnly();
    }
    if (wantJoin) {
      const url = preferLocalUrl(
        gotHubLock ? loadHiveConfig().url! : saved.url!,
      );
      await joinHive(config, { url, passphrase });
    }
  } catch {
    // startHubOnly assigns activeHub before fully up — tear the
    // partial state down (teardown frees the hub lock), then free the
    // instance lock. Otherwise an orphan keeps the port bound.
    await teardown();
    releasePidLock(getHubLockPath()); // in case we failed before activeHub was set
    releaseFileLock();
    // Silent — autoconnect is best-effort; /hive status explains state.
  }
}

/** --hive is a per-launch opt-in. A paired gateway never creates a
 * competing local relay if its remote host is momentarily unreachable. */
export async function initializeAutomaticHive(config: Config): Promise<void> {
  automatic = true;
  if (starting) await starting;
  if (activeHub || getActiveHiveService()) return;
  const saved = loadHiveConfig();
  const remote =
    saved.joined && !saved.hub && saved.url && /^(https|wss):/.test(saved.url);
  if (remote && saved.autoconnect === false)
    throw new Error(
      'Remote membership is stopped. Rejoin explicitly or use a separate instance for local hosting.',
    );
  if (remote) {
    await autoConnectHive(config);
    if (!getActiveHiveService())
      throw new Error(
        'Cannot resume the paired Hive. Check the instance lock and saved credentials.',
      );
    return;
  }
  if (!checkPidLock(getHubLockPath())) {
    const result = await startAction();
    if (
      result.type === 'message' &&
      result.messageType === 'error' &&
      !checkPidLock(getHubLockPath())
    )
      throw new Error(result.content);
  }
  // A concurrent launcher may hold the lock while deriving keys.
  for (let n = 0; n < 150; n++) {
    const local = runningLocalHive();
    if (local) {
      if (
        saved.joined &&
        saved.autoconnect !== false &&
        saved.url &&
        preferLocalUrl(saved.url) === local.url
      )
        await autoConnectHive(config);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    'Local relay has no usable discovery record. Check /hive status and the host passphrase.',
  );
}

export async function automaticHiveConnection(): Promise<
  ShimConnection | undefined
> {
  const service = getActiveHiveService();
  const saved = loadHiveConfig();
  if (service && !activeHub && saved.url && /^(https|wss):/.test(saved.url)) {
    const passphrase = effectivePassphrase(saved);
    if (
      !passphrase ||
      !saved.relayFingerprint ||
      service.getConnectionState() !== 'online'
    )
      return;
    const self = service
      .getRoster()
      .find((e) => e.card.nodeId === saved.nodeId);
    if (self?.authority !== 'coordinator') return;
    const grant = await service.admin('sponsor');
    const inviteToken = grant['token'];
    if (typeof inviteToken !== 'string') return;
    return {
      url: saved.url,
      passphrase,
      inviteToken,
      relayFingerprint: saved.relayFingerprint,
      persistPassphrase: !!saved.passphrase,
    };
  }
  return runningLocalHive();
}

/** Stops hive components if running. Called during app cleanup. */
export async function stopHiveIfRunning(): Promise<void> {
  automatic = false;
  registerHiveConnector(undefined);
  await teardown();
  releaseFileLock();
}

// -------------------------------------------------------------------
// Command export
// -------------------------------------------------------------------

export const hiveCommand: SlashCommand = {
  name: 'hive',
  description: 'Manage the Auditaria Hive (multi-machine agent messaging)',
  kind: CommandKind.BUILT_IN,
  autoExecute: false,
  subCommands: [
    {
      name: 'start',
      description:
        'Host a hive hub on this machine (hub only — /hive join to participate)',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: startAction,
    },
    {
      name: 'pause',
      description: 'Queue new mail and pause relay delivery and object writes',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: () => pauseAction(true),
    },
    {
      name: 'resume',
      description: 'Resume relay delivery and object writes',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: () => pauseAction(false),
    },
    {
      name: 'expose',
      description: 'Open and verify temporary Internet access',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: exposeAction,
    },
    {
      name: 'unexpose',
      description: 'Close Internet access and keep local peers',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: unexposeAction,
    },
    {
      name: 'objects',
      description: 'List shared hive objects (resources, checklists, roadmaps)',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: objectsAction,
    },
    {
      name: 'join',
      description:
        'Join as a peer. Usage: /hive join [<url>#<passphrase>[.<token>]] (no args = saved/local hive)',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: joinAction,
    },
    {
      name: 'invite',
      description:
        'Mint a single-use invite. Usage: /hive invite [--full|--consult|--mcp|--local]',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: inviteAction,
    },
    {
      name: 'status',
      description: 'Show hive roster, queues and connection state',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: statusAction,
    },
    {
      name: 'failed',
      description:
        'Inspect failed host deliveries without retrying. Use /hive failed [message_id].',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: async (_context, args) => {
        const service = getActiveHiveService();
        if (!service)
          return msg(
            'error',
            'No active Auditaria inbox. This command inspects the current host session only.',
          );
        const text = service.failedDelivery(args.trim());
        return text
          ? msg('info', text)
          : msg(
              'error',
              'No failed delivery with that ID. Use /hive failed for recent IDs.',
            );
      },
    },
    {
      name: 'send',
      description: 'Send a message. Usage: /hive send <nickname|*> <message>',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: sendAction,
    },
    {
      name: 'describe',
      description: 'Set your roster self-description',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: describeAction,
    },
    {
      name: 'mode',
      description: 'Set delivery mode. Usage: /hive mode <main|approve>',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: modeAction,
    },
    {
      name: 'deliver',
      description: 'Hand pending hive messages to the model (approve mode)',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: deliverAction,
    },
    // AUDITARIA_HIVE_FEATURE
    {
      name: 'delivery',
      description: 'Auto-push vs pull. Usage: /hive delivery <auto|manual>',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: deliveryAction,
    },
    {
      name: 'trust',
      description: 'Trust a peer hive-wide. Usage: /hive trust <nickname>',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: makeTrustAction('trust'),
    },
    {
      name: 'untrust',
      description:
        'Set a peer to consult level. Usage: /hive untrust <nickname>',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: makeTrustAction('untrust'),
    },
    {
      name: 'remove',
      description:
        'Revoke a node (lost machine). Usage: /hive remove <nickname>',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: makeTrustAction('remove'),
    },
    {
      name: 'leave',
      description: 'Disconnect from the hive and disable autoconnect',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: leaveAction,
    },
    {
      name: 'stop',
      description: 'Stop the hive (autoconnect stays enabled)',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      action: stopAction,
    },
    {
      name: 'reset',
      description:
        'Destroy the current hive and start clean (/hive reset confirm)',
      kind: CommandKind.BUILT_IN,
      autoExecute: false,
      action: resetAction,
    },
  ],
  action: defaultAction,
};
