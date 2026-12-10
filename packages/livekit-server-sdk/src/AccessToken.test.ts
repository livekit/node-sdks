// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  RoomAgentDispatch,
  RoomCompositeEgressRequest,
  RoomConfiguration,
  RoomEgress,
} from '@livekit/protocol';
import * as jose from 'jose';
import { describe, expect, it } from 'vitest';
import { AccessToken, TokenVerifier } from './AccessToken.js';
import type { ClaimGrants } from './grants.js';

const testApiKey = 'abcdefg';
const testSecret = 'abababa';

describe('encoded tokens are valid', () => {
  const t = new AccessToken(testApiKey, testSecret, {
    identity: 'me',
    name: 'myname',
  });
  t.addGrant({ room: 'myroom' });
  const EncodedTestSecret = new TextEncoder().encode(testSecret);
  it('can be decoded', async () => {
    const { payload } = await jose.jwtVerify(await t.toJwt(), EncodedTestSecret, {
      issuer: testApiKey,
    });

    expect(payload).not.toBe(undefined);
  });

  it('has name set', async () => {
    const { payload } = await jose.jwtVerify(await t.toJwt(), EncodedTestSecret, {
      issuer: testApiKey,
    });

    expect(payload.name).toBe('myname');
  });

  it('has video grants set', async () => {
    const { payload } = await jose.jwtVerify(await t.toJwt(), EncodedTestSecret, {
      issuer: testApiKey,
    });

    expect(payload.video).toBeTruthy();
    expect((payload as ClaimGrants).video?.room).toEqual('myroom');
  });
});

describe('identity is required for only join grants', () => {
  it('allows empty identity for create', async () => {
    const t = new AccessToken(testApiKey, testSecret);
    t.addGrant({ roomCreate: true });

    expect(await t.toJwt()).toBeTruthy();
  });
  it('throws error when identity is not provided for join', async () => {
    const t = new AccessToken(testApiKey, testSecret);
    t.addGrant({ roomJoin: true });

    await expect(t.toJwt()).rejects.toThrow();
  });
});

describe('verify token is valid', () => {
  it('rejects a token that omits exp', async () => {
    const secret = new TextEncoder().encode(testSecret);
    const token = await new jose.SignJWT({ video: { roomCreate: true } })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(testApiKey)
      .setSubject('me')
      .setNotBefore(new Date())
      .sign(secret);

    const v = new TokenVerifier(testApiKey, testSecret);
    await expect(v.verify(token)).rejects.toThrow();
  });

  it('can decode encoded token', async () => {
    const t = new AccessToken(testApiKey, testSecret);
    t.sha256 = 'abcdefg';
    t.kind = 'agent';
    t.addGrant({ roomCreate: true });
    t.attributes = { foo: 'bar', live: 'kit' };

    const v = new TokenVerifier(testApiKey, testSecret);
    const decoded = await v.verify(await t.toJwt());

    expect(decoded).not.toBe(undefined);
    expect(decoded.sha256).toEqual('abcdefg');
    expect(decoded.video?.roomCreate).toBeTruthy();
    expect(decoded.kind).toEqual('agent');
    expect(decoded.attributes).toEqual(t.attributes);
  });
});

describe('adding grants should not overwrite existing grants', () => {
  const EncodedTestSecret = new TextEncoder().encode(testSecret);

  it('should not overwrite existing grants', async () => {
    const t = new AccessToken(testApiKey, testSecret, {
      identity: 'me',
      name: 'myname',
    });
    t.addGrant({ roomCreate: true });
    t.addGrant({ roomJoin: true });

    const { payload }: jose.JWTVerifyResult<ClaimGrants> = await jose.jwtVerify(
      await t.toJwt(),
      EncodedTestSecret,
      { issuer: testApiKey },
    );
    expect(payload.video?.roomCreate).toBeTruthy();
    expect(payload.video?.roomJoin).toBeTruthy();
  });
});

