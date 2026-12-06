import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  hostHelpEnterInputSchema,
  hostHelpLeaveInputSchema,
  announcementStartInputSchema,
  announcementStopInputSchema,
  sessionControlBudget,
} from '@colearnia/contracts';
import type {
  HostControlsAck,
  HostHelpNotice,
  CommonErrorCode,
  SessionCleanupRequest,
} from '@colearnia/contracts';
import type { PolicyParticipant, SessionPolicyState } from '../policy/session-policy.js';
import { beginSessionTransition, createSessionTransitionTiming } from './session-transition.js';
import type { SessionTransitionAdapters, SessionTransitionTiming } from './session-transition.js';

type Room = { state: SessionPolicyState };
type Gate = { assertHeld(): void; current(p: PolicyParticipant): boolean };
export type HostControlAction =
  'help.enter' | 'help.leave' | 'announcement.start' | 'announcement.stop';
export const hostControlSchemas = {
  'help.enter': hostHelpEnterInputSchema,
  'help.leave': hostHelpLeaveInputSchema,
  'announcement.start': announcementStartInputSchema,
  'announcement.stop': announcementStopInputSchema,
};
type Operation = {
  room: Room;
  actor: PolicyParticipant;
  requestId: string;
  command: string;
  epoch: string;
  generation: number;
  audience: number;
  round: SessionPolicyState['round'];
  destination: PolicyParticipant['scope'] | null;
  resultScope: PolicyParticipant['scope'];
  resultRevision: number;
  handle?: ReturnType<typeof beginSessionTransition>;
  cleanupRequest?: SessionCleanupRequest;
  cleanupTiming?: SessionTransitionTiming;
  beforeMoveDone?: boolean;
  leaveGroupId?: string;
  leaveNoticeSent?: boolean;
  completed: boolean;
  clean: boolean;
  cancelled?: boolean;
  failure?: CommonErrorCode;
  announcement: SessionPolicyState['announcement'];
  expires: number;
  task?: Promise<HostControlsAck>;
};

