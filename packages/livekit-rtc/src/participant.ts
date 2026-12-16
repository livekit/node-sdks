// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type Mutex } from '@livekit/mutex';
import {
  DisconnectReason,
  type OwnedParticipant,
  type ParticipantInfo,
  ParticipantKind,
  type ParticipantKindDetail,
} from '@livekit/rtc-ffi-bindings';
import {
  type ByteStreamOpenCallback,
  ByteStreamOpenRequest,
  type ByteStreamOpenResponse,
  type ByteStreamWriterCloseCallback,
  ByteStreamWriterCloseRequest,
  type ByteStreamWriterCloseResponse,
  type ByteStreamWriterWriteCallback,
  ByteStreamWriterWriteRequest,
  type ByteStreamWriterWriteResponse,
  ChatMessage as ChatMessageModel,
  EditChatMessageRequest,
  TranscriptionSegment as ProtoTranscriptionSegment,
  type PublishDataCallback,
  PublishDataRequest,
  type PublishDataResponse,
  type PublishSipDtmfCallback,
  PublishSipDtmfRequest,
  type PublishSipDtmfResponse,
  type PublishTrackCallback,
  PublishTrackRequest,
  type PublishTrackResponse,
  type PublishTranscriptionCallback,
  PublishTranscriptionRequest,
  type PublishTranscriptionResponse,
  type SendChatMessageCallback,
  SendChatMessageRequest,
  type SendChatMessageResponse,
  type SetLocalAttributesCallback,
  SetLocalAttributesRequest,
  type SetLocalAttributesResponse,
  type SetLocalMetadataCallback,
  SetLocalMetadataRequest,
  type SetLocalMetadataResponse,
  type SetLocalNameCallback,
  SetLocalNameRequest,
  type SetLocalNameResponse,
  StreamByteOptions,
  type StreamSendBytesCallback,
  StreamSendBytesRequest,
  type StreamSendBytesResponse,
  type StreamSendFileCallback,
  StreamSendFileRequest,
  type StreamSendFileResponse,
  type StreamSendTextCallback,
  StreamSendTextRequest,
  type StreamSendTextResponse,
  StreamTextOptions,
  type TextStreamOpenCallback,
  TextStreamOpenRequest,
  type TextStreamOpenResponse,
  type TextStreamWriterCloseCallback,
  TextStreamWriterCloseRequest,
  type TextStreamWriterCloseResponse,
  type TextStreamWriterWriteCallback,
  TextStreamWriterWriteRequest,
  type TextStreamWriterWriteResponse,
  type TrackPublishOptions,
  type UnpublishTrackCallback,
  UnpublishTrackRequest,
  type UnpublishTrackResponse,
} from '@livekit/rtc-ffi-bindings';
import type {
  OwnedByteStreamWriter,
  OwnedTextStreamWriter,
  PerformRpcCallback,
  PerformRpcResponse,
  RegisterRpcMethodResponse,
  RpcMethodInvocationResponseResponse,
  UnregisterRpcMethodResponse,
} from '@livekit/rtc-ffi-bindings';
import {
  PerformRpcRequest,
  RegisterRpcMethodRequest,
  RpcMethodInvocationResponseRequest,
  UnregisterRpcMethodRequest,
} from '@livekit/rtc-ffi-bindings';
import type { PathLike } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  type ByteStreamOptions,
  ByteStreamWriter,
  TextStreamWriter,
} from './data_streams/index.js';
import { FfiClient, FfiHandle } from './ffi_client.js';
import { log } from './log.js';
import {
  type PerformRpcParams,
  type RpcCallInfo,
  RpcError,
  type RpcInterceptor,
  type RpcInvocationData,
  chainIncoming,
  chainOutgoing,
} from './rpc.js';
import type { LocalTrack } from './track.js';
import type { RemoteTrackPublication, TrackPublication } from './track_publication.js';
import { LocalTrackPublication } from './track_publication.js';
import type { Transcription } from './transcription.js';
import type { ChatMessage } from './types.js';
import { byteStreamInfoFromProto, textStreamInfoFromProto } from './utils.js';
import { numberToBigInt } from './utils.js';

export abstract class Participant {
  /** @internal */
  info: ParticipantInfo;

  /** @internal */
  ffi_handle: FfiHandle;

  trackPublications = new Map<string, TrackPublication>();

  constructor(owned_info: OwnedParticipant) {
    this.info = owned_info!.info!;
    this.ffi_handle = new FfiHandle(owned_info.handle!.id!);
  }

  get sid(): string | undefined {
    return this.info.sid;
  }

