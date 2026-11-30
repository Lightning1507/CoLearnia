import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import { createSessionMetadataWrite } from './session-metadata-write.js';
import type { SessionMutationRepository } from './session-metadata-write.js';

function setup() {
  const at = new Date();
  const input = {
    sessionId: new Types.ObjectId(),
    epoch: randomUUID(),
    workspaceId: new Types.ObjectId(),
    channelId: new Types.ObjectId(),
    hostUserId: new Types.ObjectId(),
    participantId: new Types.ObjectId(),
    at,
  };
  const proof: Awaited<ReturnType<SessionMutationRepository['readMutation']>> = {
    version: {
      __v: 0,
      _id: input.sessionId,
      epoch: input.epoch,
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      hostUserId: input.hostUserId,
      revision: 0,
      status: 'ACTIVE',
      startedAt: at,
      endedAt: null,
      createdAt: at,
      updatedAt: at,
    },
    participant: {
      __v: 0,
      _id: input.participantId,
      sessionId: input.sessionId,
      userId: input.hostUserId,
      joinedAt: at,
      leftAt: null,
      lastScope: { kind: 'MAIN' },
      lastScopeAt: at,
      createdAt: at,
      updatedAt: at,
    },
    activeParticipants: 1,
  };
  const repository: {
    [K in keyof SessionMutationRepository]: ReturnType<
      typeof vi.fn<NonNullable<SessionMutationRepository[K]>>
    >;
  } = {
    create: vi.fn(async () => {
      throw new Error('Lost acknowledgement');
    }),
    join: vi.fn(async () => {
      throw new Error('Lost acknowledgement');
    }),
    beginEnding: vi.fn(async () => {
      throw new Error('Lost acknowledgement');
    }),
    completeEnding: vi.fn(async () => {
      throw new Error('Lost acknowledgement');
    }),
    readMutation: vi.fn(async () => proof),
  };
  return { input, proof, repository };
}
describe('metadata write read-back', () => {
  it('confirms a host change after lost ACK only with the exact host, revision and timestamp', async () => {
    const f = setup();
    const target = new Types.ObjectId();
    const changeHost = vi.fn<NonNullable<SessionMutationRepository['changeHost']>>(async () => {
      throw new Error('Lost ACK');
    });
    Object.assign(f.proof.version!, { revision: 1, hostUserId: target });
    const write = createSessionMetadataWrite(
      { ...f.repository, changeHost },
      {
        kind: 'changeHost',
        input: {
          sessionId: f.input.sessionId,
          epoch: f.input.epoch,
          expectedRevision: 0,
          hostUserId: target,
          at: f.input.at,
        },
      },
    );
    expect(await write.run()).toEqual({ revision: 1 });
    expect(await write.run()).toEqual({ revision: 1 });
    expect(changeHost).toHaveBeenCalledTimes(1);
  });

  it.each(['host', 'revision', 'timestamp'] as const)(
    'does not replay an ambiguous host write with mismatched %s',
    async (field) => {
      const f = setup(),
        target = new Types.ObjectId();
      const changeHost = vi.fn<NonNullable<SessionMutationRepository['changeHost']>>(async () => {
        throw new Error('Lost ACK');
      });
      Object.assign(f.proof.version!, { revision: 1, hostUserId: target });
      if (field === 'host') f.proof.version!.hostUserId = f.input.hostUserId;
      if (field === 'revision') f.proof.version!.revision = 2;
      if (field === 'timestamp') f.proof.version!.updatedAt = new Date(f.input.at.getTime() + 1);
      const write = createSessionMetadataWrite(
        { ...f.repository, changeHost },
        {
          kind: 'changeHost',
          input: {
            sessionId: f.input.sessionId,
            epoch: f.input.epoch,
            expectedRevision: 0,
            hostUserId: target,
            at: f.input.at,
          },
        },
      );
      await expect(write.run()).rejects.toThrow('unconfirmed');
      await expect(write.run()).rejects.toThrow('unconfirmed');
      expect(changeHost).toHaveBeenCalledTimes(1);
    },
  );

  it('retries a rolled-back host write only after an unchanged revision is proven', async () => {
    const f = setup();
    const changeHost = vi
      .fn<NonNullable<SessionMutationRepository['changeHost']>>()
      .mockRejectedValueOnce(new Error('Rollback'))
      .mockResolvedValueOnce({ revision: 1 });
    const write = createSessionMetadataWrite(
      { ...f.repository, changeHost },
      {
        kind: 'changeHost',
        input: {
          sessionId: f.input.sessionId,
          epoch: f.input.epoch,
          expectedRevision: 0,
          hostUserId: new Types.ObjectId(),
          at: f.input.at,
        },
      },
    );
    await expect(write.run()).rejects.toThrow('has not committed');
    const results = await Promise.all([write.run(), write.run()]);
    expect(results).toEqual([{ revision: 1 }, { revision: 1 }]);
    expect(changeHost).toHaveBeenCalledTimes(2);
    expect(changeHost.mock.calls[1]![0]).toEqual(changeHost.mock.calls[0]![0]);
  });

  it('retries a leave only after proving the same revision and active participation', async () => {
    const f = setup();
    const leave = vi
      .fn<NonNullable<SessionMutationRepository['leave']>>()
      .mockRejectedValueOnce(new Error('Transaction rolled back'))
      .mockResolvedValueOnce({ revision: 1 });
    const write = createSessionMetadataWrite(
      { ...f.repository, leave },
      {
        kind: 'leave',
        input: {
          sessionId: f.input.sessionId,
          epoch: f.input.epoch,
          expectedRevision: 0,
          userId: f.input.hostUserId,
          at: f.input.at,
        },
      },
    );
    await expect(write.run()).rejects.toThrow('has not committed');
    const [one, two] = await Promise.all([write.run(), write.run()]);
    expect(one).toEqual({ revision: 1 });
    expect(two).toEqual(one);
    expect(leave).toHaveBeenCalledTimes(2);
    expect(leave.mock.calls[0]).toEqual(leave.mock.calls[1]);
  });
  it('reads back a committed leave after read failure without writing again', async () => {
    const f = setup();
    f.proof.version!.revision = 1;
    f.proof.participant!.leftAt = f.input.at;
    f.repository.readMutation.mockRejectedValueOnce(new Error('Read unavailable'));
    const leave = vi
      .fn<NonNullable<SessionMutationRepository['leave']>>()
      .mockRejectedValue(new Error('Commit acknowledgement lost'));
    const write = createSessionMetadataWrite(
      { ...f.repository, leave },
      {
        kind: 'leave',
        input: {
          sessionId: f.input.sessionId,
          epoch: f.input.epoch,
          expectedRevision: 0,
          userId: f.input.hostUserId,
          at: f.input.at,
        },
      },
    );
    await expect(write.run()).rejects.toThrow('Read unavailable');
    await expect(write.run()).resolves.toEqual({ revision: 1 });
    expect(leave).toHaveBeenCalledOnce();
  });
  it('confirms the exact committed create and never writes it again', async () => {
    const f = setup();
    const write = createSessionMetadataWrite(f.repository, { kind: 'create', input: f.input });
    const [one, two] = await Promise.all([write.run(), write.run()]);
    expect(two).toEqual(one);
    expect(one).toEqual({ revision: 0, participantId: f.input.participantId });
    await write.run();
    expect(f.repository.create).toHaveBeenCalledOnce();
    expect(f.repository.readMutation).toHaveBeenCalledOnce();
  });
  it('keeps an absent/read-failed result unknown, then only reads when it becomes visible', async () => {
    const f = setup();
    f.repository.readMutation.mockRejectedValueOnce(new Error('Read unavailable'));
    f.repository.readMutation.mockResolvedValueOnce({
      version: null,
      participant: null,
      activeParticipants: 0,
    });
    const write = createSessionMetadataWrite(f.repository, { kind: 'create', input: f.input });
    await expect(write.run()).rejects.toThrow();
    await expect(write.run()).rejects.toThrow();
    await expect(write.run()).resolves.toMatchObject({ revision: 0 });
    expect(f.repository.create).toHaveBeenCalledOnce();
    expect(f.repository.readMutation).toHaveBeenCalledTimes(3);
  });
  it.each(['revision', 'epoch', 'timestamp', 'participant', 'scope', 'host'] as const)(
    'rejects mismatching %s instead of inferring success from revision',
    async (field) => {
      const f = setup();
      const version = f.proof.version!,
        participant = f.proof.participant!;
      if (field === 'revision') version.revision++;
      if (field === 'epoch') version.epoch = randomUUID();
      if (field === 'timestamp') version.updatedAt = new Date(f.input.at.getTime() + 1);
      if (field === 'participant') participant.userId = new Types.ObjectId();
      if (field === 'scope') participant.lastScope = { kind: 'GROUP', groupId: randomUUID() };
      if (field === 'host') version.hostUserId = null;
      const write = createSessionMetadataWrite(f.repository, { kind: 'create', input: f.input });
      await expect(write.run()).rejects.toThrow();
      await expect(write.run()).rejects.toThrow();
      expect(f.repository.create).toHaveBeenCalledOnce();
    },
  );
  it('recovers the existing participation id returned by join upsert', async () => {
    const f = setup();
    f.proof.version!.revision = 5;
    const write = createSessionMetadataWrite(f.repository, {
      kind: 'join',
      input: {
        sessionId: f.input.sessionId,
        epoch: f.input.epoch,
        expectedRevision: 4,
        userId: f.input.hostUserId,
        participantId: new Types.ObjectId(),
        at: f.input.at,
      },
    });
    expect((await write.run()).participantId).toEqual(f.input.participantId);
    expect(f.repository.join).toHaveBeenCalledOnce();
  });
  it('requires terminal metadata and no active participation before confirming completion', async () => {
    const f = setup();
    Object.assign(f.proof.version!, {
      status: 'ENDED',
      revision: 2,
      hostUserId: null,
      endedAt: f.input.at,
    });
    const write = createSessionMetadataWrite(f.repository, {
      kind: 'completeEnding',
      input: {
        sessionId: f.input.sessionId,
        epoch: f.input.epoch,
        expectedRevision: 1,
        at: f.input.at,
      },
    });
    await expect(write.run()).rejects.toThrow();
    f.proof.activeParticipants = 0;
    await expect(write.run()).resolves.toEqual({ revision: 2 });
    expect(f.repository.completeEnding).toHaveBeenCalledOnce();
  });
  it('rechecks the current guard after read and before replaying confirmed metadata', async () => {
    const f = setup();
    let allowed = true;
    const guard = () => {
      if (!allowed) throw new Error('Stale runtime');
    };
    f.repository.readMutation.mockImplementationOnce(async () => {
      allowed = false;
      return f.proof;
    });
    const write = createSessionMetadataWrite(f.repository, { kind: 'create', input: f.input });
    await expect(write.run(guard)).rejects.toThrow('Stale runtime');
    allowed = true;
    await write.run(guard);
    allowed = false;
    await expect(write.run(guard)).rejects.toThrow('Stale runtime');
    expect(f.repository.create).toHaveBeenCalledOnce();
  });
});