// State mutations and synchronous native revoke are held; provider I/O is not.
export function createHostControls(options: {
  now(): number;
  fail(code: CommonErrorCode): never;
  cleanup?: SessionTransitionAdapters | undefined;
  run<T>(room: Room, work: (gate: Gate) => T | Promise<T>, maintenance?: boolean): Promise<T>;
  changed(room: Room): void;
  beforeMove(room: Room, p: PolicyParticipant, gate: Gate): void;
  notice?(room: Room, notice: HostHelpNotice, gate: Gate): void;
}) {
  const records = new Map<string, Operation>();
  const moving = new WeakMap<PolicyParticipant, Operation>();
  const announcing = new Set<Room>();
  let stopped = false;
  const fail = options.fail;
  function bump(room: Room) {
    if (room.state.policyRevision >= Number.MAX_SAFE_INTEGER) fail('SERVER_BUSY');
    room.state.policyRevision++;
    options.changed(room);
  }
  function notice(
    room: Room,
    p: PolicyParticipant,
    groupId: string,
    action: 'enter' | 'leave',
    gate: Gate,
  ) {
    options.notice?.(
      room,
      {
        sessionId: room.state.sessionId,
        epoch: room.state.epoch,
        participantId: p.participantId,
        groupId,
        action,
        policyRevision: room.state.policyRevision,
      },
      gate,
    );
  }
  function prune() {
    for (const [key, op] of records)
      if (op.clean && op.expires <= options.now()) records.delete(key);
  }
  function reconcileHeld(room: Room, gate: Gate) {
    gate.assertHeld();
    const a = room.state.announcement;
    if (!a) return;
    const host = room.state.participants.get(a.participantId);
    if (
      room.state.state !== 'ACTIVE' ||
      room.state.hostParticipantId !== a.participantId ||
      !host ||
      host.callGeneration !== a.callGeneration ||
      !gate.current(host as PolicyParticipant) ||
      !host.connected ||
      host.blocked ||
      host.scopeTransitionPending ||
      host.scope.type !== 'MAIN' ||
      Date.parse(a.deadline) <= options.now()
    ) {
      room.state.announcement = null;
      announcing.delete(room);
      bump(room);
    }
  }
  function validDestination(op: Operation) {
    const s = op.room.state;
    if (
      !op.round ||
      s.phase !== 'ACTIVITY' ||
      s.round?.roundId !== op.round.roundId ||
      Date.parse(op.round.deadline) <= options.now()
    )
      return false;
    if (op.destination?.type !== 'GROUP') return true;
    const g = s.groups.get(op.destination.groupId);
    return (
      s.phase === 'ACTIVITY' &&
      g?.mode === 'ACTIVITY' &&
      g.state === 'OPEN' &&
      s.round?.roundId === g.roundId &&
      Date.parse(s.round.deadline) > options.now()
    );
  }
  function ownsMove(op: Operation) {
    return (
      !op.cancelled &&
      moving.get(op.actor) === op &&
      op.room.state.epoch === op.epoch &&
      op.room.state.participants.get(op.actor.participantId) === op.actor &&
      op.actor.callGeneration === op.generation &&
      op.actor.audienceEpoch === op.audience
    );
  }
  function prepareCleanup(op: Operation, gate: Gate) {
    if (op.handle || !op.cleanupRequest) return;
    if (!op.beforeMoveDone && ownsMove(op)) {
      options.beforeMove(op.room, op.actor, gate);
      op.beforeMoveDone = true;
    }
    op.handle = beginSessionTransition(
      op.cleanupRequest,
      { assertHeld: gate.assertHeld, isCurrent: () => !stopped },
      options.cleanup!,
      { userId: op.actor.auth.userId, timing: op.cleanupTiming! },
    );
  }
  function accept(
    room: Room,
    actor: PolicyParticipant,
    action: HostControlAction,
    raw: unknown,
    gate: Gate,
  ) {
    gate.assertHeld();
    if (stopped) fail('DEPENDENCY_UNAVAILABLE');
    reconcileHeld(room, gate);
    const input = hostControlSchemas[action].parse(raw);
    prune();
    const key = JSON.stringify([
      room.state.sessionId,
      room.state.epoch,
      actor.participantId,
      actor.callGeneration,
      input.requestId,
    ]);
    const command = JSON.stringify([action, input]),
      previous = records.get(key);
    if (previous) {
      if (previous.command !== command) fail('CONFLICT');
      return previous;
    }
    if (
      !gate.current(actor) ||
      !actor.connected ||
      actor.blocked ||
      actor.hostTransferPending ||
      actor.scopeTransitionPending ||
      room.state.hostParticipantId !== actor.participantId
    )
      fail('FORBIDDEN');
    if (
      room.state.state !== 'ACTIVE' ||
      input.sessionId !== room.state.sessionId ||
      input.epoch !== room.state.epoch ||
      input.callGeneration !== actor.callGeneration ||
      input.expectedPolicyRevision !== room.state.policyRevision
    )
      fail('CONFLICT');
    if (
      records.size >= 512 ||
      room.state.policyRevision >= Number.MAX_SAFE_INTEGER - 4 ||
      actor.audienceEpoch >= Number.MAX_SAFE_INTEGER
    )
      fail('SERVER_BUSY');
    const op: Operation = {
      room,
      actor,
      requestId: input.requestId,
      command,
      epoch: room.state.epoch,
      generation: actor.callGeneration,
      audience: actor.audienceEpoch,
      round: room.state.round ? { ...room.state.round } : null,
      destination: null,
      resultScope: { ...actor.scope },
      resultRevision: room.state.policyRevision,
      completed: true,
      clean: true,
      announcement: null,
      expires: options.now() + 60_000,
    };
    if (action.startsWith('announcement.')) {
      if (actor.scope.type !== 'MAIN' || room.state.helpingGroupId !== null) fail('CONFLICT');
      if (action === 'announcement.start') {
        if (room.state.announcement) fail('CONFLICT');
        room.state.announcement = {
          announcementId: randomUUID(),
          participantId: actor.participantId,
          callGeneration: actor.callGeneration,
          deadline: new Date(options.now() + 30_000).toISOString(),
        };
        announcing.add(room);
        op.announcement = { ...room.state.announcement };
      } else {
        if (
          !('announcementId' in input.payload) ||
          input.payload.announcementId !== room.state.announcement?.announcementId
        )
          fail('CONFLICT');
        room.state.announcement = null;
        announcing.delete(room);
      }
    } else {
      if (!options.cleanup) fail('DEPENDENCY_UNAVAILABLE');
      if (action === 'help.enter' && 'groupId' in input.payload) {
        op.destination = { type: 'GROUP', groupId: input.payload.groupId };
        if (!validDestination(op)) fail('CONFLICT');
        if (actor.scope.type === 'GROUP' && actor.scope.groupId === input.payload.groupId)
          fail('CONFLICT');
        if (room.state.announcement) fail('CONFLICT');
      } else {
        if (actor.scope.type !== 'GROUP' || room.state.helpingGroupId !== actor.scope.groupId)
          fail('CONFLICT');
        op.destination = { type: 'MAIN' };
      }
      const oldScope = { ...actor.scope },
        oldAudience = actor.audienceEpoch;
      op.cleanupRequest = {
        operationId: op.requestId,
        transitionToken: randomUUID(),
        sessionId: room.state.sessionId,
        epoch: room.state.epoch,
        callGeneration: op.generation,
        reason: 'SCOPE_CLOSED',
        target: {
          type: 'PARTICIPANT_SCOPE',
          participantId: actor.participantId,
          scope: oldScope,
          audienceEpoch: oldAudience,
        },
      };
      op.cleanupTiming = createSessionTransitionTiming();
      if (oldScope.type === 'GROUP') op.leaveGroupId = oldScope.groupId;
      // Persist a recoverable operation before callbacks can fail after denial.
      records.set(key, op);
      // No new scope until every provider acknowledges revocation/invalidation.
      actor.scopeTransitionPending = true;
      actor.audienceEpoch++;
      op.audience = actor.audienceEpoch;
      op.completed = false;
      op.clean = false;
      op.expires = Infinity;
      moving.set(actor, op);
      room.state.helpingGroupId = null;
      bump(room);
      prepareCleanup(op, gate);
      return op;
    }
    records.set(key, op);
    bump(room);
    if (op.completed) op.resultRevision = room.state.policyRevision;
    return op;
  }
  function reply(op: Operation): HostControlsAck {
    if (op.failure)
      return {
        requestId: op.requestId,
        error: {
          code: op.failure,
          message: 'Phạm vi điều hành đã thay đổi. Vui lòng đồng bộ lại cuộc gọi.',
        },
      };
    return {
      requestId: op.requestId,
      data: {
        status: op.completed ? 'completed' : 'pending',
        result: {
          policyRevision: op.completed ? op.resultRevision : op.room.state.policyRevision,
          callGeneration: op.generation,
          audienceEpoch: op.audience,
          scope: op.completed ? op.resultScope : null,
          cleanupPending: !op.clean,
          microphone: op.cancelled ? 'pause' : 'preserve',
          announcement: op.announcement ?? null,
        },
      },
    };
  }
  function finish(op: Operation, maintenance = false): Promise<HostControlsAck> {
    if (op.task) return op.task;
    if (!op.cleanupRequest || (op.completed && op.clean)) return Promise.resolve(reply(op));
    op.task = (async () => {
      await options.run(
        op.room,
        (gate) => {
          prepareCleanup(op, gate);
          op.handle!.retryMediaHeld({ assertHeld: gate.assertHeld, isCurrent: () => !stopped });
          if (ownsMove(op) && op.leaveGroupId && !op.leaveNoticeSent) {
            notice(op.room, op.actor, op.leaveGroupId, 'leave', gate);
            op.leaveNoticeSent = true;
          }
        },
        maintenance,
      );
      const handle = op.handle!;
      await handle.retryCleanup();
      return options.run(
        op.room,
        (gate) => {
          const result = handle.inspect();
          if (!result.permissionRevoked || !result.pendingInvalidated) return reply(op);
          op.clean = !result.cleanupPending;
          if (!op.completed) {
            const p = op.actor,
              s = op.room.state;
            const captured = ownsMove(op);
            if (captured) {
              const allowed =
                s.state === 'ACTIVE' &&
                s.hostParticipantId === p.participantId &&
                gate.current(p) &&
                p.connected &&
                !p.blocked &&
                !p.hostTransferPending &&
                validDestination(op);
              if (allowed && op.destination) {
                if (op.destination.type === 'GROUP') {
                  // Ordered notification is queued to current group members before granting host access.
                  notice(op.room, p, op.destination.groupId, 'enter', gate);
                  s.helpingGroupId = op.destination.groupId;
                }
                p.scope = op.destination;
              } else {
                p.scope = { type: 'MAIN' };
                op.failure = 'CONFLICT';
                op.cancelled = true;
              }
              delete p.scopeTransitionPending;
              moving.delete(p);
            } else {
              op.failure = 'CONFLICT';
              op.cancelled = true;
            }
            op.completed = true;
            bump(op.room);
            op.resultRevision = op.room.state.policyRevision;
            op.resultScope = { ...p.scope };
          }
          if (op.clean) op.expires = options.now() + 60_000;
          return reply(op);
        },
        maintenance,
      );
    })().finally(() => {
      delete op.task;
    });
    return op.task;
  }
  return {
    accept,
    finish,
    reconcileHeld,
    detach(room: Room, p: PolicyParticipant, gate?: Gate) {
      const op = moving.get(p);
      if (op) {
        // Expiry supersedes this reservation before moving the participant. A
        // host transfer/new generation may already own a different audience.
        if (p.callGeneration === op.generation && p.audienceEpoch === op.audience)
          delete p.scopeTransitionPending;
        op.cancelled = true;
        moving.delete(p);
      }
      if (
        p.scope.type === 'GROUP' &&
        room.state.helpingGroupId === p.scope.groupId &&
        room.state.hostParticipantId === p.participantId
      ) {
        if (gate) notice(room, p, p.scope.groupId, 'leave', gate);
        room.state.helpingGroupId = null;
      }
      if (room.state.announcement?.participantId === p.participantId) {
        room.state.announcement = null;
        announcing.delete(room);
        bump(room);
      }
    },
    async sweep() {
      prune();
      const deferred = new Set<string>();
      const until = performance.now() + sessionControlBudget.cleanupAttemptTimeoutMs;
      // Fence due announcements before provider retries in this pass.
      for (const room of [...announcing].slice(0, 8)) {
        try {
          await options.run(room, (gate) => reconcileHeld(room, gate), true);
        } catch {
          deferred.add(room.state.workspaceId);
        }
        if (announcing.has(room)) {
          announcing.delete(room);
          announcing.add(room);
        }
      }
      for (const [key, op] of [...records]
        .filter(([, op]) => !op.completed || !op.clean)
        .slice(0, 8)) {
        if (!deferred.has(op.room.state.workspaceId)) {
          try {
            await finish(op, true);
          } catch {
            deferred.add(op.room.state.workspaceId);
          }
        }
        records.delete(key);
        records.set(key, op);
        if (performance.now() >= until) break;
      }
      return deferred;
    },
    close() {
      stopped = true;
      records.clear();
      announcing.clear();
    },
  };
}
