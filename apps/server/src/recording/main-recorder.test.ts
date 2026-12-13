import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveContext, RecordingCommand, SessionCleanupRequest } from '@colearnia/contracts';
import { createMainRecorder, RecorderSnapshotError } from './main-recorder.js';
import { openRecordingHelper } from './recording-helper.js';
import { RecordingStartUncertainError } from './recording-runtime.js';
import { CoordinationError } from '../lib/operation-coordinator.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const sessionId = '111111111111111111111111';
const actorId = '222222222222222222222222';
const recordingId = '333333333333333333333333';
const epoch = randomUUID();
const identity = { recordingId, attemptId: randomUUID(), generation: 1, artifactRef: randomUUID() };
const start: RecordingCommand = {
  action: 'START',
  sessionId,
  epoch,
  requestId: randomUUID(),
  callGeneration: 1,
  expectedPolicyRevision: 1,
};
const control = (action: 'STOP' | 'CANCEL'): RecordingCommand => ({
  ...start,
  ...identity,
  action,
  requestId: randomUUID(),
});
const cleanup = (
  reason: 'SESSION_ENDED' | 'HOST_CHANGED' | 'DISCONNECTED',
): SessionCleanupRequest => ({
  operationId: randomUUID(),
  transitionToken: randomUUID(),
  sessionId,
  epoch,
  reason,
  target: { type: 'SCOPE', scope: { type: 'MAIN' } },
});
const cleanupTasks: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanupTasks.splice(0)) await close();
  vi.useRealTimers();
});

function fixture(
  input: {
    ready?: ReturnType<typeof deferred<void>>;
    allocation?: ReturnType<typeof deferred<void>>;
  } = {},
) {
  const ready = input.ready ?? deferred();
  if (!input.ready) ready.resolve();
  const drain = deferred();
  const sink = {
    write: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  };
  const helper = {
    ready: ready.promise.then(() => new Date()),
    add: vi.fn(async () => ({ rtpPort: 12345, rtcpPort: 12346 })),
    remove: vi.fn(async () => {}),
    participants: vi.fn(async () => {}),
    cut: vi.fn(async () => {}),
    drain: vi.fn(() => drain.promise),
    kill: vi.fn(async () => {
      ready.reject(new Error('Stopped'));
      drain.resolve();
    }),
  };
  let fault!: () => void;
  const helperFactory = vi.fn((options: Parameters<typeof openRecordingHelper>[0]) => {
    fault = options.fault;
    return helper;
  });
  const store = {
    resolveReservation: vi.fn<
      Parameters<typeof createMainRecorder>[0]['store']['resolveReservation']
    >(async () => null),
    reserveRecording: vi.fn(async () => {
      if (input.allocation) await input.allocation.promise;
      return { ...identity, revision: 0, state: 'STARTING' as const, leaseExpiresAt: new Date() };
    }),
    openRecordingSink: vi.fn(async () => sink),
    captureReady: vi.fn(async () => {}),
    stopRecording: vi.fn(async () => {}),
    handoffClosedRecording: vi.fn(async () => ({ revision: 3, bytes: 10 })),
    discardStoppedRecording: vi.fn(async () => {}),
    cleanDiscardedRecording: vi.fn(async () => {}),
  };
  const authorize = vi.fn(
    async (_socket: string, _input: RecordingCommand, _host: boolean, use?: () => void) => {
      use?.();
      return {
        auth: { userId: actorId },
        access: { workspaceId: actorId, channelId: actorId },
      } as LiveContext;
    },
  );
  const options: Parameters<typeof createMainRecorder>[0] = {
    store,
    python: '/python',
    script: '/helper',
    reservedBytes: 1_000_000,
    sourceLimit: 16,
    authorize,
    snapshot: vi.fn(async () => {
      throw new Error('no snapshot in control unit');
    }),
    status: vi.fn(async () => null),
    processBusy: vi.fn(async () => false),
    ready: () => true,
    report: vi.fn(),
    helper: helperFactory as unknown as typeof openRecordingHelper,
  };
  const recorder = createMainRecorder(options);
  cleanupTasks.push(async () => {
    drain.resolve();
    ready.resolve();
    await recorder.close();
  });
  return {
    recorder,
    store,
    helper,
    helperFactory,
    ready,
    drain,
    sink,
    options,
    authorize,
    fault: () => fault(),
  };
}

