import { createHash, randomBytes, randomUUID, randomInt } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  sameSessionScope,
  authenticatedContextSchema,
  channelAccessStampSchema,
  sessionJoinAckSchema,
  sessionJoinInputSchema,
  sessionJoinTicketInputSchema,
  sessionEndInputSchema,
  sessionLeaveInputSchema,
  sessionLeaveAckSchema,
  sessionEndedEventSchema,
  workspaceDocumentIdSchema,
  liveAccessRevocationSchema,
  accessCleanupResultSchema,
  sessionResumeInputSchema,
  sessionResyncInputSchema,
  sessionResyncAckSchema,
  discussionCreateInputSchema,
  discussionGroupInputSchema,
  discussionCloseAllInputSchema,
  sessionEligibilityInputSchema,
  sessionEligibilityAckSchema,
  hostTransferInputSchema,
  activityDraftSaveInputSchema,
  activityDraftGetInputSchema,
  activityStartInputSchema,
  activityCancelInputSchema,
  activityMembershipInputSchema,
  activityLifecycleAckSchema,
} from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  ChannelAccessStamp,
  CommonErrorCode,
  LiveContext,
  LiveContextRequest,
  LiveContextResult,
  SessionSnapshotPart,
  SessionProjectionEvent,
  SessionEndInput,
  SessionCleanupRequest,
  LiveAccessRevocation,
  AccessCleanupResult,
} from '@colearnia/contracts';
import { Types } from 'mongoose';
import type { types as MediaTypes } from 'mediasoup';
import type { OperationCoordinator, CoordinationContext } from '../../lib/operation-coordinator.js';
import { CoordinationError } from '../../lib/operation-coordinator.js';
import {
  createSessionProjectionCursor,
  prepareSessionProjectionEvent,
  prepareSessionSnapshot,
} from '../projection/session-projection.js';
import { resolveSessionPolicyContext } from '../policy/session-policy.js';
import type {
  PolicyParticipant,
  SessionPolicyInput,
  SessionPolicyState,
} from '../policy/session-policy.js';
import { beginSessionTransition, createSessionTransitionTiming } from './session-transition.js';
import { createSessionEndOperation } from './session-end-operation.js';
import type { SessionTransitionAdapters, SessionTransitionTiming } from './session-transition.js';
import { matchesMainRevocation, mayMatchMainRevocation } from './main-revocation.js';
import { createSessionMetadataWrite } from './session-metadata-write.js';
import type { SessionMutationRepository } from './session-metadata-write.js';
import type { DatabaseDeadline } from '../../lib/database.js';
import { createShareLeaseRegistry } from './share-lease.js';
import type { HeldShareLease } from './share-lease.js';
import { outsideCoordination } from '../../lib/operation-coordinator.js';
import { createDiscussionLifecycle } from './discussion-lifecycle.js';
import type { DiscussionAction } from './discussion-lifecycle.js';
import { createHostTransfer } from './host-transfer.js';
import { createActivityDrafts } from './activity-draft.js';
import { createActivityLifecycle } from './activity-lifecycle.js';
import type { ActivityAction } from './activity-lifecycle.js';
import { createHostControls, hostControlSchemas } from './host-controls.js';
import type { HostControlAction } from './host-controls.js';

type Target = { workspaceId: string; channelId: string };
type Authority = { auth: AuthenticatedContext; access: ChannelAccessStamp; displayName: string };
type Binding = {
  socketId: string;
  auth: AuthenticatedContext;
  isConnected(): boolean;
};
type Repository = SessionMutationRepository;
type Room = {
  state: SessionPolicyState;
  router: MediaTypes.Router;
  shareLeases: ReturnType<typeof createShareLeaseRegistry>;
  revision: number;
  hostUserId: string;
  hostParticipantId: string;
  hostReservation: Authority | null;
  hostReturnUserId?: string | null;
  hostReturnAuthority?: Authority | null;
  lostHost?: PolicyParticipant;
  lostHostCleanup?: ReturnType<typeof beginSessionTransition>;
  hostProjectionRevision?: number;
  uncertain: boolean;
  joinAttempted: boolean;
  metadata?: ReturnType<typeof createSessionMetadataWrite>;
  endToken?: string;
  mediaFailed?: boolean;
  failureTask?: Promise<'ENDED' | 'PENDING'>;
};
type EndRecord = {
  destination: Target;
  binding: Binding | null;
  command: string;
  operation: ReturnType<typeof createSessionEndOperation>;
  expiresAt: number;
};
type Ownership = {
  transfer?: {
    intent: Intent;
    requestId: string;
    binding: Binding;
    sourceSocketId: string;
    generation: number;
    abandoned?: boolean;
  };
  binding: Binding;
  room: Room;
  participant: PolicyParticipant;
  resumeTicket: string;
  projectionSequence?: number;
  projectionRevision?: number;
  reconnect?: {
    deadline: number;
    generation: number;
    handle?: ReturnType<typeof beginSessionTransition>;
    task?: Promise<unknown>;
    retryCleanup?: () => Promise<unknown>;
  };
  resumeReplay?: { digest: string; requestId: string; socketId: string; generation: number };
};
type Intent = {
  key: string;
  digest: string;
  token: string;
  room: Room;
  authority: Authority;
  expiresAt: number;
  failed?: boolean;
  consumed?: { ownership: Ownership; requestId: string; transferGeneration?: number };
};
type Revocation = {
  event: LiveAccessRevocation;
  authSessions: Set<string>;
  command: string;
  expiresAt: number;
  task?: Promise<AccessCleanupResult>;
  retry?: () => Promise<AccessCleanupResult>;
};
type LeaveRecord = {
  command: string;
  owner: Ownership;
  handle: ReturnType<typeof beginSessionTransition>;
  input: import('@colearnia/contracts').SessionLeaveInput;
  binding: Binding;
  task?: Promise<ReturnType<typeof sessionLeaveAckSchema.parse>>;
  completed: boolean;
  expiresAt: number;
  write?: ReturnType<typeof createSessionMetadataWrite>;
  retry?: () => Promise<ReturnType<typeof sessionLeaveAckSchema.parse>>;
};
export class MainJoinError extends Error {
  constructor(readonly code: CommonErrorCode) {
    super('Unable to complete live session join');
    this.name = 'MainJoinError';
  }
}
function fail(code: CommonErrorCode): never {
  throw new MainJoinError(code);
}
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const sameStamp = (a: ChannelAccessStamp, b: ChannelAccessStamp) =>
  a.workspaceId === b.workspaceId &&
  a.channelId === b.channelId &&
  a.membershipId === b.membershipId &&
  a.membershipIncarnation === b.membershipIncarnation &&
  a.membershipRevision === b.membershipRevision &&
  a.channelRevision === b.channelRevision;
const defaults = {
  maxRooms: 128,
  maxOwnerships: 1024,
  maxIntents: 4096,
  perUserIntents: 64,
  perRoomIntents: 1024,
  ticketTtlMs: 60_000,
  routerTimeoutMs: 2000,
  maxEndRecords: 128,
  endReplayTtlMs: 60_000,
  maxRevocations: 128,
  revocationReplayTtlMs: 60_000,
  reconnectGraceMs: 30_000,
};

