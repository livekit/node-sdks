// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { SensitiveInputErrorReason } from '@livekit/protocol';
import * as jose from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessToken, TokenVerifier } from './AccessToken.js';
import { ConnectorClient } from './ConnectorClient.js';
import { SipClient } from './SipClient.js';
import { SensitiveInputServerError, ServerError, asSensitiveInputError } from './TwirpRPC.js';

type Call = { url: string; body: Record<string, unknown>; auth: Record<string, unknown> };

// Captures each request's URL, JSON body and token claims, and answers with the
// replies in order.
function mockApi(...replies: Array<() => Response>) {
  const calls: Call[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const headers = init!.headers as Record<string, string>;
    calls.push({
      url: String(url),
      body: JSON.parse(init!.body as string),
      auth: jose.decodeJwt(headers.Authorization!.replace('Bearer ', '')),
    });
    return replies[calls.length - 1]!();
  });
  return calls;
}

const ok = (body: unknown) => () =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

const refused =
  (reason: string, contentType = 'application/json') =>
  () =>
    new Response(
      JSON.stringify({
        code: 'failed_precondition',
        msg: 'refused',
        meta: { sensitive_input_reason: reason },
      }),
      {
        status: 412,
        statusText: 'Precondition Failed',
        headers: { 'content-type': contentType },
      },
    );

const host = 'http://localhost:7880';

describe('SensitiveInputServerError', () => {
  it.each([
    ['SIE_CALL_NOT_ANSWERED', SensitiveInputErrorReason.SIE_CALL_NOT_ANSWERED],
    ['SIE_FROM_A_NEWER_SERVER', SensitiveInputErrorReason.SIE_UNKNOWN],
    ['3', SensitiveInputErrorReason.SIE_UNKNOWN],
  ])('reads reason %s', (meta, reason) => {
    const err = asSensitiveInputError(
      new ServerError('Precondition Failed', 'refused', 412, 'failed_precondition', {
        sensitive_input_reason: meta,
      }),
    );
    expect(err).toBeInstanceOf(SensitiveInputServerError);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as SensitiveInputServerError).reason).toBe(reason);
  });

  it('leaves an error without a sensitive input reason unchanged', () => {
    const err = new ServerError('Not Found', 'no such call', 404, 'not_found');
    expect(asSensitiveInputError(err)).toBe(err);
  });
});

describe('SipClient sensitive input', () => {
  afterEach(() => vi.restoreAllMocks());
  const client = () => new SipClient(host, 'key', 'secret');

  it('starts, lists and stops with the SIP call grant', async () => {
    const calls = mockApi(
      ok({ sensitive_input_id: 'SI_abc123' }),
      ok({ sensitiveInputs: [{ sensitiveInputId: 'SI_abc123' }] }),
      ok({}),
    );
    const info = await client().startSipSensitiveInput('SCL_abc123');
    expect(info.sensitiveInputId).toBe('SI_abc123');

    const list = await client().listSipSensitiveInputs('SCL_abc123');
    expect(list.map((i) => i.sensitiveInputId)).toEqual(['SI_abc123']);

    await client().stopSipSensitiveInput('SCL_abc123', 'SI_abc123');

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/twirp/livekit.SIP/StartSIPSensitiveInput',
      '/twirp/livekit.SIP/ListSIPSensitiveInputs',
      '/twirp/livekit.SIP/StopSIPSensitiveInput',
    ]);
    expect(calls.map((c) => c.body)).toEqual([
      { sipCallId: 'SCL_abc123' },
      { sipCallId: 'SCL_abc123' },
      { sipCallId: 'SCL_abc123', sensitiveInputId: 'SI_abc123' },
    ]);
    for (const c of calls) {
      expect(c.auth.sip).toEqual({ call: true });
    }
  });

  it.each(['application/json', 'application/json; charset=utf-8'])(
    'throws SensitiveInputServerError with the reason (content-type %s)',
    async (contentType) => {
      mockApi(refused('SIE_CALL_NOT_ANSWERED', contentType));
      const err = await client()
        .startSipSensitiveInput('SCL_abc123')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SensitiveInputServerError);
      expect((err as SensitiveInputServerError).reason).toBe(
        SensitiveInputErrorReason.SIE_CALL_NOT_ANSWERED,
      );
      expect((err as SensitiveInputServerError).status).toBe(412);
    },
  );
});

describe('ConnectorClient sensitive input', () => {
  afterEach(() => vi.restoreAllMocks());
  const client = () => new ConnectorClient(host, 'key', 'secret');

  it('sends the call ID in the oneof with the room create grant', async () => {
    const calls = mockApi(
      ok({ sensitiveInputId: 'SI_abc123' }),
      ok({ sensitiveInputs: [] }),
      ok({}),
    );
    await client().startConnectorSensitiveInput({ twilioCallId: 'CALL_TWabc123' });
    await client().listConnectorSensitiveInputs({ whatsappCallId: 'wacid.HBgLABC' });
    await client().stopConnectorSensitiveInput({ twilioCallId: 'CALL_TWabc123' }, 'SI_abc123');

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/twirp/livekit.Connector/StartConnectorSensitiveInput',
      '/twirp/livekit.Connector/ListConnectorSensitiveInputs',
      '/twirp/livekit.Connector/StopConnectorSensitiveInput',
    ]);
    expect(calls.map((c) => c.body)).toEqual([
      { twilioCallId: 'CALL_TWabc123' },
      { whatsappCallId: 'wacid.HBgLABC' },
      { twilioCallId: 'CALL_TWabc123', sensitiveInputId: 'SI_abc123' },
    ]);
    for (const c of calls) {
      expect((c.auth.video as Record<string, unknown>).roomCreate).toBe(true);
    }
  });
});

describe('canReceiveSensitiveData grant', () => {
  it('is encoded in the token and verified back', async () => {
    const t = new AccessToken('abcdefg', 'abababa', { identity: 'payments' });
    t.addGrant({ roomJoin: true, room: 'r', canReceiveSensitiveData: ['call_input'] });
    const jwt = await t.toJwt();

    expect((jose.decodeJwt(jwt).video as Record<string, unknown>).canReceiveSensitiveData).toEqual([
      'call_input',
    ]);
    const claims = await new TokenVerifier('abcdefg', 'abababa').verify(jwt);
    expect(claims.video?.canReceiveSensitiveData).toEqual(['call_input']);
  });
});
