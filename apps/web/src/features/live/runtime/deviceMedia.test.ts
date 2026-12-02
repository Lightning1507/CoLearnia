import { describe, expect, it, vi } from 'vitest';
import { DeviceMedia } from './deviceMedia';
import type { DeviceMediaContext } from './deviceMedia';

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