// Construct once at composition, with the SAME coordinator used by M1/M2.
// M1 must re-read auth/access and include its current revocation barriers under held.
export function createMainJoinRegistry(options: {
  coordinator: OperationCoordinator;
  // M1 owns the shared deny ledger and the immutable logout-all cohort.
  accessRevocations: Pick<
    ReturnType<
      typeof import('../../workspaces/access-revocation.js').createAccessRevocationCoordinator
    >,
    'coordinator' | 'barrier' | 'revokedAuthSessions'
  >;
  repository: Repository;
  leaveParticipant?: ReturnType<
    typeof import('./session-repository.js').createSessionRepository
  >['leave'];
  publishEnded?(socketId: string, notice: import('@colearnia/contracts').SessionEndedEvent): void;
  publishTransferred?(
    socketId: string,
    notice: { sessionId: string; epoch: string; callGeneration: number },
  ): void;
  publishProjection?(socketId: string, event: SessionProjectionEvent): void;
  publishHelpNotice?(socketId: string, notice: import('@colearnia/contracts').HostHelpNotice): void;
  projectionFailed?(socketId: string): void;
  projectionVersion?(socketId: string): 1 | 2;
  reportMaintenanceFailure?(code: 'DEPENDENCY_UNAVAILABLE'): void;
  resolveAuthority(
    auth: AuthenticatedContext,
    target: Target,
    held: CoordinationContext,
    remaining: DatabaseDeadline,
  ): Promise<Authority>;
  // Synchronous M1 deny/version fence, including peers. Must not acquire another User gate.
  isAuthorityCurrent(
    authority: Readonly<Authority>,
    held: CoordinationContext,
    committedAccess?: Readonly<ChannelAccessStamp>,
  ): boolean;
  createRouter(): Promise<MediaTypes.Router>;
  endCleanup?: SessionTransitionAdapters;
  revocationCleanup?: Parameters<typeof beginSessionTransition>[2];
  reconnectCleanup?: SessionTransitionAdapters;
  now?: () => number;
  elapsedNow?: () => number;
  limits?: Partial<typeof defaults>;
}) {
  if (options.accessRevocations.coordinator !== options.coordinator)
    throw new TypeError('MAIN and access revocation must share the same coordinator');
  const limits = { ...defaults, ...options.limits };
  if (
    Object.values(limits).some((value) => !Number.isSafeInteger(value) || value < 1) ||
    limits.ticketTtlMs > 60_000 ||
    limits.reconnectGraceMs > 30_000
  )
    throw new TypeError('Invalid join limits');
  const now = options.now ?? Date.now;
  const elapsedNow = options.elapsedNow ?? (() => performance.now());
  const rooms = new Map<string, Room>();
  const projectionJobs = new Set<Room>();
  const projectionRetryTimers = new Map<Room, ReturnType<typeof setTimeout>>();
  const projectionRetries = new WeakMap<Room, { revision: number; attempts: number }>();
  const ownerships = new Map<string, Ownership>();
  const intents = new Map<string, Intent>();
  const tickets = new Map<string, Intent>();
  const endRecords = new Map<string, EndRecord>();
  const failedRouters = new Set<string>();
  const revocations = new Map<string, Revocation>();
  const leaves = new Map<string, LeaveRecord>();
  const inFlight = new Map<symbol, { auth: AuthenticatedContext; target: Target }>();
  const pendingRouters = new Set<string>();
  const creatingRooms = new Set<string>();
  const joiningUsers = new Set<string>();
  const queuedUsers = new Map<string, number>();
  const queuedChannels = new Map<string, number>();
  const deadlines = new WeakMap<CoordinationContext, number>();
  let queued = 0;
  let nextGeneration = 0;
  let closed = false;
  let lastTime = Number.NEGATIVE_INFINITY;

  function clock() {
    const value = now();
    if (!Number.isFinite(value) || value < lastTime) fail('DEPENDENCY_UNAVAILABLE');
    lastTime = value;
    return value;
  }
  function identity(raw: AuthenticatedContext) {
    const auth = authenticatedContextSchema.parse(raw);
    return {
      ...auth,
      userId: auth.userId.toLowerCase(),
      authSessionId: auth.authSessionId.toLowerCase(),
    };
  }
  function target(raw: Target) {
    return {
      workspaceId: workspaceDocumentIdSchema.parse(raw.workspaceId).toLowerCase(),
      channelId: workspaceDocumentIdSchema.parse(raw.channelId).toLowerCase(),
    };
  }
  function assertRunning() {
    if (closed) fail('DEPENDENCY_UNAVAILABLE');
  }
  async function run<T>(
    auth: AuthenticatedContext,
    destination: Target,
    work: (held: CoordinationContext) => Promise<T>,
  ) {
    const userCount = queuedUsers.get(auth.userId) ?? 0;
    const channelCount = queuedChannels.get(destination.channelId) ?? 0;
    if (userCount >= 4 || channelCount >= 64 || queued >= 512) fail('SERVER_BUSY');
    const deadline = elapsedNow() + 10_000;
    const operation = Symbol();
    inFlight.set(operation, { auth, target: destination });
    queued++;
    queuedUsers.set(auth.userId, userCount + 1);
    queuedChannels.set(destination.channelId, channelCount + 1);
    try {
      return await options.coordinator.run(
        { userId: auth.userId, workspaceId: destination.workspaceId },
        (held) => {
          deadlines.set(held, deadline);
          expireConnections(rooms.get(destination.channelId));
          return work(held);
        },
        { waitTimeoutMs: 2000 },
      );
    } finally {
      inFlight.delete(operation);
      const missed = [...rooms.values()].filter(
        (room) => failedRouters.has(room.router.id) && !room.failureTask,
      );
      if (!closed && missed.length)
        void registryFailure(missed.map((room) => room.router.id)).catch(() => {});
      queued--;
      for (const [map, key] of [
        [queuedUsers, auth.userId],
        [queuedChannels, destination.channelId],
      ] as const) {
        const count = (map.get(key) ?? 1) - 1;
        if (count) map.set(key, count);
        else map.delete(key);
      }
    }
  }
  async function authority(
    auth: AuthenticatedContext,
    destination: Target,
    held: CoordinationContext,
    peer = false,
  ) {
    const required = {
      workspaceId: destination.workspaceId,
      ...(peer ? {} : { userId: auth.userId }),
    };
    held.assertHeld(required);
    assertRunning();
    if (elapsedNow() >= (deadlines.get(held) ?? Number.POSITIVE_INFINITY))
      fail('DEPENDENCY_UNAVAILABLE');
    if (Date.parse(auth.expiresAt) <= clock()) fail('AUTH_REQUIRED');
    let result: Authority;
    // Retain the original admission deadline across every peer/authority read.
    // Maintenance contexts without an admitted request receive a bounded read budget.
    const deadline = deadlines.get(held) ?? elapsedNow() + 10_000;
    const remaining = () => {
      const budget = Math.min(5000, Math.floor(deadline - elapsedNow()));
      if (budget < 1) fail('DEPENDENCY_UNAVAILABLE');
      return budget;
    };
    try {
      result = await options.resolveAuthority({ ...auth }, { ...destination }, held, remaining);
    } catch (error) {
      if (error instanceof MainJoinError) throw error;
      fail('DEPENDENCY_UNAVAILABLE');
    }
    held.assertHeld(required);
    assertRunning();
    if (elapsedNow() >= (deadlines.get(held) ?? Number.POSITIVE_INFINITY))
      fail('DEPENDENCY_UNAVAILABLE');
    const currentAuth = identity(result.auth);
    const stamp = channelAccessStampSchema.parse(result.access);
    const access = {
      ...stamp,
      workspaceId: stamp.workspaceId.toLowerCase(),
      channelId: stamp.channelId.toLowerCase(),
      membershipId: stamp.membershipId.toLowerCase(),
    };
    if (
      currentAuth.userId !== auth.userId ||
      currentAuth.authSessionId !== auth.authSessionId ||
      Date.parse(currentAuth.expiresAt) <= clock()
    )
      fail('AUTH_REQUIRED');
    if (
      access.workspaceId !== destination.workspaceId ||
      access.channelId !== destination.channelId ||
      access.channelType !== 'LIVE' ||
      !access.canReadContent
    )
      fail('FORBIDDEN');
    if (
      typeof result.displayName !== 'string' ||
      !result.displayName.trim() ||
      Buffer.byteLength(result.displayName) > 512
    )
      fail('DEPENDENCY_UNAVAILABLE');
    const resultAuthority = { auth: currentAuth, access, displayName: result.displayName };
    if (!currentFence(resultAuthority, held)) fail('FORBIDDEN');
    return resultAuthority;
  }
  function currentFence(
    current: Authority,
    held: CoordinationContext,
    committedAccess?: ChannelAccessStamp,
  ) {
    held.assertHeld({ workspaceId: current.access.workspaceId });
    if (
      [...revocations.values()].some((record) =>
        matchesMainRevocation(
          record.event,
          current.auth,
          committedAccess ?? current.access,
          record.authSessions,
        ),
      )
    )
      return false;
    try {
      return (
        options.accessRevocations.barrier.isCurrent(current.auth, current.access, held) &&
        (!committedAccess ||
          options.accessRevocations.barrier.isCurrent(current.auth, committedAccess, held)) &&
        options.isAuthorityCurrent(current, held, committedAccess) === true
      );
    } catch {
      fail('DEPENDENCY_UNAVAILABLE');
    }
  }
  function abandonTransferHeld(
    owner: Ownership,
    transfer: NonNullable<Ownership['transfer']>,
    held: CoordinationContext,
  ) {
    held.assertHeld({
      userId: transfer.binding.auth.userId,
      workspaceId: owner.room.state.workspaceId,
    });
    if (
      ownerships.get(transfer.binding.auth.userId) !== owner ||
      owner.transfer !== transfer ||
      owner.participant.callGeneration !== transfer.generation ||
      (transfer.binding.isConnected() && transfer.intent.expiresAt > clock())
    )
      return;
    // Keep the old-generation deny until another confirmed handoff commits.
    // Release only this disconnected/expired destination's reservation, never
    // its cleanup or fence. Socket liveness does not extend the ticket lifetime.
    transfer.abandoned = true;
    transfer.intent.failed = true;
  }
  function usable(room: Room) {
    if (room.mediaFailed || room.uncertain || room.router.closed) fail('DEPENDENCY_UNAVAILABLE');
    if (room.state.state !== 'ACTIVE') fail('SESSION_ENDED');
  }
  function reservedHostCurrent(room: Room, current: Authority, held: CoordinationContext) {
    const reserved = room.hostReservation;
    return (
      !!reserved &&
      room.state.hostParticipantId === room.hostParticipantId &&
      reserved.auth.userId === current.auth.userId &&
      reserved.auth.authSessionId === current.auth.authSessionId &&
      Date.parse(reserved.auth.expiresAt) > clock() &&
      reserved.access.workspaceId === current.access.workspaceId &&
      reserved.access.channelId === current.access.channelId &&
      reserved.access.membershipId === current.access.membershipId &&
      reserved.access.membershipIncarnation === current.access.membershipIncarnation &&
      current.access.membershipRevision >= reserved.access.membershipRevision &&
      current.access.channelRevision >= reserved.access.channelRevision &&
      currentFence(current, held, reserved.access)
    );
  }
  function clearHostReservation(room: Room) {
    room.hostReservation = null;
    room.state.hostParticipantId = null;
    if (room.state.policyRevision >= Number.MAX_SAFE_INTEGER) {
      room.uncertain = true;
      fail('SERVER_BUSY');
    }
    room.state.policyRevision++;
    scheduleProjection(room);
  }
  function forget(intent: Intent) {
    if (intents.get(intent.key) === intent) intents.delete(intent.key);
    if (tickets.get(intent.digest) === intent) tickets.delete(intent.digest);
    intent.token = '';
  }
  function expireConnections(room: Room | undefined) {
    if (!room) return;
    for (const owner of ownerships.values()) {
      const record = owner.reconnect;
      if (owner.room !== room || !record || clock() < record.deadline) continue;
      blockPeer(room, owner.participant, { hostReturn: true, activityAssignment: true });
      owner.resumeTicket = '';
      delete owner.resumeReplay;
      const cleanup = record.handle?.inspect();
      if (!cleanup?.permissionRevoked || !cleanup.pendingInvalidated) continue;
      ownerships.delete(owner.participant.auth.userId);
      const participants = new Map(room.state.participants);
      participants.delete(owner.participant.participantId);
      room.state = { ...room.state, participants };
      if (room.state.hostParticipantId === owner.participant.participantId)
        room.state.hostParticipantId = null;
    }
  }
  function sweep() {
    const time = clock();
    for (const intent of intents.values()) if (intent.expiresAt <= time) forget(intent);
    for (const [key, record] of endRecords) if (record.expiresAt <= time) endRecords.delete(key);
    for (const [key, record] of revocations) if (record.expiresAt <= time) revocations.delete(key);
    for (const [key, record] of leaves)
      if (record.completed && record.expiresAt <= time) leaves.delete(key);
  }
  async function metadataResult(
    room: Room,
    write: ReturnType<typeof createSessionMetadataWrite>,
    guard: () => void = () => {},
  ) {
    try {
      const result = await write.run(guard);
      guard();
      room.revision = result.revision;
      if (room.metadata === write) {
        delete room.metadata;
        room.uncertain = false;
      }
      return result;
    } catch {
      room.metadata = write;
      room.uncertain = true;
      fail('DEPENDENCY_UNAVAILABLE');
    }
  }
  async function settleMetadata(room: Room, guard: () => void = () => {}) {
    if (room.metadata) await metadataResult(room, room.metadata, guard);
    if (room.uncertain) fail('DEPENDENCY_UNAVAILABLE');
  }
  function retireOrphan(
    room: Room | undefined,
    held: CoordinationContext,
    timing = createSessionTransitionTiming(),
  ) {
    if (
      !room ||
      room.uncertain ||
      room.state.state !== 'ACTIVE' ||
      [...ownerships.values()].some(
        (owner) =>
          owner.room === room &&
          !owner.participant.blocked &&
          Date.parse(owner.participant.auth.expiresAt) > clock() &&
          currentFence(
            {
              auth: owner.participant.auth,
              access: owner.participant.currentAccess,
              displayName: owner.participant.displayName,
            },
            held,
            owner.participant.access,
          ) &&
          (owner.reconnect ? clock() < owner.reconnect.deadline : owner.binding.isConnected()),
      ) ||
      (!room.joinAttempted && [...intents.values()].some((intent) => intent.room === room))
    )
      return;
    const adapters = options.endCleanup;
    if (!adapters) fail('DEPENDENCY_UNAVAILABLE');
    sweep();
    if (
      endRecords.size >= limits.maxEndRecords ||
      room.state.policyRevision >= Number.MAX_SAFE_INTEGER
    )
      fail('SERVER_BUSY');
    return acceptRoomEnd(
      room,
      null,
      {
        requestId: randomUUID(),
        sessionId: room.state.sessionId,
        epoch: room.state.epoch,
        callGeneration: 1,
        expectedPolicyRevision: room.state.policyRevision,
        action: 'END',
      },
      timing,
      held,
      adapters,
    );
  }
  async function makeRouter(channelId: string) {
    if (pendingRouters.has(channelId) || pendingRouters.size >= 32) fail('SERVER_BUSY');
    pendingRouters.add(channelId);
    let abandoned = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const running = Promise.resolve()
      .then(() => options.createRouter())
      .then((router) => {
        if (abandoned || closed) {
          router.close();
          fail('DEPENDENCY_UNAVAILABLE');
        }
        return router;
      })
      .finally(() => pendingRouters.delete(channelId));
    try {
      return await Promise.race([
        running,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abandoned = true;
            reject(new MainJoinError('DEPENDENCY_UNAVAILABLE'));
          }, limits.routerTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  function blockPeer(
    room: Room,
    participant: PolicyParticipant,
    preserve: { hostReturn?: boolean; activityAssignment?: boolean } = {},
  ) {
    if (!preserve.hostReturn && room.hostReturnAuthority?.auth.userId === participant.auth.userId) {
      room.hostReturnAuthority = null;
      room.hostReturnUserId = null;
    }
    if (
      room.state.hostParticipantId === participant.participantId ||
      hostTransfers.isPreviousHost(room, participant)
    )
      loseHost(room, participant);
    if (!preserve.activityAssignment) activities.invalidate(participant);
    activities.detach(participant);
    hostControls.detach(room, participant);
    hostTransfers.detach(participant);
    discussion.detach(room, participant);
    if (participant.blocked) return;
    participant.blocked = true;
    if (room.state.policyRevision >= Number.MAX_SAFE_INTEGER) {
      room.uncertain = true;
      fail('SERVER_BUSY');
    }
    room.state.policyRevision++;
    scheduleProjection(room);
  }
  async function refreshPeers(room: Room, held: CoordinationContext) {
    const destination = { workspaceId: room.state.workspaceId, channelId: room.state.channelId };
    const participants: PolicyParticipant[] = [];
    for (const owner of ownerships.values()) {
      if (owner.room !== room) continue;
      const participant = owner.participant;
      participant.connected = !owner.reconnect && owner.binding.isConnected();
      if (participant.blocked || !participant.connected) continue;
      participant.currentAccess = { ...participant.currentAccess, canReadContent: false };
      participants.push(participant);
    }
    // Each authority read owns its snapshot session. Bound concurrent reads; retain
    // the configured DB pool cap and settle the batch before releasing the gate.
    for (let offset = 0; offset < participants.length; offset += 4) {
      const batch = participants.slice(offset, offset + 4);
      const results = await Promise.allSettled(
        batch.map((participant) => authority(participant.auth, destination, held, true)),
      );
      for (const [index, result] of results.entries()) {
        const participant = batch[index]!;
        try {
          if (result.status === 'rejected') throw result.reason;
          const current = result.value;
          const previous = participant.access;
          const continuous =
            previous.membershipId === current.access.membershipId &&
            previous.membershipIncarnation === current.access.membershipIncarnation &&
            current.access.membershipRevision >= previous.membershipRevision &&
            current.access.channelRevision >= previous.channelRevision &&
            currentFence(current, held, previous);
          participant.auth = current.auth;
          participant.currentAccess = current.access;
          if (!continuous) blockPeer(room, participant);
          else participant.access = { ...current.access };
        } catch (error) {
          if (
            error instanceof MainJoinError &&
            ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT'].includes(error.code)
          ) {
            blockPeer(room, participant);
          } else throw error;
        }
      }
    }
  }
  function fencePeers(room: Room, held: CoordinationContext) {
    for (const owner of ownerships.values()) {
      if (owner.room !== room || owner.participant.blocked) continue;
      const participant = owner.participant;
      if (
        !currentFence(
          {
            auth: participant.auth,
            access: participant.currentAccess,
            displayName: participant.displayName,
          },
          held,
        )
      ) {
        participant.currentAccess = { ...participant.currentAccess, canReadContent: false };
        blockPeer(room, participant);
      }
    }
    activities.reconcileHeld(room, activityGate(held, room));
    hostControls.reconcileHeld(room, activityGate(held, room));
  }
  function policyInput(owner: Ownership, current: Authority): SessionPolicyInput {
    owner.participant.currentAccess = { ...current.access };
    for (const bound of ownerships.values())
      if (bound.room === owner.room)
        bound.participant.connected = !bound.reconnect && bound.binding.isConnected();
    return {
      request: {
        auth: current.auth,
        sessionId: owner.room.state.sessionId,
        epoch: owner.room.state.epoch,
        callGeneration: owner.participant.callGeneration,
      },
      access: current.access,
      session: owner.room.state,
      nowMs: clock(),
      ...(options.projectionVersion?.(owner.binding.socketId) === 2
        ? { projectionVersion: 2 as const }
        : {}),
    };
  }
  async function delivery(owner: Ownership, requestId: string, held: CoordinationContext) {
    await refreshPeers(owner.room, held);
    const current = await authority(
      owner.participant.auth,
      { workspaceId: owner.room.state.workspaceId, channelId: owner.room.state.channelId },
      held,
    );
    usable(owner.room);
    fencePeers(owner.room, held);
    const input = policyInput(owner, current);
    if (owner.participant.scopeTransitionPending && owner.room.state.phase === 'ACTIVITY_ENDING')
      fail('DEPENDENCY_UNAVAILABLE');
    const cursor = createSessionProjectionCursor(input);
    if (!cursor.ok) fail(cursor.errorCode);
    cursor.cursor.projectionSequence = owner.projectionSequence ?? 0;
    const snapshot = prepareSessionSnapshot(input, cursor.cursor, {
      requestId,
      snapshotId: randomUUID(),
    });
    if (!snapshot.ok) fail(snapshot.errorCode);
    const ack = sessionJoinAckSchema.parse({
      requestId,
      data: {
        status: 'completed',
        result: {
          participantId: owner.participant.participantId,
          callGeneration: owner.participant.callGeneration,
          resumeTicket: owner.resumeTicket,
          snapshot: snapshot.ack.data!.result,
        },
      },
    });
    if (!('data' in ack)) fail('INTERNAL_ERROR');
    owner.projectionRevision = snapshot.nextCursor.policyRevision;
    return { ack, parts: snapshot.parts as readonly SessionSnapshotPart[] };
  }

  function scheduleProjection(room: Room) {
    if (
      closed ||
      !options.publishProjection ||
      projectionJobs.has(room) ||
      projectionRetryTimers.has(room)
    )
      return;
    projectionJobs.add(room);
    outsideCoordination(() => {
      setImmediate(() => {
        void fanoutProjection(room);
      });
    });
  }

  function retryProjection(room: Room) {
    let retry = projectionRetries.get(room);
    if (!retry || retry.revision !== room.state.policyRevision) {
      retry = { revision: room.state.policyRevision, attempts: 0 };
      projectionRetries.set(room, retry);
    }
    const delay = [100, 500, 1500][retry.attempts++];
    if (delay === undefined) return; // leave dirty for resync / a later policy change
    const timer = setTimeout(() => {
      projectionRetryTimers.delete(room);
      if (!closed && rooms.get(room.state.channelId) === room && room.state.state === 'ACTIVE')
        scheduleProjection(room);
    }, delay);
    timer.unref();
    projectionRetryTimers.set(room, timer);
  }

  async function fanoutProjection(room: Room) {
    const revision = room.state.policyRevision;
    let retry = false;
    try {
      for (const owner of [...ownerships.values()]) {
        const { binding, participant } = owner;
        const callGeneration = participant.callGeneration;
        if (closed || room.state.state !== 'ACTIVE') break;
        if (
          owner.room !== room ||
          participant.blocked ||
          owner.reconnect ||
          !binding.isConnected() ||
          owner.projectionRevision === undefined ||
          owner.projectionRevision >= room.state.policyRevision
        )
          continue;
        const current = () =>
          !closed &&
          ownerships.get(participant.auth.userId) === owner &&
          owner.binding === binding &&
          participant.callGeneration === callGeneration &&
          binding.isConnected();
        try {
          await registry.withContext(
            binding.socketId,
            {
              sessionId: room.state.sessionId,
              epoch: room.state.epoch,
              callGeneration,
            },
            (resolved, _router, policy) => {
              if (
                !current() ||
                !resolved.ok ||
                !policy ||
                owner.projectionRevision! >= resolved.context.policyRevision
              )
                return;
              const cursor = createSessionProjectionCursor(policy);
              if (!cursor.ok) return;
              cursor.cursor.projectionSequence = owner.projectionSequence ?? 0;
              const eventName =
                room.hostProjectionRevision !== undefined &&
                (owner.projectionRevision ?? -1) < room.hostProjectionRevision
                  ? 'host.changed'
                  : 'session.changed';
              const next = prepareSessionProjectionEvent(policy, cursor.cursor, eventName);
              if (!next.ok) throw new MainJoinError(next.errorCode);
              options.publishProjection!(binding.socketId, next.event);
              owner.projectionSequence = next.nextCursor.projectionSequence;
              owner.projectionRevision = next.nextCursor.policyRevision;
            },
          );
        } catch (error) {
          // Admission/dependency failure is not an auth/access denial. Keep
          // the cursor dirty and retry with a bounded backoff; disconnecting
          // here would revoke unrelated groups during host/scope fanout.
          if (
            (error instanceof MainJoinError &&
              ['DEPENDENCY_UNAVAILABLE', 'SERVER_BUSY'].includes(error.code)) ||
            error instanceof CoordinationError
          ) {
            retry = true;
            options.reportMaintenanceFailure?.('DEPENDENCY_UNAVAILABLE');
            continue;
          }
          if (current() && !participant.blocked && room.state.state === 'ACTIVE')
            options.projectionFailed?.(binding.socketId);
        }
      }
    } finally {
      projectionJobs.delete(room);
      if (!closed && room.state.state === 'ACTIVE') {
        if (retry) retryProjection(room);
        else {
          projectionRetries.delete(room);
          if (room.state.policyRevision !== revision) scheduleProjection(room);
        }
      }
    }
  }

  function acceptRoomEnd(
    currentRoom: Room,
    binding: Binding | null,
    input: SessionEndInput,
    timing: SessionTransitionTiming,
    held: CoordinationContext,
    adapters: SessionTransitionAdapters,
  ): EndRecord {
    const cleanupActor = binding?.auth.userId ?? currentRoom.hostUserId;
    const destination = {
      workspaceId: currentRoom.state.workspaceId,
      channelId: currentRoom.state.channelId,
    };
    const key = JSON.stringify([input.sessionId, input.epoch]);
    const owners = [...ownerships.values()].filter((value) => value.room === currentRoom);
    const token = randomUUID();
    const cleanupIdentity = {
      operationId: input.requestId,
      transitionToken: token,
      sessionId: input.sessionId,
      epoch: input.epoch,
      reason: 'SESSION_ENDED' as const,
    };
    const targets: { userId: string; request: SessionCleanupRequest }[] = owners.map((value) => ({
      userId: value.participant.auth.userId,
      request: {
        ...cleanupIdentity,
        callGeneration: value.participant.callGeneration,
        target: { type: 'PARTICIPANT', participantId: value.participant.participantId },
      },
    }));
    targets.push({
      userId: cleanupActor,
      request: { ...cleanupIdentity, target: { type: 'SCOPE', scope: { type: 'MAIN' } } },
    });
    for (const groupId of currentRoom.state.groups.keys())
      targets.push({
        userId: cleanupActor,
        request: {
          ...cleanupIdentity,
          target: { type: 'SCOPE', scope: { type: 'GROUP', groupId } },
        },
      });
    // Last acceptance check under the gate, before any state/resource change.
    if (performance.now() >= timing.deadlineMs) fail('DEPENDENCY_UNAVAILABLE');
    currentRoom.endToken = token;
    currentRoom.state.state = 'ENDING';
    currentRoom.state.policyRevision++;
    for (const value of owners) value.participant.blocked = true;
    for (const intent of [...intents.values()]) if (intent.room === currentRoom) forget(intent);
    currentRoom.router.close();
    for (const owner of owners)
      currentRoom.shareLeases.closeFor(
        {
          session: currentRoom.state,
          nowMs: clock(),
          assertHeld: () => held.assertHeld({ workspaceId: destination.workspaceId }),
        },
        owner.participant.participantId,
        owner.participant.callGeneration,
      );
    const isCurrent = () =>
      !closed &&
      rooms.get(destination.channelId) === currentRoom &&
      currentRoom.state.state === 'ENDING' &&
      currentRoom.endToken === token;
    const metadata = { sessionId: new Types.ObjectId(input.sessionId), epoch: input.epoch };
    let beginWrite: ReturnType<typeof createSessionMetadataWrite> | undefined;
    let completeWrite: ReturnType<typeof createSessionMetadataWrite> | undefined;
    const operation = createSessionEndOperation({
      input,
      timing,
      context: {
        assertHeld: () => held.assertHeld({ workspaceId: destination.workspaceId }),
        isCurrent,
      },
      targets,
      adapters,
      retryMedia: (retry) =>
        options.coordinator.run({ workspaceId: destination.workspaceId }, async (context) => {
          retry({
            assertHeld: () => context.assertHeld({ workspaceId: destination.workspaceId }),
            isCurrent,
          });
        }),
      beginEnding: async (guard) => {
        if (currentRoom.metadata && currentRoom.metadata !== beginWrite)
          await settleMetadata(currentRoom, guard);
        beginWrite ??= createSessionMetadataWrite(options.repository, {
          kind: 'beginEnding',
          input: { ...metadata, expectedRevision: currentRoom.revision, at: new Date(clock()) },
        });
        await metadataResult(currentRoom, beginWrite, guard);
      },
      completeEnding: async (guard) => {
        completeWrite ??= createSessionMetadataWrite(options.repository, {
          kind: 'completeEnding',
          input: { ...metadata, expectedRevision: currentRoom.revision, at: new Date(clock()) },
        });
        await metadataResult(currentRoom, completeWrite, guard);
      },
      finalize: (guard) =>
        options.coordinator.run({ workspaceId: destination.workspaceId }, async () => {
          guard();
          currentRoom.state.state = 'ENDED';
          currentRoom.state.hostParticipantId = null;
          for (const value of owners)
            if (ownerships.get(value.participant.auth.userId) === value)
              ownerships.delete(value.participant.auth.userId);
          if (rooms.get(destination.channelId) === currentRoom) {
            activityDrafts.forget(currentRoom);
            rooms.delete(destination.channelId);
          }
          for (const owner of owners) {
            const notice = sessionEndedEventSchema.parse({
              event: 'session.ended',
              sessionId: currentRoom.state.sessionId,
              epoch: currentRoom.state.epoch,
              participantId: owner.participant.participantId,
              callGeneration: owner.participant.callGeneration,
              audienceEpoch: owner.participant.audienceEpoch,
              policyRevision: currentRoom.state.policyRevision,
              projectionSequence: (owner.projectionSequence ?? 0) + 1,
              scope: owner.participant.scope,
            });
            try {
              options.publishEnded?.(owner.binding.socketId, notice);
            } catch {
              /* Delivery failure cannot undo a completed end. Reconnect resync denies it. */
            }
          }
        }),
    });
    const accepted = {
      binding,
      command: JSON.stringify(input),
      operation,
      expiresAt: Number.POSITIVE_INFINITY,
      destination,
    };
    endRecords.set(key, accepted);
    return accepted;
  }

  function registryFailure(routerIds: readonly string[]) {
    assertRunning();
    if (
      !Array.isArray(routerIds) ||
      routerIds.length > limits.maxRooms + 32 ||
      routerIds.some((value) => typeof value !== 'string' || !value || value.length > 256)
    )
      fail('VALIDATION_ERROR');
    if (new Set([...failedRouters, ...routerIds]).size > limits.maxRooms + 32) fail('SERVER_BUSY');
    for (const id of routerIds) failedRouters.add(id);
    const failed = new Set(routerIds);
    const affected = [...rooms.values()].filter((room) => failed.has(room.router.id));
    for (const room of affected) {
      room.mediaFailed = true;
      for (const intent of [...intents.values()]) if (intent.room === room) forget(intent);
    }
    const jobs = affected.map((room) => {
      if (!room.failureTask) {
        const timing = createSessionTransitionTiming();
        room.failureTask = options.coordinator
          .run(
            { workspaceId: room.state.workspaceId },
            async (held) => {
              assertRunning();
              if (rooms.get(room.state.channelId) !== room) return undefined;
              // A completed replay no longer occupies admission after its TTL.
              // Sweep inside the gate too: waiting for it may cross that TTL.
              sweep();
              const key = JSON.stringify([room.state.sessionId, room.state.epoch]);
              const existing = endRecords.get(key);
              if (existing) return existing;
              const adapters = options.endCleanup;
              if (
                !adapters ||
                typeof adapters.messaging !== 'function' ||
                typeof adapters.board !== 'function' ||
                !(
                  typeof adapters.media === 'function' ||
                  (adapters.media && typeof adapters.media.revoke === 'function')
                ) ||
                room.state.state !== 'ACTIVE' ||
                endRecords.size >= limits.maxEndRecords ||
                room.state.policyRevision >= Number.MAX_SAFE_INTEGER
              )
                return undefined;
              const owner = [...ownerships.values()].find((value) => value.room === room);
              // Reservation-only rooms still need scope cleanup and durable end. No auth
              // authority is invented: this is a server lifecycle action, not a host command.
              return acceptRoomEnd(
                room,
                null,
                {
                  requestId: randomUUID(),
                  sessionId: room.state.sessionId,
                  epoch: room.state.epoch,
                  callGeneration: owner?.participant.callGeneration ?? 1,
                  expectedPolicyRevision: room.state.policyRevision,
                  action: 'END',
                },
                timing,
                held,
                adapters,
              );
            },
            { waitTimeoutMs: 2000 },
          )
          .then(async (record) => {
            if (!record) return 'PENDING' as const;
            const result = await record.operation.run();
            if ('data' in result && result.data.status === 'completed') {
              if (record.expiresAt === Number.POSITIVE_INFINITY)
                record.expiresAt = clock() + limits.endReplayTtlMs;
              return 'ENDED' as const;
            }
            return 'PENDING' as const;
          })
          .catch(() => 'PENDING' as const);
      }
      return room.failureTask.then((state) => ({
        sessionId: room.state.sessionId,
        epoch: room.state.epoch,
        state,
      }));
    });
    return Promise.all(jobs);
  }

  function discussionGate(held: CoordinationContext, room: { state: SessionPolicyState }) {
    return {
      assertHeld: () => held.assertHeld({ workspaceId: room.state.workspaceId }),
      authorityCurrent: (participant: PolicyParticipant) =>
        currentFence(
          {
            auth: participant.auth,
            access: participant.access,
            displayName: participant.displayName,
          },
          held,
          participant.access,
        ),
    };
  }
  const activityDrafts = createActivityDrafts({ now: clock, fail });
  function activityGate(held: CoordinationContext, room: Room) {
    return {
      assertHeld: () => held.assertHeld({ workspaceId: room.state.workspaceId }),
      continuous: (p: PolicyParticipant, access: ChannelAccessStamp) =>
        currentFence({ auth: p.auth, access: p.access, displayName: p.displayName }, held, access),
      current: (p: PolicyParticipant) => {
        const owner = ownerships.get(p.auth.userId);
        return (
          !closed &&
          owner?.room === room &&
          owner.participant === p &&
          !owner.reconnect &&
          !owner.transfer &&
          owner.binding.isConnected() &&
          Date.parse(p.auth.expiresAt) > clock() &&
          currentFence(
            { auth: p.auth, access: p.access, displayName: p.displayName },
            held,
            p.access,
          )
        );
      },
    };
  }
  const discussion = createDiscussionLifecycle({
    cleanup: options.reconnectCleanup,
    fail,
    now: clock,
    changed: (room) => scheduleProjection(room as Room),
    run: (room, work, maintenance = false) =>
      options.coordinator.run(
        { workspaceId: room.state.workspaceId },
        async (held) => {
          held.assertHeld({ workspaceId: room.state.workspaceId });
          return work(discussionGate(held, room));
        },
        maintenance ? { noWait: true } : {},
      ),
    isCurrent: (room, participant, gate) => {
      const owner = ownerships.get(participant.auth.userId);
      if (
        closed ||
        !owner ||
        owner.room !== room ||
        owner.participant !== participant ||
        owner.reconnect ||
        owner.transfer ||
        !owner.binding.isConnected() ||
        room.state.state !== 'ACTIVE' ||
        Date.parse(participant.auth.expiresAt) <= clock()
      )
        return false;
      // This callback is only invoked while the Workspace gate is held.
      return gate.authorityCurrent?.(participant) === true;
    },
    beforeMove: (room, participant, gate) =>
      (room as Room).shareLeases.closeFor(
        {
          session: room.state,
          nowMs: clock(),
          assertHeld: gate.assertHeld,
        },
        participant.participantId,
        participant.callGeneration,
      ),
  });

  const hostTransfers = createHostTransfer({
    ...(options.reconnectCleanup ? { cleanup: options.reconnectCleanup } : {}),
    fail,
    now: clock,
    changed: (room) => {
      (room as Room).hostProjectionRevision = room.state.policyRevision;
      scheduleProjection(room as Room);
    },
    run: (room, work, maintenance = false) =>
      options.coordinator.run(
        { workspaceId: room.state.workspaceId },
        async (held) => {
          held.assertHeld({ workspaceId: room.state.workspaceId });
          await refreshPeers(room as Room, held);
          fencePeers(room as Room, held);
          return work({
            assertHeld: () => held.assertHeld({ workspaceId: room.state.workspaceId }),
            current(p) {
              const owner = ownerships.get(p.auth.userId);
              return (
                !closed &&
                owner?.room === room &&
                owner.participant === p &&
                !owner.reconnect &&
                !owner.transfer &&
                owner.binding.isConnected() &&
                Date.parse(p.auth.expiresAt) > clock() &&
                currentFence(
                  { auth: p.auth, access: p.access, displayName: p.displayName },
                  held,
                  p.access,
                )
              );
            },
          });
        },
        maintenance ? { noWait: true } : {},
      ),
    detach(room, p, gate) {
      hostControls.detach(room, p, gate);
      (room as Room).shareLeases.closeFor(
        { session: room.state, nowMs: clock(), assertHeld: gate.assertHeld },
        p.participantId,
        p.callGeneration,
      );
      discussion.detach(room, p);
    },
    write(room, p) {
      const actual = room as Room;
      if (!options.repository.changeHost) fail('DEPENDENCY_UNAVAILABLE');
      const write = createSessionMetadataWrite(options.repository, {
        kind: 'changeHost',
        input: {
          sessionId: new Types.ObjectId(room.state.sessionId),
          epoch: room.state.epoch,
          expectedRevision: actual.revision,
          hostUserId: p ? new Types.ObjectId(p.auth.userId) : null,
          at: new Date(clock()),
        },
      });
      return {
        inspect: write.inspect,
        async run(guard) {
          const previous = actual.revision;
          try {
            return await metadataResult(actual, write, guard);
          } finally {
            actual.revision = Math.max(previous, actual.revision);
          }
        },
      };
    },
    committed(room, p, automatic) {
      const actual = room as Room;
      actual.hostReservation = null;
      // A failed transfer can commit a vacant role. Keep the disconnect barrier
      // until a successor has actually been granted after the full old cleanup.
      if (p) {
        delete actual.lostHost;
        delete actual.lostHostCleanup;
      }
      if (p && (!automatic || !actual.hostReturnAuthority)) {
        actual.hostReturnUserId = p.auth.userId;
        actual.hostReturnAuthority = {
          auth: { ...p.auth },
          access: { ...p.access },
          displayName: p.displayName,
        };
      }
      if (p) {
        actual.hostUserId = p.auth.userId;
        actual.hostParticipantId = p.participantId;
      }
    },
  });

  function loseHost(room: Room, participant: PolicyParticipant) {
    hostControls.detach(room, participant);
    if (room.lostHost !== participant) delete room.lostHostCleanup;
    room.lostHost = participant;
    room.state.hostParticipantId = null;
    room.state.helpingGroupId = null;
    if (room.state.policyRevision >= Number.MAX_SAFE_INTEGER) {
      room.uncertain = true;
      fail('SERVER_BUSY');
    }
    room.state.policyRevision++;
    room.hostProjectionRevision = room.state.policyRevision;
    scheduleProjection(room);
  }
  async function prepareHostHeld(room: Room, held: CoordinationContext) {
    if (!options.reconnectCleanup || !options.repository.changeHost) return;
    if (
      closed ||
      room.state.state !== 'ACTIVE' ||
      room.mediaFailed ||
      room.uncertain ||
      room.hostReservation ||
      hostTransfers.busy(room)
    )
      return;
    if (
      [...ownerships.values()].some(
        (o) =>
          o.room === room &&
          o.transfer &&
          !o.transfer.abandoned &&
          o.participant.participantId === room.state.hostParticipantId,
      )
    )
      return;
    await refreshPeers(room, held);
    fencePeers(room, held);
    const gate = activityGate(held, room);
    const current = room.state.participants.get(room.state.hostParticipantId ?? '');
    // A live host waiting for scope cleanup has not disconnected. Do not elect a
    // temporary host merely because help/expiry denies its media momentarily.
    if (
      current?.scopeTransitionPending &&
      current.connected &&
      !current.blocked &&
      !current.hostTransferPending &&
      gate.current(current)
    )
      return;
    const eligible = [...room.state.participants.values()].filter(
      (p) =>
        p.connected &&
        !p.blocked &&
        !p.scopeTransitionPending &&
        !p.hostTransferPending &&
        gate.current(p),
    );
    if (current && !eligible.includes(current)) loseHost(room, current);
    if (
      room.hostReturnAuthority &&
      Date.parse(room.hostReturnAuthority.auth.expiresAt) <= clock()
    ) {
      room.hostReturnAuthority = null;
      room.hostReturnUserId = null;
    }
    const anchor = room.hostReturnAuthority;
    const restored =
      anchor &&
      eligible.find(
        (p) =>
          p.auth.userId === anchor.auth.userId &&
          p.auth.authSessionId === anchor.auth.authSessionId &&
          p.access.membershipId === anchor.access.membershipId &&
          p.access.membershipIncarnation === anchor.access.membershipIncarnation &&
          currentFence(
            { auth: p.auth, access: p.access, displayName: p.displayName },
            held,
            anchor.access,
          ),
      );
    if (current && eligible.includes(current) && (!restored || restored === current)) return;
    const selected = restored || eligible[randomInt(eligible.length || 1)];
    if (!selected) return;
    return hostTransfers.elect(room, selected, gate, room.lostHost, room.lostHostCleanup);
  }
  async function progressHost(room: Room, maintenance = false) {
    if (!options.reconnectCleanup || !options.repository.changeHost) return false;
    if (
      ![...ownerships.values()].some(
        (o) =>
          o.room === room &&
          !o.reconnect &&
          !o.transfer &&
          !o.participant.blocked &&
          o.binding.isConnected(),
      )
    )
      return false;
    const record = await options.coordinator.run(
      { workspaceId: room.state.workspaceId },
      (held) => prepareHostHeld(room, held),
      maintenance ? { noWait: true } : {},
    );
    if (record) await hostTransfers.finish(record, maintenance);
    return !!record;
  }
  const activities = createActivityLifecycle({
    beforeExpiryMove: (room, p) => {
      hostTransfers.detach(p);
      hostControls.detach(room, p);
    },
    report: options.reportMaintenanceFailure,
    drafts: activityDrafts,
    cleanup: options.reconnectCleanup,
    now: clock,
    fail,
    changed: (room) => scheduleProjection(room as Room),
    fence: (room, work, maintenance = false) =>
      options.coordinator.run(
        { workspaceId: room.state.workspaceId },
        (held) => work(activityGate(held, room as Room)),
        maintenance ? { noWait: true } : {},
      ),
    run: (room, work, maintenance = false) =>
      options.coordinator.run(
        { workspaceId: room.state.workspaceId },
        async (held) => {
          // Install expiry deny/native cleanup before fallible authority I/O.
          activities.reconcileHeld(room, activityGate(held, room as Room));
          await refreshPeers(room as Room, held);
          fencePeers(room as Room, held);
          return work(activityGate(held, room as Room));
        },
        maintenance ? { noWait: true } : {},
      ),
    beforeMove: (room, p, gate) => {
      (room as Room).shareLeases.closeFor(
        { session: room.state, nowMs: clock(), assertHeld: gate.assertHeld },
        p.participantId,
        p.callGeneration,
      );
    },
  });

  const hostControls = createHostControls({
    now: clock,
    fail,
    cleanup: options.reconnectCleanup,
    changed: (room) => scheduleProjection(room as Room),
    beforeMove(room, p, gate) {
      (room as Room).shareLeases.closeFor(
        { session: room.state, nowMs: clock(), assertHeld: gate.assertHeld },
        p.participantId,
        p.callGeneration,
      );
    },
    notice(room, notice, gate) {
      gate.assertHeld();
      for (const owner of ownerships.values()) {
        const p = owner.participant;
        if (
          owner.room === room &&
          !owner.reconnect &&
          !owner.transfer &&
          owner.binding.isConnected() &&
          p.connected &&
          !p.blocked &&
          !p.scopeTransitionPending &&
          gate.current(p) &&
          p.scope.type === 'GROUP' &&
          p.scope.groupId === notice.groupId
        )
          options.publishHelpNotice?.(owner.binding.socketId, notice);
      }
    },
    run: (room, work, maintenance = false) =>
      options.coordinator.run(
        { workspaceId: room.state.workspaceId },
        (held) => {
          const gate = activityGate(held, room as Room);
          // No authority I/O before timeout denial; current() includes the shared deny barrier.
          hostControls.reconcileHeld(room, gate);
          return work(gate);
        },
        maintenance ? { noWait: true } : {},
      ),
  });

  async function discussionActor<T>(
    rawBinding: Binding,
    input: { sessionId: string; epoch: string; callGeneration: number },
    use: (owner: Ownership, held: CoordinationContext) => T,
    allowUncertain = false,
  ) {
    assertRunning();
    const auth = identity(rawBinding.auth);
    const owner = ownerships.get(auth.userId);
    if (!owner) fail('CONFLICT');
    // Keep admission synchronous when there is no due ACTIVITY round.
    const expiry = activities.reconcile(owner.room);
    if (expiry) await expiry;
    return run(auth, owner.room.state, async (held) => {
      const current = await authority(auth, owner.room.state, held);
      if (!allowUncertain) usable(owner.room);
      else if (
        owner.room.mediaFailed ||
        owner.room.router.closed ||
        owner.room.state.state !== 'ACTIVE'
      )
        fail('DEPENDENCY_UNAVAILABLE');
      if (
        ownerships.get(auth.userId) !== owner ||
        owner.binding.socketId !== rawBinding.socketId ||
        owner.participant.auth.authSessionId !== auth.authSessionId ||
        !rawBinding.isConnected() ||
        owner.reconnect ||
        owner.transfer ||
        owner.room.state.sessionId !== input.sessionId ||
        owner.room.state.epoch !== input.epoch ||
        owner.participant.callGeneration !== input.callGeneration ||
        !sameStamp(owner.participant.access, current.access)
      )
        fail('CONFLICT');
      await refreshPeers(owner.room, held);
      fencePeers(owner.room, held);
      return use(owner, held);
    });
  }

  const registry = {
    async hostControl(rawBinding: Binding, action: HostControlAction, raw: unknown) {
      const input = hostControlSchemas[action].parse(raw);
      const record = await discussionActor(rawBinding, input, (owner, held) =>
        hostControls.accept(
          owner.room,
          owner.participant,
          action,
          input,
          activityGate(held, owner.room),
        ),
      );
      return hostControls.finish(record);
    },
    async activity(rawBinding: Binding, action: ActivityAction, raw: unknown) {
      const input = (
        action === 'start'
          ? activityStartInputSchema
          : action === 'cancel'
            ? activityCancelInputSchema
            : activityMembershipInputSchema
      ).parse(raw);
      const record = await discussionActor(rawBinding, input, (owner, held) =>
        activities.accept(
          owner.room,
          owner.participant,
          action,
          input,
          activityGate(held, owner.room),
        ),
      );
      const result = await activities.finish(record);
      return activityLifecycleAckSchema.parse({ ...result, requestId: input.requestId });
    },
    async transferHost(rawBinding: Binding, raw: unknown) {
      if (!options.repository.changeHost) fail('DEPENDENCY_UNAVAILABLE');
      const input = hostTransferInputSchema.parse(raw);
      const record = await discussionActor(
        rawBinding,
        input,
        (owner, held) => {
          if (
            owner.room.uncertain &&
            !hostTransfers.hasRecord(owner.room, owner.participant, input)
          )
            fail('DEPENDENCY_UNAVAILABLE');
          return hostTransfers.accept(owner.room, owner.participant, input, {
            assertHeld: () => held.assertHeld({ workspaceId: owner.room.state.workspaceId }),
            current: (p) => {
              const candidate = ownerships.get(p.auth.userId);
              return (
                !!candidate &&
                candidate.room === owner.room &&
                candidate.participant === p &&
                !candidate.reconnect &&
                !candidate.transfer &&
                candidate.binding.isConnected() &&
                currentFence(
                  { auth: p.auth, access: p.access, displayName: p.displayName },
                  held,
                  p.access,
                )
              );
            },
          });
        },
        true,
      );
      return hostTransfers.finish(record);
    },
    async saveActivityDraft(rawBinding: Binding, raw: unknown) {
      const input = activityDraftSaveInputSchema.parse(raw);
      return discussionActor(rawBinding, input, (owner, held) => {
        const gate = activityGate(held, owner.room);
        const result = activityDrafts.save(owner.room, owner.participant, input, gate);
        activityDrafts.bindDelivery(owner.room, owner.participant, result, gate);
        return result;
      });
    },
    async getActivityDraft(rawBinding: Binding, raw: unknown) {
      const input = activityDraftGetInputSchema.parse(raw);
      return discussionActor(rawBinding, input, (owner, held) => {
        const gate = activityGate(held, owner.room);
        const result = activityDrafts.read(owner.room, owner.participant, input.requestId, gate);
        activityDrafts.bindDelivery(owner.room, owner.participant, result, gate);
        return result;
      });
    },
    async deliverActivityDraft(
      rawBinding: Binding,
      input: { sessionId: string; epoch: string; callGeneration: number },
      response: unknown,
      send: () => void,
    ) {
      return discussionActor(rawBinding, input, (owner, held) => {
        if (
          !activityDrafts.mayDeliver(
            owner.room,
            owner.participant,
            response,
            activityGate(held, owner.room),
          )
        )
          return false;
        send();
        return true;
      });
    },
    async discussion(rawBinding: Binding, action: DiscussionAction, raw: unknown) {
      const input =
        action === 'create'
          ? discussionCreateInputSchema.parse(raw)
          : action === 'closeAll'
            ? discussionCloseAllInputSchema.parse(raw)
            : discussionGroupInputSchema.parse(raw);
      const record = await discussionActor(rawBinding, input, (owner, held) =>
        discussion.accept(
          owner.room,
          owner.participant,
          action,
          input,
          discussionGate(held, owner.room),
        ),
      );
      return discussion.finish(record);
    },
    async eligibility(rawBinding: Binding, raw: unknown) {
      const input = sessionEligibilityInputSchema.parse(raw);
      return discussionActor(rawBinding, input, (owner) => {
        if (owner.participant.blocked || owner.participant.scopeTransitionPending)
          fail('FORBIDDEN');
        return sessionEligibilityAckSchema.parse({
          requestId: input.requestId,
          data: {
            status: 'completed',
            result: {
              policyRevision: owner.room.state.policyRevision,
              participants: [...owner.room.state.participants.values()]
                .filter((p) => !p.blocked && !p.scopeTransitionPending && p.connected)
                .map((p) => ({
                  participantId: p.participantId,
                  displayName: p.displayName,
                  role: p.participantId === owner.room.state.hostParticipantId ? 'HOST' : 'MEMBER',
                  scope: p.scope,
                  connected: p.connected,
                })),
            },
          },
        });
      });
    },
    stats: () => ({
      rooms: rooms.size,
      ownerships: ownerships.size,
      intents: intents.size,
      pendingRouters: pendingRouters.size,
      creatingRooms: creatingRooms.size,
      pendingOwnerships: joiningUsers.size,
      queued,
      revocations: revocations.size,
      endRecords: endRecords.size,
      uncertainRooms: [...rooms.values()].filter((room) => room.uncertain).length,
    }),

    // Trusted socket lifecycle callback; never accept a client-supplied socket id.
    async disconnect(socketId: string) {
      assertRunning();
      const abandoned = [...ownerships.values()].find(
        (value) => value.transfer?.binding.socketId === socketId,
      );
      const transfer = abandoned?.transfer;
      if (abandoned && transfer) {
        await run(transfer.binding.auth, abandoned.room.state, async (held) => {
          abandonTransferHeld(abandoned, transfer, held);
        });
      }
      const owner = [...ownerships.values()].find((value) => value.binding.socketId === socketId);
      if (!owner) return;
      const leaving = [...leaves.values()].find(
        (value) => value.owner === owner && !value.completed,
      );
      if (leaving) return leaving.retry?.().then(() => undefined);
      if (owner.reconnect) return owner.reconnect.task ?? owner.reconnect.retryCleanup?.();
      const { participant, room } = owner;
      const record: NonNullable<Ownership['reconnect']> = {
        deadline: clock() + limits.reconnectGraceMs,
        generation: participant.callGeneration,
      };
      owner.reconnect = record;
      participant.connected = false;
      if (
        !owner.transfer &&
        (room.state.hostParticipantId === participant.participantId ||
          hostTransfers.isPreviousHost(room, participant))
      )
        loseHost(room, participant);
      activities.detach(participant);
      hostTransfers.detach(participant);
      discussion.detach(room, participant);
      if (
        participant.audienceEpoch >= Number.MAX_SAFE_INTEGER ||
        room.state.policyRevision >= Number.MAX_SAFE_INTEGER
      ) {
        room.uncertain = true;
        fail('SERVER_BUSY');
      }
      participant.audienceEpoch++;
      room.state.policyRevision++;
      scheduleProjection(room);
      const adapters = options.reconnectCleanup;
      if (!adapters || typeof adapters.media === 'function') fail('DEPENDENCY_UNAVAILABLE');
      const mediaAdapter = adapters.media;
      const request: SessionCleanupRequest = {
        operationId: randomUUID(),
        sessionId: room.state.sessionId,
        epoch: room.state.epoch,
        transitionToken: randomUUID(),
        callGeneration: record.generation,
        target: { type: 'PARTICIPANT', participantId: participant.participantId },
        reason: 'DISCONNECTED',
      };
      // Fence/close media before waiting for a gate; beginSessionTransition consumes
      // the same result rather than issuing a second native revoke.
      let mediaResult: ReturnType<typeof adapters.media.revoke>;
      try {
        mediaResult = adapters.media.revoke(structuredClone(request));
      } catch {
        fail('DEPENDENCY_UNAVAILABLE');
      }
      const timing = createSessionTransitionTiming();
      let firstMedia = true;
      record.retryCleanup = () => {
        const task = (async () => {
          let succession: ReturnType<typeof hostTransfers.elect> | undefined;
          // Retry only acquisition failures, before a cleanup handle exists. A
          // callback retry reuses this record, request and synchronous media result.
          for (let attempt = 0; ; attempt++) {
            try {
              await options.coordinator.run(
                { workspaceId: room.state.workspaceId },
                async (held) => {
                  if (
                    closed ||
                    ownerships.get(participant.auth.userId) !== owner ||
                    owner.reconnect !== record ||
                    participant.callGeneration !== record.generation ||
                    room.state.state !== 'ACTIVE'
                  )
                    fail('CONFLICT');
                  room.shareLeases.closeFor(
                    {
                      session: room.state,
                      nowMs: clock(),
                      assertHeld: () => held.assertHeld({ workspaceId: room.state.workspaceId }),
                    },
                    participant.participantId,
                    record.generation,
                  );
                  record.handle = beginSessionTransition(
                    request,
                    {
                      assertHeld: () => held.assertHeld({ workspaceId: room.state.workspaceId }),
                      isCurrent: () =>
                        !closed &&
                        ownerships.get(participant.auth.userId) === owner &&
                        owner.reconnect === record &&
                        participant.callGeneration === record.generation,
                    },
                    {
                      ...adapters,
                      media: {
                        revoke: () => {
                          if (firstMedia) {
                            firstMedia = false;
                            return mediaResult;
                          }
                          return mediaAdapter.revoke(structuredClone(request));
                        },
                      },
                    },
                    {
                      userId: participant.auth.userId,
                      timing,
                    },
                  );
                  if (room.lostHost === participant) room.lostHostCleanup = record.handle;
                  if (!owner.transfer) {
                    try {
                      succession = await prepareHostHeld(room, held);
                    } catch {
                      /* Keep accepted disconnect cleanup progressing; election retries via sweep. */
                    }
                  }
                },
                { waitTimeoutMs: 2000 },
              );
              break;
            } catch (error) {
              if (
                record.handle ||
                !(error instanceof CoordinationError) ||
                !['TIMEOUT', 'BUSY'].includes(error.code) ||
                attempt >= 2
              )
                throw error;
            }
          }
          await Promise.all([
            record.handle!.runForeground(),
            succession ? hostTransfers.finish(succession).catch(() => undefined) : undefined,
          ]);
          return record.handle!.reconcile();
        })().catch((error: unknown) => {
          if (!record.handle) delete record.task;
          throw error;
        });
        record.task = task;
        return task;
      };
      return record.retryCleanup();
    },

    async resume(rawBinding: Binding, raw: unknown) {
      assertRunning();
      const input = sessionResumeInputSchema.parse(raw);
      const auth = identity(rawBinding.auth);
      const binding = { ...rawBinding, auth };
      if (!binding.socketId || binding.socketId.length > 256) fail('VALIDATION_ERROR');
      const owner = ownerships.get(auth.userId);
      if (!owner || owner.transfer || owner.participant.auth.authSessionId !== auth.authSessionId)
        fail('CONFLICT');
      const digest = hash(input.resumeTicket);
      const replay = owner.resumeReplay;
      const isReplay =
        !!replay &&
        replay.digest === digest &&
        replay.requestId === input.requestId &&
        replay.socketId === binding.socketId &&
        replay.generation === input.callGeneration &&
        !owner.reconnect;
      const record = owner.reconnect;
      // Preserve one lost-ACK intent across a subsequent REAL disconnect. It may
      // never move an ownership that is still connected to another socket.
      const hasResumeGrant = () =>
        (record?.generation === input.callGeneration && hash(owner.resumeTicket) === digest) ||
        (!!record &&
          !!replay &&
          owner.resumeReplay === replay &&
          replay.digest === digest &&
          replay.requestId === input.requestId &&
          replay.generation === input.callGeneration &&
          record.generation === owner.participant.callGeneration);
      if (!isReplay && (!record || !hasResumeGrant() || clock() >= record.deadline))
        fail('CONFLICT');
      if (record) await (record.task ?? record.retryCleanup?.());
      const destination = {
        workspaceId: owner.room.state.workspaceId,
        channelId: owner.room.state.channelId,
      };
      const resumed = await run(auth, destination, async (held) => {
        if (
          ownerships.get(auth.userId) !== owner ||
          !binding.isConnected() ||
          owner.room.state.sessionId !== input.sessionId ||
          owner.room.state.epoch !== input.epoch
        )
          fail('CONFLICT');
        usable(owner.room);
        let current: Authority;
        try {
          current = await authority(auth, destination, held);
        } catch (error) {
          if (
            error instanceof MainJoinError &&
            ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT'].includes(error.code)
          ) {
            blockPeer(owner.room, owner.participant);
            owner.resumeTicket = '';
          }
          throw error;
        }
        const previousAccess = owner.participant.access;
        if (
          owner.participant.blocked ||
          current.access.membershipId !== previousAccess.membershipId ||
          current.access.membershipIncarnation !== previousAccess.membershipIncarnation ||
          current.access.membershipRevision < previousAccess.membershipRevision ||
          current.access.channelRevision < previousAccess.channelRevision ||
          !currentFence(current, held, previousAccess)
        ) {
          blockPeer(owner.room, owner.participant);
          owner.resumeTicket = '';
          fail('FORBIDDEN');
        }
        usable(owner.room);
        if (!binding.isConnected()) fail('CONFLICT');
        const latestReplay = owner.resumeReplay;
        if (
          latestReplay &&
          !owner.reconnect &&
          latestReplay.digest === digest &&
          latestReplay.requestId === input.requestId &&
          latestReplay.socketId === binding.socketId &&
          latestReplay.generation === input.callGeneration &&
          owner.binding.socketId === binding.socketId
        ) {
          return delivery(owner, input.requestId, held);
        }
        if (
          !record ||
          owner.reconnect !== record ||
          clock() >= record.deadline ||
          owner.participant.callGeneration !== record.generation ||
          !hasResumeGrant()
        )
          fail('CONFLICT');
        const cleanup = record.handle?.inspect();
        if (!cleanup?.permissionRevoked || !cleanup.pendingInvalidated)
          fail('DEPENDENCY_UNAVAILABLE');
        if (
          nextGeneration >= Number.MAX_SAFE_INTEGER ||
          owner.room.state.policyRevision >= Number.MAX_SAFE_INTEGER
        )
          fail('SERVER_BUSY');
        const committed = record.handle!.commitHeld(
          {
            assertHeld: () =>
              held.assertHeld({ userId: auth.userId, workspaceId: destination.workspaceId }),
            isCurrent: () =>
              !closed &&
              owner.reconnect === record &&
              ownerships.get(auth.userId) === owner &&
              clock() < record.deadline &&
              binding.isConnected() &&
              !owner.participant.blocked &&
              currentFence(current, held, owner.participant.access),
          },
          () => {
            owner.binding = binding;
            owner.participant.auth = current.auth;
            owner.participant.access = { ...current.access };
            owner.participant.currentAccess = { ...current.access };
            hostTransfers.detach(owner.participant);
            activities.detach(owner.participant);
            owner.participant.callGeneration = ++nextGeneration;
            delete owner.projectionSequence;
            delete owner.projectionRevision;
            owner.participant.scope = { type: 'MAIN' };
            owner.participant.connected = true;
            owner.resumeReplay = {
              digest,
              requestId: input.requestId,
              socketId: binding.socketId,
              generation: input.callGeneration,
            };
            owner.resumeTicket = randomBytes(32).toString('base64url');
            delete owner.reconnect;
            owner.room.state.policyRevision++;
            scheduleProjection(owner.room);
            return true;
          },
        );
        if (!committed.ok) fail(committed.errorCode);
        return delivery(owner, input.requestId, held);
      });
      if (!(await progressHost(owner.room))) return resumed;
      return run(auth, destination, (held) => delivery(owner, input.requestId, held));
    },

    async resync(rawBinding: Binding, raw: unknown) {
      assertRunning();
      const input = sessionResyncInputSchema.parse(raw);
      const auth = identity(rawBinding.auth);
      const owner = ownerships.get(auth.userId);
      if (!owner) fail('CONFLICT');
      // Keep admission synchronous when there is no due ACTIVITY round.
      const expiry = activities.reconcile(owner.room);
      if (expiry) await expiry;
      return run(
        auth,
        { workspaceId: owner.room.state.workspaceId, channelId: owner.room.state.channelId },
        async (held) => {
          if (
            ownerships.get(auth.userId) !== owner ||
            owner.reconnect ||
            owner.binding.socketId !== rawBinding.socketId ||
            !rawBinding.isConnected() ||
            owner.participant.auth.authSessionId !== auth.authSessionId ||
            owner.room.state.sessionId !== input.sessionId ||
            owner.room.state.epoch !== input.epoch ||
            owner.participant.callGeneration !== input.callGeneration
          )
            fail('CONFLICT');
          usable(owner.room);
          const result = await delivery(owner, input.requestId, held);
          return {
            parts: result.parts,
            ack: sessionResyncAckSchema.parse({
              requestId: input.requestId,
              data: { status: 'completed', result: result.ack.data.result.snapshot },
            }),
          };
        },
      );
    },

    async inspectOwnership(rawAuth: AuthenticatedContext, rawTarget: Target) {
      const auth = identity(rawAuth);
      const destination = target(rawTarget);
      return run(auth, destination, async (held) => {
        await authority(auth, destination, held);
        const owner = ownerships.get(auth.userId);
        if (
          !owner ||
          owner.room.state.workspaceId !== destination.workspaceId ||
          owner.room.state.channelId !== destination.channelId ||
          owner.participant.blocked ||
          owner.room.state.state !== 'ACTIVE'
        )
          return {};
        return { activeCallGeneration: owner.participant.callGeneration };
      });
    },

    async issue(rawAuth: AuthenticatedContext, rawTarget: Target, raw: unknown) {
      const timing = createSessionTransitionTiming();
      const deadline = elapsedNow() + 10_000;
      const auth = identity(rawAuth);
      const destination = target(rawTarget);
      const input = sessionJoinTicketInputSchema.parse(raw);
      for (let pass = 0; pass < 2; pass++) {
        if (elapsedNow() >= deadline) fail('DEPENDENCY_UNAVAILABLE');
        const outcome = await run(auth, destination, async (held) => {
          deadlines.set(held, deadline);
          sweep();
          let current = await authority(auth, destination, held);
          const pendingRoom = rooms.get(destination.channelId);
          if (pendingRoom?.state.state === 'ENDING' && !pendingRoom.mediaFailed) {
            const ending = endRecords.get(
              JSON.stringify([pendingRoom.state.sessionId, pendingRoom.state.epoch]),
            );
            if (ending) return { ending };
          }
          if (pendingRoom?.metadata) {
            await settleMetadata(pendingRoom);
            current = await authority(auth, destination, held);
          }
          if (elapsedNow() >= deadline) fail('DEPENDENCY_UNAVAILABLE');
          const key = JSON.stringify([auth.userId, auth.authSessionId, input.requestId]);
          const existing = intents.get(key);
          if (existing) {
            if (existing.failed) fail('CONFLICT');
            if (existing.expiresAt <= clock()) {
              forget(existing);
              fail('VALIDATION_ERROR');
            }
            if (
              !sameStamp(existing.authority.access, current.access) ||
              existing.room.state.channelId !== destination.channelId
            )
              fail('CONFLICT');
            usable(existing.room);
            if (existing.consumed) fail('CONFLICT');
            return {
              sessionId: existing.room.state.sessionId,
              epoch: existing.room.state.epoch,
              ticket: existing.token,
              expiresAt: new Date(existing.expiresAt).toISOString(),
              ...(ownerships.get(auth.userId)?.room === existing.room
                ? { activeCallGeneration: ownerships.get(auth.userId)!.participant.callGeneration }
                : {}),
            };
          }
          if (
            intents.size >= limits.maxIntents ||
            [...intents.values()].filter((i) => i.authority.auth.userId === auth.userId).length >=
              limits.perUserIntents
          )
            fail('SERVER_BUSY');
          if (elapsedNow() >= deadline) fail('DEPENDENCY_UNAVAILABLE');
          const ending = retireOrphan(rooms.get(destination.channelId), held, timing);
          if (ending) return { ending };
          let room = rooms.get(destination.channelId);
          if (!room) {
            if (rooms.size + creatingRooms.size >= limits.maxRooms) fail('SERVER_BUSY');
            creatingRooms.add(destination.channelId);
            const sessionId = new Types.ObjectId();
            const participantId = new Types.ObjectId();
            const epoch = randomUUID();
            let router: MediaTypes.Router;
            try {
              router = await makeRouter(destination.channelId);
            } catch (error) {
              creatingRooms.delete(destination.channelId);
              throw error;
            }
            try {
              const afterRouter = await authority(auth, destination, held);
              if (!sameStamp(current.access, afterRouter.access)) fail('CONFLICT');
              room = {
                router,
                shareLeases: createShareLeaseRegistry(sessionId.toHexString(), epoch),
                revision: 0,
                hostUserId: auth.userId,
                hostParticipantId: participantId.toHexString(),
                hostReservation: afterRouter,
                hostReturnAuthority: {
                  auth: { ...afterRouter.auth },
                  access: { ...afterRouter.access },
                  displayName: afterRouter.displayName,
                },
                uncertain: false,
                joinAttempted: false,
                state: {
                  sessionId: sessionId.toHexString(),
                  workspaceId: destination.workspaceId,
                  channelId: destination.channelId,
                  epoch,
                  state: 'ACTIVE',
                  phase: 'GUIDANCE',
                  policyRevision: 0,
                  hostParticipantId: participantId.toHexString(),
                  helpingGroupId: null,
                  round: null,
                  participants: new Map(),
                  groups: new Map(),
                },
              };
              const at = new Date(clock());
              try {
                await metadataResult(
                  room,
                  createSessionMetadataWrite(options.repository, {
                    kind: 'create',
                    input: {
                      sessionId,
                      workspaceId: new Types.ObjectId(destination.workspaceId),
                      channelId: new Types.ObjectId(destination.channelId),
                      epoch,
                      hostUserId: new Types.ObjectId(auth.userId),
                      participantId,
                      at,
                    },
                  }),
                );
              } catch {
                // Never infer rollback or adopt a prior durable session after a write error.
                room.uncertain = true;
                if (!closed) rooms.set(destination.channelId, room);
                fail('DEPENDENCY_UNAVAILABLE');
              }
              assertRunning();
              rooms.set(destination.channelId, room);
              if (failedRouters.has(room.router.id)) {
                room.mediaFailed = true;
                fail('DEPENDENCY_UNAVAILABLE');
              }
            } catch (error) {
              router.close();
              throw error;
            } finally {
              creatingRooms.delete(destination.channelId);
            }
          }
          if (room.state.workspaceId !== destination.workspaceId) fail('CONFLICT');
          usable(room);
          const afterWrite = await authority(auth, destination, held);
          if (!sameStamp(current.access, afterWrite.access)) fail('CONFLICT');
          usable(room);
          if (intents.size >= limits.maxIntents) fail('SERVER_BUSY');
          if ([...intents.values()].filter((i) => i.room === room).length >= limits.perRoomIntents)
            fail('SERVER_BUSY');
          const token = randomBytes(32).toString('base64url');
          const intent: Intent = {
            key,
            digest: hash(token),
            token,
            room,
            authority: afterWrite,
            expiresAt: clock() + limits.ticketTtlMs,
          };
          intents.set(key, intent);
          tickets.set(intent.digest, intent);
          return {
            sessionId: room.state.sessionId,
            epoch: room.state.epoch,
            ticket: token,
            expiresAt: new Date(intent.expiresAt).toISOString(),
            ...(ownerships.get(auth.userId)?.room === room
              ? { activeCallGeneration: ownerships.get(auth.userId)!.participant.callGeneration }
              : {}),
          };
        });
        if ('ending' in outcome) {
          if (outcome.ending.operation.isRunning()) fail('SESSION_END_PENDING');
          const result = await outcome.ending.operation.run();
          if (!('data' in result) || result.data.status !== 'completed')
            fail('SESSION_END_PENDING');
          outcome.ending.expiresAt = clock() + limits.endReplayTtlMs;
        } else return outcome;
      }
      fail('DEPENDENCY_UNAVAILABLE');
    },

    async join(rawBinding: Binding, raw: unknown): Promise<Awaited<ReturnType<typeof delivery>>> {
      const input = sessionJoinInputSchema.parse(raw);
      const auth = identity(rawBinding.auth);
      const binding: Binding = {
        auth,
        socketId: rawBinding.socketId,
        isConnected: rawBinding.isConnected,
      };
      if (!binding.socketId || binding.socketId.length > 256) fail('VALIDATION_ERROR');
      const intent = tickets.get(hash(input.ticket));
      if (!intent || intent.expiresAt <= clock()) {
        if (intent) forget(intent);
        fail('VALIDATION_ERROR');
      }
      const destination = {
        workspaceId: intent.room.state.workspaceId,
        channelId: intent.room.state.channelId,
      };
      if (input.takeover) {
        let reservation: NonNullable<Ownership['transfer']> | undefined;
        // Explicit same-meeting handoff. Validate before touching the old owner;
        // never route host handoff through leave/end.
        const owner = await run(auth, destination, async (held) => {
          const current = await authority(auth, destination, held);
          if (
            !binding.isConnected() ||
            tickets.get(intent.digest) !== intent ||
            intent.expiresAt <= clock()
          )
            fail('CONFLICT');
          if (
            intent.authority.auth.userId !== auth.userId ||
            intent.authority.auth.authSessionId !== auth.authSessionId
          )
            fail('FORBIDDEN');
          if (intent.failed || !sameStamp(intent.authority.access, current.access))
            fail('CONFLICT');
          usable(intent.room);
          const owned = ownerships.get(auth.userId);
          if (!owned || owned.room !== intent.room) fail('CALL_ALREADY_ACTIVE');
          if (intent.consumed) {
            if (
              intent.consumed.ownership !== owned ||
              intent.consumed.requestId !== input.requestId ||
              intent.consumed.transferGeneration !== owned.participant.callGeneration ||
              owned.binding.socketId !== binding.socketId
            )
              fail('CONFLICT');
            return owned;
          }
          if (
            owned.participant.callGeneration !== input.takeover!.expectedCallGeneration ||
            owned.binding.socketId === binding.socketId ||
            owned.participant.blocked
          )
            fail('CONFLICT');
          if (owned.transfer) abandonTransferHeld(owned, owned.transfer, held);
          if (
            owned.transfer &&
            !owned.transfer.abandoned &&
            (owned.transfer.intent !== intent ||
              owned.transfer.requestId !== input.requestId ||
              owned.transfer.binding.socketId !== binding.socketId)
          )
            fail('CONFLICT');
          if ([...leaves.values()].some((leave) => leave.owner === owned && !leave.completed))
            fail('CONFLICT');
          if (
            !sameStamp(owned.participant.access, current.access) ||
            !currentFence(current, held, owned.participant.access)
          )
            fail('FORBIDDEN');
          if (!options.reconnectCleanup || typeof options.reconnectCleanup.media === 'function')
            fail('DEPENDENCY_UNAVAILABLE');
          if (!owned.transfer || owned.transfer.abandoned)
            owned.transfer = {
              intent,
              requestId: input.requestId,
              binding,
              sourceSocketId: owned.binding.socketId,
              generation: owned.participant.callGeneration,
            };
          reservation = owned.transfer;
          return owned;
        });
        if (!intent.consumed) {
          if (!reservation) fail('CONFLICT');
          await registry.disconnect(reservation.sourceSocketId);
          // Retry unfinished adapter cleanup outside all ownership gates. Never
          // grant the destination merely because permission revocation started.
          const record = owner.reconnect;
          if (
            owner.transfer === reservation &&
            record?.generation === reservation.generation &&
            record.handle?.inspect().cleanupPending
          )
            await record.handle.retryCleanup();
        }
        return run(auth, destination, async (held) => {
          if (reservation) abandonTransferHeld(owner, reservation, held);
          const current = await authority(auth, destination, held);
          if (reservation) abandonTransferHeld(owner, reservation, held);
          if (
            ownerships.get(auth.userId) !== owner ||
            !binding.isConnected() ||
            tickets.get(intent.digest) !== intent ||
            intent.expiresAt <= clock()
          )
            fail('CONFLICT');
          usable(owner.room);
          if (intent.consumed) {
            if (
              intent.consumed.ownership !== owner ||
              intent.consumed.requestId !== input.requestId ||
              intent.consumed.transferGeneration !== owner.participant.callGeneration ||
              owner.binding.socketId !== binding.socketId
            )
              fail('CONFLICT');
            return delivery(owner, input.requestId, held);
          }
          const transfer = owner.transfer;
          const record = owner.reconnect;
          if (
            !transfer ||
            transfer !== reservation ||
            transfer.abandoned ||
            transfer.intent !== intent ||
            transfer.requestId !== input.requestId ||
            transfer.binding.socketId !== binding.socketId ||
            owner.participant.callGeneration !== transfer.generation ||
            !record
          )
            fail('CONFLICT');
          if (
            owner.participant.blocked ||
            !sameStamp(owner.participant.access, current.access) ||
            !currentFence(current, held, owner.participant.access)
          )
            fail('FORBIDDEN');
          const cleanup = record.handle?.inspect();
          if (!cleanup?.permissionRevoked || !cleanup.pendingInvalidated || cleanup.cleanupPending)
            fail('DEPENDENCY_UNAVAILABLE');
          if (
            nextGeneration >= Number.MAX_SAFE_INTEGER ||
            owner.room.state.policyRevision >= Number.MAX_SAFE_INTEGER
          )
            fail('SERVER_BUSY');
          const oldSocketId = owner.binding.socketId;
          const notice = {
            sessionId: owner.room.state.sessionId,
            epoch: owner.room.state.epoch,
            callGeneration: transfer.generation,
          };
          const committed = record.handle!.commitHeld(
            {
              assertHeld: () =>
                held.assertHeld({ userId: auth.userId, workspaceId: destination.workspaceId }),
              isCurrent: () =>
                !closed &&
                owner.transfer === transfer &&
                !transfer.abandoned &&
                owner.reconnect === record &&
                ownerships.get(auth.userId) === owner &&
                binding.isConnected() &&
                !owner.participant.blocked &&
                currentFence(current, held, owner.participant.access),
            },
            () => {
              owner.binding = binding;
              owner.participant.auth = current.auth;
              owner.participant.access = { ...current.access };
              owner.participant.currentAccess = { ...current.access };
              hostTransfers.detach(owner.participant);
              activities.detach(owner.participant);
              owner.participant.callGeneration = ++nextGeneration;
              owner.participant.scope = { type: 'MAIN' };
              owner.participant.connected = true;
              owner.resumeTicket = randomBytes(32).toString('base64url');
              delete owner.resumeReplay;
              delete owner.reconnect;
              delete owner.transfer;
              delete owner.projectionSequence;
              delete owner.projectionRevision;
              intent.consumed = {
                ownership: owner,
                requestId: input.requestId,
                transferGeneration: owner.participant.callGeneration,
              };
              owner.room.state.policyRevision++;
              scheduleProjection(owner.room);
              return true;
            },
          );
          if (!committed.ok) fail(committed.errorCode);
          options.publishTransferred?.(oldSocketId, notice);
          return delivery(owner, input.requestId, held);
        });
      }
      const joined = await run(auth, destination, async (held) => {
        const current = await authority(auth, destination, held);
        if (!binding.isConnected()) fail('CONFLICT');
        if (tickets.get(intent.digest) !== intent || intent.expiresAt <= clock())
          fail('VALIDATION_ERROR');
        if (intent.failed) fail('CONFLICT');
        if (
          intent.authority.auth.userId !== auth.userId ||
          intent.authority.auth.authSessionId !== auth.authSessionId
        )
          fail('FORBIDDEN');
        usable(intent.room);
        const owned = ownerships.get(auth.userId);
        if (intent.consumed) {
          if (
            intent.consumed.ownership !== owned ||
            owned.binding.socketId !== binding.socketId ||
            intent.consumed.requestId !== input.requestId ||
            input.takeover
          )
            fail('CONFLICT');
          return delivery(owned, input.requestId, held);
        }
        if (!sameStamp(intent.authority.access, current.access)) fail('CONFLICT');
        if (owned) {
          // A fresh ticket may recover the SAME socket/epoch after an earlier ack
          // failed and its replay ticket expired. Never transfer a different call.
          if (
            owned.transfer ||
            owned.room !== intent.room ||
            owned.binding.socketId !== binding.socketId ||
            owned.participant.auth.authSessionId !== auth.authSessionId
          )
            fail('CALL_ALREADY_ACTIVE');
          intent.consumed = { ownership: owned, requestId: input.requestId };
          return delivery(owned, input.requestId, held);
        }
        if (input.takeover) fail('CONFLICT');
        if (
          ownerships.size + joiningUsers.size >= limits.maxOwnerships ||
          nextGeneration >= Number.MAX_SAFE_INTEGER ||
          intent.room.state.policyRevision >= Number.MAX_SAFE_INTEGER
        )
          fail('SERVER_BUSY');
        joiningUsers.add(auth.userId);
        try {
          const room = intent.room;
          const reservedHost =
            room.hostUserId === auth.userId && reservedHostCurrent(room, current, held);
          if (room.hostUserId === auth.userId && room.hostReservation && !reservedHost)
            clearHostReservation(room);
          const participantId = reservedHost
            ? room.hostParticipantId
            : new Types.ObjectId().toHexString();
          let participant: PolicyParticipant = {
            participantId,
            displayName: current.displayName,
            auth: current.auth,
            access: current.access,
            currentAccess: current.access,
            callGeneration: ++nextGeneration,
            audienceEpoch: 0,
            connected: true,
            blocked: false,
            scope: { type: 'MAIN' as const },
          };
          const owner: Ownership = {
            binding,
            room,
            participant,
            resumeTicket: randomBytes(32).toString('base64url'),
          };
          // Persist first. No runtime rights are exposed by metadata alone.
          room.joinAttempted = true;
          try {
            const saved = await metadataResult(
              room,
              createSessionMetadataWrite(options.repository, {
                kind: 'join',
                input: {
                  sessionId: new Types.ObjectId(room.state.sessionId),
                  epoch: room.state.epoch,
                  expectedRevision: room.revision,
                  userId: new Types.ObjectId(auth.userId),
                  participantId: new Types.ObjectId(participantId),
                  at: new Date(clock()),
                },
              }),
            );
            room.revision = saved.revision;
            participant = { ...participant, participantId: saved.participantId!.toHexString() };
            owner.participant = participant;
          } catch {
            intent.failed = true;
            room.uncertain = true;
            fail('DEPENDENCY_UNAVAILABLE');
          }
          // Keep this intent spent even when authority disappears after commit.
          intent.consumed = { ownership: owner, requestId: input.requestId };
          const confirmed = await authority(auth, destination, held);
          usable(room);
          if (
            !sameStamp(current.access, confirmed.access) ||
            !binding.isConnected() ||
            intent.expiresAt <= clock()
          )
            fail('CONFLICT');
          participant.auth = confirmed.auth;
          if (reservedHost && !reservedHostCurrent(room, confirmed, held)) {
            clearHostReservation(room);
            fail('CONFLICT');
          }
          const participants = new Map(room.state.participants);
          if (room.state.policyRevision >= Number.MAX_SAFE_INTEGER) fail('SERVER_BUSY');
          participants.set(participant.participantId, participant);
          const previous = room.state;
          room.state = { ...previous, participants, policyRevision: previous.policyRevision + 1 };
          ownerships.set(auth.userId, owner);
          activities.adopt(room, participant, activityGate(held, room));
          scheduleProjection(room);
          if (participant.participantId === room.hostParticipantId) room.hostReservation = null;
          // Snapshot/provider failures do not revoke the committed ownership. Retry the
          // same consumed intent revalidates all authority without writing DB again.
          return await delivery(owner, input.requestId, held);
        } finally {
          joiningUsers.delete(auth.userId);
        }
      });
      if (!(await progressHost(intent.room))) return joined;
      const owner = ownerships.get(auth.userId);
      if (!owner || owner.binding.socketId !== binding.socketId) fail('CONFLICT');
      return run(auth, destination, (held) => delivery(owner, input.requestId, held));
    },

    // Trusted M1 -> M4 port, never a socket event. M1 commits its own deny/version
    // fence before calling; the local record also fences I/O already in flight.
    async revoke(raw: unknown) {
      assertRunning();
      const parsed = liveAccessRevocationSchema.parse(raw);
      const event = liveAccessRevocationSchema.parse(
        Object.fromEntries(
          Object.entries(parsed).map(([key, value]) => [
            key,
            typeof value === 'string' && key.endsWith('Id') ? value.toLowerCase() : value,
          ]),
        ),
      );
      const command = JSON.stringify(event);
      sweep();
      const previous = revocations.get(event.operationId);
      if (previous) {
        if (previous.command !== command) fail('CONFLICT');
        if (!previous.task) previous.task = previous.retry!();
        return structuredClone(await previous.task!);
      }
      const adapters = options.revocationCleanup;
      if (
        !adapters ||
        typeof adapters.messaging !== 'function' ||
        typeof adapters.board !== 'function' ||
        !(
          typeof adapters.media === 'function' ||
          (adapters.media && typeof adapters.media.revoke === 'function')
        )
      )
        fail('DEPENDENCY_UNAVAILABLE');
      if (revocations.size >= limits.maxRevocations) fail('SERVER_BUSY');
      const authSessions = new Set<string>();
      if (event.kind === 'USER_AUTH_SESSIONS') {
        try {
          const cohort = options.accessRevocations.revokedAuthSessions(event);
          if (!Array.isArray(cohort) || cohort.length > limits.maxIntents)
            fail('DEPENDENCY_UNAVAILABLE');
          for (const value of cohort)
            authSessions.add(workspaceDocumentIdSchema.parse(value).toLowerCase());
        } catch {
          fail('DEPENDENCY_UNAVAILABLE');
        }
      }
      const record: Revocation = {
        event,
        authSessions,
        command,
        expiresAt: Number.POSITIVE_INFINITY,
      };
      const outstanding = new Set(
        [...inFlight]
          .filter(([, binding]) => mayMatchMainRevocation(event, binding.auth, binding.target))
          .map(([key]) => key),
      );
      const token = randomUUID();
      revocations.set(event.operationId, record);
      const matches = (auth: AuthenticatedContext, access: ChannelAccessStamp) =>
        matchesMainRevocation(event, auth, access, authSessions);
      const originalReturns = [...rooms.values()]
        .filter(
          (room) =>
            room.hostReturnAuthority &&
            matches(room.hostReturnAuthority.auth, room.hostReturnAuthority.access),
        )
        .map((room) => ({ room, anchor: room.hostReturnAuthority! }));
      const originalAssignments = activities.captureRevocation(matches);
      const captured: {
        owner: Ownership;
        generation: number;
        participantId: string;
        epoch: string;
        handle: ReturnType<typeof beginSessionTransition>;
      }[] = [];
      const originalOwners = [...ownerships.values()]
        .filter((owner) => matches(owner.participant.auth, owner.participant.access))
        .map((owner) => ({
          owner,
          generation: owner.participant.callGeneration,
          participantId: owner.participant.participantId,
          epoch: owner.room.state.epoch,
        }));
      const originalIntents = [...intents.values()].filter((intent) =>
        matches(intent.authority.auth, intent.authority.access),
      );
      const originalReservations = [...rooms.values()]
        .filter(
          (room) =>
            room.hostReservation && matches(room.hostReservation.auth, room.hostReservation.access),
        )
        .map((room) => ({ room, reservation: room.hostReservation! }));
      const workspaces = [
        ...new Set([
          ...originalOwners.map(({ owner }) => owner.room.state.workspaceId),
          ...originalIntents.map((intent) => intent.room.state.workspaceId),
          ...originalReservations.map(({ room }) => room.state.workspaceId),
          ...originalReturns.map(({ room }) => room.state.workspaceId),
          ...originalAssignments.map(({ room }) => room.state.workspaceId),
        ]),
      ].sort();
      let firstAttempt = true;
      const execute = async (): Promise<AccessCleanupResult> => {
        const timing = createSessionTransitionTiming();
        const initial = firstAttempt;
        firstAttempt = false;
        const preparations = await Promise.allSettled(
          workspaces.map((workspaceId) =>
            options.coordinator.run(
              { workspaceId },
              async (held) => {
                assertRunning();
                for (const { room, anchor } of originalReturns) {
                  if (
                    room.state.workspaceId === workspaceId &&
                    room.hostReturnAuthority === anchor
                  ) {
                    room.hostReturnAuthority = null;
                    room.hostReturnUserId = null;
                  }
                }
                for (const assignment of originalAssignments)
                  if (assignment.room.state.workspaceId === workspaceId) assignment.invalidate();
                for (const value of captured) {
                  if (value.owner.room.state.workspaceId !== workspaceId) continue;
                  // Retry the immutable old resource request even after its ownership
                  // was removed. Adapters compare target/epoch/generation, never user-wide.
                  value.handle.retryMediaHeld({
                    assertHeld: () => held.assertHeld({ workspaceId }),
                    isCurrent: () => !closed && revocations.get(event.operationId) === record,
                  });
                }
                for (const intent of originalIntents) {
                  if (
                    intent.room.state.workspaceId !== workspaceId ||
                    ![...intents.values()].includes(intent) ||
                    !matches(intent.authority.auth, intent.authority.access)
                  )
                    continue;
                  forget(intent);
                }
                for (const { room, reservation } of originalReservations) {
                  if (
                    room.state.workspaceId !== workspaceId ||
                    room.hostReservation !== reservation ||
                    !matches(room.hostReservation.auth, room.hostReservation.access)
                  )
                    continue;
                  room.hostReservation = null;
                  room.state.hostParticipantId = null;
                  if (room.state.policyRevision < Number.MAX_SAFE_INTEGER)
                    room.state.policyRevision++;
                  else room.uncertain = true;
                  scheduleProjection(room);
                }
                for (const { owner, generation, participantId, epoch } of originalOwners) {
                  const { participant, room } = owner;
                  if (
                    room.state.workspaceId !== workspaceId ||
                    ownerships.get(participant.auth.userId) !== owner ||
                    participant.callGeneration !== generation ||
                    participant.participantId !== participantId ||
                    room.state.epoch !== epoch ||
                    !matches(participant.auth, participant.access)
                  )
                    continue;
                  const existing = captured.find((value) => value.owner === owner);
                  if (existing) continue;
                  if (
                    room.state.hostParticipantId === participant.participantId ||
                    hostTransfers.isPreviousHost(room, participant)
                  )
                    loseHost(room, participant);
                  hostTransfers.detach(participant);
                  activities.detach(participant);
                  discussion.detach(room, participant);
                  participant.blocked = true;
                  room.shareLeases.closeFor(
                    {
                      session: room.state,
                      nowMs: clock(),
                      assertHeld: () => held.assertHeld({ workspaceId }),
                    },
                    participant.participantId,
                    participant.callGeneration,
                  );
                  participant.currentAccess = {
                    ...participant.currentAccess,
                    canReadContent: false,
                  };
                  if (room.state.policyRevision < Number.MAX_SAFE_INTEGER)
                    room.state.policyRevision++;
                  else room.uncertain = true;
                  scheduleProjection(room);
                  if (room.state.hostParticipantId === participant.participantId)
                    room.state.hostParticipantId = null;
                  const request = {
                    operationId: event.operationId,
                    sessionId: room.state.sessionId,
                    epoch: room.state.epoch,
                    transitionToken: token,
                    callGeneration: participant.callGeneration,
                    target: {
                      type: 'PARTICIPANT' as const,
                      participantId: participant.participantId,
                    },
                    reason: 'ACCESS_REVOKED' as const,
                  };
                  const handle = beginSessionTransition(
                    request,
                    {
                      assertHeld: () => held.assertHeld({ workspaceId }),
                      isCurrent: () =>
                        !closed &&
                        ownerships.get(participant.auth.userId) === owner &&
                        participant.callGeneration === request.callGeneration &&
                        participant.participantId === request.target.participantId &&
                        room.state.epoch === request.epoch &&
                        participant.blocked,
                    },
                    adapters,
                    { userId: participant.auth.userId, timing },
                  );
                  if (room.lostHost === participant) room.lostHostCleanup = handle;
                  captured.push({
                    owner,
                    handle,
                    generation: request.callGeneration,
                    participantId: request.target.participantId,
                    epoch: request.epoch,
                  });
                }
              },
              {
                waitTimeoutMs: Math.max(
                  1,
                  Math.min(2000, Math.floor(timing.deadlineMs - performance.now())),
                ),
              },
            ),
          ),
        );
        const outcomes = await Promise.all(
          captured.map((value) =>
            initial ? value.handle.runForeground() : value.handle.retryCleanup(),
          ),
        );
        let permissionRevoked =
          preparations.every((value) => value.status === 'fulfilled') &&
          outcomes.every((value) => value.permissionRevoked && value.pendingInvalidated);
        if (permissionRevoked && !closed && performance.now() < timing.deadlineMs) {
          await Promise.all(
            workspaces.map((workspaceId) =>
              options.coordinator.run(
                { workspaceId },
                async () => {
                  if (closed || performance.now() >= timing.deadlineMs)
                    throw new MainJoinError('DEPENDENCY_UNAVAILABLE');
                  for (const { owner, generation, participantId, epoch } of captured) {
                    if (
                      owner.room.state.workspaceId !== workspaceId ||
                      ownerships.get(owner.participant.auth.userId) !== owner ||
                      owner.participant.callGeneration !== generation ||
                      owner.participant.participantId !== participantId ||
                      owner.room.state.epoch !== epoch
                    )
                      continue;
                    ownerships.delete(owner.participant.auth.userId);
                    const participants = new Map(owner.room.state.participants);
                    participants.delete(owner.participant.participantId);
                    owner.room.state.participants = participants;
                  }
                },
                {
                  waitTimeoutMs: Math.max(
                    1,
                    Math.min(2000, Math.floor(timing.deadlineMs - performance.now())),
                  ),
                },
              ),
            ),
          );
        } else permissionRevoked = false;
        if (closed) permissionRevoked = false;
        return {
          operationId: event.operationId,
          permissionRevoked,
          pendingInvalidated: permissionRevoked,
          cleanupPending:
            !permissionRevoked ||
            outcomes.some((value) => value.cleanupPending) ||
            [...outstanding].some((key) => inFlight.has(key)),
        };
      };
      record.retry = () =>
        execute()
          .catch(() => ({
            operationId: event.operationId,
            permissionRevoked: false,
            pendingInvalidated: false,
            cleanupPending: true,
          }))
          .then((value) => {
            if (value.permissionRevoked && value.pendingInvalidated && !value.cleanupPending)
              record.expiresAt = clock() + limits.revocationReplayTtlMs;
            else delete record.task;
            return accessCleanupResultSchema.parse(value);
          });
      record.task = record.retry();
      return structuredClone(await record.task);
    },

    async leave(rawBinding: Binding, raw: unknown) {
      const input = sessionLeaveInputSchema.parse(raw);
      const auth = identity(rawBinding.auth);
      const command = JSON.stringify([auth, rawBinding.socketId, input]);
      const key = JSON.stringify([auth.userId, input.requestId]);
      let record = leaves.get(key);
      if (record && record.command !== command) fail('CONFLICT');
      if (!record) {
        const owner = ownerships.get(auth.userId);
        if (!owner) fail('CONFLICT');
        const room = owner.room;
        record = await run(auth, room.state, async (held) => {
          const existing = leaves.get(key);
          if (existing) {
            if (existing.command !== command) fail('CONFLICT');
            return existing;
          }
          await authority(auth, room.state, held);
          usable(room);
          if (
            ownerships.get(auth.userId) !== owner ||
            owner.transfer ||
            owner.participant.hostTransferPending ||
            owner.binding.socketId !== rawBinding.socketId ||
            owner.participant.auth.authSessionId !== auth.authSessionId ||
            !rawBinding.isConnected() ||
            room.state.sessionId !== input.sessionId ||
            room.state.epoch !== input.epoch ||
            owner.participant.callGeneration !== input.callGeneration ||
            room.state.policyRevision !== input.expectedPolicyRevision
          )
            fail('CONFLICT');
          if (room.state.hostParticipantId === owner.participant.participantId) fail('FORBIDDEN');
          if (!options.leaveParticipant || !options.reconnectCleanup)
            fail('DEPENDENCY_UNAVAILABLE');
          if ([...leaves.values()].some((value) => value.owner === owner && !value.completed))
            fail('CONFLICT');
          sweep();
          for (const [oldKey, oldRecord] of leaves) {
            if (leaves.size < 128) break;
            if (oldRecord.completed) leaves.delete(oldKey);
          }
          if (leaves.size >= 128) fail('SERVER_BUSY');
          blockPeer(room, owner.participant, { activityAssignment: true });
          owner.participant.connected = false;
          owner.resumeTicket = '';
          room.shareLeases.closeFor(
            {
              session: room.state,
              nowMs: clock(),
              assertHeld: () => held.assertHeld({ workspaceId: room.state.workspaceId }),
            },
            owner.participant.participantId,
            owner.participant.callGeneration,
          );
          const request = {
            operationId: input.requestId,
            transitionToken: randomUUID(),
            sessionId: input.sessionId,
            epoch: input.epoch,
            callGeneration: input.callGeneration,
            target: {
              type: 'PARTICIPANT' as const,
              participantId: owner.participant.participantId,
            },
            reason: 'SCOPE_CLOSED' as const,
          };
          const value: LeaveRecord = {
            command,
            owner,
            input,
            binding: { ...rawBinding, auth },
            completed: false,
            expiresAt: Number.POSITIVE_INFINITY,
            handle: beginSessionTransition(
              request,
              {
                assertHeld: () => held.assertHeld({ workspaceId: room.state.workspaceId }),
                isCurrent: () => ownerships.get(auth.userId) === owner && owner.participant.blocked,
              },
              options.reconnectCleanup,
              { userId: auth.userId, timing: createSessionTransitionTiming() },
            ),
          };
          leaves.set(key, value);
          return value;
        });
      }
      const current = record;
      const reply = (complete: boolean) =>
        sessionLeaveAckSchema.parse({
          requestId: input.requestId,
          data: {
            status: complete ? 'completed' : 'pending',
            result: {
              sessionId: input.sessionId,
              epoch: input.epoch,
              left: complete,
              cleanupPending: !complete,
            },
          },
        });
      if (current.completed) return reply(true);
      if (current.task) return current.task;
      current.retry ??= () => registryLeaveRetry();
      const registryLeaveRetry = () => {
        if (current.completed) return Promise.resolve(reply(true));
        if (current.task) return current.task;
        current.task = (async () => {
          const { owner } = current;
          const room = owner.room;
          await options.coordinator.run({ workspaceId: room.state.workspaceId }, async (held) => {
            current.handle.retryMediaHeld({
              assertHeld: () => held.assertHeld({ workspaceId: room.state.workspaceId }),
              isCurrent: () => !closed && leaves.get(key) === current,
            });
          });
          const cleaned = await current.handle.retryCleanup();
          if (!cleaned.permissionRevoked || !cleaned.pendingInvalidated || cleaned.cleanupPending)
            return reply(false);
          await options.coordinator.run({ workspaceId: room.state.workspaceId }, async (held) => {
            if (closed) fail('DEPENDENCY_UNAVAILABLE');
            // An end/revoke may have removed this ownership while cleanup waited.
            // Its exact old resource request has now settled; never mutate a new owner.
            if (
              ownerships.get(auth.userId) !== owner ||
              room.state.epoch !== input.epoch ||
              owner.participant.callGeneration !== input.callGeneration ||
              room.state.state === 'ENDED'
            ) {
              current.completed = true;
              current.expiresAt = clock() + 60_000;
              return;
            }
            if (room.state.state !== 'ACTIVE') fail('CONFLICT');
            if (room.metadata && room.metadata !== current.write)
              await settleMetadata(room, () => {
                if (closed) fail('CONFLICT');
              });
            current.write ??= createSessionMetadataWrite(
              { ...options.repository, leave: options.leaveParticipant! },
              {
                kind: 'leave',
                input: {
                  sessionId: new Types.ObjectId(input.sessionId),
                  epoch: input.epoch,
                  expectedRevision: room.revision,
                  at: new Date(clock()),
                  userId: new Types.ObjectId(auth.userId),
                },
              },
            );
            await metadataResult(room, current.write, () => {
              if (closed || ownerships.get(auth.userId) !== owner) fail('CONFLICT');
            });
            held.assertHeld({ workspaceId: room.state.workspaceId });
            if (ownerships.get(auth.userId) !== owner) fail('CONFLICT');
            ownerships.delete(auth.userId);
            const participants = new Map(room.state.participants);
            participants.delete(owner.participant.participantId);
            room.state.participants = participants;
            for (const intent of [...intents.values()])
              if (intent.consumed?.ownership === owner) forget(intent);
            current.completed = true;
            current.expiresAt = clock() + 60_000;
          });
          return reply(true);
        })()
          .catch(() => reply(false))
          .finally(() => {
            delete current.task;
          });
        return current.task;
      };
      return registryLeaveRetry();
    },

    async end(rawBinding: Binding, raw: unknown) {
      const timing = createSessionTransitionTiming();
      const input = sessionEndInputSchema.parse(raw);
      const auth = identity(rawBinding.auth);
      if (!rawBinding.socketId || rawBinding.socketId.length > 256) fail('VALIDATION_ERROR');
      const key = JSON.stringify([input.sessionId, input.epoch]);
      const owned = ownerships.get(auth.userId);
      const replay = endRecords.get(key);
      const room = owned?.room;
      // Replay after completion has no ownership; retain only bounded operation metadata.
      const destination =
        room?.state.sessionId === input.sessionId && room.state.epoch === input.epoch
          ? { workspaceId: room.state.workspaceId, channelId: room.state.channelId }
          : replay
            ? replay.destination
            : undefined;
      if (!destination) fail('CONFLICT');
      const record = await run(auth, destination, async (held) => {
        sweep();
        await authority(auth, destination, held);
        if (!rawBinding.isConnected()) fail('CONFLICT');
        const previous = endRecords.get(key);
        if (previous) {
          if (previous.expiresAt <= clock()) {
            endRecords.delete(key);
            fail('CONFLICT');
          }
          if (
            !previous.binding ||
            previous.binding.auth.userId !== auth.userId ||
            previous.binding.auth.authSessionId !== auth.authSessionId ||
            previous.binding.socketId !== rawBinding.socketId ||
            previous.command !== JSON.stringify(input)
          )
            fail('CONFLICT');
          return previous;
        }
        const owner = ownerships.get(auth.userId);
        if (
          !owner ||
          owner.binding.socketId !== rawBinding.socketId ||
          owner.participant.auth.authSessionId !== auth.authSessionId ||
          owner.room.state.sessionId !== input.sessionId ||
          owner.room.state.epoch !== input.epoch ||
          owner.participant.callGeneration !== input.callGeneration ||
          owner.transfer
        )
          fail('CONFLICT');
        const currentRoom = owner.room;
        usable(currentRoom);
        await refreshPeers(currentRoom, held);
        const current = await authority(auth, destination, held);
        usable(currentRoom);
        fencePeers(currentRoom, held);
        const policy = resolveSessionPolicyContext(policyInput(owner, current));
        if (!policy.ok) fail(policy.errorCode);
        if (policy.context.role !== 'HOST') fail('FORBIDDEN');
        if (currentRoom.state.policyRevision !== input.expectedPolicyRevision) fail('CONFLICT');
        const adapters = options.endCleanup;
        if (
          !adapters ||
          typeof adapters.messaging !== 'function' ||
          typeof adapters.board !== 'function' ||
          !(
            typeof adapters.media === 'function' ||
            (adapters.media && typeof adapters.media.revoke === 'function')
          )
        )
          fail('DEPENDENCY_UNAVAILABLE');
        if (
          endRecords.size >= limits.maxEndRecords ||
          currentRoom.state.policyRevision >= Number.MAX_SAFE_INTEGER
        )
          fail('SERVER_BUSY');
        return acceptRoomEnd(currentRoom, { ...rawBinding, auth }, input, timing, held, adapters);
      });
      const result = await record.operation.run();
      if (
        'data' in result &&
        result.data.status === 'completed' &&
        record.expiresAt === Number.POSITIVE_INFINITY
      )
        record.expiresAt = clock() + limits.endReplayTtlMs;
      return structuredClone(result);
    },

    // Trusted worker lifecycle port. Install deny synchronously, before any gate await.
    // The caller supplies IDs from the failed runtime, never from a client payload.
    handleRouterFailure: registryFailure,

    // Only a delivery fence: retiring a packet never grants access or revives ownership.
    isContextRetired(socketId: string, input: Omit<LiveContextRequest, 'auth'>) {
      const owner = [...ownerships.values()].find((value) => value.binding.socketId === socketId);
      return (
        !owner ||
        Boolean(owner.transfer) ||
        owner.room.state.sessionId !== input.sessionId ||
        owner.room.state.epoch !== input.epoch ||
        owner.participant.callGeneration !== input.callGeneration ||
        owner.participant.blocked ||
        owner.participant.scopeTransitionPending ||
        owner.room.state.state !== 'ACTIVE'
      );
    },

    meetingChatRecipients(
      context: import('@colearnia/contracts').LiveContext,
      privateUsers?: readonly string[],
    ) {
      return [...ownerships.values()].flatMap(({ binding, room, participant, transfer }) => {
        if (
          room.state.sessionId !== context.sessionId ||
          room.state.epoch !== context.epoch ||
          transfer ||
          !binding.isConnected() ||
          participant.blocked ||
          participant.scopeTransitionPending ||
          !(privateUsers
            ? privateUsers.includes(participant.auth.userId)
            : sameSessionScope(participant.scope, context.scope))
        )
          return [];
        return [
          {
            socketId: binding.socketId,
            sessionId: context.sessionId,
            epoch: context.epoch,
            callGeneration: participant.callGeneration,
            audienceEpoch: participant.audienceEpoch,
            scope: participant.scope,
            ...(privateUsers && { recipientUserId: participant.auth.userId }),
          },
        ];
      });
    },

    async withRecordingSession<T>(
      sessionId: string,
      epoch: string,
      use: (
        router: MediaTypes.Router,
        participants: { participantId: string; displayName: string; callGeneration: number }[],
      ) => T,
    ): Promise<T> {
      const room = [...rooms.values()].find(
        (value) => value.state.sessionId === sessionId && value.state.epoch === epoch,
      );
      if (!room) throw new MainJoinError('CONFLICT');
      return options.coordinator.run({ workspaceId: room.state.workspaceId }, async (held) => {
        usable(room);
        await refreshPeers(room, held);
        fencePeers(room, held);
        usable(room);
        if (room.state.state !== 'ACTIVE') throw new MainJoinError('CONFLICT');
        const roster = [...ownerships.values()]
          .filter(
            (owner) =>
              owner.room === room &&
              !owner.transfer &&
              !owner.reconnect &&
              owner.binding.isConnected() &&
              owner.participant.connected &&
              !owner.participant.blocked &&
              !owner.participant.scopeTransitionPending &&
              owner.participant.scope.type === 'MAIN',
          )
          .map(({ participant }) => ({
            participantId: participant.participantId,
            displayName: Array.from(participant.displayName).slice(0, 64).join(''),
            callGeneration: participant.callGeneration,
          }))
          .sort((a, b) => a.participantId.localeCompare(b.participantId));
        return use(room.router, roster);
      });
    },

    // M2 invokes this under the SAME User/Workspace gate when reserving an attempt.
    async verifyRecordingHost(
      socketId: string,
      input: {
        sessionId: string;
        epoch: string;
        callGeneration: number;
        expectedPolicyRevision: number;
        actorId: string;
      },
      held: CoordinationContext,
    ) {
      const owner = ownerships.get(input.actorId);
      if (
        !owner ||
        owner.binding.socketId !== socketId ||
        !owner.binding.isConnected() ||
        owner.transfer ||
        owner.reconnect
      )
        throw new MainJoinError('CONFLICT');
      held.assertHeld({ workspaceId: owner.room.state.workspaceId });
      const current = await authority(
        owner.participant.auth,
        {
          workspaceId: owner.room.state.workspaceId,
          channelId: owner.room.state.channelId,
        },
        held,
      );
      usable(owner.room);
      const resolved = resolveSessionPolicyContext(policyInput(owner, current));
      if (
        !resolved.ok ||
        resolved.context.sessionId !== input.sessionId ||
        resolved.context.epoch !== input.epoch ||
        resolved.context.callGeneration !== input.callGeneration ||
        resolved.context.policyRevision !== input.expectedPolicyRevision
      )
        throw new MainJoinError('CONFLICT');
      if (resolved.context.role !== 'HOST') throw new MainJoinError('FORBIDDEN');
    },

    async withContext<T>(
      socketId: string,
      input: Omit<LiveContextRequest, 'auth'>,
      use: (
        resolved: LiveContextResult,
        router?: MediaTypes.Router,
        policy?: SessionPolicyInput,
        share?: HeldShareLease,
        mainBoardPeers?: () => readonly { socketId: string; context: LiveContext }[],
      ) => T,
      mode?: 'BOARD_PREVIEW' | 'BOUNDED_MEETING_WRITE' | 'RECIPIENT_DELIVERY',
    ): Promise<T> {
      const owner = [...ownerships.values()].find((value) => value.binding.socketId === socketId);
      if (!owner || owner.transfer) return use({ ok: false, errorCode: 'CONFLICT' });
      // Keep admission synchronous when there is no due ACTIVITY round.
      const expiry = activities.reconcile(owner.room);
      if (expiry) await expiry;
      return run(
        owner.participant.auth,
        { workspaceId: owner.room.state.workspaceId, channelId: owner.room.state.channelId },
        async (held) => {
          if (
            ownerships.get(owner.participant.auth.userId) !== owner ||
            input.sessionId !== owner.room.state.sessionId ||
            input.epoch !== owner.room.state.epoch ||
            input.callGeneration !== owner.participant.callGeneration ||
            owner.transfer
          )
            return use({ ok: false, errorCode: 'CONFLICT' });
          usable(owner.room);
          const participant = owner.participant;
          // An already-built recipient packet does not enumerate peers. Recheck
          // this recipient's persisted authority and all in-memory revoke fences
          // under the same gate, without N extra DB snapshots per outgoing part.
          if (mode !== 'BOARD_PREVIEW' && mode !== 'RECIPIENT_DELIVERY')
            await refreshPeers(owner.room, held);
          const current =
            mode === 'BOARD_PREVIEW'
              ? {
                  auth: participant.auth,
                  access: participant.currentAccess,
                  displayName: participant.displayName,
                }
              : await authority(
                  participant.auth,
                  {
                    workspaceId: owner.room.state.workspaceId,
                    channelId: owner.room.state.channelId,
                  },
                  held,
                );
          usable(owner.room);
          fencePeers(owner.room, held);
          const policy = policyInput(owner, current);
          const resolved = resolveSessionPolicyContext(policy);
          const result = use(
            resolved,
            resolved.ok ? owner.room.router : undefined,
            resolved.ok ? policy : undefined,
            resolved.ok
              ? {
                  leases: owner.room.shareLeases,
                  retire: (ref) =>
                    outsideCoordination(() =>
                      options.coordinator.run(
                        { workspaceId: owner.room.state.workspaceId },
                        async (gate) => {
                          if (rooms.get(owner.room.state.channelId) !== owner.room) return;
                          owner.room.shareLeases.retireHeld(
                            {
                              session: owner.room.state,
                              nowMs: clock(),
                              assertHeld: () =>
                                gate.assertHeld({ workspaceId: owner.room.state.workspaceId }),
                            },
                            ref,
                          );
                        },
                      ),
                    ),
                  held: {
                    ...policy,
                    assertHeld: () =>
                      held.assertHeld({ workspaceId: owner.room.state.workspaceId }),
                  },
                }
              : undefined,
            resolved.ok && mode !== 'RECIPIENT_DELIVERY'
              ? () => {
                  held.assertHeld({ workspaceId: owner.room.state.workspaceId });
                  const peers: { socketId: string; context: LiveContext }[] = [];
                  for (const peer of ownerships.values()) {
                    if (
                      peer.room !== owner.room ||
                      peer.transfer ||
                      peer.reconnect ||
                      !peer.binding.isConnected()
                    )
                      continue;
                    const p = peer.participant;
                    const peerContext = resolveSessionPolicyContext({
                      ...policy,
                      request: {
                        ...policy.request,
                        auth: p.auth,
                        callGeneration: p.callGeneration,
                      },
                      access: p.currentAccess,
                    });
                    if (
                      peerContext.ok &&
                      sameSessionScope(peerContext.context.scope, resolved.context.scope)
                    )
                      peers.push({ socketId: peer.binding.socketId, context: peerContext.context });
                  }
                  return peers;
                }
              : undefined,
          );
          if (
            mode !== 'BOUNDED_MEETING_WRITE' &&
            result &&
            typeof (result as { then?: unknown }).then === 'function'
          )
            throw new TypeError('Context use must be synchronous');
          return result;
        },
      );
    },

    // Composition calls periodically. Workspace-only cleanup never acquires a User gate.
    async sweepExpired() {
      sweep();
      const deferredWorkspaces = await hostTransfers.sweep();
      for (const workspace of await hostControls.sweep()) deferredWorkspaces.add(workspace);
      for (const workspace of await activities.sweep()) deferredWorkspaces.add(workspace);
      for (const workspace of await discussion.sweep()) deferredWorkspaces.add(workspace);
      // Bounded round-robin recovery also progresses leaves whose socket vanished.
      for (const [key, record] of [...leaves]
        .filter(
          ([, value]) =>
            !value.completed && !deferredWorkspaces.has(value.owner.room.state.workspaceId),
        )
        .slice(0, 8)) {
        await record.retry?.();
        if (leaves.get(key) === record) {
          leaves.delete(key);
          leaves.set(key, record);
        }
      }
      for (const room of [...rooms.values()]) {
        if (deferredWorkspaces.has(room.state.workspaceId)) continue;
        if (room.state.state === 'ACTIVE' && room.metadata) {
          try {
            await options.coordinator.run({ workspaceId: room.state.workspaceId }, async () => {
              await settleMetadata(room, () => {
                if (closed || rooms.get(room.state.channelId) !== room) fail('CONFLICT');
              });
            });
          } catch (error) {
            if (error instanceof CoordinationError && ['BUSY', 'TIMEOUT'].includes(error.code))
              deferredWorkspaces.add(room.state.workspaceId);
            continue;
          }
        }
        // A socket may emit disconnect only once. Recover preparation failures
        // through the periodic sweep, including after grace, without awaiting
        // cleanup I/O under a Workspace gate or renewing the resume deadline.
        for (const owner of [...ownerships.values()]) {
          const record = owner.reconnect;
          if (
            closed ||
            owner.room !== room ||
            room.state.state !== 'ACTIVE' ||
            !record ||
            record.handle ||
            record.task ||
            !record.retryCleanup
          )
            continue;
          try {
            await record.retryCleanup();
          } catch (error) {
            if (error instanceof CoordinationError && ['BUSY', 'TIMEOUT'].includes(error.code)) {
              deferredWorkspaces.add(room.state.workspaceId);
              break;
            }
            if (
              error instanceof MainJoinError &&
              error.code === 'CONFLICT' &&
              (ownerships.get(owner.participant.auth.userId) !== owner ||
                owner.reconnect !== record ||
                owner.participant.callGeneration !== record.generation ||
                room.state.state !== 'ACTIVE')
            )
              continue;
            throw error;
          }
        }
        if (deferredWorkspaces.has(room.state.workspaceId)) continue;
        if (room.state.state === 'ACTIVE' && !room.uncertain) {
          for (const owner of [...ownerships.values()]
            .filter(
              (o) => o.room === room && !o.reconnect && !o.transfer && !o.binding.isConnected(),
            )
            .slice(0, 8))
            await registry.disconnect(owner.binding.socketId);
          try {
            await progressHost(room, true);
          } catch (error) {
            if (error instanceof CoordinationError && ['BUSY', 'TIMEOUT'].includes(error.code)) {
              deferredWorkspaces.add(room.state.workspaceId);
              continue;
            }
            throw error;
          }
        }
        let ending: EndRecord | undefined;
        try {
          ending = await options.coordinator.run(
            { workspaceId: room.state.workspaceId },
            async (held) => {
              held.assertHeld({ workspaceId: room.state.workspaceId });
              expireConnections(room);
              if (!closed && rooms.get(room.state.channelId) === room)
                return retireOrphan(room, held);
              return undefined;
            },
          );
        } catch (error) {
          if (error instanceof CoordinationError && ['BUSY', 'TIMEOUT'].includes(error.code)) {
            deferredWorkspaces.add(room.state.workspaceId);
            continue;
          }
          // Admission for this orphan must not starve already accepted end
          // records later in the sweep. Their replay slots keep the same TTL.
          if (error instanceof MainJoinError && error.code === 'SERVER_BUSY') continue;
          throw error;
        }
        const record =
          ending ?? endRecords.get(JSON.stringify([room.state.sessionId, room.state.epoch]));
        if (record) {
          const result = ending ? await record.operation.run() : await record.operation.reconcile();
          if (
            'data' in result &&
            result.data.status === 'completed' &&
            record.expiresAt === Number.POSITIVE_INFINITY
          )
            record.expiresAt = clock() + limits.endReplayTtlMs;
        }
      }
    },

    // Shutdown only: do not reuse this as leave, revoke, takeover or metadata recovery.
    close() {
      for (const timer of projectionRetryTimers.values()) clearTimeout(timer);
      projectionRetryTimers.clear();
      hostTransfers.close();
      hostControls.close();
      activities.close();
      activityDrafts.close();
      discussion.close();
      closed = true;
      for (const room of rooms.values()) room.router.close();
      for (const intent of intents.values()) intent.token = '';
      tickets.clear();
      intents.clear();
      revocations.clear();
      leaves.clear();
      endRecords.clear();
      ownerships.clear();
      rooms.clear();
      failedRouters.clear();
      projectionJobs.clear();
    },
  };
  return registry;
}
