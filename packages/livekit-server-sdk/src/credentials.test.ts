// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { AccessToken, TokenVerifier } from './AccessToken.js';
import { AgentDispatchClient } from './AgentDispatchClient.js';
import { ConnectorClient } from './ConnectorClient.js';
import { EgressClient } from './EgressClient.js';
import { IngressClient } from './IngressClient.js';
import { LiveKitAPI } from './LiveKitAPI.js';
import { RoomServiceClient } from './RoomServiceClient.js';
import { ServiceBase } from './ServiceBase.js';
import { SipClient } from './SipClient.js';
import { WebhookReceiver } from './WebhookReceiver.js';

const host = 'http://localhost:7880';
const apiKey = 'test-key';
const secret = 'test-secret-value';
const token = 'test-presigned-token';

/** Every own property reachable from the value, enumerable or not. */
function reachableValues(value: unknown, seen = new Set<unknown>()): Set<unknown> {
  if (seen.has(value)) return seen;
  seen.add(value);
  if (typeof value === 'object' && value !== null) {
    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
      reachableValues(descriptor.value, seen);
    }
  }
  return seen;
}

describe('credentials are not exposed as properties', () => {
  it.each<[string, object]>([
    ['LiveKitAPI', new LiveKitAPI({ host, apiKey, secret })],
    ['ServiceBase', new ServiceBase({ apiKey, secret })],
    ['RoomServiceClient', new RoomServiceClient(host, apiKey, secret)],
    ['EgressClient', new EgressClient(host, apiKey, secret)],
    ['IngressClient', new IngressClient(host, apiKey, secret)],
    ['SipClient', new SipClient(host, apiKey, secret)],
    ['AgentDispatchClient', new AgentDispatchClient(host, apiKey, secret)],
    ['ConnectorClient', new ConnectorClient(host, apiKey, secret)],
    ['AccessToken', new AccessToken(apiKey, secret, { identity: 'me' })],
    ['TokenVerifier', new TokenVerifier(apiKey, secret)],
    ['WebhookReceiver', new WebhookReceiver(apiKey, secret)],
  ])('%s hides the API secret', (_, value) => {
    expect(JSON.stringify(value)).not.toContain(secret);
    expect(reachableValues(value)).not.toContain(secret);
  });

  it.each<[string, object]>([
    ['LiveKitAPI', new LiveKitAPI({ host, token })],
    ['RoomServiceClient', new RoomServiceClient(host, undefined, undefined, { token })],
  ])('%s hides the pre-signed token', (_, value) => {
    expect(JSON.stringify(value)).not.toContain(token);
    expect(reachableValues(value)).not.toContain(token);
  });
});
