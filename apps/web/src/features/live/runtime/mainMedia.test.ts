import { expect, it, vi } from 'vitest';
import type { SessionProjection, SessionProjectionCursor } from '@colearnia/contracts';
import { DeviceMedia } from './deviceMedia';
import { initializeMainMedia } from './mainMedia';
import { SessionProjectionRuntime } from './sessionProjectionRuntime';
import type { SessionResyncPort } from './sessionProjectionRuntime';
import { context } from '../../../../test/browser/camera-tiles/fixtures';

const ports = vi.hoisted(() => ({
  devices: undefined as unknown as DeviceMedia,
  load: vi.fn(async (device: { loaded: boolean }) => {
    device.loaded = true;
  }),
  ice: vi.fn(async () => []),
  pickerContext: vi.fn(),
  pickerDispose: vi.fn(),
}));
vi.mock('mediasoup-client', () => ({
  Device: class {
    loaded = false;
  },
}));
vi.mock('./mediaBootstrap', () => ({
  bindMediaBootstrapSocket: () => ({
    loadDevice: ports.load,
    getIceServers: ports.ice,
    maintainIceServers: () => () => {},
  }),
}));
vi.mock('./mediaSourceSocket', () => ({ bindMediaSourceSocket: () => () => {} }));
vi.mock('./deviceMediaSocket', () => ({
  createDeviceMediaSocket: () => ({ devices: ports.devices, produce: vi.fn() }),
}));
vi.mock('./screenShareSocket', () => ({
  bindScreenShareSocket: () => ({
    getStream: () => undefined,
    updateContext: ports.pickerContext,
    subscribe: () => () => {},
    dispose: ports.pickerDispose,
  }),
}));
vi.mock('./mainConnection', async (original) => ({
  ...(await original<typeof import('./mainConnection')>()),
  mainCommand: async (_socket: unknown, _event: unknown, input: { requestId: string }) => ({
    requestId: input.requestId,
    data: {
      status: 'completed',
      result: { groupId: crypto.randomUUID(), policyRevision: 1, cleanupPending: false },
    },
  }),
}));

function fixture(initial = context) {
  const tracks = ['audio', 'video'].map((kind) =>
    Object.assign(new EventTarget(), {
      kind,
      enabled: true,
      readyState: 'live',
      stop: vi.fn(),
    }),
  );
  ports.devices = new DeviceMedia(
    async (constraints) =>
      ({
        getTracks: () => [tracks[constraints.audio ? 0 : 1]],
      }) as unknown as MediaStream,
    async () => ({ close: async () => {} }),
  );
  const abort = new AbortController();
  const media = {
    updateContext: vi.fn(),
    getSnapshot: () => undefined,
    getScreenTrack: () => undefined,
    subscribeCameras: () => () => {},
    getCameraSnapshot: () => ({ synchronized: false }),
  };
  const projection = new SessionProjectionRuntime(context, abort.signal, media, vi.fn());
  const requests: {
    input: Parameters<SessionResyncPort>[0];
    receive: Parameters<SessionResyncPort>[1];
  }[] = [];
  projection.bindResync((input, receive) => {
    requests.push({ input, receive });
  });
  const body = (cursor: SessionProjectionCursor): SessionProjection => ({
    sessionId: cursor.sessionId,
    epoch: cursor.epoch,
    policyRevision: cursor.policyRevision,
    phase: 'GUIDANCE',
    hostParticipantId: cursor.participantId,
    viewer: {
      participantId: cursor.participantId,
      callGeneration: cursor.callGeneration,
      audienceEpoch: cursor.audienceEpoch,
      role: 'HOST',
      scope: cursor.scope.type === 'MAIN' ? cursor.scope : { ...cursor.scope, mode: 'DISCUSSION' },
    },
    participants: [{ participantId: cursor.participantId, role: 'HOST', displayName: 'Host' }],
    groups: [],
    permissions: {
      publishMic: true,
      publishCamera: true,
      publishScreen: cursor.scope.type === 'MAIN',
      readBoard: true,
      drawBoard: true,
      freezeBoard: false,
    },
  });
  const complete = (cursor = initial) => {
    const request = requests.at(-1)!;
    const snapshotId = crypto.randomUUID();
    request.receive.acceptPart({
      event: 'session.snapshot',
      ...cursor,
      requestId: request.input.requestId,
      snapshotId,
      partIndex: 0,
      partCount: 1,
      fragment: JSON.stringify(body(cursor)),
    });
    request.receive.acceptAck({
      requestId: request.input.requestId,
      data: { status: 'completed', result: { snapshotId, partCount: 1 } },
    });
  };
  const transition = (
    scope: SessionProjectionCursor['scope'] = { type: 'GROUP', groupId: crypto.randomUUID() },
  ) => {
    const previous = projection.getMediaBinding()!.cursor;
    const cursor = {
      ...previous,
      audienceEpoch: previous.audienceEpoch + 1,
      projectionSequence: previous.projectionSequence + 1,
      policyRevision: previous.policyRevision + 1,
      scope,
    };
    projection.acceptEvent({
      event: 'participant.scopeChanged',
      ...cursor,
      projection: body(cursor),
    });
    return cursor;
  };
  complete();
  expect(projection.getSnapshot().status).toBe('ready');
  const start = () =>
    initializeMainMedia({
      identity: context,
      socket: {} as never,
      signal: abort.signal,
      projection,
      media: media as never,
      preferences: {} as never,
      onView: vi.fn(),
      onError: vi.fn(),
    });
  return { start, projection, complete, transition, tracks, abort };
}

