import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PolicyParticipant, SessionPolicyState } from '../policy/session-policy.js';
import { createActivityDrafts } from './activity-draft.js';

const id = (n: number) => n.toString(16).padStart(24, '0');
function fixture(count = 6) {
  const participants = Array.from({ length: count }, (_, n): PolicyParticipant => {
    const access = {
      workspaceId: id(100),
      channelId: id(101),
      channelType: 'LIVE',
      membershipId: id(n + 1000),
      membershipIncarnation: 1,
      membershipRevision: 0,
      channelRevision: 0,
      canReadContent: true,
      canManageChannel: false,
    } as const;
    return {
      participantId: id(n + 1),
      displayName: `User ${n}`,
      auth: { userId: id(n + 10), authSessionId: id(n + 20), expiresAt: '2099-01-01T00:00:00Z' },
      access,
      currentAccess: access,
      scope: { type: 'MAIN' },
      connected: true,
      blocked: false,
      callGeneration: 1,
      audienceEpoch: 0,
    };
  });
  const host = participants[0]!;
  const room = {
    state: {
      sessionId: id(200),
      workspaceId: id(100),
      channelId: id(101),
      epoch: randomUUID(),
      state: 'ACTIVE',
      phase: 'GUIDANCE',
      hostParticipantId: host.participantId,
      helpingGroupId: null,
      round: null,
      policyRevision: 0,
      participants: new Map(participants.map((p) => [p.participantId, p])),
      groups: new Map(),
    } as SessionPolicyState,
  };
  const engine = createActivityDrafts({
    now: () => 0,
    randomIndex: () => 0,
    fail(code): never {
      throw Object.assign(new Error(code), { code });
    },
  });
  const gate = { assertHeld() {}, current: (p: PolicyParticipant) => !p.blocked && p.connected };
  const input = () => ({
    requestId: randomUUID(),
    sessionId: room.state.sessionId,
    epoch: room.state.epoch,
    callGeneration: 1,
    expectedPolicyRevision: room.state.policyRevision,
    payload: {
      draftId: null,
      expectedDraftRevision: null,
      durationMinutes: 30,
      assignment: {
        mode: 'RANDOM' as const,
        participantIds: participants.slice(1).map((p) => p.participantId),
        groupCount: 2,
      },
    },
  });
  return { engine, host, room, participants, gate, input };
}
describe('ACTIVITY preparation', () => {
  it('discards a queued older revision after an edit and marks replay of that revision stale', () => {
    const f = fixture(),
      input = f.input();
    const response = f.engine.save(f.room, f.host, input, f.gate),
      draft = response.data.result.draft!;
    f.engine.bindDelivery(f.room, f.host, response, f.gate);
    expect(f.engine.mayDeliver(f.room, f.host, response, f.gate)).toBe(true);
    f.engine.save(
      f.room,
      f.host,
      {
        ...input,
        requestId: randomUUID(),
        payload: {
          ...input.payload,
          draftId: draft.draftId,
          expectedDraftRevision: draft.draftRevision,
          durationMinutes: 45,
        },
      },
      f.gate,
    );
    expect(f.engine.mayDeliver(f.room, f.host, response, f.gate)).toBe(false);
    const replay = f.engine.save(f.room, f.host, input, f.gate);
    expect(replay.data.result.draft).toMatchObject({ draftRevision: 1, stale: true });
    expect(f.engine.read(f.room, f.host, randomUUID(), f.gate).data.result.draft).toMatchObject({
      draftRevision: 2,
      durationMinutes: 45,
    });
  });

  it('does not retain an oversized result or mutate the previous draft on rejection', () => {
    const f = fixture(120);
    const original = f.engine.save(f.room, f.host, f.input(), f.gate).data.result.draft!;
    const request = {
      ...f.input(),
      payload: {
        draftId: original.draftId,
        expectedDraftRevision: original.draftRevision,
        durationMinutes: 1,
        assignment: {
          mode: 'MANUAL',
          groups: f.participants
            .slice(1)
            .map((p) => ({ name: 'x'.repeat(80), participantIds: [p.participantId] })),
        },
      },
    };
    expect(() => f.engine.save(f.room, f.host, request, f.gate)).toThrow('PAYLOAD_TOO_LARGE');
    expect(f.engine.read(f.room, f.host, randomUUID(), f.gate).data.result.draft).toEqual(original);
  });
  it('randomly assigns the entire selected set once, balanced, without moving people or granting groups', () => {
    const f = fixture();
    const before = structuredClone(f.room.state);
    const input = f.input();
    const result = f.engine.save(f.room, f.host, input, f.gate);
    const draft = result.data!.result.draft!;
    expect(draft.groups.map((g) => g.participantIds.length)).toEqual([3, 2]);
    expect(draft.groups.flatMap((g) => g.participantIds).sort()).toEqual(
      input.payload.assignment.participantIds.sort(),
    );
    expect(f.room.state).toEqual(before);
    expect(f.engine.save(f.room, f.host, input, f.gate)).toEqual(result);
    expect(() =>
      f.engine.save(
        f.room,
        f.host,
        { ...input, payload: { ...input.payload, durationMinutes: 31 } },
        f.gate,
      ),
    ).toThrow('CONFLICT');
  });
  it('edits a preview with CAS and allows selected people in DISCUSSION', () => {
    const f = fixture();
    f.participants[1]!.scope = { type: 'GROUP', groupId: randomUUID() };
    const draft = f.engine.save(f.room, f.host, f.input(), f.gate).data!.result.draft!;
    const edit = {
      ...f.input(),
      payload: {
        draftId: draft.draftId,
        expectedDraftRevision: draft.draftRevision,
        durationMinutes: 1,
        assignment: {
          mode: 'MANUAL',
          groups: [{ name: 'A', participantIds: [f.participants[1]!.participantId] }],
        },
      },
    };
    const updated = f.engine.save(f.room, f.host, edit, f.gate).data!.result.draft!;
    expect(updated.draftRevision).toBe(draft.draftRevision + 1);
    expect(updated.groups).toEqual(edit.payload.assignment.groups);
    expect(() =>
      f.engine.save(f.room, f.host, { ...edit, requestId: randomUUID() }, f.gate),
    ).toThrow('CONFLICT');
  });
  it.each(['disconnect', 'revoke', 'generation', 'access', 'joined', 'scope', 'phase'] as const)(
    'detects stale after %s and refuses start validation',
    (change) => {
      const f = fixture();
      const draft = f.engine.save(f.room, f.host, f.input(), f.gate).data!.result.draft!;
      const p = f.participants[1]!;
      if (change === 'disconnect') p.connected = false;
      if (change === 'revoke') p.blocked = true;
      if (change === 'generation') p.callGeneration++;
      if (change === 'access') p.access = { ...p.access, membershipRevision: 1 };
      if (change === 'joined')
        f.room.state.participants = new Map([...f.room.state.participants].slice(0, -1));
      if (change === 'scope') p.audienceEpoch++;
      if (change === 'phase') f.room.state.phase = 'ACTIVITY';
      expect(f.engine.read(f.room, f.host, randomUUID(), f.gate).data!.result.draft!.stale).toBe(
        true,
      );
      expect(() =>
        f.engine.validateForStart(f.room, f.host, draft.draftId, draft.draftRevision, f.gate),
      ).toThrow('CONFLICT');
    },
  );
  it('prevents members reading/editing and never hands a previous host draft to the new host', () => {
    const f = fixture();
    f.engine.save(f.room, f.host, f.input(), f.gate);
    expect(() => f.engine.read(f.room, f.participants[1]!, randomUUID(), f.gate)).toThrow(
      'FORBIDDEN',
    );
    expect(() => f.engine.save(f.room, f.participants[1]!, f.input(), f.gate)).toThrow('FORBIDDEN');
    f.room.state.hostParticipantId = f.participants[1]!.participantId;
    expect(
      f.engine.read(f.room, f.participants[1]!, randomUUID(), f.gate).data!.result.draft,
    ).toBeNull();
    expect(() => f.engine.read(f.room, f.host, randomUUID(), f.gate)).toThrow('FORBIDDEN');
  });
  it('rejects host/unknown/revoked IDs and new draft overwrites without CAS', () => {
    const f = fixture();
    for (const participantId of [f.host.participantId, id(999)]) {
      const input = f.input();
      input.payload.assignment.participantIds = [participantId];
      input.payload.assignment.groupCount = 1;
      expect(() => f.engine.save(f.room, f.host, input, f.gate)).toThrow('FORBIDDEN');
    }
    f.participants[1]!.blocked = true;
    expect(() => f.engine.save(f.room, f.host, f.input(), f.gate)).toThrow('FORBIDDEN');
    f.participants[1]!.blocked = false;
    f.engine.save(f.room, f.host, f.input(), f.gate);
    expect(() => f.engine.save(f.room, f.host, f.input(), f.gate)).toThrow('CONFLICT');
  });
  it('returns copies, validates start under the gate and rebuilds stale preview explicitly', () => {
    const f = fixture();
    const first = f.engine.save(f.room, f.host, f.input(), f.gate).data!.result.draft!;
    first.groups[0]!.participantIds.length = 0;
    const stored = f.engine.read(f.room, f.host, randomUUID(), f.gate).data!.result.draft!;
    expect(stored.groups[0]!.participantIds).not.toHaveLength(0);
    expect(
      f.engine.validateForStart(f.room, f.host, stored.draftId, stored.draftRevision, f.gate),
    ).toMatchObject({ stale: false });
    f.room.state.policyRevision++;
    const updated = f.engine.save(
      f.room,
      f.host,
      {
        ...f.input(),
        payload: {
          ...f.input().payload,
          draftId: stored.draftId,
          expectedDraftRevision: stored.draftRevision,
        },
      },
      f.gate,
    ).data!.result.draft!;
    expect(updated).toMatchObject({ stale: false, draftRevision: 2, preparedPolicyRevision: 1 });
  });
});
