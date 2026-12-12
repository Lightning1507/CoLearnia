import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RecordingCommand, RecordingStatus, SessionProjection } from '@colearnia/contracts';
import type { SessionProjectionState } from './sessionProjectionRuntime';
import {
  roomCursor,
  roomProjection,
  memberId,
} from '../../../../test/browser/room-management/fixtures';
import { RecordingRuntime } from './recordingRuntime';

const lifetimes: AbortController[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-11T02:00:00Z'));
});
afterEach(() => {
  for (const abort of lifetimes.splice(0)) abort.abort();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const status = (patch: Partial<RecordingStatus> = {}): RecordingStatus => ({
  recordingId: 'a'.repeat(24),
  attemptId: '10000000-0000-4000-8000-000000000004',
  generation: 1,
  revision: 1,
  state: 'RECORDING',
  captureStartedAt: '2026-12-11T02:00:00.000Z',
  captureDeadlineAt: '2026-12-11T05:00:00.000Z',
  inputStoppedAt: null,
  cleanupPending: true,
  ...patch,
});
function completed(input: RecordingCommand, result: RecordingStatus | null) {
  return {
    requestId: input.requestId,
    data: { status: 'completed', result, serverTime: new Date().toISOString() },
  };
}
async function fixture(
  initial: SessionProjection = roomProjection,
  remote: RecordingStatus | null = null,
) {
  let snapshot: SessionProjectionState = {
    status: 'ready',
    projection: initial,
    cursor: roomCursor(initial),
  };
  const listeners = new Set<() => void>();
  const projection = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const command = vi.fn(async (input: RecordingCommand): Promise<unknown> =>
    completed(input, remote),
  );
  const abort = new AbortController();
  lifetimes.push(abort);
  const runtime = new RecordingRuntime(projection, command, abort.signal);
  await runtime.refresh();
  return {
    runtime,
    command,
    abort,
    listeners,
    change(view: SessionProjection | null, phase: SessionProjectionState['status'] = 'ready') {
      snapshot = { status: phase, projection: view, cursor: view ? roomCursor(view) : null };
      for (const listener of listeners) listener();
    },
  };
}
it('reads status on join, and only the current host can start/stop with exact recording identity', async () => {
  const f = await fixture();
  expect(f.runtime.getSnapshot()).toMatchObject({
    phase: 'ready',
    synchronized: true,
    canControl: true,
  });
  f.command.mockImplementation(async (input) =>
    completed(input, status({ state: input.action === 'START' ? 'STARTING' : 'STOPPING' })),
  );
  await f.runtime.run('START');
  await f.runtime.run('STOP');
  const stop = f.command.mock.calls.find(([input]) => input.action === 'STOP')![0];
  expect(stop).toMatchObject({
    recordingId: 'a'.repeat(24),
    attemptId: status().attemptId,
    generation: 1,
    sessionId: initialId(),
    epoch: roomProjection.epoch,
  });
  expect(f.runtime.getSnapshot()).toMatchObject({
    phase: 'ready',
    recording: { state: 'STOPPING', cleanupPending: true },
  });
  await f.runtime.run('START');
  expect(f.command.mock.calls.filter(([i]) => i.action === 'START')).toHaveLength(1);
  const member = await fixture(
    {
      ...roomProjection,
      viewer: { ...roomProjection.viewer, role: 'MEMBER', participantId: memberId },
    },
    status(),
  );
  await member.runtime.run('STOP');
  expect(member.command.mock.calls.every(([i]) => i.action === 'STATUS')).toBe(true);
});
function initialId() {
  return roomProjection.sessionId;
}
it('recovers an undelivered Start after host transfer/restore using an authoritative operation fence', async () => {
  const f = await fixture();
  f.command.mockRejectedValueOnce(new Error('request never reached server'));
  await f.runtime.run('START');
  const original = f.command.mock.calls.at(-1)![0];
  f.command.mockImplementation(async (input) =>
    String(input.action) === 'RESOLVE_START'
      ? {
          requestId: input.requestId,
          data: {
            status: 'completed',
            result: {
              state: 'START_RESOLVED',
              sessionId: input.sessionId,
              epoch: input.epoch,
              startRequestId: original.requestId,
              outcome: 'FENCED',
              recording: null,
            },
          },
        }
      : input.action === 'START' && input.expectedPolicyRevision !== 3
        ? { requestId: input.requestId, error: { code: 'CONFLICT', message: 'stale' } }
        : completed(input, null),
  );
  f.change({
    ...roomProjection,
    policyRevision: 2,
    hostParticipantId: memberId,
    viewer: { ...roomProjection.viewer, role: 'MEMBER' },
  });
  await f.runtime.refresh();
  f.change({ ...roomProjection, policyRevision: 3 });
  await f.runtime.refresh();
  await f.runtime.retry();
  await f.runtime.refresh();
  expect(f.runtime.getSnapshot()).toMatchObject({
    phase: 'ready',
    canControl: true,
    synchronized: true,
  });
  await f.runtime.run('START');
  const starts = f.command.mock.calls.filter(([i]) => i.action === 'START');
  expect(starts).toHaveLength(2);
  expect(starts[1]![0].expectedPolicyRevision).toBe(3);
  expect(starts[1]![0].requestId).not.toBe(original.requestId);
});
it('never mints a new Start on lost ACK, and resolves the exact original operation', async () => {
  const f = await fixture();
  f.command.mockRejectedValueOnce(new Error('ACK lost'));
  await f.runtime.run('START');
  expect(f.runtime.getSnapshot().phase).toBe('unknown');
  await f.runtime.run('START');
  await f.runtime.refresh(); // null STATUS cannot prove that the start was rejected.
  expect(f.runtime.getSnapshot().phase).toBe('unknown');
  const original = f.command.mock.calls.find(([input]) => input.action === 'START')![0];
  f.command.mockImplementation(async (input) =>
    input.action === 'STATUS'
      ? completed(input, status({ state: 'STARTING', revision: 0 }))
      : {
          requestId: input.requestId,
          data: {
            status: 'completed',
            result: {
              state: 'START_RESOLVED',
              sessionId: input.sessionId,
              epoch: input.epoch,
              startRequestId: original.requestId,
              outcome: 'FOUND',
              recording: status({ state: 'STARTING', revision: 0 }),
            },
          },
        },
  );
  await f.runtime.retry();
  await f.runtime.refresh();
  const starts = f.command.mock.calls.filter(([i]) => i.action === 'START');
  expect(starts).toHaveLength(1);
  expect(
    f.command.mock.calls.filter(([i]) => i.action === 'RESOLVE_START').at(-1)![0],
  ).toMatchObject({
    action: 'RESOLVE_START',
    startRequestId: original.requestId,
  });
  expect(f.runtime.getSnapshot()).toMatchObject({
    phase: 'ready',
    recording: { state: 'STARTING' },
  });
});
it('finds the committed operation after policy changes without creating another recording', async () => {
  const f = await fixture();
  f.command.mockRejectedValueOnce(new Error('commit ACK lost'));
  await f.runtime.run('START');
  const original = f.command.mock.calls.at(-1)![0];
  f.command.mockImplementation(async (input) =>
    input.action === 'STATUS'
      ? completed(input, status())
      : {
          requestId: input.requestId,
          data: {
            status: 'completed',
            result: {
              state: 'START_RESOLVED',
              sessionId: input.sessionId,
              epoch: input.epoch,
              startRequestId: original.requestId,
              outcome: 'FOUND',
              recording: status(),
            },
          },
        },
  );
  f.change({ ...roomProjection, policyRevision: 3 });
  await f.runtime.refresh();
  await f.runtime.refresh();
  expect(f.runtime.getSnapshot()).toMatchObject({
    phase: 'ready',
    recording: { recordingId: status().recordingId },
  });
  await f.runtime.run('START');
  expect(f.command.mock.calls.filter(([i]) => i.action === 'START')).toHaveLength(1);
  expect(
    f.command.mock.calls.filter(([i]) => i.action === 'RESOLVE_START').at(-1)![0],
  ).toMatchObject({
    action: 'RESOLVE_START',
    expectedPolicyRevision: 3,
    startRequestId: original.requestId,
  });
});
it('keeps Start locked while its exact operation is pending, and rejects resolution for another key', async () => {
  const f = await fixture();
  f.command.mockRejectedValueOnce(new Error('lost'));
  await f.runtime.run('START');
  const original = f.command.mock.calls.at(-1)![0];
  f.command.mockImplementation(async (input) => ({
    requestId: input.requestId,
    data: {
      status: 'completed',
      result: {
        state: 'START_RESOLVED',
        sessionId: input.sessionId,
        epoch: input.epoch,
        startRequestId: original.requestId,
        outcome: 'PENDING',
        recording: null,
      },
    },
  }));
  await f.runtime.retry();
  expect(f.runtime.getSnapshot().phase).toBe('unknown');
  await f.runtime.run('START');
  expect(f.command.mock.calls.filter(([i]) => i.action === 'START')).toHaveLength(1);
  f.command.mockImplementationOnce(async (input) => ({
    requestId: input.requestId,
    data: {
      status: 'completed',
      result: {
        state: 'START_RESOLVED',
        sessionId: input.sessionId,
        epoch: input.epoch,
        startRequestId: crypto.randomUUID(),
        outcome: 'FENCED',
        recording: null,
      },
    },
  }));
  await f.runtime.retry();
  expect(f.runtime.getSnapshot()).toMatchObject({ phase: 'unknown', synchronized: false });
});
it('ignores a fenced resolution delivered after this generation has been disposed', async () => {
  const f = await fixture();
  f.command.mockRejectedValueOnce(new Error('lost'));
  await f.runtime.run('START');
  const original = f.command.mock.calls.at(-1)![0];
  let resolve!: (value: unknown) => void;
  f.command.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const retry = f.runtime.retry();
  await Promise.resolve();
  const read = f.command.mock.calls.at(-1)![0];
  f.abort.abort();
  const next = await fixture(
    { ...roomProjection, viewer: { ...roomProjection.viewer, callGeneration: 2 } },
    status({ generation: 2 }),
  );
  resolve({
    requestId: read.requestId,
    data: {
      status: 'completed',
      result: {
        state: 'START_RESOLVED',
        sessionId: original.sessionId,
        epoch: original.epoch,
        startRequestId: original.requestId,
        outcome: 'FENCED',
        recording: null,
      },
    },
  });
  await retry;
  expect(f.runtime.getSnapshot().phase).toBe('closed');
  expect(next.runtime.getSnapshot().recording?.generation).toBe(2);
});
it('retains an ambiguous dependency-error Start and its identity through subsequent busy replies', async () => {
  const f = await fixture();
  f.command.mockImplementationOnce(async (input) => ({
    requestId: input.requestId,
    error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'unknown commit' },
  }));
  await f.runtime.run('START');
  f.command.mockImplementationOnce(async (input) => ({
    requestId: input.requestId,
    error: { code: 'SERVER_BUSY', message: 'busy' },
  }));
  await f.runtime.retry();
  await f.runtime.run('START');
  expect(f.runtime.getSnapshot().phase).toBe('unknown');
  const starts = f.command.mock.calls.filter(([i]) => i.action === 'START');
  expect(starts).toHaveLength(1);
  expect(f.command.mock.calls.at(-1)![0]).toMatchObject({
    action: 'RESOLVE_START',
    startRequestId: starts[0]![0].requestId,
  });
});
it('rejects a Stop ACK for a different recording attempt', async () => {
  const f = await fixture(roomProjection, status());
  f.command.mockImplementationOnce(async (input) =>
    completed(input, status({ recordingId: 'b'.repeat(24), state: 'STOPPING' })),
  );
  await f.runtime.run('STOP');
  expect(f.runtime.getSnapshot()).toMatchObject({
    phase: 'unknown',
    recording: { recordingId: 'a'.repeat(24) },
  });
});
it('does not let a late row for the previous recording resolve an uncertain new Start', async () => {
  const previous = status({ state: 'READY', cleanupPending: false });
  const f = await fixture(roomProjection, previous);
  f.command.mockRejectedValueOnce(new Error('lost'));
  await f.runtime.run('START');
  await f.runtime.refresh();
  expect(f.runtime.getSnapshot().phase).toBe('unknown');
  await f.runtime.run('START');
  expect(f.command.mock.calls.filter(([i]) => i.action === 'START')).toHaveLength(1);
});
it('shows START_UNCERTAIN without inventing capture or recording identity', async () => {
  const f = await fixture();
  f.command.mockImplementation(async (input) => ({
    requestId: input.requestId,
    data: {
      status: 'pending',
      result: {
        state: 'START_UNCERTAIN',
        sessionId: input.sessionId,
        epoch: input.epoch,
        startRequestId: input.requestId,
        cleanupPending: true,
      },
    },
  }));
  await f.runtime.run('START');
  expect(f.runtime.getSnapshot()).toMatchObject({
    phase: 'unknown',
    recording: null,
    deadline: null,
    pending: { state: 'START_UNCERTAIN' },
  });
  await f.runtime.run('START');
  expect(f.command.mock.calls.filter(([i]) => i.action === 'START')).toHaveLength(1);
});
it('blocks Start until terminal temporary cleanup is confirmed, without treating completed cleanupPending as a pending command', async () => {
  const f = await fixture(roomProjection, status({ state: 'FAILED' }));
  await f.runtime.run('START');
  expect(f.runtime.getSnapshot().phase).toBe('ready');
  expect(f.command).toHaveBeenCalledTimes(1);
  f.command.mockImplementation(async (input) =>
    completed(input, status({ state: 'FAILED', cleanupPending: false, revision: 3 })),
  );
  await f.runtime.refresh();
  await f.runtime.run('START');
  expect(f.command.mock.calls.some(([i]) => i.action === 'START')).toBe(true);
});
it('retains the server capture deadline across host transfer, scope changes and display expiration without issuing Stop/Start', async () => {
  const f = await fixture(roomProjection, status());
  const until = f.runtime.getSnapshot().deadline!;
  await vi.advanceTimersByTimeAsync(5000);
  f.change({
    ...roomProjection,
    policyRevision: 2,
    viewer: {
      ...roomProjection.viewer,
      role: 'MEMBER',
      scope: { type: 'GROUP', mode: 'DISCUSSION', groupId: '10000000-0000-4000-8000-000000000009' },
    },
    hostParticipantId: memberId,
  });
  await f.runtime.refresh();
  expect(f.runtime.getSnapshot().deadline!).toBeLessThanOrEqual(until);
  expect(f.runtime.getSnapshot().recording?.captureDeadlineAt).toBe(status().captureDeadlineAt);
  await vi.advanceTimersByTimeAsync(10_800_000);
  expect(f.runtime.getSnapshot().recording?.state).toBe('RECORDING'); // Still wait for server stop.
  expect(f.command.mock.calls.every(([i]) => i.action === 'STATUS')).toBe(true);
});
it('ignores an old ACK across resync/host loss and reads status instead of replaying control', async () => {
  const f = await fixture();
  let resolve!: (packet: unknown) => void;
  f.command.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const start = f.runtime.run('START');
  await Promise.resolve();
  const input = f.command.mock.calls.at(-1)![0];
  f.change(null, 'syncing');
  f.change({
    ...roomProjection,
    policyRevision: 2,
    hostParticipantId: memberId,
    viewer: { ...roomProjection.viewer, role: 'MEMBER' },
  });
  resolve(completed(input, status()));
  await start;
  await f.runtime.refresh();
  expect(f.runtime.getSnapshot()).toMatchObject({ canControl: false, recording: null });
  await f.runtime.retry();
  expect(f.command.mock.calls.filter(([i]) => i.action === 'START')).toHaveLength(1);
});
it('ignores lower revisions and invalid ACKs, disables mutation until an authoritative refresh', async () => {
  const f = await fixture(roomProjection, status({ revision: 4 }));
  f.command.mockImplementationOnce(async (input) => completed(input, status({ revision: 2 })));
  await f.runtime.refresh();
  expect(f.runtime.getSnapshot()).toMatchObject({
    phase: 'error',
    synchronized: false,
    recording: { revision: 4 },
  });
  await f.runtime.run('STOP');
  expect(f.command.mock.calls.every(([i]) => i.action === 'STATUS')).toBe(true);
  f.command.mockResolvedValueOnce({
    requestId: crypto.randomUUID(),
    data: { status: 'completed', result: null },
  });
  await f.runtime.refresh();
  expect(f.runtime.getSnapshot().synchronized).toBe(false);
});
it('bounds status polling with backoff and closes timers/listeners without mutating the server', async () => {
  const f = await fixture();
  f.command.mockRejectedValue(new Error('offline'));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(f.command.mock.calls.length).toBeLessThan(10);
  f.abort.abort();
  expect(f.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  const calls = f.command.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.command).toHaveBeenCalledTimes(calls);
  expect(f.runtime.getSnapshot().phase).toBe('closed');
});
it('does not let a late stop result replace a new generation after abort', async () => {
  const f = await fixture(roomProjection, status());
  let resolve!: (packet: unknown) => void;
  f.command.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const stop = f.runtime.run('STOP');
  await Promise.resolve();
  const input = f.command.mock.calls.at(-1)![0];
  f.abort.abort();
  const next = await fixture(
    { ...roomProjection, viewer: { ...roomProjection.viewer, callGeneration: 2 } },
    status({ recordingId: 'b'.repeat(24), generation: 2 }),
  );
  resolve(completed(input, status({ state: 'STOPPING' })));
  await stop;
  expect(next.runtime.getSnapshot().recording?.recordingId).toBe('b'.repeat(24));
  expect(f.runtime.getSnapshot().phase).toBe('closed');
});