  get name(): string | undefined {
    return this.info.name;
  }

  get identity(): string {
    return this.info.identity ?? '';
  }

  get metadata(): string {
    return this.info.metadata ?? '';
  }

  get attributes(): Record<string, string> {
    return this.info.attributes ?? {};
  }

  get kind(): ParticipantKind {
    return this.info.kind ?? ParticipantKind.STANDARD;
  }

  get kindDetails(): ParticipantKindDetail[] {
    return this.info.kindDetails ?? [];
  }

  get disconnectReason(): DisconnectReason | undefined {
    if (this.info.disconnectReason === DisconnectReason.UNKNOWN_REASON) {
      return undefined;
    }
    return this.info.disconnectReason;
  }
}

export type DataPublishOptions = {
  /**
   * whether to send this as reliable or lossy.
   * For data that you need delivery guarantee (such as chat messages), use Reliable.
   * For data that should arrive as quickly as possible, but you are ok with dropped
   * packets, use Lossy.
   */
  reliable?: boolean;
  /**
   * the identities of participants who will receive the message, will be sent to every one if empty
   */
  destination_identities?: string[];
  /** the topic under which the message gets published */
  topic?: string;
};

/**
 * Releases the native writer handed back by a stream-open request whose caller
 * already gave up (the room disconnected while it was in flight).
 */
function disposeAbandonedWriter(result: { case: string | undefined; value?: unknown }) {
  if (result.case === 'writer') {
    const id = (result.value as OwnedTextStreamWriter | OwnedByteStreamWriter).handle?.id;
    if (id !== undefined) {
      new FfiHandle(id).dispose();
    }
  }
}

export class LocalParticipant extends Participant {
  private rpcHandlers: Map<string, (data: RpcInvocationData) => Promise<string>> = new Map();
  private rpcInterceptors: RpcInterceptor[] = [];

  private ffiEventLock: Mutex;

  // Signal that fires when the owning Room disconnects, used to cancel
  // pending FfiClient.waitFor() listeners so they don't leak.
  private disconnectSignal: AbortSignal;

  // Handle ids of data stream writers that have been opened but not yet
  // closed. The FFI close request consumes the handle (take_handle), so an
  // entry is removed as soon as a close is sent for it; whatever is left when
  // the room disconnects is dropped by disposeOpenStreamWriters(). Only the
  // ids are kept — wrapping them in FfiHandle would make GC drop a handle the
  // close request already consumed.
  private openStreamWriters = new Set<bigint>();

  trackPublications: Map<string, LocalTrackPublication> = new Map();

  constructor(info: OwnedParticipant, ffiEventLock: Mutex, disconnectSignal: AbortSignal) {
    super(info);
    this.ffiEventLock = ffiEventLock;
    this.disconnectSignal = disconnectSignal;
  }

