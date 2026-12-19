/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: keep internal sponsorship off the public tool.
import { HIVE_MANAGE_ACTIONS } from '../../../../core/src/tools/hive-instructions.js';
import type { HiveWireClient } from './HiveWireClient.js';

export async function manageHive(
  client: HiveWireClient,
  args: Record<string, unknown>,
): Promise<string> {
  const action = HIVE_MANAGE_ACTIONS.find((name) => name === args['action']);
  const policy = args['policy'];
  const nickname = args['nickname'];
  if (!action) throw new Error('Unknown Hive management action.');
  const result = await client.admin(action, {
    localOnly: true,
    nickname: typeof nickname === 'string' ? nickname : undefined,
    trust: args['trust'] === 'full' ? 'full' : 'consult',
    policy:
      policy === 'open' || policy === 'invite' || policy === 'manual'
        ? policy
        : undefined,
  });
  if (!result.ok) throw new Error(result.error ?? 'Hive management failed.');
  if (action === 'invite')
    return JSON.stringify({
      code: result.data?.['token'],
      trust: result.data?.['trust'],
      localOnly: true,
    });
  return JSON.stringify(result.data ?? {});
}
