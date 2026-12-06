import { afterEach, expect, it, vi } from 'vitest';
import type { SessionProjection, SessionProjectionCursor } from '@colearnia/contracts';
import { DeviceMedia } from './deviceMedia';
import { DiscussionRuntime } from './discussionRuntime';
import { activityMediaControls, bindActivityMediaTransitions } from './activityMedia';
import type { SessionProjectionState } from './sessionProjectionRuntime';

const id = () => crypto.randomUUID();
function fixture(duration = 60_000) {
  const roundId = id(),
    a = id(),
    b = id();
  let cursor: SessionProjectionCursor = {
    sessionId: '1'.repeat(24),
    epoch: id(),
    participantId: '2'.repeat(24),
    callGeneration: 1,
    audienceEpoch: 0,
    projectionSequence: 0,
    policyRevision: 0,
    scope: { type: 'MAIN' },
  };
  let view: SessionProjection = {
    sessionId: cursor.sessionId,
    epoch: cursor.epoch,
    policyRevision: 0,
    phase: 'ACTIVITY',
    hostParticipantId: cursor.participantId,
    round: { roundId, deadline: new Date(Date.now() + duration).toISOString() },
    hostControl: { helpingGroupId: null, announcement: null },
    viewer: { ...cursor, role: 'HOST', scope: { type: 'MAIN' } },
    participants: [],
    groups: [a, b].map((groupId) => ({
      groupId,
      name: groupId,
      mode: 'ACTIVITY',
      memberCount: 1,
      canJoin: false,
    })),
    permissions: {
      publishMic: true,
      publishCamera: true,
      publishScreen: true,
      readBoard: true,
      drawBoard: true,
      freezeBoard: false,
    },
  };
  const listeners = new Set<() => void>();
  const abort = new AbortController();
  let binding: { cursor: SessionProjectionCursor; projection: SessionProjection } | null = {
    cursor,
    projection: view,
  };
  let deadline = performance.now() + duration;
  const projection = {
    getMediaBinding: () => binding,
    getSnapshot: (): SessionProjectionState =>
      binding
        ? { status: 'ready', cursor: binding.cursor, projection: binding.projection }
        : { status: 'syncing', cursor: null, projection: null },
    getActivityDeadline: () => deadline,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    resync: vi.fn(),
  };
  const track = Object.assign(new EventTarget(), {
    kind: 'audio',
    enabled: true,
    readyState: 'live',
    stop: vi.fn(),
  }) as unknown as MediaStreamTrack;
  const capture = vi.fn(async () => ({ getTracks: () => [track] }) as MediaStream);
  const close = vi.fn(async () => {});
  const publish = vi.fn<ConstructorParameters<typeof DeviceMedia>[1]>(async () => ({ close }));
  const devices = new DeviceMedia(capture, publish);
  devices.updateContext(cursor);
  const transitions = bindActivityMediaTransitions(projection, devices, abort.signal);
  projection.subscribe(() =>
    devices.updateContext(binding?.cursor ?? null, false, transitions.getMicrophoneToken()),
  );
  const command = vi.fn<ConstructorParameters<typeof DiscussionRuntime>[1]>();
  const runtime = new DiscussionRuntime(projection, command, abort.signal, transitions.prepare);
  const controls = activityMediaControls(runtime);
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const move = (scope: SessionProjectionCursor['scope'], host = true) => {
    cursor = {
      ...cursor,
      scope,
      audienceEpoch: cursor.audienceEpoch + 1,
      policyRevision: cursor.policyRevision + 1,
      projectionSequence: cursor.projectionSequence + 1,
    };
    view = {
      ...view,
      policyRevision: cursor.policyRevision,
      hostParticipantId: host ? cursor.participantId : '3'.repeat(24),
      viewer: {
        ...view.viewer,
        role: host ? 'HOST' : 'MEMBER',
        audienceEpoch: cursor.audienceEpoch,
        scope: scope.type === 'MAIN' ? scope : { ...scope, mode: 'ACTIVITY', ...view.round! },
      },
      hostControl: {
        helpingGroupId: host && scope.type === 'GROUP' ? scope.groupId : null,
        announcement: null,
      },
    };
    binding = { cursor, projection: view };
    notify();
  };
  const ack = (requestId: string, pending = false, microphone = 'preserve') => ({
    requestId,
    data: {
      status: pending ? 'pending' : 'completed',
      result: {
        policyRevision: cursor.policyRevision,
        callGeneration: cursor.callGeneration,
        audienceEpoch: cursor.audienceEpoch,
        scope: pending ? null : cursor.scope,
        cleanupPending: true,
        microphone,
        announcement: null,
      },
    },
  });
  const dispose = () => {
    abort.abort();
    devices.dispose();
  };
  return {
    a,
    b,
    roundId,
    devices,
    track,
    capture,
    publish,
    close,
    command,
    controls,
    projection,
    reenterDevices: () =>
      devices.subscribe(() =>
        devices.updateContext(binding?.cursor ?? null, false, transitions.getMicrophoneToken()),
      ),
    move,
    ack,
    dispose,
    expire: () => {
      deadline = performance.now();
      binding = null;
      notify();
    },
    disconnect: () => {
      binding = null;
      devices.updateContext(null);
      notify();
    },
  };
}
afterEach(() => vi.useRealTimers());

