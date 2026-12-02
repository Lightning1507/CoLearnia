import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  activityStartInputSchema,
  activityCancelInputSchema,
  activityMembershipInputSchema,
  sessionControlBudget,
} from '@colearnia/contracts';
import type {
  ActivityDraft,
  CommonErrorCode,
  SessionCleanupRequest,
  AuthenticatedContext,
  ChannelAccessStamp,
} from '@colearnia/contracts';
import type {
  PolicyGroup,
  PolicyParticipant,
  SessionPolicyState,
} from '../policy/session-policy.js';
import type { createActivityDrafts } from './activity-draft.js';
import { beginSessionTransition, createSessionTransitionTiming } from './session-transition.js';
import type { SessionTransitionAdapters } from './session-transition.js';
import { CoordinationError } from '../../lib/operation-coordinator.js';

type Room = { state: SessionPolicyState };
type Gate = {
  assertHeld(): void;
  current(p: PolicyParticipant): boolean;
  continuous?(p: PolicyParticipant, access: ChannelAccessStamp): boolean;
};
type Assignment = {
  auth: AuthenticatedContext;
  access: ChannelAccessStamp;
  participantId: string;
  groupId: string;
  revoked: boolean;
};
export type ActivityAction = 'start' | 'cancel' | 'join' | 'leave';
type Move = {
  p: PolicyParticipant;
  generation: number;
  audience: number;
  scope: PolicyParticipant['scope'];
};
type Handle = ReturnType<typeof beginSessionTransition>;
type Operation = {
  room: Room;
  actor: PolicyParticipant;
  actorGeneration: number;
  action: Exclude<ActivityAction, 'cancel'> | 'expire';
  requestId: string;
  epoch: string;
  round: { roundId: string; deadline: string };
  groups: PolicyGroup[];
  closing: PolicyGroup[];
  moves: Move[];
  handles: Handle[];
  cancelling: boolean;
  startFailed: boolean;
  completed: boolean;
  clean: boolean;
  expires: number;
  cursor: number;
  prepared?: boolean;
  cleanupTargets?: Set<string>;
  task?: Promise<Reply>;
};
type Outcome = 'STARTING' | 'STARTED' | 'CANCELLING' | 'CANCELLED' | 'JOINED' | 'LEFT' | 'EXPIRED';
type Reply = {
  requestId: string;
  data: {
    status: 'pending' | 'completed';
    result: {
      round: Operation['round'];
      serverTime: string;
      outcome: Outcome;
      policyRevision: number;
      cleanupPending: boolean;
    };
  };
};
type Replay = { command: string; op: Operation };

