/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: A folder scopes discovery. Its first unlocked
// mailbox is never evidence of who just started an MCP client.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeNickname, sanitizeInline } from './HiveCrypto.js';
import { label } from './hiveDirectory.js';
import { releasePidLock } from './hivePaths.js';
import {
  acquireShimInstance,
  getShimInstanceDir,
  loadShimConfig,
  shimInstanceHolder,
  shimInstanceKey,
  shimInstancePaths,
} from './hiveShim.js';

function profiles() {
  const base = shimInstanceKey();
  const root = path.dirname(getShimInstanceDir(base));
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const key = entry.name;
    if (!entry.isDirectory()) return [];
    if (
      key !== base &&
      !(key.startsWith(base + '_') && /^\d+$/.test(key.slice(base.length + 1)))
    )
      return [];
    const cfg = loadShimConfig(shimInstancePaths(key));
    if (!cfg.nodeId || !cfg.nickname || !cfg.url || !cfg.relayFingerprint)
      return [];
    return [
      {
        key,
        nickname: sanitizeInline(cfg.nickname, 60),
        id: cfg.nodeId,
        project: cfg.project,
        role: cfg.role,
      },
    ];
  });
}

export function profileStatus() {
  const rows = profiles().map(
    ({ key, nickname, id, project, role }) =>
      JSON.stringify(nickname) +
      ' (instance "' +
      key +
      '", id=' +
      id +
      ', project=' +
      (project ?? '-') +
      ', role=' +
      (role ?? '-') +
      ', ' +
      (shimInstanceHolder(key) ? 'in use' : 'available') +
      ')',
  );
  return [
    'No identity selected. No inbox is open. Saved Hive profiles in this folder:',
    ...(rows.length ? rows : ['None found.']),
    'Returning agent: call hive_resume with your exact nickname. If ambiguous, include the instance shown here. Never take another role or invent a suffix. New agent: call hive_join_local with nickname, project and role, or hive_connect with a remote invite.',
  ].join('\n');
}

/** Resolve only enumerated keys in this cwd. Never turn a tool argument into a path. */
export function selectProfile(
  params: Record<string, unknown>,
  resumeOnly: boolean,
) {
  const saved = profiles();
  const nickname = sanitizeInline(String(params['nickname'] ?? ''), 60);
  const instance = params['instance'];
  if (!nickname && !instance && (resumeOnly || saved.length))
    throw new Error(
      'Specify your saved nickname or instance. Check hive_status first.',
    );
  const matches = saved.filter(
    (p) =>
      (!instance || instance === p.key) &&
      (!nickname || nickname === p.nickname),
  );
  if (matches.length > 1)
    throw new Error(
      'Ambiguous saved nickname. Choose the exact instance from hive_status.',
    );
  if (matches.length === 1) {
    const profile = matches[0];
    if (
      (profile.project &&
        params['project'] &&
        label(params['project']) !== profile.project) ||
      (profile.role && params['role'] && label(params['role']) !== profile.role)
    )
      throw new Error(
        'The saved identity has a different project or role. Check hive_status before opening it.',
      );
    return profile;
  }
  if (
    resumeOnly ||
    instance ||
    saved.some(
      (p) => normalizeNickname(p.nickname) === normalizeNickname(nickname),
    )
  )
    throw new Error(
      'No exact saved profile matches. Check hive_status. No identity was created.',
    );
  return undefined;
}

export function claimProfile(
  params: Record<string, unknown>,
  resumeOnly: boolean,
) {
  const saved = selectProfile(params, resumeOnly);
  if (!saved) {
    const fresh = acquireShimInstance(shimInstanceKey(), 128, undefined, true);
    if (!fresh)
      throw new Error('No unused Hive instance available in this folder.');
    return fresh;
  }
  const inst = acquireShimInstance(saved.key, 1);
  if (!inst)
    throw new Error(
      'Saved identity "' +
        saved.nickname +
        '" is already in use. End its old session or call hive_leave there, then retry hive_resume. No fallback inbox was opened.',
    );
  const cfg = loadShimConfig(inst);
  if (
    cfg.nodeId !== saved.id ||
    cfg.nickname !== saved.nickname ||
    !cfg.nodePrivateKeyPem ||
    !cfg.nodePublicKeyPem
  ) {
    releasePidLock(inst.lockPath);
    throw new Error(
      'Saved Hive profile changed or has an incomplete key. Check hive_status and restore the original key if needed.',
    );
  }
  return inst;
}
