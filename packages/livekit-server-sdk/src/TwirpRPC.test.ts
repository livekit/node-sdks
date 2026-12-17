// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REQUEST_ID_HEADER, ServerError, SipCallError, TwirpRpc } from './TwirpRPC.js';

describe('SipCallError', () => {
  it('renders the SIP status, Twirp code, and extra metadata', () => {
    const err = SipCallError.fromServerError(
      new ServerError(
        'Too Many Requests',
        'twirp error: sip status 486',
        429,
        'failed_precondition',
        {
          sip_status_code: '486',
          sip_status: 'Busy Here',
          error_details: 'CAgS...base64...',
          region: 'us-east',
        },
      ),
    );

    expect(err).toBeInstanceOf(ServerError);
    expect(err.name).toBe('SipCallError');
    expect(err.sipStatusCode).toBe(486);
    expect(err.sipStatus).toBe('Busy Here');

    const printed = err.toString();
    expect(printed).toContain('SipCallError');
    expect(printed).toContain('486');
    expect(printed).toContain('Busy Here');
    expect(printed).toContain('failed_precondition');
    expect(printed).toContain('region=us-east'); // other metadata is surfaced
    expect(printed).not.toContain('error_details'); // opaque blob is omitted
  });

  it('falls back to the original message when there is no SIP status', () => {
    const err = SipCallError.fromServerError(new ServerError('Internal', 'boom', 500, 'internal'));
    expect(err.message).toBe('boom');
  });
});

describe('request id', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const okResponse = () =>
    ({ ok: true, status: 200, json: async () => ({}) }) as unknown as Response;

  const errorResponse = (status: number) =>
    ({
      ok: false,
      status,
      statusText: 'Service Unavailable',
      headers: { get: () => null },
      text: async () => 'unavailable',
    }) as unknown as Response;

  // The header lets the server dedup a request that the SDK replayed.
  it('stamps a request id on every call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse());

    const rpc = new TwirpRpc('https://test.livekit.cloud', 'livekit', { failover: false });
    await rpc.request('RoomService', 'CreateRoom', {}, {});
    await rpc.request('RoomService', 'CreateRoom', {}, {});

    const ids = fetchSpy.mock.calls.map(
      ([, init]) => (init!.headers as Record<string, string>)[REQUEST_ID_HEADER],
    );
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBeTruthy();
    // A new logical call is a new request, so it gets its own id.
    expect(ids[0]).not.toBe(ids[1]);
  });

  // The id is generated once per logical call, so every failover attempt must
  // carry the same value.
  it('keeps the same request id across failover attempts', async () => {
    let attempt = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      // Region discovery, not a replay of the request itself.
      if (`${input}`.endsWith('/settings/regions')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'max-age=0' },
          json: async () => ({
            regions: [
              { url: 'https://r1.retryid.livekit.cloud' },
              { url: 'https://r2.retryid.livekit.cloud' },
            ],
          }),
        } as unknown as Response;
      }
      attempt += 1;
      return attempt < 3 ? errorResponse(503) : okResponse();
    });

    const rpc = new TwirpRpc('https://primary.retryid.livekit.cloud', 'livekit', {
      failoverBackoffMs: 0,
    });
    await rpc.request('RoomService', 'CreateRoom', {}, {});

    const ids = fetchSpy.mock.calls
      .filter(([input]) => !`${input}`.endsWith('/settings/regions'))
      .map(([, init]) => (init!.headers as Record<string, string>)[REQUEST_ID_HEADER]);

    expect(ids).toHaveLength(3);
    expect(ids[0]).toBeTruthy();
    expect(new Set(ids).size).toBe(1);
  });
});

describe('failover response cleanup', () => {
  afterEach(() => vi.restoreAllMocks());

  it('cancels the unread failed body before starting a fallback request', async () => {
    let cancelled = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/settings/regions')) {
        return Response.json({ regions: [{ url: 'https://cleanup-fallback.livekit.cloud' }] });
      }
      if (new URL(String(url)).hostname === 'cleanup-fallback.livekit.cloud') {
        expect(cancelled).toBe(true);
        return Response.json({ ok: true });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('unavailable'));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 503 },
      );
    });
    const rpc = new TwirpRpc('https://cleanup-origin.livekit.cloud', 'livekit', {
      failoverBackoffMs: 0,
    });
    await expect(rpc.request('RoomService', 'CreateRoom', {}, {})).resolves.toEqual({ ok: true });
  });

  it('keeps fallback success when failed-body cancellation rejects', async () => {
    let cancellations = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/settings/regions')) {
        return Response.json({
          regions: [{ url: 'https://cleanup-error-fallback.livekit.cloud' }],
        });
      }
      if (new URL(String(url)).hostname === 'cleanup-error-fallback.livekit.cloud') {
        return Response.json({ ok: true });
      }
      return new Response(
        new ReadableStream({
          cancel() {
            cancellations += 1;
            return Promise.reject(new Error('cleanup failure'));
          },
        }),
        { status: 503 },
      );
    });
    const rpc = new TwirpRpc('https://cleanup-error-origin.livekit.cloud', 'livekit', {
      failoverBackoffMs: 0,
    });
    await expect(rpc.request('RoomService', 'CreateRoom', {}, {})).resolves.toEqual({ ok: true });
    expect(cancellations).toBe(1);
  });

  it('does not let a never-settling body cancellation delay the fallback request', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/settings/regions')) {
        return Response.json({ regions: [{ url: 'https://cleanup-hang-fallback.livekit.cloud' }] });
      }
      if (new URL(String(url)).hostname === 'cleanup-hang-fallback.livekit.cloud') {
        return Response.json({ ok: true });
      }
      return new Response(
        new ReadableStream({
          cancel() {
            return new Promise(() => {});
          },
        }),
        { status: 503 },
      );
    });
    const rpc = new TwirpRpc('https://cleanup-hang-origin.livekit.cloud', 'livekit', {
      failoverBackoffMs: 0,
    });
    await expect(rpc.request('RoomService', 'CreateRoom', {}, {})).resolves.toEqual({ ok: true });
  }, 2000);

  it('keeps the final response body when there is no fallback', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/settings/regions')) return Response.json({ regions: [] });
      return Response.json({ msg: 'original failure', code: 'unavailable' }, { status: 503 });
    });
    const rpc = new TwirpRpc('https://cleanup-terminal.livekit.cloud', 'livekit');
    await expect(rpc.request('RoomService', 'CreateRoom', {}, {})).rejects.toMatchObject({
      message: 'original failure',
      code: 'unavailable',
    } satisfies Partial<ServerError>);
  });
});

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
