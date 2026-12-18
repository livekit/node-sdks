// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { RoomConfiguration } from '@livekit/protocol';
import { TrackSource } from '@livekit/protocol';
import type { JWTPayload } from 'jose';

export function trackSourceToString(source: TrackSource) {
  switch (source) {
    case TrackSource.CAMERA:
      return 'camera';
    case TrackSource.MICROPHONE:
      return 'microphone';
    case TrackSource.SCREEN_SHARE:
      return 'screen_share';
    case TrackSource.SCREEN_SHARE_AUDIO:
      return 'screen_share_audio';
    default:
      throw new TypeError(`Cannot convert TrackSource ${source} to string`);
  }
}

export function claimsToJwtPayload(
  grant: TokenGrants,
): JWTPayload & { video?: Record<string, unknown> } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const claim: Record<string, any> = { ...grant };
  // eslint-disable-next-line no-restricted-syntax
  if (Array.isArray(claim.video?.canPublishSources)) {
    // a copy: the grants keep their sources, so the claims can be read more than once
    claim.video = {
      ...claim.video,
      canPublishSources: claim.video.canPublishSources.map(trackSourceToString),
    };
  }
  return claim;
}

export interface VideoGrant {
  /** permission to create a room */
  roomCreate?: boolean;

  /** permission to join a room as a participant, room must be set */
  roomJoin?: boolean;

  /** permission to list rooms */
  roomList?: boolean;

  /** permission to start a recording */
  roomRecord?: boolean;

  /** permission to control a specific room, room must be set */
  roomAdmin?: boolean;

  /** name of the room, must be set for admin or join permissions */
  room?: string;

  /** permissions to control ingress, not specific to any room or ingress */
  ingressAdmin?: boolean;

  /**
   * allow participant to publish. If neither canPublish or canSubscribe is set,
   * both publish and subscribe are enabled
   */
  canPublish?: boolean;

  /**
   * TrackSource types that the participant is allowed to publish
   * When set, it supersedes CanPublish. Only sources explicitly set here can be published
   */
  canPublishSources?: TrackSource[];

  /** allow participant to subscribe to other tracks */
  canSubscribe?: boolean;

  /**
   * allow participants to publish data, defaults to true if not set
   */
  canPublishData?: boolean;

  /**
   * by default, a participant is not allowed to update its own metadata
   */
  canUpdateOwnMetadata?: boolean;

  /** participant isn't visible to others */
  hidden?: boolean;

  /** participant is recording the room, when set, allows room to indicate it's being recorded */
  recorder?: boolean;

  /** participant allowed to connect to LiveKit as Agent Framework worker */
  agent?: boolean;

  /** allow participant to subscribe to metrics */
  canSubscribeMetrics?: boolean;

  /** allow participant to manage an agent session via RemoteSession */
  canManageAgentSession?: boolean;

  /**
   * sensitivity classes of data the participant may receive, e.g. `['call_input']`
   * for the keypad digits of a SIP or connector call while sensitive input is active.
   * LiveKit Cloud only.
   *
   * The token takes class names without the `SC_` prefix: `['call_input']`. This differs
   * from `ParticipantPermission.canReceiveSensitiveData`, which takes the enum:
   * `[SensitivityClass.SC_CALL_INPUT]`. Neither the enum value nor the string
   * `'SC_CALL_INPUT'` is a valid spelling here.
   */
  canReceiveSensitiveData?: string[];

  /** destination room which this participant can forward to */
  destinationRoom?: string;
}

export interface SIPGrant {
  /** manage sip resources */
  admin?: boolean;

  /** make outbound calls */
  call?: boolean;
}

export interface InferenceGrant {
  /** perform inference */
  perform?: boolean;
}

export interface ObservabilityGrant {
  /** write grants to publish observability data */
  write?: boolean;
}

/**
 * Reach to an agent's endpoints through a LiveKit node: its card and its HTTP
 * routes. It grants no thread data; that is {@link AgentThreadGrant}'s, and a
 * thread grant without this one is refused at the node.
 */
export interface AgentEndpointGrant {
  /** invoke an agent's non-public HTTP endpoints */
  call?: boolean;

  /** restrict the grant to one agent; omitted, it covers every agent in the project */
  agentName?: string;

  /**
   * restrict the grant to one deployment; omitted, it covers every deployment.
   * A worker registered without one is addressed as `default`.
   */
  deployment?: string;
}

/** The flags every form of {@link AgentThreadGrant} takes. */
interface AgentThreadGrantFlags {
  /** send a message to a covered thread, or cancel its tasks */
  write?: boolean;