describe('MAIN recorder attempt lifecycle (ports, not browser/R2 evidence)', () => {
  it('keeps camera-off participants without creating capture inputs, and only publishes roster deltas', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const people = [
      { participantId: actorId, displayName: 'An', callGeneration: 1 },
      { participantId: 'b'.repeat(24), displayName: 'Bình', callGeneration: 1 },
    ];
    vi.mocked(f.options.snapshot).mockResolvedValue({
      router: {} as Awaited<ReturnType<typeof f.options.snapshot>>['router'],
      sources: [],
      participants: people,
    });
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.helper.participants).toHaveBeenCalledExactlyOnceWith(people);
    expect(f.helper.add).not.toHaveBeenCalled();
    vi.mocked(f.options.snapshot).mockResolvedValue({
      router: {} as Awaited<ReturnType<typeof f.options.snapshot>>['router'],
      sources: [],
      participants: [people[0]!],
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(f.helper.participants).toHaveBeenLastCalledWith([people[0]!]);
    expect(f.helperFactory).toHaveBeenCalledTimes(1);
  });

  it('clears roster metadata on an unconfirmed authority read and never reuses it', async () => {
    vi.useFakeTimers();
    const f = fixture();
    sourceFixture(f);
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(250);
    expect(f.helper.participants).toHaveBeenLastCalledWith([
      { participantId: actorId, displayName: 'Camera owner', callGeneration: 1 },
    ]);
    vi.mocked(f.options.snapshot).mockRejectedValueOnce(new RecorderSnapshotError(true));
    await vi.advanceTimersByTimeAsync(250);
    expect(f.helper.participants).toHaveBeenLastCalledWith([]);
    expect(f.helper.remove).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(f.helper.participants).toHaveBeenLastCalledWith([
      { participantId: actorId, displayName: 'Camera owner', callGeneration: 1 },
    ]);
  });

  it('does not export an old-generation source for a current-generation roster tile', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const source = sourceFixture(f);
    const snapshot = await f.options.snapshot(sessionId, epoch);
    vi.mocked(f.options.snapshot).mockResolvedValue({
      ...snapshot,
      participants: [{ participantId: actorId, displayName: 'New connection', callGeneration: 2 }],
    });
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(750);
    expect(source.router.createPlainTransport).not.toHaveBeenCalled();
    expect(f.helper.add).not.toHaveBeenCalled();
    expect(f.helper.participants).toHaveBeenLastCalledWith([
      { participantId: actorId, displayName: 'New connection', callGeneration: 2 },
    ]);
  });

  it('does not resume a camera after add ACK when its owner has left the authorized roster', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const source = sourceFixture(f);
    const snapshot = await f.options.snapshot(sessionId, epoch);
    const add = deferred<{ rtpPort: number; rtcpPort: number }>();
    f.helper.add.mockImplementation(() => add.promise);
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(250);
    expect(f.helper.add).toHaveBeenCalledTimes(1);
    // Native source cleanup may be late; current scope metadata already denies it.
    vi.mocked(f.options.snapshot).mockResolvedValue({ ...snapshot, participants: [] });
    add.resolve({ rtpPort: 12345, rtcpPort: 12346 });
    await vi.advanceTimersByTimeAsync(1);
    expect(source.transport.closed).toBe(true);
    expect(source.consumer.resume).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(f.helper.participants).toHaveBeenLastCalledWith([]);
  });

  const resolveStart = (original = start.requestId): RecordingCommand => ({
    ...start,
    action: 'RESOLVE_START',
    requestId: randomUUID(),
    startRequestId: original,
    expectedPolicyRevision: 3,
  });
  it('fences an absent Start and rejects its delayed delivery, while allowing a new explicit intent', async () => {
    const f = fixture();
    f.options.replayStart = vi.fn(async () => null);
    await expect(f.recorder.command('current-host', resolveStart())).resolves.toMatchObject({
      state: 'START_RESOLVED',
      outcome: 'FENCED',
      startRequestId: start.requestId,
      recording: null,
    });
    await expect(f.recorder.command('old-delivery', start)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(
      f.recorder.command('rebased-delivery', { ...start, expectedPolicyRevision: 3 }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.store.reserveRecording).not.toHaveBeenCalled();
    await f.recorder.command('current-host', {
      ...start,
      requestId: randomUUID(),
      expectedPolicyRevision: 3,
    });
    expect(f.store.reserveRecording).toHaveBeenCalledOnce();
  });
  it('does not fence a Start already awaiting authority before it creates its reservation', async () => {
    const f = fixture();
    const wait = deferred();
    f.options.replayStart = vi.fn(async () => null);
    f.authorize.mockImplementationOnce(async () => {
      await wait.promise;
      return {
        auth: { userId: actorId },
        access: { workspaceId: actorId, channelId: actorId },
      } as LiveContext;
    });
    const original = f.recorder.command('socket', start);
    await expect(f.recorder.command('current-host', resolveStart())).resolves.toMatchObject({
      outcome: 'PENDING',
    });
    wait.resolve();
    await original;
    expect(f.store.reserveRecording).toHaveBeenCalledOnce();
  });
  it('keeps unknown reservation fail-closed and finds an exact committed Start after an ACK loss', async () => {
    const allocation = deferred();
    const f = fixture({ allocation });
    const read = vi.fn<NonNullable<typeof f.options.replayStart>>(async () => null);
    f.options.replayStart = read;
    const original = f.recorder.command('socket', start);
    await vi.waitFor(() => expect(f.store.reserveRecording).toHaveBeenCalled());
    await expect(f.recorder.command('current-host', resolveStart())).resolves.toMatchObject({
      outcome: 'PENDING',
    });
    allocation.resolve();
    await original;
    read.mockResolvedValue({
      recordingId,
      attemptId: identity.attemptId,
      generation: 1,
      revision: 1,
      state: 'RECORDING',
      captureStartedAt: new Date().toISOString(),
      captureDeadlineAt: new Date(Date.now() + 10_800_000).toISOString(),
      inputStoppedAt: null,
      cleanupPending: true,
    });
    await expect(f.recorder.command('current-host', resolveStart())).resolves.toMatchObject({
      outcome: 'FOUND',
      recording: { recordingId, attemptId: identity.attemptId, generation: 1 },
    });
    expect(read).toHaveBeenLastCalledWith(sessionId, epoch, actorId, start.requestId);
    expect(f.store.reserveRecording).toHaveBeenCalledOnce();
  });
  it('cannot fence or disclose outcomes after host authority is revoked during read-back', async () => {
    const f = fixture();
    f.options.replayStart = vi.fn(async () => null);
    f.authorize
      .mockImplementationOnce(async () => ({ auth: { userId: actorId } }) as LiveContext)
      .mockRejectedValueOnce(Object.assign(new Error('not current host'), { code: 'FORBIDDEN' }));
    await expect(f.recorder.command('old-host', resolveStart())).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await f.recorder.command('current-host', start);
    expect(f.store.reserveRecording).toHaveBeenCalledOnce();
  });
  it('does not infer an absent operation when the durable read fails', async () => {
    const f = fixture();
    f.options.replayStart = vi.fn(async () => {
      throw new Error('DB offline');
    });
    await expect(f.recorder.command('socket', resolveStart())).rejects.toThrow('DB offline');
    f.options.replayStart = vi.fn(async () => null);
    await f.recorder.command('socket', start);
    expect(f.store.reserveRecording).toHaveBeenCalledOnce();
  });
  it('bounds fences without evicting an old operation that might be delivered later', async () => {
    const f = fixture();
    f.options.replayStart = vi.fn(async () => null);
    await f.recorder.command('socket', resolveStart());
    for (let n = 1; n < 256; n++) await f.recorder.command('socket', resolveStart(randomUUID()));
    await expect(f.recorder.command('socket', resolveStart(randomUUID()))).rejects.toMatchObject({
      code: 'SERVER_BUSY',
    });
    await expect(f.recorder.command('socket', start)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.store.reserveRecording).not.toHaveBeenCalled();
  });
  it('anchors the 10800-second stop to capture-ready and keeps it through host changes', async () => {
    vi.useFakeTimers();
    const scheduled = vi.spyOn(globalThis, 'setTimeout');
    const ready = deferred();
    const f = fixture({ ready });
    await f.recorder.command('socket', start);
    vi.setSystemTime(Date.now() + 30_000); // Clicking Start is not capture-ready.
    ready.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const deadline = scheduled.mock.calls.find(([, delay]) => delay === 10_800_000);
    expect(deadline).toBeDefined();
    f.recorder.revoke(cleanup('HOST_CHANGED'));
    expect(f.helper.cut).not.toHaveBeenCalled();
    expect(scheduled.mock.calls.filter(([, delay]) => delay === 10_800_000)).toHaveLength(1);
    vi.setSystemTime(Date.now() + 10_800_000);
    (deadline![0] as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.helper.cut).toHaveBeenCalledOnce();
    expect(f.store.stopRecording).toHaveBeenCalledWith(
      expect.objectContaining(identity),
      1,
      expect.any(Date),
    );
    expect(f.store.reserveRecording).toHaveBeenCalledOnce();
  });
  it('ignores the old deadline, Stop identity and session end after a new attempt/epoch starts', async () => {
    vi.useFakeTimers();
    const scheduled = vi.spyOn(globalThis, 'setTimeout');
    const f = fixture();
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(0);
    const oldDeadline = scheduled.mock.calls.find(
      ([, delay]) => delay === 10_800_000,
    )![0] as () => void;
    f.drain.resolve();
    await f.recorder.command('socket', control('STOP'));
    const nextIdentity = {
      ...identity,
      recordingId: '4'.repeat(24),
      generation: 2,
      attemptId: randomUUID(),
    };
    f.store.reserveRecording.mockResolvedValueOnce({
      ...nextIdentity,
      revision: 0,
      state: 'STARTING',
      leaseExpiresAt: new Date(),
    });
    await f.recorder.command('socket', { ...start, epoch: randomUUID(), requestId: randomUUID() });
    await vi.advanceTimersByTimeAsync(0);
    const cuts = f.helper.cut.mock.calls.length;
    oldDeadline();
    f.recorder.revoke(cleanup('SESSION_ENDED'));
    await expect(f.recorder.command('socket', control('STOP'))).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.helper.cut).toHaveBeenCalledTimes(cuts);
    expect(f.store.captureReady).toHaveBeenCalledTimes(2);
  });
  it('reconciles captureReady committed without ACK and stops using the confirmed revision', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.store.captureReady.mockRejectedValueOnce(new Error('Lost capture-ready commit ACK'));
    f.store.stopRecording.mockImplementation(async (...args: unknown[]) => {
      if (args[1] !== 1) throw new Error('Stale revision');
    });
    vi.mocked(f.options.status).mockResolvedValue({
      ...identity,
      state: 'RECORDING',
      revision: 1,
      captureStartedAt: new Date().toISOString(),
      captureDeadlineAt: new Date(Date.now() + 10_800_000).toISOString(),
      inputStoppedAt: null,
      cleanupPending: true,
    });
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.store.stopRecording).toHaveBeenCalledWith(
      expect.objectContaining(identity),
      1,
      expect.any(Date),
    );
    expect(f.store.discardStoppedRecording).toHaveBeenCalledWith(
      expect.objectContaining(identity),
      2,
    );
    expect(f.sink.cancel).toHaveBeenCalled();
    expect(f.store.reserveRecording).toHaveBeenCalledTimes(1);
  });

  it('recovers from a busy source poll without discarding or restarting the recording', async () => {
    vi.useFakeTimers();
    const f = fixture();
    vi.mocked(f.options.snapshot)
      .mockRejectedValueOnce(new CoordinationError('BUSY'))
      .mockResolvedValue({
        router: {} as Awaited<ReturnType<typeof f.options.snapshot>>['router'],
        sources: [],
        participants: [],
      });
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.options.snapshot).toHaveBeenCalledTimes(4);
    expect(f.store.discardStoppedRecording).not.toHaveBeenCalled();
    expect(f.store.stopRecording).not.toHaveBeenCalled();
    expect(f.helper.kill).not.toHaveBeenCalled();
    expect(f.helperFactory).toHaveBeenCalledTimes(1);
    expect(f.store.openRecordingSink).toHaveBeenCalledTimes(1);
  });

  it.each(['recordingId', 'attemptId', 'generation'] as const)(
    'does not adopt a read-back %s from another identity',
    async (field) => {
      vi.useFakeTimers();
      const f = fixture();
      f.store.captureReady.mockRejectedValueOnce(new Error('Lost ACK'));
      f.store.stopRecording.mockRejectedValue(new Error('Stale revision'));
      vi.mocked(f.options.status).mockResolvedValue({
        ...identity,
        state: 'RECORDING',
        revision: 1,
        [field]:
          field === 'generation'
            ? 2
            : field === 'attemptId'
              ? randomUUID()
              : '444444444444444444444444',
        captureStartedAt: new Date().toISOString(),
        captureDeadlineAt: new Date().toISOString(),
        inputStoppedAt: null,
        cleanupPending: true,
      });
      await f.recorder.command('socket', start);
      await vi.advanceTimersByTimeAsync(750);
      expect(f.store.stopRecording.mock.calls.every((call) => (call as unknown[])[1] === 0)).toBe(
        true,
      );
      expect(f.store.discardStoppedRecording).not.toHaveBeenCalled();
    },
  );

  it('removes old exports on a failed read and only reattaches sources from a fresh successful snapshot', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const old = sourceFixture(f);
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(250);
    expect(old.consumer.resume).toHaveBeenCalledTimes(1);
    const unavailable = deferred<Awaited<ReturnType<typeof f.options.snapshot>>>();
    vi.mocked(f.options.snapshot)
      .mockRejectedValueOnce(new CoordinationError('BUSY'))
      .mockImplementation(() => unavailable.promise);
    await vi.advanceTimersByTimeAsync(500);
    expect(old.transport.closed).toBe(true);
    expect(f.helper.remove).toHaveBeenCalledTimes(1);
    expect(f.store.stopRecording).not.toHaveBeenCalled();
    expect(old.consumer.resume).toHaveBeenCalledTimes(1);
    unavailable.resolve({
      router: old.router as unknown as Awaited<ReturnType<typeof f.options.snapshot>>['router'],
      sources: [],
      participants: [],
    });
    await vi.advanceTimersByTimeAsync(1);
    const fresh = sourceFixture(f);
    await vi.advanceTimersByTimeAsync(250);
    expect(fresh.consumer.resume).toHaveBeenCalledTimes(1);
    expect(f.helperFactory).toHaveBeenCalledTimes(1);
    expect(f.store.openRecordingSink).toHaveBeenCalledTimes(1);
    expect(f.store.discardStoppedRecording).not.toHaveBeenCalled();
  });

  it('stops after three failed snapshots and drains valid output instead of discarding it', async () => {
    vi.useFakeTimers();
    const f = fixture();
    vi.mocked(f.options.snapshot).mockRejectedValue(new RecorderSnapshotError(true));
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.options.snapshot).toHaveBeenCalledTimes(3);
    expect(f.helper.drain).toHaveBeenCalledTimes(1);
    f.drain.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.store.handoffClosedRecording).toHaveBeenCalledTimes(1);
    expect(f.store.discardStoppedRecording).not.toHaveBeenCalled();
  });

  it('stops immediately after a confirmed session/authority denial', async () => {
    vi.useFakeTimers();
    const f = fixture();
    vi.mocked(f.options.snapshot).mockRejectedValue(new RecorderSnapshotError(false));
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.options.snapshot).toHaveBeenCalledTimes(1);
    expect(f.helper.cut).toHaveBeenCalledTimes(1);
    expect(f.helper.drain).toHaveBeenCalledTimes(1);
    expect(f.store.discardStoppedRecording).not.toHaveBeenCalled();
  });
  it('retains an ambiguous Start, blocks replacement and reconciles only the same unclaimed reservation', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.store.reserveRecording.mockRejectedValueOnce(new RecordingStartUncertainError());
    await expect(f.recorder.command('socket', start)).resolves.toMatchObject({
      state: 'START_UNCERTAIN',
      startRequestId: start.requestId,
    });
    await expect(f.recorder.command('socket', start)).resolves.toMatchObject({
      state: 'START_UNCERTAIN',
    });
    await expect(
      f.recorder.command('socket', { ...start, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    await vi.advanceTimersByTimeAsync(250);
    expect(f.store.openRecordingSink).not.toHaveBeenCalled();
    f.store.resolveReservation.mockResolvedValue({
      ...identity,
      revision: 0,
      state: 'STARTING',
      leaseExpiresAt: new Date(),
      writerClaimed: false,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(f.store.reserveRecording).toHaveBeenCalledTimes(1);
    expect(f.store.discardStoppedRecording).toHaveBeenCalledTimes(1);
    expect(f.helperFactory).not.toHaveBeenCalled();
  });
  it('does not cancel valid output when an old source snapshot rejects after session end cut', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const snapshot = deferred<Awaited<ReturnType<typeof f.options.snapshot>>>();
    vi.mocked(f.options.snapshot).mockImplementation(() => snapshot.promise);
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(250);
    f.recorder.revoke(cleanup('SESSION_ENDED'));
    snapshot.reject(new Error('Session now ENDING'));
    f.drain.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.store.handoffClosedRecording).toHaveBeenCalledTimes(1);
    expect(f.store.discardStoppedRecording).not.toHaveBeenCalled();
  });
  it('converges a reservation ACK arriving after session end without spawning capture', async () => {
    const allocation = deferred();
    const f = fixture({ allocation });
    const started = f.recorder.command('socket', start);
    await vi.waitFor(() => expect(f.store.reserveRecording).toHaveBeenCalledTimes(1));
    f.recorder.revoke(cleanup('SESSION_ENDED'));
    allocation.resolve();
    await started;
    await vi.waitFor(() => expect(f.store.discardStoppedRecording).toHaveBeenCalledTimes(1));
    expect(f.store.openRecordingSink).not.toHaveBeenCalled();
    expect(f.helperFactory).not.toHaveBeenCalled();
  });

  it('honors Cancel accepted while EOS is draining and never hands that output to storage', async () => {
    const f = fixture();
    await f.recorder.command('socket', start);
    await vi.waitFor(() => expect(f.store.captureReady).toHaveBeenCalledTimes(1));
    await f.recorder.command('socket', control('STOP'));
    await vi.waitFor(() => expect(f.helper.drain).toHaveBeenCalledTimes(1));
    await f.recorder.command('socket', control('CANCEL'));
    f.drain.resolve();
    await vi.waitFor(() => expect(f.store.discardStoppedRecording).toHaveBeenCalledTimes(1));
    expect(f.store.handoffClosedRecording).not.toHaveBeenCalled();
  });

  it('reads back a Stop whose DB acknowledgement was lost instead of deleting an unknown result', async () => {
    const f = fixture();
    await f.recorder.command('socket', start);
    await vi.waitFor(() => expect(f.store.captureReady).toHaveBeenCalledTimes(1));
    f.store.stopRecording.mockRejectedValueOnce(new Error('Lost acknowledgement'));
    vi.mocked(f.options.status).mockResolvedValue({
      ...identity,
      state: 'STOPPING',
      revision: 2,
      captureStartedAt: new Date().toISOString(),
      captureDeadlineAt: new Date().toISOString(),
      inputStoppedAt: new Date().toISOString(),
      cleanupPending: true,
    });
    await f.recorder.command('socket', control('STOP'));
    f.drain.resolve();
    await vi.waitFor(() =>
      expect(f.store.handoffClosedRecording).toHaveBeenCalledWith(
        expect.objectContaining(identity),
        2,
      ),
    );
    expect(f.store.discardStoppedRecording).not.toHaveBeenCalled();
  });

  function sourceFixture(f: ReturnType<typeof fixture>) {
    const listeners = new Map<string, () => void>();
    const consumer = {
      kind: 'video',
      rtpParameters: {},
      on: vi.fn((name: string, listener: () => void) => listeners.set(name, listener)),
      resume: vi.fn(async () => {}),
      requestKeyFrame: vi.fn(async () => {}),
    };
    const transport = {
      closed: false,
      close: vi.fn(() => {
        transport.closed = true;
      }),
      consume: vi.fn(async () => consumer),
      connect: vi.fn(async () => {}),
    };
    const router = { createPlainTransport: vi.fn(async () => transport), rtpCapabilities: {} };
    const source = {
      native: { id: 'native', closed: false, paused: false },
      callGeneration: 1,
      descriptor: {
        sourceId: randomUUID(),
        sourceGeneration: 1,
        sourceKind: 'CAMERA',
        ownerParticipantId: actorId,
      },
    };
    let present = true;
    vi.mocked(f.options.snapshot).mockImplementation(
      async () =>
        ({
          router,
          sources: present ? [source] : [],
          participants: [
            { participantId: actorId, displayName: 'Camera owner', callGeneration: 1 },
          ],
        }) as unknown as Awaited<ReturnType<typeof f.options.snapshot>>,
    );
    return {
      router,
      transport,
      consumer,
      listeners,
      revoke: () => {
        present = false;
      },
    };
  }

  it('does not resume an exported source when helper add ACK arrives after a scope revoke', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const source = sourceFixture(f);
    const add = deferred<{ rtpPort: number; rtcpPort: number }>();
    f.helper.add.mockImplementation(() => add.promise);
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(250);
    expect(f.helper.add).toHaveBeenCalledTimes(1);
    source.revoke();
    add.resolve({ rtpPort: 12345, rtcpPort: 12346 });
    await vi.advanceTimersByTimeAsync(1);
    expect(source.consumer.resume).not.toHaveBeenCalled();
    expect(source.transport.close).toHaveBeenCalled();
  });

  it('keeps one native output through unchanged snapshots and closes it before session end cut', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const source = sourceFixture(f);
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(2000);
    expect(source.router.createPlainTransport).toHaveBeenCalledTimes(1);
    expect(source.consumer.resume).toHaveBeenCalledTimes(1);
    f.helper.cut.mockImplementation(async () => {
      expect(source.transport.closed).toBe(true);
    });
    f.recorder.revoke(cleanup('SESSION_ENDED'));
    await vi.advanceTimersByTimeAsync(1);
    expect(f.helper.cut).toHaveBeenCalledTimes(1);
    expect(f.helper.remove).not.toHaveBeenCalled();
  });

  it('does not admit a PlainTransport returned after Stop won the pending native create', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const source = sourceFixture(f);
    const created = deferred<typeof source.transport>();
    source.router.createPlainTransport.mockImplementation(() => created.promise);
    await f.recorder.command('socket', start);
    await vi.advanceTimersByTimeAsync(250);
    await f.recorder.command('socket', control('STOP'));
    created.resolve(source.transport);
    await vi.advanceTimersByTimeAsync(1);
    expect(source.transport.closed).toBe(true);
    expect(source.transport.consume).not.toHaveBeenCalled();
  });

  it('replays the same Start without opening another writer/helper', async () => {
    const f = fixture();
    await f.recorder.command('socket', start);
    await f.recorder.command('socket', start);
    expect(f.store.reserveRecording).toHaveBeenCalledTimes(1);
    expect(f.helperFactory).toHaveBeenCalledTimes(1);
  });

  it('cuts input before drain and does not await slow finalization in Stop', async () => {
    const f = fixture();
    await f.recorder.command('socket', start);
    await vi.waitFor(() => expect(f.store.captureReady).toHaveBeenCalledTimes(1));
    await f.recorder.command('socket', control('STOP'));
    await vi.waitFor(() => expect(f.helper.drain).toHaveBeenCalledTimes(1));
    expect(f.helper.cut).toHaveBeenCalledTimes(1);
    expect(f.store.handoffClosedRecording).not.toHaveBeenCalled();
    f.drain.resolve();
    await vi.waitFor(() => expect(f.store.handoffClosedRecording).toHaveBeenCalledTimes(1));
    expect(f.sink.close).toHaveBeenCalledTimes(1);
    expect(f.store.stopRecording).toHaveBeenCalledWith(
      expect.objectContaining(identity),
      1,
      expect.any(Date),
    );
  });

  it('stops STARTING without waiting for capture-ready and discards a late callback', async () => {
    const f = fixture({ ready: deferred() });
    await f.recorder.command('socket', start);
    await f.recorder.command('socket', control('STOP'));
    f.ready.resolve();
    await vi.waitFor(() => expect(f.store.discardStoppedRecording).toHaveBeenCalledTimes(1));
    expect(f.store.captureReady).not.toHaveBeenCalled();
    expect(f.helper.drain).not.toHaveBeenCalled();
    expect(f.sink.cancel).toHaveBeenCalledTimes(1);
  });

  it('gates end ACK on helper cut but preserves recording across host transfer/disconnect', async () => {
    const f = fixture();
    await f.recorder.command('socket', start);
    await vi.waitFor(() => expect(f.store.captureReady).toHaveBeenCalledTimes(1));
    expect(f.recorder.revoke(cleanup('HOST_CHANGED'))).toBe(true);
    expect(f.recorder.revoke(cleanup('DISCONNECTED'))).toBe(true);
    expect(f.helper.cut).not.toHaveBeenCalled();
    const cut = deferred();
    f.helper.cut.mockImplementation(() => cut.promise);
    const end = cleanup('SESSION_ENDED');
    expect(f.recorder.revoke(end)).toBe(false);
    cut.resolve();
    await vi.waitFor(() => expect(f.recorder.revoke(end)).toBe(true));
  });

  it('cancels the same attempt when helper faults and never hands off invalid bytes', async () => {
    const f = fixture();
    await f.recorder.command('socket', start);
    await vi.waitFor(() => expect(f.store.captureReady).toHaveBeenCalledTimes(1));
    f.fault();
    await vi.waitFor(() => expect(f.store.discardStoppedRecording).toHaveBeenCalledTimes(1));
    expect(f.store.handoffClosedRecording).not.toHaveBeenCalled();
    expect(f.sink.cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps a process slot while M2 retains temporary bytes, even if recording is READY', async () => {
    const f = fixture();
    vi.mocked(f.options.processBusy).mockResolvedValue(true);
    await expect(f.recorder.command('socket', start)).rejects.toMatchObject({
      code: 'SERVER_BUSY',
    });
    expect(f.helperFactory).not.toHaveBeenCalled();
    expect(f.store.reserveRecording).not.toHaveBeenCalled();
  });

  it('does not honor an old host Stop after authority changes while awaiting the gate', async () => {
    const f = fixture();
    await f.recorder.command('socket', start);
    f.authorize.mockRejectedValueOnce(new Error('Not host'));
    await expect(f.recorder.command('old', control('STOP'))).rejects.toThrow('Not host');
    expect(f.helper.cut).not.toHaveBeenCalled();
  });

  it('rejects a stale attempt without cutting the current generation', async () => {
    const f = fixture();
    await f.recorder.command('socket', start);
    await expect(
      f.recorder.command('socket', { ...control('STOP'), generation: 2 }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.helper.cut).not.toHaveBeenCalled();
  });
});
