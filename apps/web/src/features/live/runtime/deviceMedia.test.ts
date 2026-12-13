import { describe, expect, it, vi } from 'vitest';
import { DeviceMedia } from './deviceMedia';
import type { DeviceMediaContext } from './deviceMedia';
import { sessionControlBudget } from '@colearnia/contracts';

const context: DeviceMediaContext = {
  sessionId: '1'.repeat(24),
  epoch: '10000000-0000-4000-8000-000000000001',
  callGeneration: 1,
  audienceEpoch: 0,
  policyRevision: 0,
  scope: { type: 'MAIN' },
};

function media(kind: 'audio' | 'video') {
  const track = Object.assign(new EventTarget(), {
    kind,
    enabled: true,
    readyState: 'live',
    stop: vi.fn(),
  }) as unknown as MediaStreamTrack;
  return { track, stream: { getTracks: () => [track] } as MediaStream };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('DeviceMedia', () => {
  it('closes a retained mic publication from the previous generation without stopping the new mic', async () => {
    vi.useFakeTimers();
    const oldMic = media('audio'),
      newMic = media('audio');
    const capture = vi
      .fn()
      .mockResolvedValueOnce(oldMic.stream)
      .mockResolvedValueOnce(newMic.stream);
    const pending = deferred<{ close(): Promise<void> }>();
    const lateClose = vi.fn(async () => {});
    const publish = vi
      .fn<ConstructorParameters<typeof DeviceMedia>[1]>()
      .mockResolvedValueOnce({ close: async () => {} })
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue({ close: async () => {} });
    const devices = new DeviceMedia(capture, publish);
    try {
      const group = { ...context, scope: { type: 'GROUP' as const, groupId: crypto.randomUUID() } };
      const main = { ...context, audienceEpoch: 1 };
      devices.updateContext(group);
      await devices.start('microphone');
      const token = devices.holdMicrophone(group, main.scope, performance.now() + 1000)!;
      devices.updateContext(main, false, token);
      const resuming = devices.resumeMicrophone(token, main);
      await vi.advanceTimersByTimeAsync(0);
      expect(publish).toHaveBeenCalledTimes(2);
      devices.updateContext({ ...main, callGeneration: 2 });
      await devices.start('microphone');
      await vi.advanceTimersByTimeAsync(1001);
      pending.resolve({ close: lateClose });
      await resuming;
      expect(lateClose).toHaveBeenCalledOnce();
      expect(devices.getSnapshot().microphone.phase).toBe('on');
      expect(newMic.track.enabled).toBe(true);
      expect(newMic.track.stop).not.toHaveBeenCalled();
      expect(oldMic.track.enabled).toBe(false);
    } finally {
      devices.dispose();
      vi.useRealTimers();
    }
  });
  it.each(['resolve', 'reject'] as const)(
    'does not let old scope device cleanup %s overwrite a new ACTIVITY mic',
    async (outcome) => {
      const oldMic = media('audio'),
        newMic = media('audio');
      let finish!: () => void;
      const close = new Promise<void>((resolve, reject) => {
        finish = () => (outcome === 'resolve' ? resolve() : reject(new Error('Old close failed')));
      });
      const capture = vi
        .fn()
        .mockResolvedValueOnce(oldMic.stream)
        .mockResolvedValueOnce(newMic.stream);
      const publish = vi
        .fn<ConstructorParameters<typeof DeviceMedia>[1]>()
        .mockResolvedValueOnce({ close: () => close })
        .mockResolvedValue({ close: async () => {} });
      const devices = new DeviceMedia(capture, publish);
      try {
        devices.updateContext(context);
        await devices.start('microphone');
        devices.updateContext(null);
        devices.updateContext({
          ...context,
          audienceEpoch: 1,
          scope: { type: 'GROUP', groupId: crypto.randomUUID() },
        });
        await devices.start('microphone');
        expect(devices.getSnapshot().microphone.phase).toBe('on');
        finish();
        await Promise.resolve();
        await Promise.resolve();
        expect(devices.getSnapshot().microphone).toEqual({ phase: 'on' });
        expect(newMic.track.stop).not.toHaveBeenCalled();
        expect(oldMic.track.stop).toHaveBeenCalled();
      } finally {
        finish();
        devices.dispose();
      }
    },
  );
  it('republishes only the existing enabled camera after the new MAIN grant and old close settle', async () => {
    const camera = media('video');
    const close = deferred<void>();
    const group = { ...context, scope: { type: 'GROUP' as const, groupId: crypto.randomUUID() } };
    const main = { ...context, audienceEpoch: 1 };
    const capture = vi.fn(async () => camera.stream);
    const publish = vi
      .fn<ConstructorParameters<typeof DeviceMedia>[1]>(async () => ({ close: async () => {} }))
      .mockResolvedValueOnce({ close: () => close.promise });
    const devices = new DeviceMedia(capture, publish);
    devices.updateContext(group);
    devices.setDiscussionGroup(group.scope.groupId);
    await devices.start('camera');
    devices.invalidateContext(group);
    expect(camera.track.enabled).toBe(false);
    expect(camera.track.stop).not.toHaveBeenCalled();
    devices.updateContext(main);
    expect(publish).toHaveBeenCalledTimes(1);
    close.resolve();
    await vi.waitFor(() => expect(devices.getSnapshot().camera.phase).toBe('on'));
    expect(capture).toHaveBeenCalledOnce();
    expect(publish.mock.calls[1]?.[0]).toBe(camera.track);
    expect(camera.track.enabled).toBe(true);
    devices.invalidateContext(group);
    expect(camera.track.stop).not.toHaveBeenCalled();
    devices.dispose();
  });

  it.each(['cancel', 'permission', 'generation', 'timeout', 'ended'] as const)(
    'never revives a retained camera after %s',
    async (reason) => {
      vi.useFakeTimers();
      const camera = media('video');
      const close = deferred<void>();
      const group = { ...context, scope: { type: 'GROUP' as const, groupId: crypto.randomUUID() } };
      const publish = vi.fn(async () => ({ close: () => close.promise }));
      const devices = new DeviceMedia(async () => camera.stream, publish);
      try {
        devices.updateContext(group);
        devices.setDiscussionGroup(group.scope.groupId);
        await devices.start('camera');
        devices.updateContext(null, true);
        if (reason === 'cancel') await devices.stop('camera');
        if (reason === 'permission') devices.setPermissions({ microphone: true, camera: false });
        if (reason === 'generation')
          devices.updateContext({ ...context, callGeneration: 2, audienceEpoch: 1 });
        if (reason === 'timeout')
          await vi.advanceTimersByTimeAsync(sessionControlBudget.foregroundTransitionTimeoutMs);
        if (reason === 'ended') camera.track.dispatchEvent(new Event('ended'));
        close.resolve();
        devices.updateContext({ ...context, audienceEpoch: 1 });
        await vi.advanceTimersByTimeAsync(0);
        expect(camera.track.stop).toHaveBeenCalledOnce();
        expect(publish).toHaveBeenCalledOnce();
        expect(devices.getSnapshot().camera.phase).toBe('off');
      } finally {
        close.resolve();
        devices.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('does not capture a camera that was off before returning from DISCUSSION', async () => {
    const capture = vi.fn();
    const devices = new DeviceMedia(capture, vi.fn());
    const group = { ...context, scope: { type: 'GROUP' as const, groupId: crypto.randomUUID() } };
    devices.updateContext(group);
    devices.setDiscussionGroup(group.scope.groupId);
    devices.updateContext(null, true);
    devices.updateContext({ ...context, audienceEpoch: 1 });
    expect(capture).not.toHaveBeenCalled();
    expect(devices.getSnapshot().camera.phase).toBe('off');
    devices.dispose();
  });
  it('ignores a closed transport from the previous scope without disabling the current devices', async () => {
    const camera = media('video');
    const capture = vi.fn(async () => camera.stream);
    const devices = new DeviceMedia(capture, async () => ({ close: async () => {} }));
    devices.updateContext(context);
    const discussion = {
      ...context,
      audienceEpoch: 1,
      scope: { type: 'GROUP' as const, groupId: crypto.randomUUID() },
    };
    devices.updateContext(discussion);
    devices.invalidateContext(context);
    expect(devices.getSnapshot().available).toBe(true);
    await devices.start('camera');
    expect(devices.getSnapshot().camera.phase).toBe('on');
    devices.invalidateContext(discussion);
    expect(devices.getSnapshot().available).toBe(false);
    expect(camera.track.stop).toHaveBeenCalled();
    devices.dispose();
  });
  it('keeps MAIN capture on a deadline policy update and stops group capture on return without recapturing', async () => {
    const microphone = media('audio'),
      capture = vi.fn(async () => microphone.stream),
      close = vi.fn(async () => {});
    const devices = new DeviceMedia(capture, async () => ({ close }));
    devices.updateContext({ ...context, scope: { type: 'MAIN' } });
    await devices.start('microphone');
    devices.updateContext({
      ...context,
      scope: { type: 'MAIN' },
      policyRevision: context.policyRevision + 1,
    });
    expect(devices.getSnapshot().microphone.phase).toBe('on');
    expect(microphone.track.stop).not.toHaveBeenCalled();
    devices.dispose();
    const groupMicrophone = media('audio'),
      groupCapture = vi.fn(async () => groupMicrophone.stream);
    const groupDevices = new DeviceMedia(groupCapture, async () => ({ close: async () => {} }));
    groupDevices.updateContext({
      ...context,
      scope: { type: 'GROUP', groupId: '10000000-0000-4000-8000-000000000009' },
      audienceEpoch: context.audienceEpoch + 1,
    });
    await groupDevices.start('microphone');
    expect(groupDevices.getSnapshot().microphone.phase).toBe('on');
    groupDevices.updateContext({
      ...context,
      scope: { type: 'MAIN' },
      audienceEpoch: context.audienceEpoch + 2,
    });
    await vi.waitFor(() => expect(groupDevices.getSnapshot().microphone.phase).toBe('off'));
    expect(groupMicrophone.track.stop).toHaveBeenCalled();
    expect(groupCapture).toHaveBeenCalledTimes(1);
    groupDevices.dispose();
  });
  it('revokes only the denied device and never recaptures on permission restoration', async () => {
    const microphone = media('audio');
    const camera = media('video');
    const capture = vi.fn(async (constraints: MediaStreamConstraints) =>
      constraints.audio ? microphone.stream : camera.stream,
    );
    const close = vi.fn(async () => {});
    const devices = new DeviceMedia(capture, async () => ({ close }));
    devices.updateContext(context);
    await devices.start('microphone');
    await devices.start('camera');
    devices.setPermissions({ microphone: true, camera: false });
    await vi.waitFor(() => expect(devices.getSnapshot().camera.phase).toBe('off'));
    expect(camera.track.stop).toHaveBeenCalled();
    expect(microphone.track.stop).not.toHaveBeenCalled();
    expect(devices.getSnapshot().microphone.phase).toBe('on');
    await devices.start('camera');
    expect(capture).toHaveBeenCalledTimes(2);
    devices.setPermissions({ microphone: true, camera: true });
    expect(capture).toHaveBeenCalledTimes(2);
    devices.dispose();
  });
  it('starts only on request, stops capture before remote close, and does not reopen on resync', async () => {
    const camera = media('video');
    const capture = vi.fn(async () => camera.stream);
    const close = vi.fn(async () => {
      expect(camera.track.enabled).toBe(false);
      expect(camera.track.stop).toHaveBeenCalled();
    });
    const publish = vi.fn(async () => {
      expect(camera.track.enabled).toBe(false);
      return { close };
    });
    const devices = new DeviceMedia(capture, publish, { camera: 'chosen-camera' });
    devices.updateContext(context);
    expect(capture).not.toHaveBeenCalled();
    await devices.start('camera');
    expect(capture).toHaveBeenCalledWith({
      audio: false,
      video: { deviceId: { exact: 'chosen-camera' } },
    });
    expect(devices.getSnapshot().camera.phase).toBe('on');
    expect(camera.track.enabled).toBe(true);
    await devices.stop('camera');
    expect(devices.getSnapshot().camera.phase).toBe('off');
    devices.updateContext(null);
    devices.updateContext({ ...context, callGeneration: 2 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('stops a late getUserMedia result without publishing it', async () => {
    const mic = media('audio');
    const captured = deferred<MediaStream>();
    const publish = vi.fn();
    const devices = new DeviceMedia(() => captured.promise, publish);
    devices.updateContext(context);
    const starting = devices.start('microphone');
    await devices.stop('microphone');
    expect(devices.getSnapshot().microphone.phase).toBe('off');
    captured.resolve(mic.stream);
    await starting;
    expect(mic.track.stop).toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'closes a late publication across lost permission (cleanup fails: %s)',
    async (cleanupFails) => {
      const mic = media('audio');
      const published = deferred<{ close(): Promise<void> }>();
      const publish = vi.fn(() => published.promise);
      const close = vi.fn(async () => {
        if (cleanupFails) throw new Error('Close ACK lost');
      });
      const devices = new DeviceMedia(async () => mic.stream, publish);
      devices.updateContext(context);
      const starting = devices.start('microphone');
      await vi.waitFor(() => expect(publish).toHaveBeenCalled());
      devices.updateContext(null);
      published.resolve({ close });
      await starting;
      expect(devices.getSnapshot().microphone.phase).toBe('off');
      if (cleanupFails) {
        expect(devices.getSnapshot().microphone.error).toContain(
          'Chưa xác nhận được việc đóng nguồn',
        );
      } else {
        expect(devices.getSnapshot().microphone.error).toBeUndefined();
      }
      expect(mic.track.enabled).toBe(false);
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it('reports browser permission denial and leaves the other device alone', async () => {
    const camera = media('video');
    const capture = vi.fn(async (constraints: MediaStreamConstraints) => {
      if (constraints.audio) throw new DOMException('denied', 'NotAllowedError');
      return camera.stream;
    });
    const devices = new DeviceMedia(capture, async () => ({ close: async () => {} }));
    devices.updateContext(context);
    await devices.start('camera');
    await devices.start('microphone');
    expect(devices.getSnapshot().microphone).toMatchObject({
      phase: 'off',
      error: expect.any(String),
    });
    expect(devices.getSnapshot().camera.phase).toBe('on');
  });
});

it('changes an off-device preference without capture and applies it only on an allowed start', async () => {
  const selected = media('video');
  const capture = vi.fn(async () => selected.stream);
  const close = vi.fn(async () => {});
  const publish = vi.fn(async () => ({ close }));
  const devices = new DeviceMedia(capture, publish);
  expect(devices.setDeviceId('camera', 'camera-B')).toBe(false);
  devices.updateContext(context);
  expect(devices.setDeviceId('camera', 'camera-B')).toBe(true);
  expect(devices.getDeviceId('camera')).toBe('camera-B');
  expect(capture).not.toHaveBeenCalled();
  await devices.start('camera');
  expect(capture).toHaveBeenCalledWith({
    audio: false,
    video: { deviceId: { exact: 'camera-B' } },
  });
  expect(devices.setDeviceId('camera', 'camera-C')).toBe(false);
  await devices.stop('camera');
  expect(close).toHaveBeenCalledOnce();
  expect(devices.setDeviceId('camera', '')).toBe(true);
  devices.dispose();
  expect(devices.setDeviceId('camera', 'camera-C')).toBe(false);
});

it('does not change a preference while permission or publication acquisition is pending', async () => {
  const pending = deferred<MediaStream>();
  const devices = new DeviceMedia(
    () => pending.promise,
    async () => ({ close: async () => {} }),
  );
  devices.updateContext(context);
  expect(devices.setDeviceId('microphone', 'A')).toBe(true);
  const opening = devices.start('microphone');
  expect(devices.setDeviceId('microphone', 'B')).toBe(false);
  devices.dispose();
  const mic = media('audio');
  pending.resolve(mic.stream);
  await opening;
  expect(mic.track.stop).toHaveBeenCalled();
  expect(devices.getDeviceId('microphone')).toBe('A');
});

it('keeps device selection from granting publish permission or bypassing unconfirmed cleanup', async () => {
  const capture = vi.fn(async () => media('video').stream);
  const devices = new DeviceMedia(capture, async () => ({
    close: async () => {
      throw new Error('unknown cleanup');
    },
  }));
  devices.updateContext(context);
  devices.setPermissions({ camera: false, microphone: false });
  expect(devices.setDeviceId('camera', 'B')).toBe(true);
  await devices.start('camera');
  expect(capture).not.toHaveBeenCalled();
  devices.setPermissions({ camera: true, microphone: false });
  await devices.start('camera');
  await devices.stop('camera');
  expect(devices.getSnapshot().camera.cleanupUnconfirmed).toBe(true);
  expect(devices.setDeviceId('camera', 'C')).toBe(false);
  devices.dispose();
});
