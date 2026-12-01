import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { hostTransferInputSchema, sessionControlBudget } from '@colearnia/contracts';
import type {
  HostTransferAck,
  HostTransferInput,
  CommonErrorCode,
  SessionCleanupRequest,
} from '@colearnia/contracts';
import type { PolicyParticipant, SessionPolicyState } from '../policy/session-policy.js';
import { CoordinationError } from '../../lib/operation-coordinator.js';
import { beginSessionTransition, createSessionTransitionTiming } from './session-transition.js';
import type { SessionTransitionAdapters } from './session-transition.js';

type Room = { state: SessionPolicyState };
type Gate = { assertHeld(): void; current(p: PolicyParticipant): boolean };
type Write = {
  run(guard: () => void): Promise<unknown>;
  inspect(): { started: boolean; confirmed: boolean };
};
type Capture = {
  participant: PolicyParticipant;
  generation: number;
  audienceEpoch: number;
  moved: boolean;
};
type Operation = {
  automatic: boolean;
  room: Room;
  actor: Capture;
  target: Capture;
  input: HostTransferInput;
  command: string;
  handles: ReturnType<typeof beginSessionTransition>[];
  cursor: number;
  write?: { participant: PolicyParticipant | null; operation: Write };
  completed: boolean;
  clean: boolean;
  expiresAt: number;
  failure?: CommonErrorCode;
  resultRevision?: number;
  task?: Promise<HostTransferAck>;
};

