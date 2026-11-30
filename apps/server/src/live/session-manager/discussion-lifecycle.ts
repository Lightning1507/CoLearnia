import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  discussionCreateInputSchema,
  discussionGroupInputSchema,
  discussionCloseAllInputSchema,
  sessionControlBudget,
} from '@colearnia/contracts';
import type { CommonErrorCode, SessionCleanupRequest } from '@colearnia/contracts';
import type {
  PolicyGroup,
  PolicyParticipant,
  SessionPolicyState,
} from '../policy/session-policy.js';
import { beginSessionTransition, createSessionTransitionTiming } from './session-transition.js';
import type { SessionTransitionAdapters } from './session-transition.js';
import { CoordinationError } from '../../lib/operation-coordinator.js';

type Room = { state: SessionPolicyState };
type Gate = { assertHeld(): void; authorityCurrent?(participant: PolicyParticipant): boolean };
export type DiscussionAction = 'create' | 'join' | 'leave' | 'close' | 'closeAll';
type Handle = ReturnType<typeof beginSessionTransition>;
type Move = {
  participant: PolicyParticipant;
  generation: number;
  audienceEpoch: number;
  scope: PolicyParticipant['scope'];
};
type Record = {
  room: Room;
  actor: PolicyParticipant;
  requestId: string;
  command: string;
  groupId: string | null;
  moves: Move[];
  closing: string[];
  handles: Handle[];
  completed: boolean;
  expiresAt: number;
  resourcesClean: boolean;
  cleanupCursor: number;
  failureCode?: CommonErrorCode;
  task?: Promise<Reply>;
};
type Reply = {
  requestId: string;
  error?: { code: CommonErrorCode; message: string };
  data?: {
    status: 'completed' | 'pending';
    result: {
      groupId: string | null;
      policyRevision: number;
      cleanupPending: boolean;
    };
  };
};

