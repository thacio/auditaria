/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: This entire file is part of the Hive integration.
//
// Per-instance state for the hive-mcp shim (§6.2): every FOREIGN agent
// process (Claude Code, Codex, Gemini CLI, Copilot… — anything speaking MCP)
// gets its OWN hive identity, nickname, credentials and durable inbox, so
// several foreign agents can be distinct hive peers at once. Mirrors the
// per-instance layout Auditaria peers use (hivePaths.ts), in a separate
// `shim/` namespace so a foreign agent and an Auditaria instance running in
// the same directory never collide on one identity.
//
// Kept free of any @google/gemini-cli-core import so it runs in the lean
// vitest.hive.config.ts suite and bundles cleanly into bundle/hive-mcp.js.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  hiveInstanceKey,
  checkPidLock,
  acquirePidLock,
  releasePidLock,
  getHubInfoPath,
  getHiveHubDir,
  getHubLockPath,
} from './hivePaths.js';
import { readJsonFile, writeJsonFile } from './HiveStore.js';
import { shortHash } from './HiveCrypto.js';
import {
  hubInfoFallbackUrls,
  hiveAddress,
  urlTokenOf,
  preferLocalHiveUrl,
} from './hivePolicy.js';
import type { HubInfoFile } from './types.js';

// -------------------------------------------------------------------
// Instance identity + layout
// -------------------------------------------------------------------

/**
 * Instance key for a shim process: explicit `--instance` flag wins, then the
 * same derivation Auditaria peers use (AUDITARIA_HIVE_INSTANCE env, else a
 * hash of the working directory — different projects are automatically
 * different peers).
 */
export function shimInstanceKey(
  explicit?: string,
  cwd = process.cwd(),
): string {
  if (explicit && explicit.trim()) {
    return explicit
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 40);
  }
  return hiveInstanceKey(cwd);
}

/** ~/.auditaria/hive/shim/<key> — a foreign agent's private state directory. */
export function getShimInstanceDir(
  key: string,
  homedir = os.homedir(),
): string {
  return path.join(homedir, '.auditaria', 'hive', 'shim', key);
}

export interface ShimInstance {
  key: string;
  dir: string;
  configPath: string;
  inboxPath: string;
  seenPath: string;
  lockPath: string;
  cleanup?: () => void;
}

export function shimInstancePaths(
  key: string,
  homedir = os.homedir(),
): ShimInstance {
  return instancePaths(key, getShimInstanceDir(key, homedir));
}

function instancePaths(key: string, dir: string): ShimInstance {
  return {
    key,
    dir,
    configPath: path.join(dir, 'shim.json'),
    inboxPath: path.join(dir, 'inbox.jsonl'),
    seenPath: path.join(dir, 'seen.jsonl'),
    lockPath: path.join(dir, 'instance.lock'),
  };
}

/**
 * Claim an instance for this process. If the base key is held by another
 * live process (a second MCP session in the same directory), fall through
 * deterministic suffixes — `<key>_2`, `<key>_3`, … — so concurrent sessions
 * become distinct peers with their own identity + inbox instead of fighting
 * over one hub connection (the hub displaces duplicate nodeIds).
 * The caller releases lockPath via releasePidLock on exit.
 */
export function acquireShimInstance(
  baseKey: string,
  maxInstances = 128,
  homedir = os.homedir(),
  fresh = false,
): ShimInstance | undefined {
  for (let n = 1; n <= maxInstances; n++) {
    const key = n === 1 ? baseKey : `${baseKey}_${n}`;
    const inst = shimInstancePaths(key, homedir);
    // A bridge can have many callers in one process. PID locks alone are
    // reentrant, but two clients must never open one set of queues.
    if (checkPidLock(inst.lockPath)) continue;
    if (fresh && fs.existsSync(inst.configPath)) continue;
    if (!acquirePidLock(inst.lockPath)) continue;
    if (!fresh || !fs.existsSync(inst.configPath)) return inst;
    releasePidLock(inst.lockPath);
  }
  return undefined;
}

