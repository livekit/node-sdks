// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as FfiBindings from '@livekit/rtc-ffi-bindings';
import type {
  ConnectRequest,
  SetLocalTrackPublicationFecProtectionRequest,
  SetRemoteTrackPublicationFecProtectionRequest,
} from '@livekit/rtc-ffi-bindings';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FfiClient } from './ffi_client.js';
import {
  FecProtection,
  FecProtectionLevel,
  FecProtectionMode,
  TrackKind,
  TrackPublishOptions,
} from './index.js';
import { Room, defaultRoomOptions } from './room.js';
import { LocalTrackPublication, RemoteTrackPublication } from './track_publication.js';

// The publications below use a synthetic handle id. Replace FfiHandle with an inert stub so
// that no native drop of an unallocated handle is scheduled at GC time.
vi.mock('@livekit/rtc-ffi-bindings', async () => {
  const actual = await vi.importActual<typeof FfiBindings>('@livekit/rtc-ffi-bindings');
  class FakeFfiHandle {
    private _handle: bigint;
    constructor(handle: bigint) {
      this._handle = handle;
    }
    dispose(): void {}
    get handle(): bigint {
      return this._handle;
    }
  }
  return { ...actual, FfiHandle: FakeFfiHandle };
});

afterEach(() => vi.restoreAllMocks());

const HANDLE_ID = BigInt(42);

function remotePublication(kind: TrackKind): RemoteTrackPublication {
  return new RemoteTrackPublication({
    handle: { id: HANDLE_ID },
    info: { sid: 'TR_TEST', kind },
  } as never);
}

function localPublication(kind: TrackKind): LocalTrackPublication {
  return new LocalTrackPublication({
    handle: { id: HANDLE_ID },
    info: { sid: 'TR_LOCAL', kind },
  } as never);
}

describe('RoomOptions.flexFec', () => {
  it('is enabled by default', () => {
    expect(defaultRoomOptions.flexFec).toBe(true);
  });

  it.each([
    [undefined, true],
    [true, true],
    [false, false],
  ])('connect forwards flexFec=%s as %s', async (flexFec, expected) => {
    const stop = new Error('stop after the connect request');
    const request = vi.spyOn(FfiClient.instance, 'request').mockImplementation(() => {
      throw stop;
    });
    const room = new Room();

    await expect(
      room.connect('ws://localhost:7880', 'token', {
        autoSubscribe: true,
        dynacast: false,
        ...(flexFec === undefined ? {} : { flexFec }),
      }),
    ).rejects.toBe(stop);

    const { message } = request.mock.calls[0]![0] as {
      message: { case: string; value: ConnectRequest };
    };
    expect(message.case).toBe('connect');
    expect(message.value.options?.flexFec).toBe(expected);
    // The field must survive the wire encoding sent to the FFI.
    const decoded = (message.value.constructor as typeof ConnectRequest).fromBinary(
      message.value.toBinary(),
    );
    expect(decoded.options?.flexFec).toBe(expected);
  });
});

describe('LocalTrackPublication.setFecProtection', () => {
  it.each([
    [FecProtectionMode.FEC_MODE_DISABLED, undefined],
    [FecProtectionMode.FEC_MODE_ADAPTIVE, undefined],
    [FecProtectionMode.FEC_MODE_FIXED, FecProtectionLevel.FEC_LEVEL_HIGH],
    [FecProtectionMode.FEC_MODE_MINIMUM, FecProtectionLevel.FEC_LEVEL_LOW],
  ])('sends the request for mode %s and level %s', (mode, level) => {
    const request = vi.spyOn(FfiClient.instance, 'request').mockReturnValue({});
    const publication = localPublication(TrackKind.KIND_VIDEO);

    const protection = new FecProtection({ mode, level });
    publication.setFecProtection(protection);

    expect(request).toHaveBeenCalledTimes(1);
    const { message } = request.mock.calls[0]![0] as {
      message: { case: string; value: SetLocalTrackPublicationFecProtectionRequest };
    };
    expect(message.case).toBe('setLocalTrackPublicationFecProtection');
    expect(message.value.trackPublicationHandle).toBe(HANDLE_ID);
    expect(message.value.protection?.equals(protection)).toBe(true);
  });

  it('throws the error reported by the FFI', () => {
    vi.spyOn(FfiClient.instance, 'request').mockReturnValue({ error: 'set_parameters failed' });
    const publication = localPublication(TrackKind.KIND_VIDEO);

    expect(() =>
      publication.setFecProtection(
        new FecProtection({ mode: FecProtectionMode.FEC_MODE_DISABLED }),
      ),
    ).toThrow(/set_parameters failed/);
  });

  it('rejects an audio publication', () => {
    const request = vi.spyOn(FfiClient.instance, 'request').mockReturnValue({});
    const publication = localPublication(TrackKind.KIND_AUDIO);

    expect(() =>
      publication.setFecProtection(
        new FecProtection({ mode: FecProtectionMode.FEC_MODE_ADAPTIVE }),
      ),
    ).toThrow(/only supported on video publications/);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('RemoteTrackPublication.setFecProtection', () => {
  it.each([
    [FecProtectionMode.FEC_MODE_DISABLED, undefined],
    [FecProtectionMode.FEC_MODE_ADAPTIVE, undefined],
    [FecProtectionMode.FEC_MODE_FIXED, FecProtectionLevel.FEC_LEVEL_HIGH],
    [FecProtectionMode.FEC_MODE_MINIMUM, FecProtectionLevel.FEC_LEVEL_LOW],
  ])('sends the request for mode %s and level %s', (mode, level) => {
    const request = vi.spyOn(FfiClient.instance, 'request').mockReturnValue({});
    const publication = remotePublication(TrackKind.KIND_VIDEO);

    const protection = new FecProtection({ mode, level });
    publication.setFecProtection(protection);

    expect(request).toHaveBeenCalledTimes(1);
    const { message } = request.mock.calls[0]![0] as {
      message: { case: string; value: SetRemoteTrackPublicationFecProtectionRequest };
    };
    expect(message.case).toBe('setRemoteTrackPublicationFecProtection');
    expect(message.value.trackPublicationHandle).toBe(HANDLE_ID);
    expect(message.value.protection?.equals(protection)).toBe(true);
    expect(message.value.protection?.mode).toBe(mode);
    expect(message.value.protection?.level).toBe(level);
  });

  it('rejects an audio publication', () => {
    const request = vi.spyOn(FfiClient.instance, 'request').mockReturnValue({});
    const publication = remotePublication(TrackKind.KIND_AUDIO);

    expect(() =>
      publication.setFecProtection(
        new FecProtection({ mode: FecProtectionMode.FEC_MODE_ADAPTIVE }),
      ),
    ).toThrow(/only supported on video publications/);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('TrackPublishOptions', () => {
  it('carries fec', () => {
    const options = new TrackPublishOptions({
      simulcast: false,
      fec: new FecProtection({
        mode: FecProtectionMode.FEC_MODE_FIXED,
        level: FecProtectionLevel.FEC_LEVEL_MEDIUM,
      }),
    });

    expect(options.fec).toBeDefined();
    expect(options.fec?.level).toBe(FecProtectionLevel.FEC_LEVEL_MEDIUM);
    // The field must survive the wire encoding sent to the FFI.
    const decoded = TrackPublishOptions.fromBinary(options.toBinary());
    expect(decoded.fec?.mode).toBe(FecProtectionMode.FEC_MODE_FIXED);
    expect(decoded.fec?.level).toBe(FecProtectionLevel.FEC_LEVEL_MEDIUM);
  });
});
