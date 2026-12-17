/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import toml from '@iarna/toml';
import { isRecord } from '../../utils/markdownUtils.js';
import type { CodexDriverConfig } from './types.js';

/** Encode a TOML basic string for a shell-free command argument. */
export function tomlString(value: string): string {
  return JSON.stringify(value);
}

// Codex merges -c settings into saved MCP tables. Mixing a saved stdio
// command with a URL (or the reverse) makes Codex reject the whole config.
// Disable only the conflicting entry for this child, leaving the file alone.
function bridgeName(
  home: string | undefined,
  transport: 'stdio' | 'http',
  args: string[],
): string {
  const root = home || process.env['CODEX_HOME'] || join(homedir(), '.codex');
  try {
    const servers = toml.parse(readFileSync(join(root, 'config.toml'), 'utf8'))[
      'mcp_servers'
    ];
    const saved = isRecord(servers) && servers['auditaria-tools'];
    if (
      isRecord(saved) &&
      (transport === 'http' ? saved['command'] : saved['url'])
    ) {
      args.push('-c', 'mcp_servers.auditaria-tools.enabled=false');
      return 'auditaria-session';
    }
  } catch {
    // No user config. Codex handles any parse errors itself.
  }
  return 'auditaria-tools';
}

/** MCP overrides scoped to one Codex process. */
export function buildCodexMcpArgs(
  config: Pick<
    CodexDriverConfig,
    | 'codexConfigHome'
    | 'mcpServers'
    | 'toolBridgeUrl'
    | 'toolBridgePort'
    | 'toolBridgeScript'
    | 'toolBridgeExclude'
    | 'toolBridgeCallId'
  >,
): string[] {
  const args: string[] = [];
  if (config.toolBridgeUrl) {
    const name = bridgeName(config.codexConfigHome, 'http', args);
    // Separate overrides also work with the shell fallback. The generated
    // loopback URL contains no shell metacharacters.
    args.push(
      '-c',
      `mcp_servers.${name}.url=${config.toolBridgeUrl}`,
      '-c',
      `mcp_servers.${name}.tool_timeout_sec=3600`,
    );
  } else if (config.toolBridgePort && config.toolBridgeScript) {
    const name = bridgeName(config.codexConfigHome, 'stdio', args);
    const bridgeArgs = [
      config.toolBridgeScript,
      '--port',
      String(config.toolBridgePort),
    ];
    for (const name of config.toolBridgeExclude ?? [])
      bridgeArgs.push('--exclude', name);
    if (config.toolBridgeCallId)
      bridgeArgs.push('--call-id', config.toolBridgeCallId);
    args.push(
      '-c',
      `mcp_servers.${name}={command=${tomlString(process.execPath)},args=[${bridgeArgs.map(tomlString).join(',')}]}`,
    );
  }
  for (const [name, server] of Object.entries(config.mcpServers ?? {})) {
    if (!server.command) continue;
    const parts = [`command=${tomlString(server.command)}`];
    if (server.args?.length)
      parts.push(`args=[${server.args.map(tomlString).join(',')}]`);
    if (server.env && Object.keys(server.env).length) {
      parts.push(
        `env={${Object.entries(server.env)
          .map(
            ([key, value]) => `${tomlString(key)}=${tomlString(String(value))}`,
          )
          .join(',')}}`,
      );
    }
    args.push(
      '-c',
      `mcp_servers.${name.replace(/[^A-Za-z0-9_-]/g, '_')}={${parts.join(',')}}`,
    );
  }
  return args;
}