  async publishData(data: Uint8Array, options: DataPublishOptions) {
    const req = new PublishDataRequest({
      localParticipantHandle: this.ffi_handle.handle,
      dataPtr: FfiClient.instance.retrievePtr(data),
      dataLen: BigInt(data.byteLength),
      reliable: options.reliable,
      topic: options.topic,
      destinationIdentities: options.destination_identities,
    });

    const res = FfiClient.instance.request<PublishDataResponse>({
      message: { case: 'publishData', value: req },
    });

    const cb = await FfiClient.instance.waitFor<PublishDataCallback>(
      (ev) => ev.message.case == 'publishData' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    if (cb.error) {
      throw new Error(cb.error);
    }
  }

  async publishDtmf(code: number, digit: string) {
    const req = new PublishSipDtmfRequest({
      localParticipantHandle: this.ffi_handle.handle,
      code,
      digit,
    });

    const res = FfiClient.instance.request<PublishSipDtmfResponse>({
      message: { case: 'publishSipDtmf', value: req },
    });

    const cb = await FfiClient.instance.waitFor<PublishSipDtmfCallback>(
      (ev) => ev.message.case == 'publishSipDtmf' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    if (cb.error) {
      throw new Error(cb.error);
    }
  }

  async publishTranscription(transcription: Transcription) {
    const req = new PublishTranscriptionRequest({
      localParticipantHandle: this.ffi_handle.handle,
      participantIdentity: transcription.participantIdentity,
      segments: transcription.segments.map(
        (s) =>
          new ProtoTranscriptionSegment({
            id: s.id,
            text: s.text,
            startTime: s.startTime,
            endTime: s.endTime,
            final: s.final,
            language: s.language,
          }),
      ),
      trackId: transcription.trackSid,
    });

    const res = FfiClient.instance.request<PublishTranscriptionResponse>({
      message: { case: 'publishTranscription', value: req },
    });

    const cb = await FfiClient.instance.waitFor<PublishTranscriptionCallback>(
      (ev) => ev.message.case == 'publishTranscription' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    if (cb.error) {
      throw new Error(cb.error);
    }
  }

  async updateMetadata(metadata: string) {
    const req = new SetLocalMetadataRequest({
      localParticipantHandle: this.ffi_handle.handle,
      metadata: metadata,
    });

    const res = FfiClient.instance.request<SetLocalMetadataResponse>({
      message: { case: 'setLocalMetadata', value: req },
    });

    await FfiClient.instance.waitFor<SetLocalMetadataCallback>(
      (ev) => ev.message.case == 'setLocalMetadata' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );
  }

  /**
   * Returns a `StreamWriter` instance that allows to write individual chunks of text to a stream.
   * Well suited for TTS and/or streaming LLM output. If you want to simply send a text then use sendText() instead
   */
  async streamText(options?: {
    topic?: string;
    attributes?: Record<string, string>;
    destinationIdentities?: Array<string>;
    streamId?: string;
    senderIdentity?: string;
  }): Promise<TextStreamWriter> {
    const req = new TextStreamOpenRequest({
      localParticipantHandle: this.ffi_handle.handle,
      options: new StreamTextOptions({
        topic: options?.topic ?? '',
        attributes: options?.attributes,
        destinationIdentities: options?.destinationIdentities,
        id: options?.streamId,
        senderIdentity: options?.senderIdentity ?? this.identity,
      }),
    });

    const res = FfiClient.instance.request<TextStreamOpenResponse>({
      message: { case: 'textStreamOpen', value: req },
    });

    const cb = await FfiClient.instance.waitFor<TextStreamOpenCallback>(
      (ev) => ev.message.case == 'textStreamOpen' && ev.message.value.asyncId == res.asyncId,
      {
        signal: this.disconnectSignal,
        onAbandoned: (cb) => disposeAbandonedWriter(cb.result),
      },
    );

    switch (cb.result.case) {
      case 'writer':
        break;
      case 'error':
        throw new Error(cb.result.value.description);
      default:
        throw new Error(
          `LocalParticipant.streamText - unknown error, cb.result.case expected to be writer or error, found ${cb.result.case}`,
        );
    }

    const writerHandle = cb.result.value.handle!.id!;
    const info = textStreamInfoFromProto(cb.result.value.info!);
    this.openStreamWriters.add(writerHandle);

    // Sends the close request at most once: it consumes the writer handle on
    // the native side, so a second one would fail and, worse, the handle must
    // no longer be dropped by disconnect cleanup.
    const closeWriter = async (reason?: string) => {
      if (!this.openStreamWriters.delete(writerHandle)) {
        return;
      }
      await this.textStreamWriterClose(new TextStreamWriterCloseRequest({ writerHandle, reason }));
    };

    const writableStream = new WritableStream<string>({
      // Implement the sink
      write: async (text) => {
        try {
          await this.textStreamWriterWrite(
            new TextStreamWriterWriteRequest({ writerHandle, text }),
          );
        } catch (err) {
          // A rejected write leaves the writable stream errored, and an errored
          // stream never runs the sink's close()/abort() — a later close() just
          // rejects with this error. Close the native writer here so its handle
          // isn't held for the lifetime of the process and peers get an
          // end-of-stream instead of a stream that never terminates.
          await closeWriter(err instanceof Error ? err.message : String(err ?? '')).catch(() => {
            // Best-effort: the connection may already be gone.
          });
          throw err;
        }
      },
      close: () => closeWriter(),
      // Close the stream with the error reason so the remote side's stream
      // controller is closed instead of waiting for data that won't arrive.
      abort: async (err) => {
        log.error(err, 'Sink Error');
        try {
          await closeWriter(err instanceof Error ? err.message : String(err ?? ''));
        } catch {
          // Best-effort: the connection may already be gone.
        }
      },
    });

    const writer = new TextStreamWriter(writableStream, info);

    return writer;
  }

  async sendText(
    text: string,
    options?: {
      topic?: string;
      attributes?: Record<string, string>;
      destinationIdentities?: Array<string>;
      streamId?: string;
      /**
       * Whether the payload may be compressed on the wire. Defaults to true;
       * compression is only applied when it actually reduces the payload size
       * and every recipient supports it.
       */
      compress?: boolean;
    },
  ) {
    const req = new StreamSendTextRequest({
      localParticipantHandle: this.ffi_handle.handle,
      options: new StreamTextOptions({
        topic: options?.topic ?? '',
        attributes: options?.attributes,
        destinationIdentities: options?.destinationIdentities,
        id: options?.streamId,
        senderIdentity: this.identity,
        compress: options?.compress,
      }),
      text,
    });

    const res = FfiClient.instance.request<StreamSendTextResponse>({
      message: { case: 'sendText', value: req },
    });

    const cb = await FfiClient.instance.waitFor<StreamSendTextCallback>(
      (ev) => ev.message.case == 'sendText' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    switch (cb.result.case) {
      case 'info':
        return textStreamInfoFromProto(cb.result.value);
      case 'error':
        throw new Error(cb.result.value.description);
      default:
        throw new Error(
          `LocalParticipant.sendText - unknown error, cb.result.case expected to be info or error, found ${cb.result.case}`,
        );
    }
  }

  async streamBytes(options?: {
    name?: string;
    topic?: string;
    attributes?: Record<string, string>;
    destinationIdentities?: Array<string>;
    streamId?: string;
    mimeType?: string;
    totalSize?: number;
  }) {
    const req = new ByteStreamOpenRequest({
      localParticipantHandle: this.ffi_handle.handle,
      options: new StreamByteOptions({
        topic: options?.topic ?? '',
        attributes: options?.attributes,
        destinationIdentities: options?.destinationIdentities,
        id: options?.streamId,
        name: options?.name ?? 'unknown',
        mimeType: options?.mimeType ?? 'application/octet-stream',
        totalLength: numberToBigInt(options?.totalSize),
        senderIdentity: this.identity,
      }),
    });

    const res = FfiClient.instance.request<ByteStreamOpenResponse>({
      message: { case: 'byteStreamOpen', value: req },
    });

    const cb = await FfiClient.instance.waitFor<ByteStreamOpenCallback>(
      (ev) => ev.message.case == 'byteStreamOpen' && ev.message.value.asyncId == res.asyncId,
      {
        signal: this.disconnectSignal,
        onAbandoned: (cb) => disposeAbandonedWriter(cb.result),
      },
    );

    switch (cb.result.case) {
      case 'writer':
        break;
      case 'error':
        throw new Error(cb.result.value.description);
      default:
        throw new Error(
          `LocalParticipant.streamBytes - unknown error, cb.result.case expected to be writer or error, found ${cb.result.case}`,
        );
    }

    const writerHandle = cb.result.value.handle!.id!;
    const info = byteStreamInfoFromProto(cb.result.value.info!);
    this.openStreamWriters.add(writerHandle);

    // Sends the close request at most once: it consumes the writer handle on
    // the native side, so a second one would fail and, worse, the handle must
    // no longer be dropped by disconnect cleanup.
    const closeWriter = async (reason?: string) => {
      if (!this.openStreamWriters.delete(writerHandle)) {
        return;
      }
      await this.byteStreamWriterClose(new ByteStreamWriterCloseRequest({ writerHandle, reason }));
    };

    const writableStream = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        try {
          await this.byteStreamWriterWrite(
            new ByteStreamWriterWriteRequest({ writerHandle, bytes: chunk }),
          );
        } catch (err) {
          // A rejected write leaves the writable stream errored, and an errored
          // stream never runs the sink's close()/abort() — a later close() just
          // rejects with this error. Close the native writer here so its handle
          // isn't held for the lifetime of the process and peers get an
          // end-of-stream instead of a stream that never terminates.
          await closeWriter(err instanceof Error ? err.message : String(err ?? '')).catch(() => {
            // Best-effort: the connection may already be gone.
          });
          throw err;
        }
      },
      close: () => closeWriter(),
      // Close the stream with the error reason so the remote side's stream
      // controller is closed instead of waiting for data that won't arrive.
      abort: async (err) => {
        log.error(err, 'Sink error');
        try {
          await closeWriter(err instanceof Error ? err.message : String(err ?? ''));
        } catch {
          // Best-effort: the connection may already be gone.
        }
      },
    });

    const byteWriter = new ByteStreamWriter(writableStream, info);

    return byteWriter;
  }

  /** Sends a file provided as PathLike to specified recipients */
  async sendFile(path: PathLike, options?: ByteStreamOptions) {
    const filePath = path instanceof URL ? fileURLToPath(path) : path.toString();

    const req = new StreamSendFileRequest({
      localParticipantHandle: this.ffi_handle.handle,
      options: new StreamByteOptions({
        topic: options?.topic ?? '',
        attributes: options?.attributes,
        destinationIdentities: options?.destinationIdentities,
        name: options?.name ?? 'unknown',
        mimeType: options?.mimeType ?? 'application/octet-stream',
        senderIdentity: this.identity,
        compress: options?.compress,
      }),
      filePath,
    });

    const res = FfiClient.instance.request<StreamSendFileResponse>({
      message: { case: 'sendFile', value: req },
    });

    const cb = await FfiClient.instance.waitFor<StreamSendFileCallback>(
      (ev) => ev.message.case == 'sendFile' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    if (cb.result.case === 'error') {
      throw new Error(cb.result.value.description);
    }
  }

  /**
   * Sends an in-memory buffer as a complete byte stream in one call.
   *
   * Unlike {@link LocalParticipant.streamBytes}, the whole payload is known up front, so short
   * payloads can be sent as a single packet and larger ones compressed, when every recipient
   * supports it. `name` defaults to "unknown" and `mimeType` to "application/octet-stream".
   */
  async sendBytes(
    data: Uint8Array,
    options?: Omit<ByteStreamOptions, 'onProgress'> & { streamId?: string },
  ) {
    const req = new StreamSendBytesRequest({
      localParticipantHandle: this.ffi_handle.handle,
      options: new StreamByteOptions({
        topic: options?.topic ?? '',
        attributes: options?.attributes,
        destinationIdentities: options?.destinationIdentities,
        id: options?.streamId,
        name: options?.name ?? 'unknown',
        mimeType: options?.mimeType ?? 'application/octet-stream',
        senderIdentity: this.identity,
        compress: options?.compress,
      }),
      bytes: data,
    });

    const res = FfiClient.instance.request<StreamSendBytesResponse>({
      message: { case: 'sendBytes', value: req },
    });

    const cb = await FfiClient.instance.waitFor<StreamSendBytesCallback>(
      (ev) => ev.message.case == 'sendBytes' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    switch (cb.result.case) {
      case 'info':
        return byteStreamInfoFromProto(cb.result.value);
      case 'error':
        throw new Error(cb.result.value.description);
      default:
        throw new Error(
          `LocalParticipant.sendBytes - unknown error, cb.result.case expected to be info or error, found ${cb.result.case}`,
        );
    }
  }

  private textStreamWriterWrite = async (req: TextStreamWriterWriteRequest) => {
    const res = FfiClient.instance.request<TextStreamWriterWriteResponse>({
      message: { case: 'textStreamWrite', value: req },
    });

    const cb = await FfiClient.instance.waitFor<TextStreamWriterWriteCallback>(
      (ev) => ev.message.case == 'textStreamWriterWrite' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    if (cb.error) {
      throw new Error(cb.error.description);
    }
  };

  private textStreamWriterClose = async (req: TextStreamWriterCloseRequest) => {
    const res = FfiClient.instance.request<TextStreamWriterCloseResponse>({
      message: { case: 'textStreamClose', value: req },
    });

    const cb = await FfiClient.instance.waitFor<TextStreamWriterCloseCallback>(
      (ev) => ev.message.case == 'textStreamWriterClose' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    if (cb.error) {
      throw new Error(cb.error.description);
    }
  };

  private byteStreamWriterWrite = async (req: ByteStreamWriterWriteRequest) => {
    const res = FfiClient.instance.request<ByteStreamWriterWriteResponse>({
      message: { case: 'byteStreamWrite', value: req },
    });

    const cb = await FfiClient.instance.waitFor<ByteStreamWriterWriteCallback>(
      (ev) => ev.message.case == 'byteStreamWriterWrite' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    if (cb.error) {
      throw new Error(cb.error.description);
    }
  };

  private byteStreamWriterClose = async (req: ByteStreamWriterCloseRequest) => {
    const res = FfiClient.instance.request<ByteStreamWriterCloseResponse>({
      message: { case: 'byteStreamClose', value: req },
    });

    const cb = await FfiClient.instance.waitFor<ByteStreamWriterCloseCallback>(
      (ev) => ev.message.case == 'byteStreamWriterClose' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    if (cb.error) {
      throw new Error(cb.error.description);
    }
  };

  /**
   * Drops the native writers of any data streams that were opened but never
   * closed — a writer the caller abandoned, or one whose write failed. Their
   * handles would otherwise be held by the FFI server for the lifetime of the
   * process. The room is already gone at this point, so the handles are dropped
   * directly rather than closed: there is no end-of-stream left to deliver.
   *
   * @internal
   */
  disposeOpenStreamWriters() {
    for (const writerHandle of this.openStreamWriters) {
      try {
        new FfiHandle(writerHandle).dispose();
      } catch (err) {
        log.warn('failed to dispose data stream writer handle: %s', err);
      }
    }
    this.openStreamWriters.clear();
  }

  /**
   * Sends a chat message to participants in the room
   *
   * @param text - The text content of the chat message.
   * @param destinationIdentities - An optional array of recipient identities to whom the message will be sent. If omitted, the message is broadcast to all participants.
   * @param senderIdentity - An optional identity of the sender. If omitted, the default sender identity is used.
   *
   */
  async sendChatMessage(
    text: string,
    destinationIdentities?: Array<string>,
    senderIdentity?: string,
  ): Promise<ChatMessage> {
    const req = new SendChatMessageRequest({
      localParticipantHandle: this.ffi_handle.handle,
      message: text,
      destinationIdentities,
      senderIdentity,
    });

    const res = FfiClient.instance.request<SendChatMessageResponse>({
      message: { case: 'sendChatMessage', value: req },
    });

    const cb = await FfiClient.instance.waitFor<SendChatMessageCallback>(
      (ev) => ev.message.case == 'chatMessage' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    switch (cb.message.case) {
      case 'chatMessage':
        const { id, timestamp, editTimestamp, message } = cb.message.value!;
        return {
          id: id!,
          timestamp: Number(timestamp),
          editTimestamp: Number(editTimestamp),
          message: message!,
        };
      case 'error':
      default:
        throw new Error(cb.message.value);
    }
  }

  /**
   * @experimental
   */
  async editChatMessage(
    editText: string,
    originalMessage: ChatMessage,
    destinationIdentities?: Array<string>,
    senderIdentity?: string,
  ): Promise<ChatMessage> {
    const req = new EditChatMessageRequest({
      localParticipantHandle: this.ffi_handle.handle,
      editText,
      originalMessage: new ChatMessageModel({
        ...originalMessage,
        timestamp: BigInt(originalMessage.timestamp),
        editTimestamp: originalMessage.editTimestamp
          ? BigInt(originalMessage.editTimestamp)
          : undefined,
      }),
      destinationIdentities,
      senderIdentity,
    });

    const res = FfiClient.instance.request<SendChatMessageResponse>({
      message: { case: 'editChatMessage', value: req },
    });

    const cb = await FfiClient.instance.waitFor<SendChatMessageCallback>(
      (ev) => ev.message.case == 'chatMessage' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );

    switch (cb.message.case) {
      case 'chatMessage':
        const { id, timestamp, editTimestamp, message } = cb.message.value!;
        return {
          id: id!,
          timestamp: Number(timestamp),
          editTimestamp: Number(editTimestamp),
          message: message!,
        };
      case 'error':
      default:
        throw new Error(cb.message.value);
    }
  }

  async updateName(name: string) {
    const req = new SetLocalNameRequest({
      localParticipantHandle: this.ffi_handle.handle,
      name: name,
    });

    const res = FfiClient.instance.request<SetLocalNameResponse>({
      message: { case: 'setLocalName', value: req },
    });

    await FfiClient.instance.waitFor<SetLocalNameCallback>(
      (ev) => ev.message.case == 'setLocalName' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );
  }

  async setAttributes(attributes: Record<string, string>) {
    const req = new SetLocalAttributesRequest({
      localParticipantHandle: this.ffi_handle.handle,
      attributes: Object.entries(attributes).map(([key, value]) => ({ key, value })),
    });

    const res = FfiClient.instance.request<SetLocalAttributesResponse>({
      message: { case: 'setLocalAttributes', value: req },
    });

    await FfiClient.instance.waitFor<SetLocalAttributesCallback>(
      (ev) => ev.message.case == 'setLocalAttributes' && ev.message.value.asyncId == res.asyncId,
      { signal: this.disconnectSignal },
    );
  }

  async publishTrack(
    track: LocalTrack,
    options: TrackPublishOptions,
  ): Promise<LocalTrackPublication> {
    const req = new PublishTrackRequest({
      localParticipantHandle: this.ffi_handle.handle,
      trackHandle: track.ffi_handle.handle,
      options: options,
    });

    const unlock = await this.ffiEventLock.lock();

    const res = FfiClient.instance.request<PublishTrackResponse>({
      message: { case: 'publishTrack', value: req },
    });

    try {
      const cb = await FfiClient.instance.waitFor<PublishTrackCallback>(
        (ev) => ev.message.case == 'publishTrack' && ev.message.value.asyncId == res.asyncId,
        {
          signal: this.disconnectSignal,
          // The publication handle is owned by whoever receives the callback.
          onAbandoned: (cb) => {
            if (cb.message.case === 'publication') {
              new FfiHandle(cb.message.value.handle!.id!).dispose();
            }
          },
        },
      );

      switch (cb.message.case) {
        case 'publication':
          const track_publication = new LocalTrackPublication(cb.message.value!);
          track_publication.track = track;
          // Stamp the server-assigned publication
          // SID onto the track so track.sid == publication.sid. Both
          // Track.pushProcessorMetadataToStream and the localTrackRepublished
          // handler look up the local publication by this SID; without it they
          // depend on createAudioTrack's provisional SID happening to match.
          if (track.info && track_publication.sid) {
            track.info.sid = track_publication.sid;
          }
          this.trackPublications.set(track_publication.sid!, track_publication);

          return track_publication;
        case 'error':
        default:
          throw new Error(cb.message.value);
      }
    } finally {
      unlock();
    }
  }

  async unpublishTrack(trackSid: string, stopOnUnpublish?: boolean) {
    const unlock = await this.ffiEventLock.lock();
    try {
      const req = new UnpublishTrackRequest({
        localParticipantHandle: this.ffi_handle.handle,
        trackSid: trackSid,
        stopOnUnpublish: stopOnUnpublish ?? true,
      });

      const res = FfiClient.instance.request<UnpublishTrackResponse>({
        message: { case: 'unpublishTrack', value: req },
      });

      const cb = await FfiClient.instance.waitFor<UnpublishTrackCallback>(
        (ev) => ev.message.case == 'unpublishTrack' && ev.message.value.asyncId == res.asyncId,
        { signal: this.disconnectSignal },
      );

      if (cb.error) {
        throw new Error(cb.error);
      }

      const pub = this.trackPublications.get(trackSid);
      if (pub) {
        // Clear the processor's room context here too: this path races the
        // localTrackUnpublished room event, and whichever loses finds the
        // publication already gone and skips its own setRoom(null). Calling it
        // from both paths guarantees the processor is cleared (and the
        // tokenRefreshed listener detached); setRoom(null) is idempotent, so a
        // double-clear when this path wins is safe.
        if (pub.track) {
          pub.track.setRoom(null);
        }
        pub.track = undefined;
      }
      this.trackPublications.delete(trackSid);
    } finally {
      unlock();
    }
  }

  /**
   * Initiate an RPC call to a remote participant.
   * @param params - Parameters for initiating the RPC call, see {@link PerformRpcParams}
   * @returns A promise that resolves with the response payload or rejects with an error.
   * @throws Error on failure. Details in `message`.
   */
  async performRpc({
    destinationIdentity,
    method,
    payload,
    responseTimeout,
    maxRoundTripLatency,
  }: PerformRpcParams): Promise<string> {
    const call: RpcCallInfo = {
      destinationIdentity,
      method,
      payload,
      responseTimeout,
      maxRoundTripLatency,
    };
    // snapshot the interceptor list so add/remove during a call is well defined
    const perform = chainOutgoing([...this.rpcInterceptors], (c) => this.performRpcFfi(c));
    return await perform(call);
  }

  private async performRpcFfi({
    destinationIdentity,
    method,
    payload,
    responseTimeout,
    maxRoundTripLatency,
  }: RpcCallInfo): Promise<string> {
    const req = new PerformRpcRequest({
      localParticipantHandle: this.ffi_handle.handle,
      destinationIdentity,
      method,
      payload,
      responseTimeoutMs: responseTimeout,
      maxRoundTripLatencyMs: maxRoundTripLatency,
    });

    const res = FfiClient.instance.request<PerformRpcResponse>({
      message: { case: 'performRpc', value: req },
    });

    const cb = await FfiClient.instance.waitFor<PerformRpcCallback>(
      (ev) => ev.message.case === 'performRpc' && ev.message.value.asyncId === res.asyncId,
      { signal: this.disconnectSignal },
    );

    if (cb.error) {
      throw RpcError.fromProto(cb.error);
    }

    return cb.payload!;
  }

  /**
   * Add an {@link RpcInterceptor} that wraps every RPC this participant performs or handles.
   * Interceptors run in the order they were added, the first being outermost. Adding the same
   * instance twice is a no-op.
   *
   * @param interceptor - The interceptor to add
   */
  addRpcInterceptor(interceptor: RpcInterceptor) {
    if (!this.rpcInterceptors.includes(interceptor)) {
      this.rpcInterceptors.push(interceptor);
    }
  }

  /**
   * Remove a previously added {@link RpcInterceptor}. Calls already in flight keep the chain
   * they started with.
   *
   * @param interceptor - The interceptor to remove
   */
  removeRpcInterceptor(interceptor: RpcInterceptor) {
    this.rpcInterceptors = this.rpcInterceptors.filter((existing) => existing !== interceptor);
  }

  /**
   * Establishes the participant as a receiver for calls of the specified RPC method.
   * Will overwrite any existing callback for the same method.
   *
   * @param method - The name of the indicated RPC method
   * @param handler - Will be invoked when an RPC request for this method is received
   * @returns A promise that resolves when the method is successfully registered
   *
   * @example
   * ```typescript
   * room.localParticipant?.registerRpcMethod(
   *   'greet',
   *   async (data: RpcInvocationData) => {
   *     console.log(`Received greeting from ${data.callerIdentity}: ${data.payload}`);
   *     return `Hello, ${data.callerIdentity}!`;
   *   }
   * );
   * ```
   *
   * See {@link RpcInvocationData} for more details on invocation params.
   *
   * The handler should return a Promise that resolves to a string.
   * If unable to respond within `responseTimeout`, the request will result in an error on the caller's side.
   *
   * You may throw errors of type `RpcError` with a string `message` in the handler,
   * and they will be received on the caller's side with the message intact.
   * Other errors thrown in your handler will not be transmitted as-is, and will instead arrive to the caller as `1500` ("Application Error").
   */
  registerRpcMethod(method: string, handler: (data: RpcInvocationData) => Promise<string>) {
    this.rpcHandlers.set(method, handler);

    const req = new RegisterRpcMethodRequest({
      localParticipantHandle: this.ffi_handle.handle,
      method,
    });

    FfiClient.instance.request<RegisterRpcMethodResponse>({
      message: { case: 'registerRpcMethod', value: req },
    });
  }

  /**
   * Unregisters a previously registered RPC method.
   *
   * @param method - The name of the RPC method to unregister
   */
  unregisterRpcMethod(method: string) {
    this.rpcHandlers.delete(method);

    const req = new UnregisterRpcMethodRequest({
      localParticipantHandle: this.ffi_handle.handle,
      method,
    });

    FfiClient.instance.request<UnregisterRpcMethodResponse>({
      message: { case: 'unregisterRpcMethod', value: req },
    });
  }

  /** @internal */
  async handleRpcMethodInvocation(
    invocationId: bigint,
    method: string,
    requestId: string,
    callerIdentity: string,
    payload: string,
    responseTimeout: number,
  ) {
    let responseError: RpcError | null = null;
    let responsePayload: string | null = null;

    const invocation: RpcInvocationData = {
      requestId,
      callerIdentity,
      payload,
      responseTimeout,
      method,
    };
    // the chain sees the handler's outcome unchanged, including UNSUPPORTED_METHOD for a method
    // nothing is registered for; only after it settles is a non-RpcError turned into
    // APPLICATION_ERROR for the caller
    const handle = chainIncoming([...this.rpcInterceptors], (inv) => this.invokeRpcHandler(inv));
    try {
      responsePayload = (await handle(invocation)) ?? null;
    } catch (error) {
      if (error instanceof RpcError) {
        responseError = error;
      } else {
        console.warn(
          `Uncaught error returned by RPC handler for ${method}. Returning APPLICATION_ERROR instead.`,
          error,
        );
        responseError = RpcError.builtIn('APPLICATION_ERROR');
      }
    }

    const req = new RpcMethodInvocationResponseRequest({
      localParticipantHandle: this.ffi_handle.handle,
      invocationId,
      error: responseError ? responseError.toProto() : undefined,
      payload: responsePayload ?? undefined,
    });

    const res = FfiClient.instance.request<RpcMethodInvocationResponseResponse>({
      message: { case: 'rpcMethodInvocationResponse', value: req },
    });

    if (res.error) {
      console.warn(`error sending rpc method invocation response: ${res.error}`);
    }
  }

  /** The innermost step of the incoming chain: run the registered handler, if any. */
  private async invokeRpcHandler(invocation: RpcInvocationData): Promise<string> {
    const handler = this.rpcHandlers.get(invocation.method);
    if (!handler) {
      throw RpcError.builtIn('UNSUPPORTED_METHOD');
    }
    return await handler(invocation);
  }
}

export class RemoteParticipant extends Participant {
  trackPublications: Map<string, RemoteTrackPublication> = new Map();

  constructor(owned_info: OwnedParticipant) {
    super(owned_info);
  }
}