// One-shot workers must never inherit the durable mailbox for their cwd.
// A hard kill can skip dispose. Sweep only generated worker directories
// with a dead owner on the next launch, outside normal peer discovery.
export function acquireWorkerInstance(): ShimInstance {
  const root = path.join(os.homedir(), '.auditaria', 'hive', 'workers');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  function cleanup(dir: string) {
    try {
      if (path.dirname(dir) !== root || !fs.lstatSync(dir).isDirectory())
        return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile()) fs.unlinkSync(path.join(dir, entry.name));
      }
      fs.rmdirSync(dir);
    } catch {
      /* another sweep or a file in use */
    }
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^worker_[a-f0-9-]{36}$/.test(entry.name))
      continue;
    const dir = path.join(root, entry.name);
    try {
      if (
        Date.now() - fs.statSync(dir).mtimeMs > 120_000 &&
        !checkPidLock(path.join(dir, 'instance.lock'))
      )
        cleanup(dir);
    } catch {
      /* disposed during sweep */
    }
  }
  const key = 'worker_' + randomUUID();
  const inst = instancePaths(key, path.join(root, key));
  if (!acquirePidLock(inst.lockPath))
    throw new Error('Could not claim a temporary Hive identity.');
  return { ...inst, cleanup: () => cleanup(inst.dir) };
}

/** Live PID currently holding an instance, or undefined. */
export function shimInstanceHolder(
  key: string,
  homedir = os.homedir(),
): number | undefined {
  return checkPidLock(shimInstancePaths(key, homedir).lockPath);
}

// -------------------------------------------------------------------
// Persisted per-instance config
// -------------------------------------------------------------------

export interface ShimInstanceConfig {
  project?: string;
  role?: string;
  nodeId?: string;
  nodePublicKeyPem?: string;
  nodePrivateKeyPem?: string;
  nickname?: string;
  /** An automatically enrolled HTTP caller may still choose its first name. */
  generatedNickname?: boolean;
  selfDescription?: string;
  /** Base invite URL of the joined hive (persisted after hive_connect). */
  url?: string;
  /**
   * Persisted ONLY when it arrived as a literal (invite line or --passphrase
   * flag). Env-sourced passphrases are never written to disk — same rule as
   * AUDITARIA_HIVE_PASSPHRASE on Auditaria peers.
   */
  passphrase?: string;
  /** Pinned relay key fingerprint (TOFU on first join). */
  relayFingerprint?: string;
  /** hive_leave sets false; hive_connect sets true. Default: join when able. */
  autojoin?: boolean;
}

export function loadShimConfig(inst: ShimInstance): ShimInstanceConfig {
  return readJsonFile<ShimInstanceConfig>(inst.configPath) ?? {};
}

export function saveShimConfig(
  inst: ShimInstance,
  cfg: ShimInstanceConfig,
): void {
  writeJsonFile(inst.configPath, cfg);
}

/** Env passphrase sources, strongest first. Never persisted. */
export function envPassphrase(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env['AUDITARIA_HIVE_PASSPHRASE'] || env['HIVE_PASS'] || undefined;
}

/** A connection resolved from args/config/env, ready for HiveWireClient. */
export interface ShimConnection {
  url: string;
  passphrase: string;
  inviteToken?: string;
  /** True when the passphrase may be persisted (came from a literal source). */
  persistPassphrase: boolean;
  /** Trusted local configuration can carry the existing relay pin. */
  relayFingerprint?: string;
}

/**
 * Resolve where to connect from the available sources, in precedence order:
 * CLI args (legacy registrations) → saved instance config → machine-local
 * hub discovery (hub-info.json) + env passphrase. Returns undefined when no
 * complete url+passphrase pair exists — the shim then starts unjoined and
 * waits for hive_connect.
 */
export function resolveShimConnection(params: {
  argUrl?: string;
  argPassphrase?: string;
  argPassphraseFromEnv?: boolean;
  argInvite?: string;
  cfg: ShimInstanceConfig;
  envPass?: string;
  hubInfo?: { url?: string; loopbackUrl?: string; urlToken?: string };
}): ShimConnection | undefined {
  const { cfg } = params;
  const url =
    params.argUrl ||
    cfg.url ||
    params.hubInfo?.loopbackUrl ||
    params.hubInfo?.url;
  const passphrase = params.argPassphrase || params.envPass || cfg.passphrase;
  if (!url || !passphrase) return undefined;
  const fromLiteralArg = !!params.argPassphrase && !params.argPassphraseFromEnv;
  return {
    url: preferLocalHiveUrl(url, params.hubInfo).replace(/\/+$/, ''),
    passphrase,
    inviteToken: params.argInvite,
    // cfg.passphrase is already persisted; env-sourced must never be written.
    persistPassphrase:
      fromLiteralArg || (!params.argPassphrase && !params.envPass),
  };
}

// -------------------------------------------------------------------
// Zero-config local hive discovery (hive_join_local)
// -------------------------------------------------------------------

