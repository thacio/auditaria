/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Local console only. Never mounted on the relay or tunnel.
import express, { Router } from 'express';

const local = new Set(['::1', '127.0.0.1', '::ffff:127.0.0.1']);

export function createHiveRouter(
  load = () => import('../../../ui/commands/hiveCommand.js'),
) {
  const router = Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const { remoteAddress, localAddress, localPort } = req.socket;
    const host = req.headers.host;
    if (
      !local.has(remoteAddress ?? '') ||
      !local.has(localAddress ?? '') ||
      !['localhost', '127.0.0.1', '[::1]'].some(
        (h) => host === h + ':' + localPort,
      ) ||
      req.headers.origin !== 'http://' + host ||
      req.method !== 'POST' ||
      req.headers['x-auditaria-hive'] !== '1' ||
      !req.is('application/json') ||
      Object.keys(req.headers).some(
        (key) =>
          key === 'forwarded' ||
          key.startsWith('x-forwarded-') ||
          key === 'cf-connecting-ip',
      )
    ) {
      res.status(403).json({
        error: 'Open Hive directly from the local Auditaria web console.',
      });
      return;
    }
    next();
  });
  router.post('/', express.json({ limit: '2kb' }), async (req, res) => {
    const body: unknown = req.body;
    if (
      !body ||
      typeof body !== 'object' ||
      !('action' in body) ||
      typeof body.action !== 'string'
    ) {
      res.status(400).json({ error: 'Missing Hive action.' });
      return;
    }
    try {
      const { hiveOverview, controlHive, readHiveActivity } = await load();
      if (body.action === 'activity') {
        res.json(
          readHiveActivity(
            'epoch' in body && typeof body.epoch === 'string' ? body.epoch : '',
            'after' in body &&
              typeof body.after === 'number' &&
              Number.isSafeInteger(body.after)
              ? body.after
              : 0,
          ),
        );
        return;
      }
      const invite =
        body.action === 'status'
          ? undefined
          : await controlHive(
              body.action,
              'id' in body && typeof body.id === 'string' ? body.id : '',
              'full' in body && body.full === true,
              'local' in body && body.local === true,
            );
      res.json({ state: hiveOverview(), invite });
    } catch (e) {
      res.status(409).json({
        error: e instanceof Error ? e.message : 'Hive operation failed.',
      });
    }
  });
  return router;
}
