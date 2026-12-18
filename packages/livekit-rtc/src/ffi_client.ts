// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  FfiEvent,
  FfiHandle,
  FfiRequest,
  FfiResponse,
  type PartialMessage,
  livekitCopyBuffer,
  livekitDispose,
  livekitFfiRequest,
  livekitInitialize,
  livekitRetrievePtr,
} from '@livekit/rtc-ffi-bindings';
import type { TypedEventEmitter as TypedEmitter } from '@livekit/typed-emitter';
import EventEmitter from 'events';
import { log } from './log.js';
import { SDK_VERSION } from './version.js';

export { FfiHandle, type FfiEvent, type FfiResponse, FfiRequest, livekitDispose as dispose };

export type FfiClientCallbacks = {
  ffi_event: (event: FfiEvent) => void;
};

export enum FfiClientEvent {
  FfiEvent = 'ffi_event',
}

declare global {
  // eslint-disable-next-line no-var
  var _ffiClientInstance: FfiClient | undefined;
}

export class FfiClient extends (EventEmitter as new () => TypedEmitter<FfiClientCallbacks>) {
  /** @internal */
  static get instance(): FfiClient {
    if (!globalThis._ffiClientInstance) {
      globalThis._ffiClientInstance = new FfiClient();
    }
    return globalThis._ffiClientInstance;
  }

  private _nextRequestAsyncId = BigInt(0);

  constructor() {
    super();
    this.setMaxListeners(0);

    livekitInitialize(
      (event_data: Uint8Array) => {
        const event = FfiEvent.fromBinary(event_data);
        this.emit(FfiClientEvent.FfiEvent, event);
      },
      true,
      SDK_VERSION,
    );
  }

  request<T>(req: PartialMessage<FfiRequest>): T {
    const request = new FfiRequest(req);
    const req_data = request.toBinary();
    const res_data = livekitFfiRequest(req_data);
    return FfiResponse.fromBinary(res_data).message.value as T;
  }

  copyBuffer(ptr: bigint, len: number): Uint8Array {
    return livekitCopyBuffer(ptr, len);
  }

  retrievePtr(data: Uint8Array): bigint {
    return livekitRetrievePtr(data);
  }

  getNextRequestAsyncId() {
    return ++this._nextRequestAsyncId;
  }

  /**
   * Resolves with the callback payload of the first event matching `predicate`.
   *
   * If `options.signal` aborts first the returned promise rejects and the
   * listener is removed. The native request that was already sent will still
   * complete, though, and if its callback carries an owned handle (a stream
   * writer, a publication, ...) nobody would ever wrap or release it. Pass
   * `onAbandoned` to receive that late payload exactly once so the handle can be
   * disposed; the temporary listener removes itself as soon as the matching
   * callback arrives.
   */
  async waitFor<T>(
    predicate: (ev: FfiEvent) => boolean,
    options?: { signal?: AbortSignal; onAbandoned?: (payload: T) => void },
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const listener = (ev: FfiEvent) => {
        if (predicate(ev)) {
          cleanup();
          resolve(ev.message.value as T);
        }
      };

      const cleanup = () => {
        this.off(FfiClientEvent.FfiEvent, listener);
        options?.signal?.removeEventListener('abort', onAbort);
      };

      // The request is already in flight when we give up on it: keep listening
      // just long enough to hand its owned handle (if any) to the caller.
      const abandon = () => {
        const onAbandoned = options?.onAbandoned;
        if (!onAbandoned) {
          return;
        }
        const discard = (ev: FfiEvent) => {
          if (predicate(ev)) {
            this.off(FfiClientEvent.FfiEvent, discard);
            try {
              onAbandoned(ev.message.value as T);
            } catch (e) {
              log.warn('failed to release the result of an abandoned FFI request: %s', e);
            }
          }
        };
        this.on(FfiClientEvent.FfiEvent, discard);
      };

      // If an AbortSignal is provided, remove the listener when the signal
      // fires so that pending waitFor() calls don't leak listeners after
      // the room disconnects or the operation is cancelled.
      const onAbort = () => {
        cleanup();
        abandon();
        reject(options?.signal?.reason ?? new Error('waitFor aborted'));
      };

      if (options?.signal?.aborted) {
        abandon();
        reject(options.signal.reason ?? new Error('waitFor aborted'));
        return;
      }

      options?.signal?.addEventListener('abort', onAbort);
      this.on(FfiClientEvent.FfiEvent, listener);
    });
  }
}