it('reserves the help token before a synchronous device/media subscriber re-enters context update', async () => {
  const f = fixture();
  const unsubscribe = f.reenterDevices();
  try {
    await f.devices.start('microphone');
    f.command.mockImplementation(async (_, input) => {
      expect(f.track.enabled).toBe(false);
      expect(f.track.stop).not.toHaveBeenCalled();
      f.move({ type: 'GROUP', groupId: f.a });
      return f.ack(input.requestId);
    });
    await f.controls.enterHelp(f.a);
    await vi.waitFor(() => expect(f.devices.getSnapshot().microphone.phase).toBe('on'));
    expect(f.capture).toHaveBeenCalledOnce();
    expect(f.track.stop).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
    f.dispose();
  }
});

it('moves an explicitly enabled host mic MAIN → help A → B → MAIN using one capture and accepted grants', async () => {
  const f = fixture();
  try {
    await f.devices.start('microphone');
    f.command.mockImplementation(async (event, input) => {
      expect(f.track.enabled).toBe(false);
      f.move(
        event === 'host.help.leave'
          ? { type: 'MAIN' }
          : {
              type: 'GROUP',
              groupId: String('groupId' in input.payload ? input.payload.groupId : ''),
            },
      );
      // Projection alone cannot enable the retained microphone.
      expect(f.track.enabled).toBe(false);
      return f.ack(input.requestId);
    });
    for (const action of [
      () => f.controls.enterHelp(f.a),
      () => f.controls.enterHelp(f.b),
      () => f.controls.leaveHelp(),
    ]) {
      await action();
      await vi.waitFor(() => expect(f.devices.getSnapshot().microphone.phase).toBe('on'));
      expect(f.controls.getSnapshot().phase).toBe('idle'); // completed + cleanupPending
    }
    expect(f.capture).toHaveBeenCalledOnce();
    expect(f.publish.mock.calls.map((call) => call[1].scope)).toEqual([
      { type: 'MAIN' },
      { type: 'GROUP', groupId: f.a },
      { type: 'GROUP', groupId: f.b },
      { type: 'MAIN' },
    ]);
  } finally {
    f.dispose();
  }
});

it.each(['expiry', 'disconnect', 'role', 'mute'] as const)(
  'does not revive capture after %s while a help ACK is late',
  async (reason) => {
    const f = fixture();
    try {
      await f.devices.start('microphone');
      let resolve!: (value: unknown) => void;
      f.command.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      const job = f.controls.enterHelp(f.a);
      f.move({ type: 'GROUP', groupId: f.a });
      if (reason === 'expiry') f.expire();
      if (reason === 'disconnect') f.disconnect();
      if (reason === 'role') f.move({ type: 'MAIN' }, false);
      if (reason === 'mute') await f.devices.stop('microphone');
      resolve(f.ack(f.command.mock.calls[0]![1].requestId));
      await job;
      await Promise.resolve();
      expect(f.publish).toHaveBeenCalledOnce();
      expect(f.track.enabled).toBe(false);
      expect(f.track.stop).toHaveBeenCalled();
    } finally {
      f.dispose();
    }
  },
);

it('keeps one help intent across pending/uncertain ACKs, and never opens a mic that was off', async () => {
  const f = fixture();
  try {
    f.command
      .mockRejectedValueOnce(new Error('lost'))
      .mockImplementationOnce(async (_, input) => f.ack(input.requestId, true))
      .mockImplementationOnce(async (_, input) => {
        f.move({ type: 'GROUP', groupId: f.a });
        return f.ack(input.requestId);
      });
    await f.controls.enterHelp(f.a);
    await f.controls.join(f.roundId, f.b);
    expect(f.command).toHaveBeenCalledOnce();
    await f.controls.retry();
    expect(f.controls.getSnapshot().phase).toBe('pending');
    await f.controls.retry();
    expect(f.command.mock.calls[0]).toEqual(f.command.mock.calls[2]);
    expect(f.capture).not.toHaveBeenCalled();
    expect(f.controls.getSnapshot().phase).toBe('idle');
  } finally {
    f.dispose();
  }
});