// Runtime-only transitions, serialized by the existing Workspace coordinator.
export function createActivityLifecycle(options: {
  now(): number;
  fail(code: CommonErrorCode): never;
  drafts: ReturnType<typeof createActivityDrafts>;
  cleanup?: SessionTransitionAdapters | undefined;
  run<T>(room: Room, work: (gate: Gate) => T | Promise<T>, maintenance?: boolean): Promise<T>;
  changed(room: Room): void;
  beforeMove(room: Room, p: PolicyParticipant, gate: Gate): void;
  beforeExpiryMove?(room: Room, p: PolicyParticipant, gate: Gate): void;
  report?: ((code: 'DEPENDENCY_UNAVAILABLE') => void) | undefined;
}) {
  const records = new Map<string, Replay>(),
    active = new Map<Room, Operation>();
  const tokens = new WeakMap<PolicyParticipant, Operation>();
  const assignments = new Map<Room, { roundId: string; entries: Assignment[] }>();
  const rounds = new Map<Room, { epoch: string; roundId: string; actor: PolicyParticipant }>();
  const expirations = new Map<Room, Operation>();
  let stopped = false;
  let discoveryFirst = true;
  function fail(code: CommonErrorCode): never {
    return options.fail(code);
  }
  function bump(room: Room) {
    if (room.state.policyRevision >= Number.MAX_SAFE_INTEGER) fail('SERVER_BUSY');
    room.state.policyRevision++;
    options.changed(room);
  }
  function prune() {
    for (const [room, round] of rounds)
      if (
        room.state.state !== 'ACTIVE' ||
        room.state.epoch !== round.epoch ||
        room.state.round?.roundId !== round.roundId
      ) {
        rounds.delete(room);
        expirations.delete(room);
      }
    for (const [key, { op }] of records)
      if (op.completed && op.clean && op.expires <= options.now()) records.delete(key);
    for (const [room, stored] of assignments)
      if (room.state.state !== 'ACTIVE' || room.state.round?.roundId !== stored.roundId)
        assignments.delete(room);
  }
  function rotate(op: Operation) {
    for (const [key, replay] of [...records])
      if (replay.op === op) {
        records.delete(key);
        records.set(key, replay);
      }
  }
  function reply(op: Operation): Reply {
    return {
      requestId: op.requestId,
      data: {
        status: op.completed ? 'completed' : 'pending',
        result: {
          round: { ...op.round },
          serverTime: new Date(options.now()).toISOString(),
          outcome:
            op.action === 'expire'
              ? 'EXPIRED'
              : op.cancelling
                ? op.completed
                  ? 'CANCELLED'
                  : 'CANCELLING'
                : op.action === 'start'
                  ? op.completed
                    ? 'STARTED'
                    : 'STARTING'
                  : op.action === 'join'
                    ? 'JOINED'
                    : 'LEFT',
          policyRevision: op.room.state.policyRevision,
          cleanupPending: !op.clean,
        },
      },
    };
  }
  function current(op: Operation, m: Move, gate: Gate) {
    return (
      tokens.get(m.p) === op &&
      m.p.callGeneration === m.generation &&
      m.p.audienceEpoch === m.audience &&
      op.room.state.participants.get(m.p.participantId) === m.p &&
      m.p.connected &&
      !m.p.blocked &&
      gate.current(m.p)
    );
  }
  function begin(
    op: Operation,
    target: SessionCleanupRequest['target'],
    gate: Gate,
    p?: PolicyParticipant,
  ) {
    if (!options.cleanup) fail('DEPENDENCY_UNAVAILABLE');
    const base = {
      operationId: op.requestId,
      sessionId: op.room.state.sessionId,
      epoch: op.epoch,
      transitionToken: randomUUID(),
      reason: 'SCOPE_CLOSED' as const,
    };
    const request: SessionCleanupRequest =
      target.type === 'SCOPE'
        ? { ...base, target }
        : { ...base, target, callGeneration: p!.callGeneration };
    const key = JSON.stringify([target, p?.callGeneration]);
    op.cleanupTargets ??= new Set();
    if (op.cleanupTargets.has(key)) return;
    op.handles.push(
      beginSessionTransition(
        request,
        { assertHeld: gate.assertHeld, isCurrent: () => !stopped },
        options.cleanup,
        { userId: op.actor.auth.userId, timing: createSessionTransitionTiming() },
      ),
    );
    op.cleanupTargets.add(key);
  }
  function move(
    op: Operation,
    p: PolicyParticipant,
    scope: PolicyParticipant['scope'],
    gate: Gate,
  ) {
    if (p.audienceEpoch >= Number.MAX_SAFE_INTEGER) fail('SERVER_BUSY');
    if (p.scopeTransitionPending || p.hostTransferPending || tokens.has(p)) fail('CONFLICT');
    const oldScope = { ...p.scope },
      audience = p.audienceEpoch;
    p.scopeTransitionPending = true;
    p.audienceEpoch++;
    tokens.set(p, op);
    op.moves.push({ p, generation: p.callGeneration, audience: p.audienceEpoch, scope });
    p.scope = { type: 'MAIN' };
    begin(
      op,
      {
        type: 'PARTICIPANT_SCOPE',
        participantId: p.participantId,
        scope: oldScope,
        audienceEpoch: audience,
      },
      gate,
      p,
    );
    options.beforeMove(op.room, p, gate);
  }
  function cancel(op: Operation, gate: Gate) {
    if (op.cancelling) return;
    op.cancelling = true;
    op.room.state.phase = 'ACTIVITY_ENDING';
    for (const group of op.groups) {
      group.state = 'CLOSING';
      begin(op, { type: 'SCOPE', scope: { type: 'GROUP', groupId: group.groupId } }, gate);
    }
    for (const p of op.room.state.participants.values()) {
      if (
        p.scope.type === 'GROUP' &&
        op.closing.some((g) => g.groupId === (p.scope.type === 'GROUP' ? p.scope.groupId : '')) &&
        !tokens.has(p)
      )
        move(op, p as PolicyParticipant, { type: 'MAIN' }, gate);
    }
    for (const m of op.moves)
      if (
        tokens.get(m.p) === op &&
        m.p.callGeneration === m.generation &&
        m.p.audienceEpoch === m.audience
      )
        m.scope = { type: 'MAIN' };
    bump(op.room);
  }
  function accept(
    room: Room,
    actor: PolicyParticipant,
    action: ActivityAction,
    raw: unknown,
    gate: Gate,
  ) {
    gate.assertHeld();
    if (stopped) fail('DEPENDENCY_UNAVAILABLE');
    const input = (
      action === 'start'
        ? activityStartInputSchema
        : action === 'cancel'
          ? activityCancelInputSchema
          : activityMembershipInputSchema
    ).parse(raw);
    reconcileHeld(room, gate);
    prune();
    const key = JSON.stringify([
      room.state.sessionId,
      room.state.epoch,
      actor.participantId,
      actor.callGeneration,
      input.requestId,
    ]);
    const command = JSON.stringify([action, input]),
      prior = records.get(key);
    if (prior) {
      if (prior.command !== command) fail('CONFLICT');
      return prior.op;
    }
    if (records.size >= 512) fail('SERVER_BUSY');
    if (
      !gate.current(actor) ||
      !actor.connected ||
      actor.blocked ||
      actor.hostTransferPending ||
      actor.scopeTransitionPending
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
    if (!options.cleanup) fail('DEPENDENCY_UNAVAILABLE');
    if (
      room.state.policyRevision >
      Number.MAX_SAFE_INTEGER - room.state.participants.size - room.state.groups.size - 10
    )
      fail('SERVER_BUSY');
    if (action === 'cancel') {
      const op = active.get(room);
      if (actor.participantId !== room.state.hostParticipantId || actor.scope.type !== 'MAIN')
        fail('FORBIDDEN');
      if (
        !op ||
        op.action !== 'start' ||
        op.completed ||
        !('roundId' in input.payload) ||
        op.round.roundId !== input.payload.roundId
      )
        fail('CONFLICT');
      records.set(key, { command, op });
      cancel(op, gate);
      return op;
    }
    let draft: ActivityDraft | undefined;
    if (action === 'start') {
      if (active.has(room) || room.state.phase !== 'GUIDANCE' || !('draftId' in input.payload))
        fail('CONFLICT');
      draft = options.drafts.validateForStart(
        room,
        actor,
        input.payload.draftId,
        input.payload.draftRevision,
        gate,
      );
    } else {
      if (
        room.state.phase !== 'ACTIVITY' ||
        !room.state.round ||
        !('roundId' in input.payload) ||
        input.payload.roundId !== room.state.round.roundId ||
        Date.parse(room.state.round.deadline) <= options.now()
      )
        fail('CONFLICT');
      const membership = activityMembershipInputSchema.parse(raw);
      const group = room.state.groups.get(membership.payload.groupId);
      if (
        actor.participantId === room.state.hostParticipantId ||
        !group ||
        group.mode !== 'ACTIVITY' ||
        group.state !== 'OPEN' ||
        group.roundId !== room.state.round.roundId ||
        !group.rosterParticipantIds.includes(actor.participantId)
      )
        fail('FORBIDDEN');
      if (
        action === 'join'
          ? actor.scope.type !== 'MAIN'
          : actor.scope.type !== 'GROUP' || actor.scope.groupId !== group.groupId
      )
        fail('CONFLICT');
    }
    const round = draft
      ? {
          roundId: randomUUID(),
          deadline: new Date(options.now() + draft.durationMinutes * 60_000).toISOString(),
        }
      : { ...room.state.round! };
    const op: Operation = {
      room,
      actor,
      actorGeneration: actor.callGeneration,
      action,
      requestId: input.requestId,
      epoch: room.state.epoch,
      round,
      groups: [],
      closing: [],
      moves: [],
      handles: [],
      cancelling: false,
      startFailed: false,
      completed: false,
      clean: false,
      expires: Infinity,
      cursor: 0,
    };
    if (draft) {
      const assigned = new Map<string, string>();
      op.groups = draft.groups.map((g) => {
        const groupId = randomUUID();
        for (const id of g.participantIds) assigned.set(id, groupId);
        return {
          groupId,
          name: g.name,
          mode: 'ACTIVITY',
          roundId: round.roundId,
          state: 'CLOSING',
          rosterParticipantIds: [...g.participantIds],
        };
      });
      op.closing = [...room.state.groups.values()].filter(
        (g) => g.mode === 'DISCUSSION' && g.state !== 'CLOSED',
      ) as PolicyGroup[];
      const peers = [...room.state.participants.values()].filter(
        (p) => assigned.has(p.participantId) || p.scope.type === 'GROUP',
      ) as PolicyParticipant[];
      if (
        op.closing.some((g) => g.state !== 'OPEN') ||
        peers.some(
          (p) =>
            p.scopeTransitionPending ||
            p.hostTransferPending ||
            p.audienceEpoch >= Number.MAX_SAFE_INTEGER ||
            !gate.current(p),
        )
      )
        fail('CONFLICT');
      records.set(key, { command, op });
      active.set(room, op);
      rounds.set(room, { epoch: room.state.epoch, roundId: round.roundId, actor });
      room.state.phase = 'ACTIVITY_STARTING';
      room.state.round = round;
      for (const g of op.closing) g.state = 'CLOSING';
      // New groups have no readable scope until all old grants are revoked.
      room.state.groups = new Map([
        ...room.state.groups,
        ...op.groups.map((g) => [g.groupId, g] as const),
      ]);
      try {
        for (const g of op.closing)
          begin(op, { type: 'SCOPE', scope: { type: 'GROUP', groupId: g.groupId } }, gate);
        for (const p of peers) {
          const groupId = assigned.get(p.participantId);
          move(op, p, groupId ? { type: 'GROUP', groupId } : { type: 'MAIN' }, gate);
        }
      } catch {
        cancel(op, gate);
      }
    } else {
      if (actor.audienceEpoch >= Number.MAX_SAFE_INTEGER) fail('SERVER_BUSY');
      records.set(key, { command, op });
      const groupId = activityMembershipInputSchema.parse(raw).payload.groupId;
      move(op, actor, action === 'join' ? { type: 'GROUP', groupId } : { type: 'MAIN' }, gate);
    }
    bump(room);
    return op;
  }
  // Called under the same Workspace gate as permission checks, including between
  // cleanup awaits. The existing runtime sweep is the scheduler; no client timer.
  function reconcileHeld(room: Room, gate: Gate): Operation | undefined {
    gate.assertHeld();
    const round = room.state.round;
    if (
      stopped ||
      room.state.state !== 'ACTIVE' ||
      !round ||
      Date.parse(round.deadline) > options.now()
    )
      return;
    const starting = active.get(room);
    if (starting?.action === 'start' && !starting.completed) {
      cancel(starting, gate);
      return starting;
    }
    let op = expirations.get(room);
    if (op && (op.epoch !== room.state.epoch || op.round.roundId !== round.roundId)) return;
    if (!op) {
      if (room.state.phase !== 'ACTIVITY') return;
      const tracked = rounds.get(room);
      if (!tracked || tracked.epoch !== room.state.epoch || tracked.roundId !== round.roundId)
        return;
      if (!options.cleanup) fail('DEPENDENCY_UNAVAILABLE');
      const groups = [...room.state.groups.values()].filter(
        (g) => g.mode === 'ACTIVITY' && g.roundId === round.roundId,
      ) as PolicyGroup[];
      if (
        room.state.policyRevision > Number.MAX_SAFE_INTEGER - room.state.participants.size - 4 ||
        [...room.state.participants.values()].some(
          (p) =>
            ((p.scope.type === 'GROUP' &&
              groups.some(
                (g) => g.groupId === (p.scope.type === 'GROUP' ? p.scope.groupId : ''),
              )) ||
              tokens.get(p as PolicyParticipant)?.round.roundId === round.roundId) &&
            p.audienceEpoch >= Number.MAX_SAFE_INTEGER,
        )
      )
        fail('SERVER_BUSY');
      op = {
        room,
        actor: tracked.actor,
        actorGeneration: tracked.actor.callGeneration,
        action: 'expire',
        requestId: randomUUID(),
        epoch: room.state.epoch,
        round: { ...round },
        groups: [],
        closing: groups,
        moves: [],
        handles: [],
        cancelling: false,
        startFailed: false,
        completed: false,
        clean: false,
        expires: Infinity,
        cursor: 0,
        prepared: false,
      };
      // Retain old mandatory handles before taking ownership of pending moves.
      for (const prior of new Set([...records.values()].map((r) => r.op)))
        if (
          prior.room === room &&
          prior.epoch === op.epoch &&
          prior.round.roundId === round.roundId &&
          !prior.completed
        )
          op.handles.push(...prior.handles);
      expirations.set(room, op);
      active.set(room, op);
      records.set(`expire:${room.state.sessionId}:${op.epoch}:${round.roundId}`, {
        command: 'expire',
        op,
      });
      room.state.phase = 'ACTIVITY_ENDING';
      room.state.helpingGroupId = null;
      for (const g of groups) g.state = 'CLOSING';
      assignments.delete(room);
      bump(room);
    }
    if (op.prepared || op.completed) return op;
    for (const g of op.closing)
      begin(op, { type: 'SCOPE', scope: { type: 'GROUP', groupId: g.groupId } }, gate);
    for (const p of room.state.participants.values()) {
      const peer = p as PolicyParticipant,
        previous = tokens.get(peer);
      const inGroup =
        peer.scope.type === 'GROUP' &&
        op.closing.some(
          (g) => g.groupId === (peer.scope.type === 'GROUP' ? peer.scope.groupId : ''),
        );
      const pending =
        previous &&
        previous !== op &&
        previous.room === room &&
        previous.epoch === op.epoch &&
        previous.round.roundId === round.roundId;
      if (previous === op) {
        if (
          op.moves.some(
            (m) =>
              m.p === peer &&
              m.generation === peer.callGeneration &&
              m.audience === peer.audienceEpoch,
          )
        )
          options.beforeMove(room, peer, gate);
        continue;
      }
      if (!inGroup && !pending) continue;
      if (pending) {
        tokens.delete(peer);
        delete peer.scopeTransitionPending;
      }
      options.beforeExpiryMove?.(room, peer, gate);
      move(op, peer, { type: 'MAIN' }, gate);
    }
    op.prepared = true;
    return op;
  }
  async function finish(op: Operation, maintenance = false): Promise<Reply> {
    if (op.completed && op.clean) return reply(op);
    if (op.task) return op.task;
    op.task = (async () => {
      await options.run(
        op.room,
        (gate) => {
          reconcileHeld(op.room, gate);
          // Inspect before retry: successful cleanup must never erase a failed start.
          if (
            op.action === 'start' &&
            !op.completed &&
            !op.cancelling &&
            op.handles.some((h) =>
              h
                .inspect()
                .adapters.some(
                  (a) =>
                    a.outcome && (!a.outcome.permissionRevoked || !a.outcome.pendingInvalidated),
                ),
            )
          ) {
            op.startFailed = true;
            cancel(op, gate);
          }
          for (const h of op.handles)
            h.retryMediaHeld({ assertHeld: gate.assertHeld, isCurrent: () => !stopped });
        },
        maintenance,
      );
      const until = performance.now() + sessionControlBudget.cleanupAttemptTimeoutMs;
      for (let n = 0; n < op.handles.length; n++) {
        const h = op.handles[op.cursor++ % op.handles.length]!;
        if (h.inspect().cleanupPending) {
          const result = await h.retryCleanup();
          if (!result.permissionRevoked || !result.pendingInvalidated) op.startFailed = true;
        }
        if (performance.now() >= until) break;
      }
      return options.run(
        op.room,
        (gate) => {
          reconcileHeld(op.room, gate);
          if (op.action === 'expire' && !op.prepared) return reply(op);
          if (
            op.action === 'start' &&
            !op.cancelling &&
            !op.completed &&
            (op.startFailed ||
              op.handles.some((h) =>
                h
                  .inspect()
                  .adapters.some(
                    (a) =>
                      a.outcome && (!a.outcome.permissionRevoked || !a.outcome.pendingInvalidated),
                  ),
              ))
          ) {
            cancel(op, gate);
            return reply(op);
          }
          if (
            op.handles.some(
              (h) => !h.inspect().permissionRevoked || !h.inspect().pendingInvalidated,
            )
          )
            return reply(op);
          op.clean = op.handles.every((h) => !h.inspect().cleanupPending);
          if (op.completed) {
            if (op.clean) op.expires = options.now() + 60_000;
            return reply(op);
          }
          const live =
            !stopped &&
            op.room.state.state === 'ACTIVE' &&
            op.room.state.epoch === op.epoch &&
            op.room.state.round?.roundId === op.round.roundId;
          const valid =
            live &&
            Date.parse(op.round.deadline) > options.now() &&
            op.moves.every((m) => current(op, m, gate));
          const hostCurrent =
            op.room.state.hostParticipantId === op.actor.participantId &&
            op.actor.callGeneration === op.actorGeneration &&
            gate.current(op.actor) &&
            !op.actor.blocked &&
            op.actor.connected &&
            !op.actor.hostTransferPending;
          if (op.action === 'start' && !op.cancelling && (!valid || !hostCurrent)) {
            cancel(op, gate);
            return reply(op);
          }
          if (op.action !== 'start' && op.action !== 'expire' && !valid) op.cancelling = true;
          for (const m of op.moves) {
            if (
              tokens.get(m.p) !== op ||
              m.p.callGeneration !== m.generation ||
              m.p.audienceEpoch !== m.audience
            )
              continue;
            const grant = valid && !op.cancelling;
            m.p.scope = grant ? m.scope : { type: 'MAIN' };
            delete m.p.scopeTransitionPending;
            tokens.delete(m.p);
          }
          for (const g of op.closing) g.state = 'CLOSED';
          if (op.action === 'start' && live) {
            for (const g of op.groups) g.state = op.cancelling ? 'CLOSED' : 'OPEN';
            op.room.state.phase = op.cancelling ? 'GUIDANCE' : 'ACTIVITY';
            if (op.cancelling) op.room.state.round = null;
            else
              assignments.set(op.room, {
                roundId: op.round.roundId,
                entries: op.moves.flatMap((m) =>
                  m.scope.type === 'GROUP'
                    ? [
                        {
                          auth: { ...m.p.auth },
                          access: { ...m.p.access },
                          participantId: m.p.participantId,
                          groupId: m.scope.groupId,
                          revoked: false,
                        },
                      ]
                    : [],
                ),
              });
          }
          if (op.action === 'expire' && live) {
            op.room.state.phase = 'GUIDANCE';
            op.room.state.round = null;
            assignments.delete(op.room);
            rounds.delete(op.room);
            expirations.delete(op.room);
          }
          op.completed = true;
          op.expires = op.clean ? options.now() + 60_000 : Infinity;
          if (active.get(op.room) === op) active.delete(op.room);
          bump(op.room);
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
    reconcile(room: Room, maintenance = false) {
      if (!room.state.round || Date.parse(room.state.round.deadline) > options.now()) return;
      return options
        .run(room, (gate) => reconcileHeld(room, gate), maintenance)
        .then((op) => (op ? finish(op, maintenance) : undefined));
    },
    adopt(room: Room, p: PolicyParticipant, gate: Gate) {
      gate.assertHeld();
      prune();
      const stored = assignments.get(room);
      if (
        !stored ||
        room.state.phase !== 'ACTIVITY' ||
        !room.state.round ||
        Date.parse(room.state.round.deadline) <= options.now() ||
        p.blocked ||
        !gate.current(p)
      )
        return;
      const assignment = stored.entries.find(
        (a) =>
          !a.revoked &&
          a.auth.userId === p.auth.userId &&
          a.auth.authSessionId === p.auth.authSessionId &&
          a.access.membershipId === p.access.membershipId &&
          a.access.membershipIncarnation === p.access.membershipIncarnation &&
          p.access.membershipRevision >= a.access.membershipRevision &&
          p.access.channelRevision >= a.access.channelRevision &&
          gate.continuous?.(p, a.access) !== false,
      );
      if (!assignment || assignment.participantId === p.participantId) return;
      const group = room.state.groups.get(assignment.groupId);
      if (
        !group ||
        group.mode !== 'ACTIVITY' ||
        group.state !== 'OPEN' ||
        group.roundId !== stored.roundId
      )
        return;
      (group as PolicyGroup).rosterParticipantIds = group.rosterParticipantIds.map((id) =>
        id === assignment.participantId ? p.participantId : id,
      );
      assignment.participantId = p.participantId;
      bump(room);
    },
    invalidate(p: PolicyParticipant) {
      for (const stored of assignments.values())
        for (const a of stored.entries)
          if (a.auth.userId === p.auth.userId && a.participantId === p.participantId)
            a.revoked = true;
    },
    captureRevocation(
      matches: (auth: AuthenticatedContext, access: ChannelAccessStamp) => boolean,
    ) {
      return [...assignments].flatMap(([room, stored]) =>
        stored.entries
          .filter((a) => !a.revoked && matches(a.auth, a.access))
          .map((a) => ({
            room,
            invalidate() {
              if (assignments.get(room) === stored) a.revoked = true;
            },
          })),
      );
    },
    detach(p: PolicyParticipant) {
      if (tokens.has(p)) {
        tokens.delete(p);
        delete p.scopeTransitionPending;
      }
    },
    async sweep() {
      prune();
      const deferred = new Set<string>();
      const until = performance.now() + sessionControlBudget.cleanupAttemptTimeoutMs;
      const visited = new Set<Operation>();
      async function discover() {
        for (const [room, round] of [...rounds]
          .filter(
            ([room]) =>
              !expirations.has(room) &&
              room.state.phase !== 'ACTIVITY_ENDING' &&
              room.state.round &&
              Date.parse(room.state.round.deadline) <= options.now(),
          )
          .slice(0, 8)) {
          rounds.delete(room);
          rounds.set(room, round);
          if (deferred.has(room.state.workspaceId)) continue;
          try {
            await options.run(room, (gate) => reconcileHeld(room, gate), true);
          } catch {
            deferred.add(room.state.workspaceId);
            options.report?.('DEPENDENCY_UNAVAILABLE');
          }
          if (performance.now() >= until) break;
        }
      }
      async function progress() {
        const operations = [...new Set([...records.values()].map((r) => r.op))]
          .filter((op) => (!op.completed || !op.clean) && !visited.has(op))
          .slice(0, Math.max(0, 8 - visited.size));
        for (const op of operations) {
          visited.add(op);
          if (deferred.has(op.room.state.workspaceId)) {
            rotate(op);
            continue;
          }
          try {
            await finish(op, true);
          } catch (e) {
            deferred.add(op.room.state.workspaceId);
            if (!(e instanceof CoordinationError) || !['BUSY', 'TIMEOUT'].includes(e.code))
              options.report?.('DEPENDENCY_UNAVAILABLE');
          }
          rotate(op);
          if (performance.now() >= until) break;
        }
      }
      // Alternate priority so slow discovery cannot starve already accepted cleanup,
      // and slow cleanup cannot permanently prevent discovery of another due round.
      const first = discoveryFirst;
      discoveryFirst = !discoveryFirst;
      if (!first) await progress();
      if (first || performance.now() < until) await discover();
      if (performance.now() < until) await progress();
      return deferred;
    },
    close() {
      stopped = true;
      records.clear();
      active.clear();
      assignments.clear();
      rounds.clear();
      expirations.clear();
    },
  };
}
