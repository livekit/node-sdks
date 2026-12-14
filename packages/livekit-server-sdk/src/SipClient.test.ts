// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { RoomAgentDispatch, SIPAgentSplit, SIPDialtone } from '@livekit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CreateSipParticipantOptions, TransferSipParticipantOptions } from './SipClient.js';
import { SipAgentSplitNotStoredError, SipClient } from './SipClient.js';

describe('SipClient dialing options', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Captures the JSON body and the request timeout of every API call.
  function mockApi(reply: Record<string, unknown> = {}) {
    const bodies: Record<string, unknown>[] = [];
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(ms);
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(init!.body as string));
      return { ok: true, status: 200, json: async () => reply } as unknown as Response;
    });
    return { bodies, timeouts };
  }

  const client = () => new SipClient('http://localhost:7880', 'key', 'secret');

  it('createSipParticipant does not modify the options passed in', async () => {
    const { bodies, timeouts } = mockApi();
    const opts: CreateSipParticipantOptions = { waitUntilAnswered: true };

    await client().createSipParticipant('ST_trunk', '+15105550100', 'room', opts);

    expect(opts).toEqual({ waitUntilAnswered: true });
    expect(bodies[0]?.ringingTimeout).toBe('30s');
    expect(timeouts).toEqual([32_000]);
  });

  it('createSipParticipant accepts frozen options', async () => {
    const { bodies, timeouts } = mockApi();
    const opts = Object.freeze({ waitUntilAnswered: true, ringingTimeout: 45 });

    await client().createSipParticipant('ST_trunk', '+15105550100', 'room', opts);

    expect(bodies[0]?.ringingTimeout).toBe('45s');
    expect(timeouts).toEqual([47_000]);
  });

  it('transferSipParticipant does not modify the options passed in', async () => {
    const { bodies, timeouts } = mockApi();
    const opts: TransferSipParticipantOptions = { playDialtone: true };

    await client().transferSipParticipant('room', 'caller', 'tel:+15105550100', opts);

    expect(opts).toEqual({ playDialtone: true });
    expect(bodies[0]?.ringingTimeout).toBe('30s');
    expect(timeouts).toEqual([32_000]);
  });

  it('transferSipParticipant accepts frozen options', async () => {
    const { timeouts } = mockApi();
    const opts = Object.freeze({ playDialtone: true, timeout: 60 });

    await client().transferSipParticipant('room', 'caller', 'tel:+15105550100', opts);

    expect(timeouts).toEqual([60_000]);
  });

  it('createSipParticipant sends the requested dial tone', async () => {
    const { bodies } = mockApi();

    await client().createSipParticipant('ST_trunk', '+15105550100', 'room', {
      dialtone: SIPDialtone.SIP_DIALTONE_US,
    });

    expect(bodies[0]?.dialtone).toBe('SIP_DIALTONE_US');
  });

  it('transferSipParticipant sends the requested dial tone', async () => {
    const { bodies } = mockApi();

    await client().transferSipParticipant('room', 'caller', 'tel:+15105550100', {
      dialtone: SIPDialtone.SIP_DIALTONE_ETSI,
    });

    expect(bodies[0]?.dialtone).toBe('SIP_DIALTONE_ETSI');
  });

  it('omits the dial tone when none is requested', async () => {
    const { bodies } = mockApi();

    await client().createSipParticipant('ST_trunk', '+15105550100', 'room', { playDialtone: true });

    expect(bodies[0]?.dialtone).toBeUndefined();
    expect(bodies[0]?.playDialtone).toBe(true);
  });

  const agentSplit = new SIPAgentSplit({
    targets: [
      { agent: new RoomAgentDispatch({ agentName: 'stable' }), weight: 90 },
      { agent: new RoomAgentDispatch({ agentName: 'canary' }), weight: 10 },
    ],
  });

  it('createSipDispatchRule sends a rule with an agent split in dispatchRule', async () => {
    const { bodies } = mockApi({ sipDispatchRuleId: 'SDR_rule', agentSplit: agentSplit.toJson() });

    await client().createSipDispatchRule(
      { type: 'individual', roomPrefix: 'call' },
      { name: 'split', trunkIds: ['ST_trunk'], agentSplit },
    );

    // The top-level fields have no agent split, so the full rule goes in dispatchRule.
    expect(bodies[0]).toEqual({
      dispatchRule: {
        name: 'split',
        trunkIds: ['ST_trunk'],
        rule: { dispatchRuleIndividual: { roomPrefix: 'call' } },
        agentSplit: {
          targets: [
            { agent: { agentName: 'stable' }, weight: 90 },
            { agent: { agentName: 'canary' }, weight: 10 },
          ],
        },
      },
    });
  });

  it('createSipDispatchRule keeps the top-level fields without an agent split', async () => {
    const { bodies } = mockApi();

    await client().createSipDispatchRule(
      { type: 'individual', roomPrefix: 'call' },
      { name: 'plain', trunkIds: ['ST_trunk'] },
    );

    expect(bodies[0]).toEqual({
      name: 'plain',
      trunkIds: ['ST_trunk'],
      rule: { dispatchRuleIndividual: { roomPrefix: 'call' } },
    });
  });

  it('createSipDispatchRule fails when the server does not keep the agent split', async () => {
    // A server from before the agent split creates the rule and ignores the field.
    mockApi({ sipDispatchRuleId: 'SDR_rule', name: 'split' });

    const created = client().createSipDispatchRule(
      { type: 'individual', roomPrefix: 'call' },
      { name: 'split', agentSplit },
    );

    await expect(created).rejects.toThrow(SipAgentSplitNotStoredError);
    // The error carries the rule, so that the caller can update or delete it.
    await expect(created).rejects.toMatchObject({ rule: { sipDispatchRuleId: 'SDR_rule' } });
  });
});
