// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Mutex } from '@livekit/mutex';
import {
  ByteStreamOpenCallback,
  FfiEvent,
  OwnedByteStreamWriter,
  OwnedTextStreamWriter,
  OwnedTrackPublication,
  PublishTrackCallback,
  TextStreamOpenCallback,
  TrackPublishOptions,
} from '@livekit/rtc-ffi-bindings';
import type * as FfiBindings from '@livekit/rtc-ffi-bindings';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FfiClient, FfiClientEvent } from './ffi_client.js';
import { LocalParticipant } from './participant.js';
import { LocalAudioTrack } from './track.js';

// Replace FfiHandle with a recording stub: no native handle is allocated, and
// the test can assert which owned handles were released.
const disposed = vi.hoisted(() => [] as bigint[]);
vi.mock('@livekit/rtc-ffi-bindings', async () => {
  const actual = await vi.importActual<typeof FfiBindings>('@livekit/rtc-ffi-bindings');
  class FakeFfiHandle {
    constructor(private _handle: bigint) {}
    dispose(): void {
      disposed.push(this._handle);
    }
    get handle(): bigint {
      return this._handle;
    }
  }
  return { ...actual, FfiHandle: FakeFfiHandle };
});

const ASYNC_ID = BigInt(42);
const HANDLE = BigInt(777);

const emit = (message: FfiEvent['message']) =>
  FfiClient.instance.emit(FfiClientEvent.FfiEvent, new FfiEvent({ message }));

const textOpenResult = () =>
  emit({
    case: 'textStreamOpen',
    value: new TextStreamOpenCallback({
      asyncId: ASYNC_ID,
      result: {
        case: 'writer',
        value: new OwnedTextStreamWriter({ handle: { id: HANDLE }, info: {} }),
      },
    }),
  });

const byteOpenResult = () =>
  emit({
    case: 'byteStreamOpen',
    value: new ByteStreamOpenCallback({
      asyncId: ASYNC_ID,
      result: {
        case: 'writer',
        value: new OwnedByteStreamWriter({ handle: { id: HANDLE }, info: {} }),
      },
    }),
  });

const publishResult = () =>
  emit({
    case: 'publishTrack',
    value: new PublishTrackCallback({
      asyncId: ASYNC_ID,
      message: {
        case: 'publication',
        value: new OwnedTrackPublication({ handle: { id: HANDLE }, info: { sid: 'TR_x' } }),
      },
    }),
  });

describe('FFI request abandoned by disconnect', () => {
  let controller: AbortController;
  let participant: LocalParticipant;

  beforeEach(() => {
    disposed.length = 0;
    controller = new AbortController();
    vi.spyOn(FfiClient.instance, 'request').mockReturnValue({ asyncId: ASYNC_ID } as never);
    participant = new LocalParticipant(
      { handle: { id: BigInt(1) }, info: { identity: 'me' } } as never,
      new Mutex(),
      controller.signal,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    FfiClient.instance.removeAllListeners(FfiClientEvent.FfiEvent);
  });

  const cases: Array<[string, () => Promise<unknown>, () => void]> = [
    ['streamText', () => participant.streamText(), textOpenResult],
    ['streamBytes', () => participant.streamBytes({ name: 'f' }), byteOpenResult],
    [
      'publishTrack',
      () =>
        participant.publishTrack(
          Object.create(LocalAudioTrack.prototype, {
            ffi_handle: { value: { handle: BigInt(5) } },
          }),
          new TrackPublishOptions(),
        ),
      publishResult,
    ],
  ];

  for (const [name, call, callback] of cases) {
    it(`${name}: disposes the owned handle when the callback lands after an abort`, async () => {
      const pending = call();
      const rejected = expect(pending).rejects.toBeDefined();
      await new Promise((r) => setImmediate(r)); // let the request reach waitFor()
      controller.abort(new Error('disconnected'));
      await rejected;
      expect(FfiClient.instance.listenerCount(FfiClientEvent.FfiEvent)).toBe(1); // discard listener only
      callback();
      expect(disposed).toEqual([HANDLE]);
      // one-shot: the discard listener removes itself once the callback arrived
      expect(FfiClient.instance.listenerCount(FfiClientEvent.FfiEvent)).toBe(0);
    });

    it(`${name}: disposes the owned handle when the signal was already aborted`, async () => {
      controller.abort(new Error('disconnected'));
      await expect(call()).rejects.toBeDefined();
      callback();
      expect(disposed).toEqual([HANDLE]);
    });

    it(`${name}: does not dispose the handle on the normal (not aborted) path`, async () => {
      const pending = call();
      await new Promise((r) => setImmediate(r)); // let the request reach waitFor()
      callback();
      await pending.catch(() => undefined);
      expect(disposed).not.toContain(HANDLE);
    });
  }

  it('ignores unrelated callbacks and error results for an abandoned request', async () => {
    const pending = participant.streamText();
    const rejected = expect(pending).rejects.toBeDefined();
    controller.abort(new Error('disconnected'));
    await rejected;
    emit({
      case: 'textStreamOpen',
      value: new TextStreamOpenCallback({
        asyncId: BigInt(99),
        result: { case: 'error', value: { description: 'x' } as never },
      }),
    });
    expect(disposed).toEqual([]);
    emit({
      case: 'textStreamOpen',
      value: new TextStreamOpenCallback({
        asyncId: ASYNC_ID,
        result: { case: 'error', value: { description: 'x' } as never },
      }),
    });
    expect(disposed).toEqual([]);
    expect(FfiClient.instance.listenerCount(FfiClientEvent.FfiEvent)).toBe(0);
  });
});