/** A verified remote address learned by one peer helps other local peers
 * with the same pin recover from a rotating tunnel. No passphrase here. */
function routePath(pin: string, home: string) {
  return path.join(
    home,
    '.auditaria',
    'hive',
    'routes',
    shortHash(pin, 24) + '.json',
  );
}

export function rememberHiveAddress(
  url: string | undefined,
  pin: string | undefined,
  home = os.homedir(),
) {
  if (!pin || !url || !/^https:|^wss:/.test(url) || !hiveAddress(url)) return;
  try {
    const file = routePath(pin, home);
    if (readJsonFile<{ url: string }>(file)?.url !== url)
      writeJsonFile(file, { url });
  } catch {
    /* Address sharing is optional. Enrollment is persisted separately. */
  }
}

export function reconnectUrls(
  url: string,
  pin: string | undefined,
  info: HubInfoFile | undefined,
  home = os.homedir(),
): string[] {
  const local = hubInfoFallbackUrls(url, info);
  if (!pin || info?.urlToken === urlTokenOf(url)) return local;
  const known = readJsonFile<{ url: string }>(routePath(pin, home))?.url;
  if (
    known &&
    known !== url &&
    hiveAddress(known) &&
    urlTokenOf(known) === urlTokenOf(url)
  )
    return [known];
  return local;
}

/** Resolve only the live host, without walking every other project's
 * credentials or selecting a saved remote connection. */
export function runningLocalHive(
  requireAutomatic = false,
): ShimConnection | undefined {
  const info = readJsonFile<HubInfoFile>(getHubInfoPath());
  if (
    !info?.pid ||
    (requireAutomatic && !info.automatic) ||
    checkPidLock(getHubLockPath()) !== info.pid ||
    !info.relayFingerprint ||
    info.loopbackUrl !==
      'http://127.0.0.1:' + info.port + '/' + info.urlToken ||
    !hiveAddress(info.loopbackUrl)
  )
    return;
  const host = readJsonFile<{ passphrase?: string; env?: boolean }>(
    path.join(getHiveHubDir(), 'host.json'),
  );
  const env = envPassphrase();
  const passphrase = env ?? (host?.env ? undefined : host?.passphrase);
  if (!passphrase) return;
  return {
    url: info.loopbackUrl,
    passphrase,
    relayFingerprint: info.relayFingerprint,
    persistPassphrase: !env,
  };
}

export function discoverLocalHive(
  homedir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  id?: string,
) {
  const choices = discoverHives(homedir, env);
  if (id) return choices.find((c) => c.id === id);
  if (choices.length > 1 && !choices[0].local)
    throw new Error(
      'Multiple saved hives. Select a hive ID. ' + formatDiscovery(choices),
    );
  return choices[0];
}

export function formatDiscovery(choices = discoverHives()): string {
  if (!choices.length)
    return 'No saved hive found. Host locally with /hive start or use an invite.';
  return (
    'Available Hive IDs (hive_connect with hive):\n' +
    choices
      .map(
        (c) =>
          c.id +
          ' · ' +
          (c.local
            ? 'local hub'
            : new URL(c.url).host + ' (saved, reachability unknown)'),
      )
      .join('\n')
  );
}