  /** read a covered thread: its tasks and its items */
  read?: boolean;

  /** delete a covered thread */
  delete?: boolean;

  /**
   * open a covered thread's database, whose id is the thread's. Never put it
   * in a token a browser or a device receives.
   */
  sql?: boolean;
}

/**
 * An {@link AgentThreadGrant} naming a scope: it covers every thread of that
 * subject, and any `threadIds` or, with `all`, every thread of the project
 * besides. Only a grant naming a scope can create threads.
 */
export interface AgentThreadScopeGrant extends AgentThreadGrantFlags {
  /** the subject whose threads the grant covers, such as `user:42` */
  scope: string;

  /** further threads the grant covers, `AT_...` */
  threadIds?: Array<string>;

  /** cover every thread of the project, and create and list in any scope */
  all?: boolean;

  /** list the threads of the scope, or with `all` of any scope */
  list?: boolean;

  /**
   * start a new thread in the scope, with a first message that names no
   * thread; with `all`, in any scope
   */
  create?: boolean;
}

/**
 * An {@link AgentThreadGrant} covering every thread of the project, naming no
 * scope. It allows nothing by itself, only the flags set beside it, and it
 * cannot create: that needs a scope.
 */
export interface AgentThreadAllGrant extends AgentThreadGrantFlags {
  scope?: never;
  all: true;

  /** redundant beside `all`, which covers them already */
  threadIds?: Array<string>;

  /** list the threads of the project, or of any one scope */
  list?: boolean;

  create?: never;
}

/**
 * An {@link AgentThreadGrant} covering the listed threads only. It can neither
 * list nor create threads.
 */
export interface AgentThreadIdsGrant extends AgentThreadGrantFlags {
  /** the threads the grant covers, `AT_...` */
  threadIds: Array<string>;
  scope?: never;
  all?: never;
  list?: never;
  create?: never;
}

/**
 * Access to agent threads, at the agents' endpoints and at the threads
 * service, across the project's agents. Its subjects, a `scope`, a list of
 * `threadIds` and `all`, add up to the threads it covers; it names at least
 * one. `create` needs a `scope`, and `list` a `scope` or `all`.
 */
export type AgentThreadGrant = AgentThreadScopeGrant | AgentThreadAllGrant | AgentThreadIdsGrant;

/**
 * An {@link AgentDatabaseGrant} on the standalone databases it lists, and
 * optionally on the project's.
 */
export interface AgentDatabaseIdsGrant {
  /** the standalone databases the grant covers, `DB_...` */
  databaseIds: Array<string>;

  /** run queries that write nothing on a listed database, and dump it */
  read?: boolean;

  /** run every query on a listed database */
  write?: boolean;

  /** delete a listed database */
  delete?: boolean;

  /** create databases in the project; the server picks their ids */
  create?: boolean;

  /** list the project's databases */
  list?: boolean;
}

/**
 * An {@link AgentDatabaseGrant} on the project only, naming no database: it
 * can create and list databases, but reach none.
 */
export interface AgentDatabaseProjectGrant {
  databaseIds?: never;
  read?: never;
  write?: never;
  delete?: never;

  /** create databases in the project; the server picks their ids */
  create?: boolean;

  /** list the project's databases */
  list?: boolean;
}

/**
 * Access to standalone agent databases (`DB_...`), created apart from any
 * thread. `read`, `write` and `delete` apply only to the databases in
 * `databaseIds`; `create` and `list` apply to the project. A thread's own
 * database is reached through {@link AgentThreadGrant}'s `sql` instead.
 */
export type AgentDatabaseGrant = AgentDatabaseIdsGrant | AgentDatabaseProjectGrant;

/** @internal */
export interface ClaimGrants extends JWTPayload {
  name?: string;
  video?: VideoGrant;
  sip?: SIPGrant;
  inference?: InferenceGrant;
  observability?: ObservabilityGrant;
  agentEndpoint?: AgentEndpointGrant;
  agentThread?: AgentThreadGrant;
  agentDatabase?: AgentDatabaseGrant;
  kind?: string;
  metadata?: string;
  attributes?: Record<string, string>;
  sha256?: string;
  roomPreset?: string;
  roomConfig?: RoomConfiguration;
}

/**
 * The grants that a `TokenProvider` is asked for. Today these are v1 claims
 * (`ClaimGrants`). Grants v2 will be accepted here too. The provider does not
 * convert between the two: it passes the grants on with {@link claimsToJwtPayload},
 * and the server that signs the token converts them to the format of its key.
 */
export type TokenGrants = ClaimGrants;
