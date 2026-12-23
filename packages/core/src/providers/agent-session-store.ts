/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_AGENT_SESSION: Durable roster for one Auditaria host directory.
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { uptime } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { lockSync } from 'proper-lockfile';
import { z } from 'zod';
import { Storage } from '../config/storage.js';
import { normalizePath } from '../utils/paths.js';
import { CODEX_REASONING_EFFORTS } from './types.js';

export const MAX_AGENT_DESCRIPTION = 160;

// Allowlist what survives shutdown. Never serialize the driver, generated
// system prompt, messages, responses, tool output or MCP connection details.
const record = z.object({
  version: z.literal(1),
  revision: z.string(),
  pid: z.number().int().positive().optional(),
  savedAt: z.number(),
  id: z.string().min(1),
  provider: z.enum([
    'claude-cli',
    'codex-cli',
    'copilot-cli',
    'agy-cli',
    'auditaria-cli',
  ]),
  workspace: z.string().refine(isAbsolute),
  model: z.string().optional(),
  effort: z.enum(CODEX_REASONING_EFFORTS).optional(),
  mode: z.enum(['consult', 'work']),
  allowSubAgents: z.boolean(),
  customSystemContext: z.string().optional(),
  description: z.string().max(MAX_AGENT_DESCRIPTION).optional(),
  owner: z.string().optional(),
  nativeSessionId: z.string().optional(),
  canResume: z.boolean(),
  interrupted: z.boolean(),
  messageCount: z.number().int().nonnegative(),
  createdAt: z.number(),
  lastMessageAt: z.number(),
});

export type SavedAgent = z.infer<typeof record>;
type Snapshot = Omit<SavedAgent, 'version' | 'revision' | 'pid' | 'savedAt'>;

function key(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function inUse({ pid, savedAt }: SavedAgent): boolean {
  // Before the last boot, even an identical PID belonged to another process.
  if (!pid || savedAt < Date.now() - uptime() * 1000 - 5000) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      'code' in error &&
      error.code === 'ESRCH'
    );
  }
}

export class AgentSessionStore {
  private readonly directory: string;

  constructor(cwd: string) {
    this.directory = join(
      Storage.getGlobalRuntimeDir(),
      'external-agents',
      key(normalizePath(cwd)),
    );
  }

  private path(id: string): string {
    return join(this.directory, key(id) + '.json');
  }

  has(id: string): boolean {
    return existsSync(this.path(id));
  }

  private read(path: string): SavedAgent {
    const saved = record.parse(JSON.parse(readFileSync(path, 'utf8')));
    if (this.path(saved.id) !== path)
      throw new Error('Agent session ID mismatch.');
    return saved;
  }

  get(id: string): SavedAgent | undefined {
    if (!this.has(id)) return undefined;
    const saved = this.read(this.path(id));
    if (inUse(saved))
      throw new Error(`Session "${id}" is active on another Auditaria host.`);
    return saved;
  }

  list(): SavedAgent[] {
    if (!existsSync(this.directory)) return [];
    const result: SavedAgent[] = [];
    for (const name of readdirSync(this.directory)) {
      if (!name.endsWith('.json')) continue;
      try {
        const saved = this.read(join(this.directory, name));
        if (!inUse(saved)) result.push(saved);
      } catch {
        // A damaged, newer or concurrently removed entry cannot hide its peers.
      }
    }
    return result;
  }

  // Serialize claims across hosts. Check the revision again after asynchronous
  // driver creation so a concurrent kill or edit cannot resurrect stale data.
  change(
    id: string,
    previous: SavedAgent | undefined,
    apply: () => void,
  ): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const unlock = lockSync(this.path(id), { realpath: false });
    try {
      if (this.get(id)?.revision !== previous?.revision) {
        throw new Error(
          `Session "${id}" already exists or changed. Check list before retrying.`,
        );
      }
      apply();
    } finally {
      unlock();
    }
  }

  save(agent: Snapshot, active: boolean): void {
    const saved = record.parse({
      ...agent,
      version: 1,
      revision: randomUUID(),
      savedAt: Date.now(),
      pid: active ? process.pid : undefined,
    });
    const path = this.path(agent.id);
    const temp = path + '.' + saved.revision + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(saved), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  remove(id: string): void {
    rmSync(this.path(id), { force: true });
  }
}