it('waits for the old mic publication to close even after a completed destination grant', async () => {
  const f = fixture();
  let release!: () => void;
  const closed = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    f.close.mockReturnValueOnce(closed);
    await f.devices.start('microphone');
    f.command.mockImplementationOnce(async (_, input) => {
      f.move({ type: 'GROUP', groupId: f.a });
      return f.ack(input.requestId);
    });
    await f.controls.enterHelp(f.a);
    expect(f.track.enabled).toBe(false);
    expect(f.publish).toHaveBeenCalledOnce();
    release();
    await vi.waitFor(() => expect(f.devices.getSnapshot().microphone.phase).toBe('on'));
    expect(f.publish).toHaveBeenCalledTimes(2);
    expect(f.capture).toHaveBeenCalledOnce();
  } finally {
    release();
    f.dispose();
  }
});

it('does not preserve a host mic when the completed ACK requires pause', async () => {
  const f = fixture();
  try {
    await f.devices.start('microphone');
    f.command.mockImplementationOnce(async (_, input) => {
      f.move({ type: 'GROUP', groupId: f.a });
      return f.ack(input.requestId, false, 'pause');
    });
    await f.controls.enterHelp(f.a);
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(f.publish).toHaveBeenCalledOnce();
  } finally {
    f.dispose();
  }
});

it('keeps the current publication when enterHelp selects the group already being helped', async () => {
  const f = fixture();
  try {
    f.move({ type: 'GROUP', groupId: f.a });
    await f.devices.start('microphone');
    f.command.mockImplementationOnce(async (_, input) => ({
      requestId: input.requestId,
      error: { code: 'CONFLICT', message: 'Already in this group' },
    }));
    await f.controls.enterHelp(f.a);
    expect(f.devices.getSnapshot().microphone.phase).toBe('on');
    expect(f.track.enabled).toBe(true);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.track.stop).not.toHaveBeenCalled();
    expect(f.publish).toHaveBeenCalledOnce();
    expect(f.capture).toHaveBeenCalledOnce();
  } finally {
    f.dispose();
  }
});

it('does not enable a late leaveHelp publication after the round deadline, even with accepted MAIN', async () => {
  vi.useFakeTimers();
  const f = fixture(1000);
  let complete!: (publication: { close(): Promise<void> }) => void;
  const lateClose = vi.fn(async () => {});
  try {
    f.move({ type: 'GROUP', groupId: f.a });
    await f.devices.start('microphone');
    f.publish.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    f.command.mockImplementationOnce(async (_, input) => {
      f.move({ type: 'MAIN' });
      return f.ack(input.requestId);
    });
    await f.controls.leaveHelp();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.publish).toHaveBeenCalledTimes(2);
    expect(f.track.enabled).toBe(false);
    await vi.advanceTimersByTimeAsync(1001);
    expect(f.track.stop).toHaveBeenCalled();
    complete({ close: lateClose });
    await vi.advanceTimersByTimeAsync(0);
    expect(lateClose).toHaveBeenCalledOnce();
    expect(f.track.enabled).toBe(false);
    expect(f.devices.getSnapshot().microphone.phase).toBe('off');
    expect(f.capture).toHaveBeenCalledOnce();
  } finally {
    f.dispose();
  }
});

it('bounds a held mic by the activity deadline even without another projection event', async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.devices.start('microphone');
    f.command.mockImplementation(() => new Promise(() => {}));
    void f.controls.enterHelp(f.a);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(f.publish).toHaveBeenCalledOnce();
  } finally {
    f.dispose();
  }
});

it('stops an overdue leaveHelp capture before awaiting publication close when the timer has not run', async () => {
  vi.useFakeTimers();
  const f = fixture(1000);
  let complete!: (publication: { close(): Promise<void> }) => void;
  let releaseClose!: () => void;
  const closing = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const lateClose = vi.fn(() => closing);
  try {
    f.move({ type: 'GROUP', groupId: f.a });
    await f.devices.start('microphone');
    f.publish.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    f.command.mockImplementationOnce(async (_, input) => {
      f.move({ type: 'MAIN' });
      return f.ack(input.requestId);
    });
    await f.controls.leaveHelp();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.publish).toHaveBeenCalledTimes(2);
    // Elapsed monotonic time without dispatching the timeout callback.
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 1001);
    complete({ close: lateClose });
    await Promise.resolve();
    await Promise.resolve();
    expect(lateClose).toHaveBeenCalledOnce();
    expect(f.track.enabled).toBe(false);
    expect(f.track.stop).toHaveBeenCalled(); // close is deliberately still pending
    await vi.advanceTimersByTimeAsync(1001);
    expect(f.track.stop).toHaveBeenCalled();
    expect(f.capture).toHaveBeenCalledOnce();
    releaseClose();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.devices.getSnapshot().microphone.phase).toBe('off');
  } finally {
    releaseClose();
    await vi.advanceTimersByTimeAsync(0);
    f.dispose();
    vi.restoreAllMocks();
  }
});