export function discoverHives(
  homedir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
) {
  let hubInfo = readJsonFile<HubInfoFile>(
    path.join(homedir, '.auditaria', 'hive', 'hub-info.json'),
  );
  if (hubInfo?.pid) {
    try {
      process.kill(hubInfo.pid, 0);
    } catch {
      hubInfo = undefined;
    }
  }
  const envPass = envPassphrase(env);
  interface Candidate {
    url: string;
    passphrase?: string;
    isHub: boolean;
    mtime: number;
    source: string;
    relayFingerprint?: string;
  }
  const candidates: Candidate[] = [];
  const pushCandidate = (configPath: string, source: string, shim = false) => {
    const cfg = readJsonFile<{
      url?: string;
      passphrase?: string;
      autojoin?: boolean;
      relayFingerprint?: string;
    }>(configPath);
    if (!cfg?.url || !hiveAddress(cfg.url)) return;
    // An old shim can retain a pin and a dead loopback address. Only a
    // current hub advertisement makes that address a local join candidate.
    const isHub =
      !!hubInfo?.urlToken && urlTokenOf(cfg.url) === hubInfo.urlToken;
    if (
      shim &&
      (!cfg.relayFingerprint ||
        cfg.autojoin !== true ||
        (!isHub && !/^(https|wss):/.test(cfg.url)))
    )
      return;
    if (!cfg.passphrase && !envPass) return;
    let mtime = 0;
    try {
      mtime = fs.statSync(configPath).mtimeMs;
    } catch {
      /* keep 0 */
    }
    candidates.push({
      url: cfg.url,
      passphrase: cfg.passphrase,
      isHub,
      mtime,
      source,
      relayFingerprint: cfg.relayFingerprint,
    });
  };

  const shims = path.join(homedir, '.auditaria', 'hive', 'shim');
  try {
    for (const name of fs.readdirSync(shims)) {
      const file = path.join(shims, name, 'shim.json');
      pushCandidate(file, 'locally enrolled MCP peer', true);
    }
  } catch {
    /* No local shim directory. */
  }
  const instRoot = path.join(homedir, '.auditaria', 'hive', 'instances');
  try {
    for (const name of fs.readdirSync(instRoot)) {
      pushCandidate(
        path.join(instRoot, name, 'config.json'),
        `local Auditaria instance "${name}"`,
      );
    }
  } catch {
    /* no instances dir */
  }
  pushCandidate(
    path.join(homedir, '.auditaria', 'hive.json'),
    'legacy hive.json',
  );

  if (envPass && hubInfo?.loopbackUrl && hiveAddress(hubInfo.loopbackUrl)) {
    candidates.push({
      url: hubInfo.loopbackUrl,
      isHub: true,
      mtime: 0,
      source: 'local hub discovery + env passphrase',
    });
  }
  candidates.sort(
    (a, b) => Number(b.isHub) - Number(a.isHub) || b.mtime - a.mtime,
  );
  const result: Array<
    ShimConnection & { id: string; source: string; local: boolean }
  > = [];
  const ids = new Set<string>();
  for (const c of candidates) {
    const id = 'h_' + shortHash(urlTokenOf(c.url)!);
    if (ids.has(id)) continue;
    ids.add(id);
    result.push({
      id,
      url: preferLocalHiveUrl(c.url, hubInfo).replace(/\/+$/, ''),
      passphrase: envPass ?? c.passphrase!,
      relayFingerprint:
        (c.isHub ? hubInfo?.relayFingerprint : undefined) ?? c.relayFingerprint,
      persistPassphrase: !envPass,
      source: c.source,
      local: c.isHub,
    });
  }
  return result;
}

// -------------------------------------------------------------------
// Read-only inbox peek (for one-shot --check beside a LIVE shim)
// -------------------------------------------------------------------

/**
 * Count pending entries of a JsonlQueueStore file WITHOUT opening it for
 * write. JsonlQueueStore.load() compacts (truncate + reappend), which must
 * never run against a file another live process holds open — this peek only
 * reads. Returns the pending count and the first pending value.
 */
export function peekJsonlPending<T>(filePath: string): {
  count: number;
  first?: T;
  values: T[];
} {
  let raw = '';
  try {
    if (!fs.existsSync(filePath)) return { count: 0, values: [] };
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return { count: 0, values: [] };
  }
  const pending = new Map<number, T>();
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      const parsed = JSON.parse(trimmed) as
        | { op: 'enq'; seq: number; v: T }
        | { op: 'ack'; seq: number };
      if (parsed.op === 'enq') pending.set(parsed.seq, parsed.v);
      else if (parsed.op === 'ack') pending.delete(parsed.seq);
    } catch {
      // torn tail line — ignore
    }
  }
  const values = [...pending.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);
  return { count: values.length, first: values[0], values };
}

// -------------------------------------------------------------------
// Legacy single-identity state (pre-per-instance shim)
// -------------------------------------------------------------------

/**
 * Note about the old machine-global shim state, if any survives. The shim
 * used ONE identity + inbox for the whole machine at ~/.auditaria/hive-shim;
 * that state is no longer read (each instance now has its own). Surfaced on
 * stderr so a pre-existing enrollment/nickname isn't silently "lost".
 */
export function legacyShimNotice(homedir = os.homedir()): string | undefined {
  const legacyDir = path.join(homedir, '.auditaria', 'hive-shim');
  try {
    if (!fs.existsSync(path.join(legacyDir, 'shim.json'))) return undefined;
  } catch {
    return undefined;
  }
  const { count } = peekJsonlPending(path.join(legacyDir, 'inbox.jsonl'));
  return (
    `hive-mcp: legacy machine-global shim state found at ${legacyDir} ` +
    `(identity + ${count} undrained message(s)). The shim is now per-instance ` +
    `and no longer reads it — re-join with hive_connect; delete the folder when done.`
  );
}
