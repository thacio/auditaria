/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Shared project routing for native and external agents.
import type { AgentCard, RosterEntry } from './types.js';

export function label(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || undefined
  );
}

export function matchesPeer(
  card: AgentCard,
  filter: { project?: string; role?: string },
): boolean {
  return (
    (!filter.project || card.project === label(filter.project)) &&
    (!filter.role || card.role === label(filter.role))
  );
}

export function resolveRecipient(
  roster: RosterEntry[],
  to: string,
): string | undefined {
  const target = to.trim();
  if (target === '*') return '*';
  const direct = roster.find((e) => e.card.nodeId === target);
  if (direct) return direct.card.nodeId;
  if (/^#[a-z0-9_-]+$/i.test(target)) return target.toLowerCase();
  const route = /^@([a-z0-9_-]+)\/([a-z0-9_-]+)$/i.exec(target);
  if (route) {
    const matches = roster.filter(
      (e) =>
        e.online && matchesPeer(e.card, { project: route[1], role: route[2] }),
    );
    if (matches.length > 1)
      throw new Error(
        'Ambiguous role. Address a nickname: ' +
          matches.map((e) => e.card.nickname).join(', '),
      );
    return matches[0]?.card.nodeId;
  }
  return roster.find(
    (e) => e.card.nickname.toLowerCase() === target.toLowerCase(),
  )?.card.nodeId;
}

export function routeInfo(card: AgentCard): string[] {
  return [
    card.clientKind === 'auditaria'
      ? 'client=Auditaria host'
      : 'client=independent',
    card.project ? 'project=' + card.project : '',
    card.role ? 'role=' + card.role : '',
  ].filter(Boolean);
}