describe('room configuration with agents and egress', () => {
  it('should set agents and egress in room configuration', async () => {
    const t = new AccessToken(testApiKey, testSecret, {
      identity: 'test-identity',
    });

    const roomConfig = new RoomConfiguration({
      name: 'test-room',
      maxParticipants: 10,
    });

    const agents: RoomAgentDispatch[] = [
      new RoomAgentDispatch({
        agentName: 'agent1',
        metadata: 'metadata-1',
      }),
      new RoomAgentDispatch({
        agentName: 'agent2',
        metadata: 'metadata-2',
      }),
    ];

    const egress = new RoomEgress({
      room: new RoomCompositeEgressRequest({ roomName: 'test-room' }),
    });

    roomConfig.agents = agents;
    roomConfig.egress = egress;

    t.roomConfig = roomConfig;

    const v = new TokenVerifier(testApiKey, testSecret);
    const decoded = await v.verify(await t.toJwt());

    expect(decoded.roomConfig).toBeDefined();
    expect(decoded.roomConfig?.name).toEqual('test-room');
    expect(decoded.roomConfig?.maxParticipants).toEqual(10);
    expect(decoded.roomConfig?.agents).toHaveLength(2);
    expect(decoded.roomConfig?.agents?.[0]?.agentName).toEqual('agent1');
    expect(decoded.roomConfig?.agents?.[0]?.metadata).toEqual('metadata-1');
    expect(decoded.roomConfig?.agents?.[1]?.agentName).toEqual('agent2');
    expect(decoded.roomConfig?.agents?.[1]?.metadata).toEqual('metadata-2');
    expect(decoded.roomConfig?.egress?.room?.roomName).toEqual('test-room');
  });
});

describe('claims as JSON', () => {
  it('matches the grants toJwt signs, without the registered claims', async () => {
    const t = new AccessToken(testApiKey, testSecret, {
      identity: 'agent-1',
      name: 'Agent',
      metadata: 'md',
      attributes: { foo: 'bar' },
    });
    t.kind = 'agent';
    t.addGrant({ roomJoin: true, room: 'myroom', canPublish: true, canPublishSources: [1, 2] });
    t.addSIPGrant({ call: true });

    const claims = JSON.parse(t.toClaimsJson());
    const { payload } = await jose.jwtVerify(
      await t.toJwt(),
      new TextEncoder().encode(testSecret),
      { issuer: testApiKey },
    );
    const { iss, sub, exp, nbf, ...signed } = payload;

    expect(sub).toEqual('agent-1');
    expect(iss && exp && nbf).toBeTruthy();
    expect(claims).toEqual({ ...signed, identity: 'agent-1' });
    expect(claims.video).toEqual({
      roomJoin: true,
      room: 'myroom',
      canPublish: true,
      canPublishSources: ['camera', 'microphone'],
    });
  });

  it('works without an API key or secret', () => {
    const t = new AccessToken(undefined, undefined, { identity: 'me' });
    t.addGrant({ roomAdmin: true, room: 'myroom' });

    expect(JSON.parse(t.toClaimsJson())).toEqual({
      identity: 'me',
      video: { roomAdmin: true, room: 'myroom' },
    });
  });

  it('still needs an API key and secret to sign', async () => {
    const t = new AccessToken(undefined, undefined, { identity: 'me' });

    await expect(t.toJwt()).rejects.toThrow('api-key and api-secret must be set');
  });
});

