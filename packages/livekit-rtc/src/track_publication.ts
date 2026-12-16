// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { EncryptionType, FecProtection } from '@livekit/rtc-ffi-bindings';
import type {
  SetLocalTrackPublicationFecProtectionResponse,
  SetRemoteTrackPublicationFecProtectionResponse,
  SetSubscribedResponse,
} from '@livekit/rtc-ffi-bindings';
import {
  SetLocalTrackPublicationFecProtectionRequest,
  SetRemoteTrackPublicationFecProtectionRequest,
  SetSubscribedRequest,
  TrackKind,
} from '@livekit/rtc-ffi-bindings';
import type {
  OwnedTrackPublication,
  TrackPublicationInfo,
  TrackSource,
} from '@livekit/rtc-ffi-bindings';
import { FfiHandle } from '@livekit/rtc-ffi-bindings';
import { FfiClient } from './ffi_client.js';
import type { Track } from './track.js';

export abstract class TrackPublication {
  /** @internal */
  ffiHandle: FfiHandle;

  /** @internal */
  info?: TrackPublicationInfo;
  track?: Track;

  constructor(ownedInfo: OwnedTrackPublication) {
    this.info = ownedInfo.info;
    this.ffiHandle = new FfiHandle(ownedInfo.handle!.id!);
  }

  get sid(): string | undefined {
    return this.info?.sid;
  }

  get name(): string | undefined {
    return this.info?.name;
  }

  get kind(): TrackKind | undefined {
    return this.info?.kind;
  }

  get source(): TrackSource | undefined {
    return this.info?.source;
  }

  get simulcasted(): boolean | undefined {
    return this.info?.simulcasted;
  }

  get width(): number | undefined {
    return this.info?.width;
  }

  get height(): number | undefined {
    return this.info?.height;
  }

  get mimeType(): string | undefined {
    return this.info?.mimeType;
  }

  get muted(): boolean | undefined {
    return this.info?.muted;
  }

  get encryptionType(): EncryptionType | undefined {
    return this.info?.encryptionType;
  }

  /**
   * Update the publication's info in place. Used by the SDK when the
   * server re-issues IDs / metadata for an existing publication (e.g.
   * after a full reconnect). Application code holding a cached
   * publication reference continues to read fresh values via the
   * unchanged object identity.
   * @internal
   */
  updateInfo(info: TrackPublicationInfo): void {
    this.info = info;
  }
}

export class LocalTrackPublication extends TrackPublication {
  private firstSubscription: Promise<void>;
  private firstSubscriptionResolver: (() => void) | null = null;

  constructor(ownedInfo: OwnedTrackPublication) {
    super(ownedInfo);
    this.firstSubscription = new Promise<void>((resolve) => {
      this.firstSubscriptionResolver = resolve;
    });
  }

  async waitForSubscription(): Promise<void> {
    await this.firstSubscription;
  }

  /**
   * Change the FlexFEC protection this published video track sends.
   *
   * Published video tracks without simulcast send adaptive protection by default, see
   * `TrackPublishOptions.fec`. Use `FEC_MODE_FIXED` or `FEC_MODE_MINIMUM` with a level,
   * `FEC_MODE_ADAPTIVE` to follow packet loss, or `FEC_MODE_DISABLED` to stop sending repair
   * packets. The setting changes without renegotiation and is kept when the track is republished
   * after a full reconnect. It has no effect on simulcast tracks, or when the room disables
   * FlexFEC (`RoomOptions.flexFec`).
   *
   * @example
   * ```ts
   * publication.setFecProtection(
   *   new FecProtection({
   *     mode: FecProtectionMode.FEC_MODE_FIXED,
   *     level: FecProtectionLevel.FEC_LEVEL_HIGH,
   *   }),
   * );
   * ```
   *
   * @param protection - The FEC mode and level to send.
   * @throws Error if the publication is not a video track, or if the protection could not be
   * applied to the sender.
   */
  setFecProtection(protection: FecProtection) {
    if (this.kind !== TrackKind.KIND_VIDEO) {
      throw new Error(`setFecProtection is only supported on video publications (sid=${this.sid})`);
    }
    const req = new SetLocalTrackPublicationFecProtectionRequest({
      trackPublicationHandle: this.ffiHandle.handle,
      protection,
    });

    const res = FfiClient.instance.request<SetLocalTrackPublicationFecProtectionResponse>({
      message: { case: 'setLocalTrackPublicationFecProtection', value: req },
    });
    if (res.error) {
      throw new Error(`failed to set FEC protection (sid=${this.sid}): ${res.error}`);
    }
  }

  /** @internal */
  resolveFirstSubscription(): void {
    if (this.firstSubscriptionResolver) {
      this.firstSubscriptionResolver();
      this.firstSubscriptionResolver = null;
    }
  }
}

export class RemoteTrackPublication extends TrackPublication {
  subscribed: boolean = false;

  constructor(ownedInfo: OwnedTrackPublication) {
    super(ownedInfo);
  }

  setSubscribed(subscribed: boolean) {
    const req = new SetSubscribedRequest({
      subscribe: subscribed,
      publicationHandle: this.ffiHandle.handle,
    });

    FfiClient.instance.request<SetSubscribedResponse>({
      message: { case: 'setSubscribed', value: req },
    });
  }

  /**
   * Request FlexFEC repair packets from the server for this video track.
   *
   * With `RoomOptions.flexFec` enabled, the default, every subscribed video track requests
   * adaptive repairs until this changes it; when disabled, the request is ignored. Use
   * `FEC_MODE_FIXED` or `FEC_MODE_MINIMUM` with a level (`FEC_LEVEL_LOW`, `FEC_LEVEL_MEDIUM` or
   * `FEC_LEVEL_HIGH`, about 15/25/35% overhead), `FEC_MODE_ADAPTIVE` to follow packet loss, or
   * `FEC_MODE_DISABLED` to stop. The setting changes without renegotiation and is kept across
   * resubscriptions and full reconnects, so it can be called before the track is subscribed. It
   * only takes effect when downstream FlexFEC is enabled on the server.
   *
   * Published video tracks send adaptive FlexFEC by default; set `fec` on
   * `TrackPublishOptions` or call `LocalTrackPublication.setFecProtection` to change it. It only
   * applies with `simulcast: false`.
   *
   * @example
   * ```ts
   * publication.setFecProtection(
   *   new FecProtection({
   *     mode: FecProtectionMode.FEC_MODE_FIXED,
   *     level: FecProtectionLevel.FEC_LEVEL_MEDIUM,
   *   }),
   * );
   * ```
   *
   * @param protection - The FEC mode and level to request.
   * @throws Error if the publication is not a video track.
   */
  setFecProtection(protection: FecProtection) {
    if (this.kind !== TrackKind.KIND_VIDEO) {
      throw new Error(`setFecProtection is only supported on video publications (sid=${this.sid})`);
    }
    const req = new SetRemoteTrackPublicationFecProtectionRequest({
      trackPublicationHandle: this.ffiHandle.handle,
      protection,
    });

    FfiClient.instance.request<SetRemoteTrackPublicationFecProtectionResponse>({
      message: { case: 'setRemoteTrackPublicationFecProtection', value: req },
    });
  }
}
