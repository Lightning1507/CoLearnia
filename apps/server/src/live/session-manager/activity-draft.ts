import { createHash, randomInt, randomUUID } from 'node:crypto';
import { activityDraftSaveInputSchema, sessionControlBudget } from '@colearnia/contracts';
import type { ActivityDraft, CommonErrorCode } from '@colearnia/contracts';
import type { PolicyParticipant, SessionPolicyState } from '../policy/session-policy.js';

type Room = { state: SessionPolicyState };
type Gate = { assertHeld(): void; current(participant: PolicyParticipant): boolean };
type Stored = { draft: ActivityDraft; host: PolicyParticipant; signature: string };
type Replay = { command: string; draft: Stored; expires: number };

// Called only under the existing Workspace gate, after registry authority refresh.
// These records hold configuration, never memberships, device grants or a deadline.
export function createActivityDrafts(options: {
  now(): number;
  fail(code: CommonErrorCode): never;
  randomIndex?(exclusiveMax: number): number;
}) {
  const drafts = new Map<Room, Stored>();
  const replays = new Map<string, Replay>();
  const delivery = new WeakMap<
    object,
    { actor: PolicyParticipant; signature: string; draft: Stored | undefined }
  >();
  const pick = options.randomIndex ?? randomInt;
  function fail(code: CommonErrorCode): never {
    return options.fail(code);
  }
  function authorize(room: Room, actor: PolicyParticipant, gate: Gate) {
    gate.assertHeld();
    if (room.state.state !== 'ACTIVE') fail('SESSION_ENDED');
    if (
      room.state.hostParticipantId !== actor.participantId ||
      actor.scope.type !== 'MAIN' ||
      actor.blocked ||
      actor.scopeTransitionPending ||
      !actor.connected ||
      !gate.current(actor)
    )
      fail('FORBIDDEN');
  }
  function eligible(room: Room, gate: Gate) {
    return [...room.state.participants.values()].filter(
      (p) =>
        p.participantId !== room.state.hostParticipantId &&
        !p.blocked &&
        !p.scopeTransitionPending &&
        p.connected &&
        gate.current(p),
    );
  }
  function signature(room: Room, gate: Gate) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          room.state.sessionId,
          room.state.epoch,
          room.state.state,
          room.state.phase,
          room.state.policyRevision,
          room.state.hostParticipantId,
          [...room.state.participants.values()]
            .filter(
              (p) => !p.blocked && p.connected && !p.scopeTransitionPending && gate.current(p),
            )
            .sort((a, b) => a.participantId.localeCompare(b.participantId))
            .map((p) => [
              p.participantId,
              p.auth.userId,
              p.auth.authSessionId,
              p.auth.expiresAt,
              p.callGeneration,
              p.audienceEpoch,
              p.scope,
              p.access,
              p.currentAccess,
            ]),
        ]),
      )
      .digest('hex');
  }
  function currentDraft(room: Room, actor: PolicyParticipant) {
    const stored = drafts.get(room);
    return stored?.host === actor ? stored : undefined;
  }
  function publicDraft(room: Room, stored: Stored, gate: Gate): ActivityDraft {
    return {
      ...structuredClone(stored.draft),
      stale: drafts.get(room) !== stored || signature(room, gate) !== stored.signature,
    };
  }
  function reply(room: Room, requestId: string, stored: Stored | undefined, gate: Gate) {
    const value = {
      requestId,
      data: {
        status: 'completed' as const,
        result: {
          policyRevision: room.state.policyRevision,
          draft: stored ? publicDraft(room, stored, gate) : null,
        },
      },
    };
    if (Buffer.byteLength(JSON.stringify(value)) > sessionControlBudget.maxControlBytes)
      fail('PAYLOAD_TOO_LARGE');
    return value;
  }
  function prune() {
    for (const [key, replay] of replays) if (replay.expires <= options.now()) replays.delete(key);
    for (const [room] of drafts) if (room.state.state !== 'ACTIVE') drafts.delete(room);
  }
  return {
    save(room: Room, actor: PolicyParticipant, raw: unknown, gate: Gate) {
      authorize(room, actor, gate);
      const input = activityDraftSaveInputSchema.parse(raw);
      if (
        input.sessionId !== room.state.sessionId ||
        input.epoch !== room.state.epoch ||
        input.callGeneration !== actor.callGeneration
      )
        fail('CONFLICT');
      if (room.state.phase !== 'GUIDANCE') fail('CONFLICT');
      prune();
      const key = JSON.stringify([
        room.state.sessionId,
        room.state.epoch,
        actor.participantId,
        actor.callGeneration,
        input.requestId,
      ]);
      const command = JSON.stringify(input);
      const replay = replays.get(key);
      if (replay) {
        if (replay.command !== command) fail('CONFLICT');
        // Replay does not restore an overwritten draft or repeat randomization.
        return reply(room, input.requestId, replay.draft, gate);
      }
      if (input.expectedPolicyRevision !== room.state.policyRevision) fail('CONFLICT');
      const previous = currentDraft(room, actor);
      if (
        previous
          ? input.payload.draftId !== previous.draft.draftId ||
            input.payload.expectedDraftRevision !== previous.draft.draftRevision
          : input.payload.draftId !== null || input.payload.expectedDraftRevision !== null
      )
        fail('CONFLICT');
      if (replays.size >= 512 || (!drafts.has(room) && drafts.size >= 128)) fail('SERVER_BUSY');
      if (previous?.draft.draftRevision === Number.MAX_SAFE_INTEGER) fail('SERVER_BUSY');
      const allowed = new Set(eligible(room, gate).map((p) => p.participantId.toLowerCase()));
      const assignment = input.payload.assignment;
      const selected =
        assignment.mode === 'RANDOM'
          ? assignment.participantIds
          : assignment.groups.flatMap((g) => g.participantIds);
      if (selected.some((id) => !allowed.has(id.toLowerCase()))) fail('FORBIDDEN');
      let groups: ActivityDraft['groups'];
      if (assignment.mode === 'MANUAL')
        groups = assignment.groups.map((g) => ({
          name: g.name,
          participantIds: g.participantIds.map((id) => id.toLowerCase()),
        }));
      else {
        const pool = assignment.participantIds.map((id) => id.toLowerCase());
        for (let i = pool.length - 1; i > 0; i--) {
          const j = pick(i + 1);
          if (!Number.isInteger(j) || j < 0 || j > i) fail('DEPENDENCY_UNAVAILABLE');
          [pool[i], pool[j]] = [pool[j]!, pool[i]!];
        }
        groups = Array.from({ length: assignment.groupCount }, (_, i) => ({
          name: `Nhóm ${i + 1}`,
          participantIds: [] as string[],
        }));
        for (let i = 0; i < pool.length; i++)
          groups[i % groups.length]!.participantIds.push(pool[i]!);
      }
      const stored: Stored = {
        host: actor,
        signature: signature(room, gate),
        draft: {
          draftId: previous?.draft.draftId ?? randomUUID(),
          draftRevision: (previous?.draft.draftRevision ?? 0) + 1,
          preparedPolicyRevision: room.state.policyRevision,
          durationMinutes: input.payload.durationMinutes,
          groups,
          stale: false,
        },
      };
      const old = drafts.get(room);
      // Build the response against the proposed revision, but undo on size failure.
      drafts.set(room, stored);
      let result: ReturnType<typeof reply>;
      try {
        result = reply(room, input.requestId, stored, gate);
      } catch (error) {
        if (old) drafts.set(room, old);
        else drafts.delete(room);
        throw error;
      }
      replays.set(key, { command, draft: stored, expires: options.now() + 60_000 });
      return result;
    },
    read(room: Room, actor: PolicyParticipant, requestId: string, gate: Gate) {
      authorize(room, actor, gate);
      prune();
      return reply(room, requestId, currentDraft(room, actor), gate);
    },
    validateForStart(
      room: Room,
      actor: PolicyParticipant,
      draftId: string,
      draftRevision: number,
      gate: Gate,
    ) {
      authorize(room, actor, gate);
      const stored = currentDraft(room, actor);
      if (
        room.state.phase !== 'GUIDANCE' ||
        !stored ||
        stored.draft.draftId !== draftId ||
        stored.draft.draftRevision !== draftRevision ||
        signature(room, gate) !== stored.signature
      )
        fail('CONFLICT');
      return publicDraft(room, stored, gate);
    },
    bindDelivery(room: Room, actor: PolicyParticipant, response: object, gate: Gate) {
      authorize(room, actor, gate);
      delivery.set(response, { actor, signature: signature(room, gate), draft: drafts.get(room) });
      return response;
    },
    mayDeliver(room: Room, actor: PolicyParticipant, response: unknown, gate: Gate) {
      authorize(room, actor, gate);
      const stamp = response && typeof response === 'object' ? delivery.get(response) : undefined;
      return (
        stamp?.actor === actor &&
        stamp.draft === drafts.get(room) &&
        stamp.signature === signature(room, gate)
      );
    },
    forget(room: Room) {
      drafts.delete(room);
      const prefix = JSON.stringify([room.state.sessionId, room.state.epoch]).slice(0, -1) + ',';
      for (const key of replays.keys()) if (key.startsWith(prefix)) replays.delete(key);
    },
    close() {
      drafts.clear();
      replays.clear();
    },
  };
}