describe('agent grants', () => {
  it('signs a thread grant with its endpoint grant', async () => {
    const t = new AccessToken(testApiKey, testSecret, { identity: 'user-42' });
    t.addAgentEndpointGrant({ call: true });
    t.addAgentThreadGrant({ scope: 'user:42', create: true, write: true, read: true });

    const decoded = await new TokenVerifier(testApiKey, testSecret).verify(await t.toJwt());

    expect(decoded.agentEndpoint).toEqual({ call: true });
    expect(decoded.agentThread).toEqual({
      scope: 'user:42',
      create: true,
      write: true,
      read: true,
    });
    expect(decoded.agentDatabase).toBeUndefined();
  });

  it('signs a delegation token', async () => {
    const t = new AccessToken(testApiKey, testSecret, { identity: 'delegate', ttl: '1h' });
    t.addAgentEndpointGrant({ call: true, agentName: 'billing', deployment: 'default' });
    t.addAgentThreadGrant({ threadIds: ['AT_1'], read: true, write: true });

    const decoded = await new TokenVerifier(testApiKey, testSecret).verify(await t.toJwt());

    expect(decoded.sub).toEqual('delegate');
    expect(decoded.agentEndpoint).toEqual({
      call: true,
      agentName: 'billing',
      deployment: 'default',
    });
    expect(decoded.agentThread).toEqual({ threadIds: ['AT_1'], read: true, write: true });
  });

  it('signs a database grant', async () => {
    const t = new AccessToken(testApiKey, testSecret);
    t.addAgentDatabaseGrant({ databaseIds: ['DB_1'], read: true, write: true, list: true });

    const decoded = await new TokenVerifier(testApiKey, testSecret).verify(await t.toJwt());

    expect(decoded.agentDatabase).toEqual({
      databaseIds: ['DB_1'],
      read: true,
      write: true,
      list: true,
    });
  });

  it('merges a grant into any added before', () => {
    const t = new AccessToken();
    t.addAgentEndpointGrant({ call: true });
    t.addAgentEndpointGrant({ agentName: 'billing' });
    t.addAgentThreadGrant({ scope: 'user:42', create: true, write: true });
    t.addAgentThreadGrant({ threadIds: ['AT_1'], read: true });
    t.addAgentThreadGrant({ threadIds: ['AT_2'], read: true });
    t.addAgentDatabaseGrant({ databaseIds: ['DB_1'], read: true });
    t.addAgentDatabaseGrant({ create: true });

    const claims = JSON.parse(t.toClaimsJson());
    expect(claims.agentEndpoint).toEqual({ call: true, agentName: 'billing' });
    // a later threadIds replaces an earlier one, as canPublishSources does
    expect(claims.agentThread).toEqual({
      scope: 'user:42',
      threadIds: ['AT_2'],
      create: true,
      write: true,
      read: true,
    });
    expect(claims.agentDatabase).toEqual({ databaseIds: ['DB_1'], read: true, create: true });
  });

  it('includes the agent grants in the claims as JSON', () => {
    const t = new AccessToken(undefined, undefined, { identity: 'worker' });
    t.addAgentThreadGrant({ all: true, list: true, read: true });

    expect(JSON.parse(t.toClaimsJson())).toEqual({
      identity: 'worker',
      agentThread: { all: true, list: true, read: true },
    });
  });

  it('combines subjects, which add up', () => {
    const t = new AccessToken();
    t.addAgentThreadGrant({ scope: 'user:42', threadIds: ['AT_1'], read: true, write: true });
    expect(JSON.parse(t.toClaimsJson()).agentThread).toEqual({
      scope: 'user:42',
      threadIds: ['AT_1'],
      read: true,
      write: true,
    });

    const all = new AccessToken();
    all.addAgentThreadGrant({ all: true, scope: 'user:42', create: true, list: true });
    expect(JSON.parse(all.toClaimsJson()).agentThread).toEqual({
      all: true,
      scope: 'user:42',
      create: true,
      list: true,
    });
  });

  it('rejects grants the server would refuse, at compile time', () => {
    const t = new AccessToken();
    // @ts-expect-error a thread grant names a subject
    t.addAgentThreadGrant({ read: true });
    // @ts-expect-error all without a scope cannot create
    t.addAgentThreadGrant({ all: true, create: true });
    // @ts-expect-error only a scope can create
    t.addAgentThreadGrant({ threadIds: ['AT_1'], create: true });
    // @ts-expect-error all without a scope cannot create
    t.addAgentThreadGrant({ all: true, threadIds: ['AT_1'], create: true });
    // @ts-expect-error threadIds cannot list
    t.addAgentThreadGrant({ threadIds: ['AT_1'], list: true });
    // @ts-expect-error a grant of threadIds cannot turn all off
    t.addAgentThreadGrant({ threadIds: ['AT_1'], all: false });
    // @ts-expect-error read needs databaseIds
    t.addAgentDatabaseGrant({ read: true });
    // @ts-expect-error delete needs databaseIds
    t.addAgentDatabaseGrant({ create: true, delete: true });
  });
});
