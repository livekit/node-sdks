// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
// Binds real sockets via node:http, and browser-like environments (happy-dom)
// enforce CORS on fetch, so this suite always runs under the node environment.
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { REQUEST_ID_HEADER, TwirpRpc } from './TwirpRPC.js';

describe('failover response cleanup against local HTTP servers', () => {
  it('closes the failed origin response and replays body and request id on the fallback', async () => {
    const { createServer } = await import('node:http');
    const seen: { body: string; id: string | string[] | undefined }[] = [];
    let originClosed: () => void;
    const closed = new Promise<void>((r) => (originClosed = r));

    const fallback = createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        seen.push({ body: b, id: req.headers[REQUEST_ID_HEADER.toLowerCase()] });
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => fallback.listen(0, '127.0.0.1', r));
    const fbPort = (fallback.address() as { port: number }).port;

    const origin = createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        if (req.url?.endsWith('/settings/regions')) {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ regions: [{ url: `http://localhost:${fbPort}` }] }));
          return;
        }
        seen.push({ body: b, id: req.headers[REQUEST_ID_HEADER.toLowerCase()] });
        res.on('close', () => originClosed());
        res.writeHead(503);
        res.write('partial'); // never ended
      });
    });
    await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
    const port = (origin.address() as { port: number }).port;

    try {
      const rpc = new TwirpRpc(`http://127.0.0.1:${port}`, 'livekit', {
        failoverForce: true,
        failoverBackoffMs: 0,
      });
      await expect(rpc.request('RoomService', 'CreateRoom', { name: 'r' }, {})).resolves.toEqual({
        ok: true,
      });
      await Promise.race([
        closed,
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error('origin response left open')), 2000),
        ),
      ]);
      expect(seen).toHaveLength(2);
      expect(seen[1].body).toBe(seen[0].body);
      expect(seen[1].id).toBe(seen[0].id);
    } finally {
      origin.closeAllConnections();
      fallback.closeAllConnections();
      origin.close();
      fallback.close();
    }
  });
});
