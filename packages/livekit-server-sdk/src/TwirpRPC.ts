// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { JsonValue } from '@bufbuild/protobuf';
import { SensitiveInputErrorReason } from '@livekit/protocol';
import { randomUUID } from './crypto/uuid.js';
import {
  FAILOVER_BACKOFF_BASE_MS,
  backoffMs,
  failoverAttempts,
  hostKey,
  isCloudApi,
  parseRetryAfter,
  pickNext,
  regionOrigins,
  sleep,
} from './failover.js';
import { SDK_VERSION } from './version.js';

// Identifies the SDK and version to the server on every request. Browsers forbid
// setting User-Agent via fetch and silently drop it; Node honors it.
const USER_AGENT = `livekit-server-sdk-node/${SDK_VERSION}`;

// Carries a per-request idempotency key. The SDK's auto-retries (see failover)
// keep the same key across attempts, so the server can identify and deduplicate
// repeated requests.
export const REQUEST_ID_HEADER = 'X-Livekit-Request-Id';

// twirp RPC adapter for client implementation

type Options = {
  /** Prefix for the RPC requests */
  prefix?: string;
  /** Timeout for fetch requests, in seconds. Must be within the valid range for abort signal timeouts. */
  requestTimeout?: number;
  /** Whether region failover is enabled (LiveKit Cloud hosts only). Defaults to true. */
  failover?: boolean;
  /** @internal test-only: force failover regardless of host. */
  failoverForce?: boolean;
  /** @internal test-only: base retry backoff in ms. */
  failoverBackoffMs?: number;
};

const defaultPrefix = '/twirp';
const defaultTimeoutSeconds = 10;

export const livekitPackage = 'livekit';
export interface Rpc {
  request(
    service: string,
    method: string,
    data: JsonValue,
    headers: any, // eslint-disable-line @typescript-eslint/no-explicit-any
    timeout?: number,
  ): Promise<string>;
}

export class ServerError extends Error {
  status: number;
  code?: string;
  metadata?: Record<string, string>;

  constructor(
    name: string,
    message: string,
    status: number,
    code?: string,
    metadata?: Record<string, string>,
  ) {
    super(message);
    this.name = name;
    this.status = status;
    this.code = code;
    this.metadata = metadata;
  }
}

/** @deprecated use {@link ServerError} */
export const TwirpError = ServerError;
/** @deprecated use {@link ServerError} */
export type TwirpError = ServerError;

/**
 * A {@link ServerError} from a SIP dialing call (`createSipParticipant` /
 * `transferSipParticipant`) that failed with a SIP response status. The SIP code
 * and reason are exposed as getters; any other error metadata remains available
 * via {@link ServerError.metadata}.
 */
export class SipCallError extends ServerError {
  constructor(
    name: string,
    message: string,
    status: number,
    code?: string,
    metadata?: Record<string, string>,
  ) {
    super(name, SipCallError.describe(message, code, metadata), status, code, metadata);
    this.name = 'SipCallError';
  }

  /** The SIP response code of the failed call, e.g. 486 (Busy Here). */
  get sipStatusCode(): number | undefined {
    const raw = this.metadata?.sip_status_code;
    return raw !== undefined ? Number(raw) : undefined;
  }

  /** The SIP reason phrase of the failed call, e.g. "Busy Here". */
  get sipStatus(): string | undefined {
    return this.metadata?.sip_status;
  }

  /** Builds a SipCallError from a ServerError, preserving its code and metadata. */
  static fromServerError(err: ServerError): SipCallError {
    return new SipCallError(err.name, err.message, err.status, err.code, err.metadata);
  }

  // describe renders a clear message: the SIP status, the error code, and any
  // other metadata the server attached. Falls back to the raw message when the
  // error carries no SIP status.
  private static describe(fallback: string, code?: string, metadata?: Record<string, string>) {
    const sipCode = metadata?.sip_status_code;
    if (!sipCode) {
      return fallback;
    }
    const reason = metadata?.sip_status;
    let msg = `SIP call failed: ${sipCode}${reason ? ` ${reason}` : ''}`;
    if (code) {
      msg += ` (${code})`;
    }
    const extra = Object.entries(metadata ?? {})
      .filter(([k]) => k !== 'sip_status_code' && k !== 'sip_status' && k !== 'error_details')
      .map(([k, v]) => `${k}=${v}`);
    if (extra.length) {
      msg += ` [${extra.join(', ')}]`;
    }
    return msg;
  }
}

/**
 * A {@link ServerError} from a sensitive input start, stop or list request, with
 * the refusal reason in {@link SensitiveInputServerError.reason}.
 */
export class SensitiveInputServerError extends ServerError {
  constructor(
    name: string,
    message: string,
    status: number,
    code?: string,
    metadata?: Record<string, string>,
  ) {
    super(name, message, status, code, metadata);
    this.name = 'SensitiveInputServerError';
  }

  /**
   * Why the request was refused, e.g. `SensitiveInputErrorReason.SIE_CALL_NOT_ANSWERED`.
   * A reason this SDK does not know reads as `SIE_UNKNOWN`.
   */
  get reason(): SensitiveInputErrorReason {
    const name = this.metadata?.[SENSITIVE_INPUT_REASON_KEY] ?? '';
    const value = (SensitiveInputErrorReason as Record<string, unknown>)[name];
    return typeof value === 'number' ? value : SensitiveInputErrorReason.SIE_UNKNOWN;
  }

  /** Builds a SensitiveInputServerError from a ServerError, preserving its code and metadata. */
  static fromServerError(err: ServerError): SensitiveInputServerError {
    return new SensitiveInputServerError(err.name, err.message, err.status, err.code, err.metadata);
  }
}

const SENSITIVE_INPUT_REASON_KEY = 'sensitive_input_reason';

