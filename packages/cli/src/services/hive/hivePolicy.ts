/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: This entire file is part of the Hive integration.
//
// Pure decision logic, deliberately free of any @google/gemini-cli-core
// import so it can be unit-tested (and reasoned about) in isolation:
//  - invite parsing
//  - the hard tool-gate decision (§6.1/§7.3)

/** Only an explicit opt-in allows incoming mail to start native model turns. */
export function resolveDeliveryMode(value: unknown): 'auto' | 'manual' {
  return value === 'auto' ? 'auto' : 'manual';
}

/** Accept encrypted remote addresses, or plaintext on this machine only. */
export function hiveAddress(input: string): string | undefined {
  try {
    const u = new URL(input);
    if (
      u.search ||
      u.hash ||
      u.username ||
      u.password ||
      /\s/.test(input) ||
      !/^\/[a-zA-Z0-9_-]+\/*$/.test(u.pathname)
    )
      return undefined;
    if (
      !['https:', 'wss:'].includes(u.protocol) &&
      !(
        ['http:', 'ws:'].includes(u.protocol) &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
      )
    )
      return undefined;
    return u.href.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

/**
 * Parse an invite: "<url>#<passphrase>[.<inviteToken>]", optionally prefixed
 * with "/hive join". Example:
 *   /hive join https://lucky-mole.trycloudflare.com/AbC…#k7mq-x3rp-9wnz-h4td.inv_9f2k
 */
export function parseInvite(input: string):
  | {
      url: string;
      passphrase: string;
      inviteToken?: string;
    }
  | undefined {
  let text = input.trim();
  text = text.replace(/^\/hive\s+join\s+/i, '').trim();
  const hashIdx = text.indexOf('#');
  if (hashIdx <= 0) return undefined;
  const url = hiveAddress(text.slice(0, hashIdx));
  if (!url) return undefined;
  const fragment = text.slice(hashIdx + 1).trim();
  if (!fragment) return undefined;
  const dotIdx = fragment.lastIndexOf('.inv_');
  if (dotIdx >= 0) {
    if (!dotIdx || !/^inv_[a-zA-Z0-9_-]+$/.test(fragment.slice(dotIdx + 1)))
      return undefined;
    return {
      url,
      passphrase: fragment.slice(0, dotIdx),
      inviteToken: fragment.slice(dotIdx + 1),
    };
  }
  return { url, passphrase: fragment };
}

// ---------------------------------------------------------------
// Hub-address rotation (Mode A quick tunnels)
// ---------------------------------------------------------------
//
// A cloudflared quick tunnel mints a NEW random hostname on every hub
// restart, but the hive's identity survives (urlToken, relay key and
// passphrase persist in hub.json). These helpers let a peer recognize the
// same hive behind a new address.

/** Last path segment of a base invite URL = the hive's urlToken. */
export function urlTokenOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    const segs = u.pathname.split('/').filter(Boolean);
    return segs.length ? segs[segs.length - 1] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Candidate re-point addresses from the machine-local hub-info discovery
 * file (rewritten by the hub on every start). Only addresses whose urlToken
 * matches the saved URL's token qualify — same hive, new front door.
 * Loopback first (same machine → no tunnel hairpin, immune to rotation).
 * Auth still fully validates each candidate (passphrase challenge-response
 * + pinned relay fingerprint), so a wrong candidate can never connect the
 * peer to a different hive.
 */
export function hubInfoFallbackUrls(
  savedUrl: string,
  info: { url?: string; loopbackUrl?: string; urlToken?: string } | undefined,
): string[] {
  if (!info?.urlToken) return [];
  const token = urlTokenOf(savedUrl);
  if (!token || token !== info.urlToken) return [];
  const out: string[] = [];
  for (const u of [info.loopbackUrl, info.url]) {
    if (u && u !== savedUrl && !out.includes(u)) out.push(u);
  }
  return out;
}

/** Keep local clients on loopback, including clients already using loopback. */
export function preferLocalHiveUrl(
  savedUrl: string,
  info: { url?: string; loopbackUrl?: string; urlToken?: string } | undefined,
): string {
  if (
    info?.loopbackUrl &&
    info.urlToken &&
    urlTokenOf(savedUrl) === info.urlToken
  ) {
    return info.loopbackUrl;
  }
  return savedUrl;
}

// ---------------------------------------------------------------
// Hard tool gate (§6.1 / §7.3)
// ---------------------------------------------------------------
//
// Kind values mirror core's tools.ts Kind enum (string enum). Kept as
// literals here so this module never imports the core package.

/** Tool kinds treated as state-changing for the hive tool gate. */
const GATED_KINDS = new Set<string>(['edit', 'delete', 'move', 'execute']);

/** Named tools additionally gated regardless of their declared kind. */
const GATED_TOOL_NAMES = new Set([
  'hive_connect',
  'hive_manage',
  'hive_object',
  'stagehand_browser',
  'external_agent_session',
  'collaborative_writing',
]);

/** Tools that must NEVER be gated — replying is part of message reliability. */
const NEVER_GATED = new Set(['hive_send', 'hive_status', 'hive_check']);

/** A small ASCII-only handoff avoids terminal encoding changes and long pastes. */
export function buildHiveFetchNotice(messageId: string, attemptNo = 0): string {
  const id = JSON.stringify(messageId).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return (
    `Hive message ready. Call hive_fetch with {"message_id":${id}} to read the full peer message and reply instructions. ` +
    'Only hive_send sends a reply; normal response text stays local.' +
    (attemptNo > 0
      ? ` Delivery attempt ${attemptNo + 1}: do not repeat completed work.`
      : '')
  );
}

/**
 * Deterministic gate decision for one tool call requested during a
 * hive-triggered turn from a non-trusted peer. Unknown tools
 * (discovered/MCP — unknown provenance) are treated as potentially
 * state-changing.
 */
export function isToolGatedForConsult(
  toolName: string,
  lookupKind: (name: string) => string | undefined,
): boolean {
  if (NEVER_GATED.has(toolName)) return false;
  if (GATED_TOOL_NAMES.has(toolName)) return true;
  const kind = lookupKind(toolName);
  if (kind === undefined) return true; // unknown provenance → gated
  return GATED_KINDS.has(kind);
}