// All acceptance/commit mutations use the existing Workspace gate. Adapter I/O
// runs outside it; records retain immutable epoch/generation cleanup identities.
export function createDiscussionLifecycle(options: {
  cleanup?: SessionTransitionAdapters | undefined;
  fail(code: CommonErrorCode): never;
  run<T>(room: Room, work: (gate: Gate) => T | Promise<T>, maintenance?: boolean): Promise<T>;
  isCurrent(room: Room, participant: PolicyParticipant, gate: Gate): boolean;
  changed(room: Room): void;
  beforeMove?(room: Room, participant: PolicyParticipant, gate: Gate): void;
  now(): number;
}) {
  const records = new Map<string, Record>();
  const tokens = new WeakMap<PolicyParticipant, Record>();
  const pendingClosures = new Map<PolicyGroup, { room: Room; actor: PolicyParticipant }>();
  let stopped = false;
  function fail(code: CommonErrorCode): never {
    return options.fail(code);
  }
  function bump(room: Room) {
    if (room.state.policyRevision >= Number.MAX_SAFE_INTEGER) fail('SERVER_BUSY');
    room.state.policyRevision++;
    options.changed(room);
  }
  function members(room: Room, groupId: string) {
    return [...room.state.participants.values()].filter(
      (p) => p.scope.type === 'GROUP' && p.scope.groupId === groupId,
    );
  }
  function setGroup(room: Room, group: PolicyGroup, state: PolicyGroup['state']) {
    // Preserve object identity: hasHadMember and cleanup reservations refer to it.
    (group as { state: PolicyGroup['state'] }).state = state;
    bump(room);
  }
  function prune() {
    for (const [key, record] of records)
      if (record.resourcesClean && record.expiresAt <= options.now()) records.delete(key);
  }
  function add(record: Record, key: string) {
    prune();
    if (records.size >= 512) fail('SERVER_BUSY');
    records.set(key, record);
  }
  function reply(record: Record): Reply {
    if (record.failureCode)
      return {
        requestId: record.requestId,
        error: {
          code: record.failureCode,
          message: 'Trạng thái nhóm đã thay đổi. Vui lòng đồng bộ lại cuộc gọi.',
        },
      };
    return {
      requestId: record.requestId,
      data: {
        status: record.completed ? 'completed' : 'pending',
        result: {
          groupId: record.groupId,
          policyRevision: record.room.state.policyRevision,
          cleanupPending: !record.resourcesClean,
        },
      },
    };
  }
  function begin(
    record: Record,
    target: SessionCleanupRequest['target'],
    gate: Gate,
    generation?: number,
  ) {
    const cleanup = options.cleanup;
    if (!cleanup) fail('DEPENDENCY_UNAVAILABLE');
    const base = {
      operationId: record.requestId,
      transitionToken: randomUUID(),
      sessionId: record.room.state.sessionId,
      epoch: record.room.state.epoch,
      reason: 'SCOPE_CLOSED' as const,
    };
    const request: SessionCleanupRequest =
      target.type !== 'SCOPE'
        ? { ...base, target, callGeneration: generation! }
        : { ...base, target };
    record.handles.push(
      beginSessionTransition(
        request,
        {
          assertHeld: () => gate.assertHeld(),
          isCurrent: () => !stopped,
        },
        cleanup,
        { userId: record.actor.auth.userId, timing: createSessionTransitionTiming() },
      ),
    );
  }
  function move(
    record: Record,
    participant: PolicyParticipant,
    scope: PolicyParticipant['scope'],
    gate: Gate,
  ) {
    if (tokens.has(participant)) fail('CONFLICT');
    if (participant.audienceEpoch >= Number.MAX_SAFE_INTEGER) fail('SERVER_BUSY');
    const oldScope = { ...participant.scope };
    const oldAudienceEpoch = participant.audienceEpoch;
    participant.scopeTransitionPending = true;
    participant.audienceEpoch++;
    const item = {
      participant,
      scope,
      generation: participant.callGeneration,
      audienceEpoch: participant.audienceEpoch,
    };
    tokens.set(participant, record);
    record.moves.push(item);
    options.beforeMove?.(record.room, participant, gate);
    begin(
      record,
      {
        type: 'PARTICIPANT_SCOPE',
        participantId: participant.participantId,
        scope: oldScope,
        audienceEpoch: oldAudienceEpoch,
      },
      gate,
      item.generation,
    );
  }
  function closeGroup(record: Record, group: PolicyGroup, gate: Gate) {
    if (group.state !== 'OPEN') fail('CONFLICT');
    const peers = members(record.room, group.groupId) as PolicyParticipant[];
    if (peers.some((p) => tokens.has(p) || p.hostTransferPending)) fail('CONFLICT');
    setGroup(record.room, group, 'CLOSING');
    record.closing.push(group.groupId);
    for (const p of peers) move(record, p, { type: 'MAIN' }, gate);
    begin(record, { type: 'SCOPE', scope: { type: 'GROUP', groupId: group.groupId } }, gate);
  }
  function accept(
    room: Room,
    actor: PolicyParticipant,
    action: DiscussionAction,
    raw: unknown,
    gate: Gate,
  ) {
    gate.assertHeld();
    if (stopped) fail('DEPENDENCY_UNAVAILABLE');
    const input =
      action === 'create'
        ? discussionCreateInputSchema.parse(raw)
        : action === 'closeAll'
          ? discussionCloseAllInputSchema.parse(raw)
          : discussionGroupInputSchema.parse(raw);
    const key = `${room.state.sessionId}:${room.state.epoch}:${actor.participantId}:${input.requestId}`;
    const command = JSON.stringify([action, input]);
    const existing = records.get(key);
    if (existing) {
      if (existing.command !== command) fail('CONFLICT');
      return existing;
    }
    if (
      !options.isCurrent(room, actor, gate) ||
      actor.blocked ||
      actor.hostTransferPending ||
      actor.scopeTransitionPending ||
      tokens.has(actor)
    )
      fail('FORBIDDEN');
    if (
      room.state.state !== 'ACTIVE' ||
      room.state.phase !== 'GUIDANCE' ||
      input.sessionId !== room.state.sessionId ||
      input.epoch !== room.state.epoch ||
      input.callGeneration !== actor.callGeneration ||
      input.expectedPolicyRevision !== room.state.policyRevision
    )
      fail('CONFLICT');
    prune();
    if (
      records.size >= 512 ||
      room.state.policyRevision >=
        Number.MAX_SAFE_INTEGER - room.state.participants.size - room.state.groups.size - 4
    )
      fail('SERVER_BUSY');
    const record: Record = {
      room,
      actor,
      requestId: input.requestId,
      command,
      groupId: null,
      moves: [],
      closing: [],
      handles: [],
      completed: false,
      resourcesClean: false,
      cleanupCursor: 0,
      expiresAt: Infinity,
    };
    if (action === 'create' && 'rosterParticipantIds' in input.payload) {
      const roster = input.payload.rosterParticipantIds.map((id) => id.toLowerCase());
      for (const id of roster) {
        const p = room.state.participants.get(id) as PolicyParticipant | undefined;
        if (
          !p ||
          p.blocked ||
          p.scopeTransitionPending ||
          !p.connected ||
          p.participantId === room.state.hostParticipantId ||
          !options.isCurrent(room, p, gate)
        )
          fail('FORBIDDEN');
      }
      record.groupId = randomUUID();
      const groups = new Map(room.state.groups);
      groups.set(record.groupId, {
        groupId: record.groupId,
        name: input.payload.name,
        purpose: input.payload.purpose,
        hasHadMember: false,
        mode: 'DISCUSSION',
        state: 'OPEN',
        rosterParticipantIds: roster,
      });
      room.state.groups = groups;
      record.completed = true;
      record.resourcesClean = true;
      record.expiresAt = options.now() + 60_000;
    } else if (action === 'closeAll') {
      if (room.state.hostParticipantId !== actor.participantId) fail('FORBIDDEN');
      const groups = [...room.state.groups.values()].filter(
        (g) => g.mode === 'DISCUSSION' && g.state !== 'CLOSED',
      );
      if (
        groups.some(
          (g) => g.state !== 'OPEN' || members(room, g.groupId).some((p) => tokens.has(p)),
        )
      )
        fail('CONFLICT');
      if (!options.cleanup) fail('DEPENDENCY_UNAVAILABLE');
      for (const group of groups) closeGroup(record, group, gate);
    } else if ('groupId' in input.payload) {
      const group = room.state.groups.get(input.payload.groupId);
      if (!group || group.mode !== 'DISCUSSION' || group.state !== 'OPEN') fail('CONFLICT');
      record.groupId = group.groupId;
      if (!options.cleanup) fail('DEPENDENCY_UNAVAILABLE');
      if (action === 'close') {
        if (room.state.hostParticipantId !== actor.participantId) fail('FORBIDDEN');
        closeGroup(record, group, gate);
      } else {
        if (
          actor.participantId === room.state.hostParticipantId ||
          !group.rosterParticipantIds.includes(actor.participantId)
        )
          fail('FORBIDDEN');
        if (action === 'join') {
          if (actor.scope.type !== 'MAIN') fail('CONFLICT');
          move(record, actor, { type: 'GROUP', groupId: group.groupId }, gate);
        } else {
          if (actor.scope.type !== 'GROUP' || actor.scope.groupId !== group.groupId)
            fail('CONFLICT');
          move(record, actor, { type: 'MAIN' }, gate);
          if (
            members(room, group.groupId).every(
              (p) => p.blocked || p.scopeTransitionPending || !p.connected,
            )
          ) {
            setGroup(room, group, 'CLOSING');
            record.closing.push(group.groupId);
            begin(
              record,
              { type: 'SCOPE', scope: { type: 'GROUP', groupId: group.groupId } },
              gate,
            );
          }
        }
      }
    } else fail('VALIDATION_ERROR');
    add(record, key);
    bump(room);
    return record;
  }
  async function finish(record: Record, maintenance = false): Promise<Reply> {
    if (record.resourcesClean) return reply(record);
    if (record.task) return record.task;
    record.task = (async () => {
      await options.run(
        record.room,
        (gate) => {
          for (const handle of record.handles)
            handle.retryMediaHeld({ assertHeld: gate.assertHeld, isCurrent: () => !stopped });
        },
        maintenance,
      );
      // One bounded maintenance pass, with a rotating cursor so a slow provider
      // cannot starve other groups or the registry's reconnect/leave sweeper.
      const until = performance.now() + sessionControlBudget.cleanupAttemptTimeoutMs;
      for (let count = 0; count < record.handles.length; count++) {
        const handle = record.handles[record.cleanupCursor % record.handles.length]!;
        record.cleanupCursor = (record.cleanupCursor + 1) % record.handles.length;
        if (!handle.inspect().cleanupPending) continue;
        await handle.retryCleanup();
        if (performance.now() >= until) break;
      }
      return options.run(
        record.room,
        (gate) => {
          if (
            stopped ||
            record.handles.some((h) => {
              const state = h.inspect();
              return !state.permissionRevoked || !state.pendingInvalidated;
            })
          )
            return reply(record);
          record.resourcesClean = record.handles.every((h) => !h.inspect().cleanupPending);
          if (record.completed) {
            if (record.resourcesClean) record.expiresAt = options.now() + 60_000;
            return reply(record);
          }
          for (const move of record.moves) {
            const p = move.participant;
            if (
              tokens.get(p) !== record ||
              p.callGeneration !== move.generation ||
              p.audienceEpoch !== move.audienceEpoch
            ) {
              if (move.scope.type === 'GROUP') record.failureCode = 'CONFLICT';
              continue;
            }
            const destination =
              move.scope.type === 'GROUP' ? record.room.state.groups.get(move.scope.groupId) : null;
            const allowed =
              !p.blocked &&
              options.isCurrent(record.room, p, gate) &&
              record.room.state.state === 'ACTIVE' &&
              record.room.state.phase === 'GUIDANCE';
            if (allowed) {
              const destinationOpen = move.scope.type === 'MAIN' || destination?.state === 'OPEN';
              p.scope = destinationOpen ? move.scope : { type: 'MAIN' };
              if (destinationOpen && destination?.mode === 'DISCUSSION')
                (destination as { hasHadMember: boolean }).hasHadMember = true;
              if (!destinationOpen) record.failureCode = 'CONFLICT';
            } else record.failureCode = 'FORBIDDEN';
            delete p.scopeTransitionPending;
            tokens.delete(p);
          }
          for (const id of record.closing) {
            const group = record.room.state.groups.get(id);
            if (group?.state === 'CLOSING') setGroup(record.room, group, 'CLOSED');
          }
          record.completed = true;
          record.expiresAt = record.resourcesClean ? options.now() + 60_000 : Infinity;
          bump(record.room);
          return reply(record);
        },
        maintenance,
      );
    })().finally(() => {
      delete record.task;
    });
    return record.task;
  }
  // Called at the existing synchronous deny boundary. No private membership is
  // retained through reconnect grace; async group cleanup is queued for sweep.
  function detach(room: Room, participant: PolicyParticipant) {
    const transition = tokens.get(participant);
    if (transition) {
      tokens.delete(participant);
      // Disconnect remains fenced by connection/reconnect cleanup. Auth/access
      // denial lives in blocked and is never cleared by a scope cancellation.
      delete participant.scopeTransitionPending;
    }
    if (participant.scope.type !== 'GROUP') return;
    const group = room.state.groups.get(participant.scope.groupId);
    if (!group || group.mode !== 'DISCUSSION') return;
    participant.scope = { type: 'MAIN' };
    bump(room);
    if (group.state === 'OPEN' && group.hasHadMember && members(room, group.groupId).length === 0) {
      setGroup(room, group, 'CLOSING');
      pendingClosures.set(group, { room, actor: participant });
    }
  }
  return {
    accept,
    finish,
    detach,
    async sweep() {
      prune();
      const deferredWorkspaces = new Set<string>();
      const defer = (room: Room, error: unknown) => {
        if (!(error instanceof CoordinationError) || !['BUSY', 'TIMEOUT'].includes(error.code))
          throw error;
        deferredWorkspaces.add(room.state.workspaceId);
      };
      const until = performance.now() + sessionControlBudget.cleanupAttemptTimeoutMs;
      for (const [group, { room, actor }] of [...pendingClosures].slice(0, 8)) {
        if (deferredWorkspaces.has(room.state.workspaceId)) continue;
        try {
          await options.run(
            room,
            (gate) => {
              if (stopped || !options.cleanup) return;
              prune();
              if (records.size >= 512) return;
              const requestId = randomUUID();
              const record: Record = {
                room,
                actor,
                requestId,
                command: 'auto-close',
                groupId: group.groupId,
                moves: [],
                closing: [group.groupId],
                handles: [],
                completed: false,
                resourcesClean: false,
                cleanupCursor: 0,
                expiresAt: Infinity,
              };
              begin(
                record,
                { type: 'SCOPE', scope: { type: 'GROUP', groupId: group.groupId } },
                gate,
              );
              add(record, requestId);
              pendingClosures.delete(group);
            },
            true,
          );
        } catch (error) {
          defer(room, error);
        }
        if (pendingClosures.has(group)) {
          pendingClosures.delete(group);
          pendingClosures.set(group, { room, actor });
        }
        if (performance.now() >= until) return deferredWorkspaces;
      }
      for (const [key, record] of [...records].filter(([, r]) => !r.resourcesClean).slice(0, 8)) {
        if (deferredWorkspaces.has(record.room.state.workspaceId)) continue;
        try {
          await finish(record, true);
        } catch (error) {
          defer(record.room, error);
        }
        records.delete(key);
        records.set(key, record);
        if (performance.now() >= until) break;
      }
      return deferredWorkspaces;
    },
    close() {
      stopped = true;
      records.clear();
      pendingClosures.clear();
    },
  };
}