/**
 * A sensitive input refusal carries its reason in the error metadata; surface it as a
 * SensitiveInputServerError so callers can branch on the reason.
 * @internal
 */
export function asSensitiveInputError(e: unknown): unknown {
  if (e instanceof ServerError && e.metadata && SENSITIVE_INPUT_REASON_KEY in e.metadata) {
    return SensitiveInputServerError.fromServerError(e);
  }
  return e;
}

/**
 * JSON based Twirp V7 RPC
 */
export class TwirpRpc {
  host: string;

  pkg: string;

  prefix: string;

  requestTimeout: number;

  failover: boolean;

  private failoverForce: boolean;

  private failoverBackoffMs: number;

  constructor(host: string, pkg: string, options?: Options) {
    if (host.startsWith('ws')) {
      host = host.replace('ws', 'http');
    }
    this.host = host;
    this.pkg = pkg;
    this.requestTimeout = options?.requestTimeout ?? defaultTimeoutSeconds;
    this.prefix = options?.prefix || defaultPrefix;
    this.failover = options?.failover ?? true;
    this.failoverForce = options?.failoverForce ?? false;
    this.failoverBackoffMs = options?.failoverBackoffMs ?? FAILOVER_BACKOFF_BASE_MS;
  }

  /**
   * Issues a Twirp request, failing over to alternative regions on retryable
   * errors. On any transport error or HTTP 5xx (a 503 only with Retry-After,
   * which then sets the delay) it discovers regions via
   * /settings/regions and replays the request — body and headers intact —
   * against the next untried region, with jittered exponential backoff. A 4xx is
   * returned immediately.
   */
  async request(
    service: string,
    method: string,
    data: any, // eslint-disable-line @typescript-eslint/no-explicit-any
    headers: any, // eslint-disable-line @typescript-eslint/no-explicit-any
    timeout = this.requestTimeout,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> {
    const path = `${this.prefix}/${this.pkg}.${service}/${method}`;
    const body = JSON.stringify(data);
    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json;charset=UTF-8',
      'User-Agent': USER_AGENT,
      ...headers,
    };
    requestHeaders[REQUEST_ID_HEADER] = await randomUUID();

    const origin = new URL(this.host);
    const maxAttempts = failoverAttempts(
      this.failover,
      origin.hostname,
      this.failoverForce,
      timeout,
    );
    const attempted = new Set([hostKey(origin)]);
    // A Cloud API host has a single origin; region discovery is never consulted.
    let regions: string[] | undefined = isCloudApi(origin.hostname) ? [] : undefined;
    let current = this.host;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const isLast = attempt + 1 >= maxAttempts;
      const init: RequestInit = { method: 'POST', headers: requestHeaders, body };
      if (timeout) {
        init.signal = AbortSignal.timeout(timeout * 1000);
      }

      let response: Response | undefined;
      let transportError: unknown;
      try {
        response = await fetch(new URL(path, current), init);
      } catch (e) {
        transportError = e;
      }

      if (response?.ok) {
        // Return the raw JSON. Every caller parses it with protobuf-es
        // fromJson(), which per the proto3 JSON spec accepts both the proto
        // field names (snake_case) and their json_name (camelCase), so no key
        // conversion is needed. Converting keys would also corrupt map<string,…>
        // entries (e.g. participant attributes), whose keys are user data.
        return (await response.json()) as Record<string, unknown>;
      }

      const retryAfter = response
        ? parseRetryAfter(response.headers.get('retry-after'))
        : undefined;
      // Only retryable failures (a transport error or HTTP 5xx) continue; a 4xx
      // is terminal. A 503 is the server shedding load, so it is retried only
      // when Retry-After says when.
      const retryable =
        transportError !== undefined ||
        (!!response &&
          response.status >= 500 &&
          (response.status !== 503 || retryAfter !== undefined));
      let next: string | undefined;
      if (retryable && !isLast) {
        if (!regions) {
          regions = await regionOrigins(origin, headers);
        }
        // With no fallback origin, a retryable failure is retried against the same host.
        next = pickNext(regions, attempted) ?? current;
      }

      if (!retryable || next === undefined) {
        if (response) {
          throw await toTwirpError(response);
        }
        throw transportError;
      }

      const reason = response ? `status ${response.status}` : transportError;
      console.warn(
        `livekit API request to ${new URL(current).host} failed (${reason}), retrying with fallback url ${next}`,
      );
      await sleep(retryAfter ?? backoffMs(attempt, this.failoverBackoffMs));
      attempted.add(hostKey(new URL(next)));
      current = next;
    }

    throw new Error('failover loop exited without returning'); // unreachable
  }
}

/** Builds a TwirpError from a non-2xx response, mirroring Twirp's JSON error shape. */
async function toTwirpError(response: Response): Promise<TwirpError> {
  const mediaType = (response.headers.get('content-type') ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();
  const isJson = mediaType === 'application/json';
  let errorMessage = 'Unknown internal error';
  let errorCode: string | undefined = undefined;
  let metadata: Record<string, string> | undefined = undefined;
  try {
    if (isJson) {
      const parsedError = (await response.json()) as Record<string, unknown>;
      if ('msg' in parsedError) {
        errorMessage = <string>parsedError.msg;
      }
      if ('code' in parsedError) {
        errorCode = <string>parsedError.code;
      }
      if ('meta' in parsedError) {
        metadata = <Record<string, string>>parsedError.meta;
      }
    } else {
      errorMessage = await response.text();
    }
  } catch (e) {
    // parsing went wrong, no op and we keep default error message
    console.debug(`Error when trying to parse error message, using defaults`, e);
  }
  return new TwirpError(response.statusText, errorMessage, response.status, errorCode, metadata);
}