// The registry supplies its existing gate, authority, metadata writer and closers.
export function createHostTransfer(options: {
  cleanup?: SessionTransitionAdapters;
  run<T>(room: Room, work: (gate: Gate) => T | Promise<T>, maintenance?: boolean): Promise<T>;
  fail(code: CommonErrorCode): never;
  changed(room: Room): void;
  detach(room: Room, participant: PolicyParticipant, gate: Gate): void;
  write(room: Room, participant: PolicyParticipant | null): Write;
  committed(room: Room, participant: PolicyParticipant | null, automatic: boolean): void;
  now(): number;
}) {
  const records = new Map<string, Operation>();
  const active = new Map<Room, Operation>();
  const moves = new WeakMap<PolicyParticipant, Operation>();
  let stopped = false;
  function fail(code: CommonErrorCode): never {
    return options.fail(code);
  }
  const bump = (room: Room) => {
    if (room.state.policyRevision >= Number.MAX_SAFE_INTEGER) fail('SERVER_BUSY');
    room.state.policyRevision++;
    options.changed(room);
  };
  function prune() {
    for (const [key, op] of records)
      if (op.clean && op.completed && op.expiresAt <= options.now()) records.delete(key);
  }
  function identityCurrent(op: Operation, capture: Capture, gate: Gate) {
    const p = capture.participant;
    return (
      p.callGeneration === capture.generation &&
      p.audienceEpoch === capture.audienceEpoch &&
      op.room.state.participants.get(p.participantId) === p &&
      gate.current(p) &&
      !p.blocked &&
      p.connected
    );
  }
  function addHandle(
    op: Operation,
    p: PolicyParticipant,
    target: Exclude<SessionCleanupRequest['target'], { type: 'SCOPE' }>,
    gate: Gate,
  ) {
    op.handles.push(
      beginSessionTransition(
        {
          operationId: op.input.requestId,
          transitionToken: randomUUID(),
          sessionId: op.input.sessionId,
          epoch: op.input.epoch,
          callGeneration: p.callGeneration,
          target,
          reason: 'HOST_CHANGED',
        },
        { assertHeld: gate.assertHeld, isCurrent: () => !stopped },
        options.cleanup!,
        { userId: p.auth.userId, timing: createSessionTransitionTiming() },
      ),
    );
  }
  function capture(op: Operation, p: PolicyParticipant, shouldMove: boolean, gate: Gate): Capture {
    p.hostTransferPending = true;
    moves.set(p, op);
    if (shouldMove) {
      const oldScope = { ...p.scope };
      const oldAudience = p.audienceEpoch;
      p.scopeTransitionPending = true;
      p.audienceEpoch++;
      options.detach(op.room, p, gate);
      p.scope = { type: 'MAIN' };
      addHandle(
        op,
        p,
        {
          type: 'PARTICIPANT_SCOPE',
          participantId: p.participantId,
          scope: oldScope,
          audienceEpoch: oldAudience,
        },
        gate,
      );
    }
    return {
      participant: p,
      generation: p.callGeneration,
      audienceEpoch: p.audienceEpoch,
      moved: shouldMove,
    };
  }
  function accept(
    room: Room,
    actor: PolicyParticipant,
    raw: unknown,
    gate: Gate,
    automatic = false,
  ) {
    gate.assertHeld();
    if (stopped) fail('DEPENDENCY_UNAVAILABLE');
    const input = hostTransferInputSchema.parse(raw);
    const key = JSON.stringify([
      input.sessionId,
      input.epoch,
      actor.participantId,
      input.requestId,
    ]);
    const command = JSON.stringify(input);
    prune();
    const prior = records.get(key);
    if (prior) {
      if (prior.command !== command) fail('CONFLICT');
      return prior;
    }
    if (records.size >= 128) fail('SERVER_BUSY');
    if (active.has(room)) fail('CONFLICT');
    if (!options.cleanup) fail('DEPENDENCY_UNAVAILABLE');
    if (
      !automatic &&
      (!gate.current(actor) ||
        actor.blocked ||
        actor.scopeTransitionPending ||
        room.state.hostParticipantId !== actor.participantId)
    )
      fail('FORBIDDEN');
    if (
      room.state.state !== 'ACTIVE' ||
      !['GUIDANCE', 'ACTIVITY'].includes(room.state.phase) ||
      input.expectedPolicyRevision !== room.state.policyRevision
    )
      fail('CONFLICT');
    const target = room.state.participants.get(input.payload.targetParticipantId) as
      PolicyParticipant | undefined;
    if (
      !target ||
      (!automatic && target === actor) ||
      !gate.current(target) ||
      target.blocked ||
      target.scopeTransitionPending ||
      !target.connected
    )
      fail('FORBIDDEN');
    if (
      [actor, target].some((p) => p.audienceEpoch >= Number.MAX_SAFE_INTEGER) ||
      room.state.policyRevision > Number.MAX_SAFE_INTEGER - 8
    )
      fail('SERVER_BUSY');
    const op: Operation = {
      automatic,
      room,
      input,
      command,
      actor: null!,
      target: null!,
      handles: [],
      cursor: 0,
      completed: false,
      clean: false,
      expiresAt: Infinity,
    };
    records.set(key, op);
    active.set(room, op);
    const revision = room.state.policyRevision;
    // Remove old role synchronously, before any asynchronous provider or DB work.
    room.state.hostParticipantId = null;
    const oldHelp = room.state.helpingGroupId;
    room.state.helpingGroupId = null;
    const independentGroup =
      actor.scope.type === 'GROUP' &&
      room.state.groups.get(actor.scope.groupId)?.mode === 'ACTIVITY' &&
      room.state.groups
        .get(actor.scope.groupId)
        ?.rosterParticipantIds.includes(actor.participantId);
    op.actor = capture(
      op,
      actor,
      actor !== target && actor.scope.type === 'GROUP' && !!oldHelp && !independentGroup,
      gate,
    );
    op.target = capture(op, target, target.scope.type === 'GROUP', gate);
    if (!automatic || actor !== target)
      addHandle(
        op,
        actor,
        { type: 'HOST_ROLE', participantId: actor.participantId, policyRevision: revision },
        gate,
      );
    bump(room);
    return op;
  }
  function reply(op: Operation): HostTransferAck {
    if (op.failure)
      return {
        requestId: op.input.requestId,
        error: {
          code: op.failure,
          message: 'Không thể chuyển host. Vui lòng đồng bộ lại cuộc gọi.',
        },
      };
    if (!op.completed)
      return {
        requestId: op.input.requestId,
        data: {
          status: 'pending',
          result: {
            hostParticipantId: null,
            policyRevision: op.room.state.policyRevision,
            cleanupPending: true,
          },
        },
      };
    return {
      requestId: op.input.requestId,
      data: {
        status: 'completed',
        result: {
          hostParticipantId: op.target.participant.participantId,
          policyRevision: op.resultRevision!,
          cleanupPending: !op.clean,
        },
      },
    };
  }
  function releaseMoves(op: Operation) {
    for (const c of [op.actor, op.target]) {
      if (
        moves.get(c.participant) === op &&
        c.participant.callGeneration === c.generation &&
        c.participant.audienceEpoch === c.audienceEpoch
      ) {
        moves.delete(c.participant);
        delete c.participant.hostTransferPending;
        if (c.moved) delete c.participant.scopeTransitionPending;
      }
    }
  }
  async function finish(op: Operation, maintenance = false): Promise<HostTransferAck> {
    if (op.completed && op.clean) return reply(op);
    if (op.task) return op.task;
    op.task = (async () => {
      await options.run(
        op.room,
        (gate) => {
          for (const h of op.handles)
            h.retryMediaHeld({ assertHeld: gate.assertHeld, isCurrent: () => !stopped });
        },
        maintenance,
      );
      const until = performance.now() + sessionControlBudget.cleanupAttemptTimeoutMs;
      for (let n = 0; n < op.handles.length; n++) {
        await op.handles[op.cursor++ % op.handles.length]!.retryCleanup();
        if (performance.now() >= until) break;
      }
      return options.run(
        op.room,
        async (gate) => {
          if (
            op.handles.some((h) => {
              const s = h.inspect();
              return !s.permissionRevoked || !s.pendingInvalidated;
            })
          )
            return reply(op);
          op.clean = op.handles.every((h) => !h.inspect().cleanupPending);
          if (op.completed) {
            if (op.clean) op.expiresAt = options.now() + 60_000;
            return reply(op);
          }
          if (
            stopped ||
            op.room.state.epoch !== op.input.epoch ||
            op.room.state.state !== 'ACTIVE'
          ) {
            releaseMoves(op);
            op.completed = true;
            op.failure = 'SESSION_ENDED';
            if (active.get(op.room) === op) active.delete(op.room);
            if (op.clean) op.expiresAt = options.now() + 60_000;
            return reply(op);
          }
          const base = () => {
            gate.assertHeld();
            if (
              stopped ||
              active.get(op.room) !== op ||
              op.room.state.epoch !== op.input.epoch ||
              op.room.state.state !== 'ACTIVE'
            )
              fail('CONFLICT');
          };
          base();
          const desired = () =>
            op.automatic
              ? identityCurrent(op, op.target, gate)
                ? op.target.participant
                : null
              : identityCurrent(op, op.actor, gate)
                ? identityCurrent(op, op.target, gate)
                  ? op.target.participant
                  : op.actor.participant
                : null;
          const selected = desired();
          // Restoring the old role must not leave a host in GROUP without help.
          // Independent membership is valid as a member, but not as a host scope.
          // Rehome only this actor and confirm its old scope cleanup first.
          if (selected && selected === op.actor.participant && selected.scope.type === 'GROUP') {
            op.actor = capture(op, selected, true, gate);
            op.clean = false;
            bump(op.room);
            return reply(op);
          }
          // Reconcile an already-spent write before compensating a stale target.
          if (op.write && op.write.participant !== selected) {
            if (op.write.operation.inspect().started) await op.write.operation.run(base);
            delete op.write;
          }
          op.write ??= { participant: selected, operation: options.write(op.room, selected) };
          await op.write.operation.run(() => {
            base();
            if (desired() !== selected) fail('FORBIDDEN');
          });
          base();
          if (desired() !== selected) return reply(op);
          releaseMoves(op);
          op.room.state.hostParticipantId = selected?.participantId ?? null;
          options.committed(op.room, selected, op.automatic || selected !== op.target.participant);
          if (selected !== op.target.participant) op.failure = 'FORBIDDEN';
          op.completed = true;
          active.delete(op.room);
          bump(op.room);
          op.resultRevision = op.room.state.policyRevision;
          if (op.clean) op.expiresAt = options.now() + 60_000;
          return reply(op);
        },
        maintenance,
      );
    })()
      .catch((error: unknown) => {
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'DEPENDENCY_UNAVAILABLE'
        )
          return reply(op);
        throw error;
      })
      .finally(() => {
        delete op.task;
      });
    return op.task;
  }
  return {
    accept,
    finish,
    busy: (room: Room) => active.has(room),
    isPreviousHost(room: Room, participant: PolicyParticipant) {
      const op = active.get(room);
      return (
        !!op &&
        op.actor.participant === participant &&
        op.actor.generation === participant.callGeneration
      );
    },
    elect(
      room: Room,
      target: PolicyParticipant,
      gate: Gate,
      previous?: PolicyParticipant,
      priorCleanup?: ReturnType<typeof beginSessionTransition>,
    ) {
      const actor =
        previous ?? room.state.participants.get(room.state.hostParticipantId ?? '') ?? target;
      const op = accept(
        room,
        actor,
        {
          requestId: randomUUID(),
          sessionId: room.state.sessionId,
          epoch: room.state.epoch,
          callGeneration: actor.callGeneration,
          expectedPolicyRevision: room.state.policyRevision,
          payload: { targetParticipantId: target.participantId },
        },
        gate,
        true,
      );
      if (priorCleanup) op.handles.push(priorCleanup);
      else if (actor !== target && (actor.blocked || !actor.connected))
        addHandle(op, actor, { type: 'PARTICIPANT', participantId: actor.participantId }, gate);
      return op;
    },
    hasRecord(room: Room, actor: PolicyParticipant, input: HostTransferInput) {
      return records.has(
        JSON.stringify([
          room.state.sessionId,
          room.state.epoch,
          actor.participantId,
          input.requestId,
        ]),
      );
    },
    detach(p: PolicyParticipant) {
      const op = moves.get(p);
      if (op) {
        moves.delete(p);
        delete p.hostTransferPending;
        const captured = [op.actor, op.target].find((c) => c.participant === p);
        if (captured?.moved) delete p.scopeTransitionPending;
      }
    },
    async sweep() {
      prune();
      const deferred = new Set<string>();
      const until = performance.now() + sessionControlBudget.cleanupAttemptTimeoutMs;
      for (const [key, op] of [...records]
        .filter(([, r]) => !r.completed || !r.clean)
        .slice(0, 8)) {
        if (deferred.has(op.room.state.workspaceId)) continue;
        try {
          await finish(op, true);
        } catch (error) {
          if (error instanceof CoordinationError && ['BUSY', 'TIMEOUT'].includes(error.code))
            deferred.add(op.room.state.workspaceId);
          // A captured metadata write stays pending for read-back; no second blind write.
          else throw error;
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
      active.clear();
    },
  };
}