it('preserves active MAIN devices and picker through a create ACK metadata resync, but fences a new audience immediately', async () => {
  const f = fixture();
  const resources = await f.start();
  try {
    await resources.devices.start('camera');
    await resources.devices.start('microphone');
    const binding = f.projection.getMediaBinding();
    await resources.discussion.run('discussion.create', {
      name: 'A',
      purpose: 'Study',
      rosterParticipantIds: [context.participantId],
    });
    expect(f.projection.getSnapshot().status).toBe('syncing');
    expect(f.projection.getMediaBinding()).toBe(binding);
    expect(ports.pickerContext.mock.calls.every(([value]) => value !== null)).toBe(true);
    for (const track of f.tracks) expect(track.stop).not.toHaveBeenCalled();
    f.complete();
    expect(resources.devices.getSnapshot().camera.phase).toBe('on');
    expect(resources.devices.getSnapshot().microphone.phase).toBe('on');
    f.transition();
    expect(f.projection.getMediaBinding()).toBeNull();
    for (const track of f.tracks) expect(track.stop).toHaveBeenCalledOnce();
    expect(ports.pickerContext).toHaveBeenLastCalledWith(null);
  } finally {
    resources.dispose();
    f.abort.abort();
  }
});

it.each([false, true])(
  'keeps the existing camera capture through DISCUSSION to MAIN, native close first=%s',
  async (nativeFirst) => {
    const group = {
      ...context,
      audienceEpoch: 1,
      scope: { type: 'GROUP' as const, groupId: crypto.randomUUID() },
    };
    const f = fixture(group);
    const resources = await f.start();
    try {
      await resources.devices.start('camera');
      await resources.devices.start('microphone');
      if (nativeFirst) resources.devices.invalidateContext(group);
      const main = f.transition({ type: 'MAIN' });
      expect(f.tracks[0]!.stop).toHaveBeenCalledOnce();
      expect(f.tracks[1]!.stop).not.toHaveBeenCalled();
      expect(f.tracks[1]!.enabled).toBe(false);
      f.complete(main);
      await vi.waitFor(() => expect(resources.devices.getSnapshot().camera.phase).toBe('on'));
      expect(resources.devices.getSnapshot().microphone.phase).toBe('off');
      expect(f.tracks[1]!.stop).not.toHaveBeenCalled();
      resources.devices.invalidateContext(group);
      expect(resources.devices.getSnapshot().camera.phase).toBe('on');
    } finally {
      resources.dispose();
      f.abort.abort();
    }
  },
);

it.each(['load', 'ice'] as const)(
  'retries the new binding after an aborted initial %s without replacing the call',
  async (stage) => {
    const f = fixture();
    ports[stage].mockImplementationOnce(async () => {
      const next = f.transition();
      f.complete(next);
      throw new DOMException('Old binding aborted', 'AbortError');
    });
    const resources = await f.start();
    try {
      expect(f.projection.getSnapshot().cursor?.scope.type).toBe('GROUP');
      expect(resources.devices.getSnapshot().available).toBe(true);
      expect(ports[stage]).toHaveBeenCalledTimes(2);
      expect(ports.pickerDispose).not.toHaveBeenCalled();
    } finally {
      resources.dispose();
      f.abort.abort();
    }
  },
);
