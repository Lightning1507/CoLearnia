import { describe, expect, it, vi } from 'vitest';
import { AudioGraph } from './audioGraph';

function audioFixture() {
  const track = Object.assign(new EventTarget(), {
    id: 'remote',
    kind: 'audio',
    readyState: 'live',
    enabled: true,
    muted: false,
    stop: vi.fn(),
  });
  const node = { connect: vi.fn(), disconnect: vi.fn() };
  const outputGain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  const limiter = {
    threshold: { value: 0 },
    knee: { value: 0 },
    ratio: { value: 1 },
    attack: { value: 0 },
    release: { value: 0 },
    reduction: 0,
    connect: vi.fn(() => outputGain),
    disconnect: vi.fn(),
  };
  const context = Object.assign(new EventTarget(), {
    state: 'suspended',
    destination: {},
    createMediaStreamSource: vi.fn(() => node),
    createDynamicsCompressor: vi.fn(() => limiter),
    createGain: vi
      .fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
      .mockReturnValueOnce(outputGain),
    resume: vi.fn(async () => {
      context.state = 'running';
      context.dispatchEvent(new Event('statechange'));
    }),
    close: vi.fn(async () => {}),
  });
  const notify = vi.fn();
  const playbacks: {
    muted: boolean;
    srcObject: MediaStream | null;
    play: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
  }[] = [];
  const graph = new AudioGraph(
    notify,
    () => context as unknown as AudioContext,
    () => {
      const playback = {
        muted: false,
        srcObject: null as MediaStream | null,
        play: vi.fn(async () => {}),
        pause: vi.fn(),
      };
      playbacks.push(playback);
      return playback as unknown as HTMLAudioElement;
    },
  );
  const attach = () => graph.attach(track as unknown as MediaStreamTrack);
  return { track, node, limiter, outputGain, context, graph, attach, notify, playbacks };
}

describe('MAIN AudioGraph', () => {
  it('keeps only valid playback fields and treats undefined as an omitted patch', () => {
    const f = audioFixture();
    f.graph.setLevel('master', { volume: 0.4, extra: 'ignored' } as Parameters<
      AudioGraph['setLevel']
    >[1]);
    // Deliberately malformed JS caller; typed consumers cannot send undefined.
    f.graph.setLevel('master', { volume: undefined, muted: true } as unknown as Parameters<
      AudioGraph['setLevel']
    >[1]);
    expect(f.graph.getSettings().levels.master).toEqual({ volume: 0.4, muted: true });
    f.graph.setLevel('master', { volume: NaN });
    expect(f.graph.getSettings().levels.master).toEqual({ volume: 0.4, muted: true });
    f.graph.dispose();
  });
  it('applies saved mute before connecting a new audio output', () => {
    vi.stubGlobal('MediaStream', class {});
    const f = audioFixture();
    try {
      f.graph.setLevel('master', { muted: true });
      f.graph.setLevel('speaker:peer', { muted: true });
      let valueAtConnect = -1;
      f.node.connect.mockImplementation((gain) => {
        valueAtConnect = gain.gain.value;
      });
      f.graph.attach(f.track as unknown as MediaStreamTrack, {
        participantId: 'peer',
        bus: 'discussion',
      });
      expect(valueAtConnect).toBe(0);
      expect(f.outputGain.gain.value).toBe(0);
    } finally {
      f.graph.dispose();
      vi.unstubAllGlobals();
    }
  });
  it('keeps participant choices through Producer replacement and removes only the announcement factor', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaStream', class {});
    const f = audioFixture();
    try {
      const a = f.track as unknown as MediaStreamTrack;
      f.graph.attach(a, { participantId: 'speaker', bus: 'discussion' });
      const gain = f.context.createGain.mock.results[1]!.value;
      f.graph.setLevel('speaker:speaker', { volume: 0.5 });
      f.graph.setLevel('discussion', { volume: 0.8 });
      expect(gain.gain.value).toBeCloseTo(0.4);
      f.graph.setAnnouncement({
        key: 'one',
        participantId: 'host',
        deadline: performance.now() + 1000,
      });
      expect(gain.gain.value).toBeCloseTo(0.08);
      f.graph.setLevel('speaker:speaker', { volume: 0.25, muted: true });
      expect(gain.gain.value).toBe(0);
      f.graph.setAnnouncement(null);
      expect(gain.gain.value).toBe(0);
      f.graph.setLevel('speaker:speaker', { muted: false });
      expect(gain.gain.value).toBeCloseTo(0.2);
      a.dispatchEvent(new Event('ended'));
      const b = Object.assign(new EventTarget(), {
        id: 'replacement',
        kind: 'audio',
        readyState: 'live',
      }) as unknown as MediaStreamTrack;
      f.graph.attach(b, { participantId: 'speaker', bus: 'discussion' });
      expect(f.context.createGain.mock.results[2]!.value.gain.value).toBeCloseTo(0.2);
      expect(f.graph.getDiagnostics().remoteAudioTracks).toBe(1);
    } finally {
      f.graph.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('never ducks priority/screen/host and expires without extending replay or clearing a newer announcement', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaStream', class {});
    const f = audioFixture();
    try {
      const attach = (id: string, bus: 'discussion' | 'priority' | 'screen') => {
        f.graph.attach(
          Object.assign(new EventTarget(), {
            id,
            kind: 'audio',
            readyState: 'live',
          }) as unknown as MediaStreamTrack,
          { participantId: id, bus },
        );
        return f.context.createGain.mock.results.at(-1)!.value;
      };
      const peer = attach('peer', 'discussion'),
        host = attach('host', 'priority'),
        screen = attach('screen', 'screen');
      f.graph.setAnnouncement({
        key: 'old',
        participantId: 'host',
        deadline: performance.now() + 1000,
      });
      expect(peer.gain.value).toBeCloseTo(0.2);
      expect(host.gain.value).toBe(1);
      expect(screen.gain.value).toBe(1);
      await vi.advanceTimersByTimeAsync(500);
      f.graph.setAnnouncement({
        key: 'old',
        participantId: 'host',
        deadline: performance.now() + 10_000,
      });
      await vi.advanceTimersByTimeAsync(501);
      expect(peer.gain.value).toBe(1);
      f.graph.setAnnouncement({
        key: 'new',
        participantId: 'host',
        deadline: performance.now() + 1000,
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(peer.gain.value).toBeCloseTo(0.2);
      f.graph.route(f.track as unknown as MediaStreamTrack, {
        participantId: 'host',
        bus: 'discussion',
      });
      await vi.advanceTimersByTimeAsync(501);
      expect(peer.gain.value).toBe(1);
      expect(f.graph.getSettings().announcement).toBe(false);
    } finally {
      f.graph.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
  it('ignores playback rejection after its borrowed track is detached', async () => {
    vi.stubGlobal('MediaStream', class {});
    try {
      const { graph, attach, playbacks } = audioFixture();
      const detach = attach();
      let reject!: (error: Error) => void;
      playbacks[0]!.play.mockReturnValueOnce(
        new Promise<void>((_, fail) => {
          reject = fail;
        }),
      );
      graph.resume();
      detach();
      reject(new DOMException('late playback', 'AbortError'));
      await Promise.resolve();
      expect(graph.getDiagnostics()).toMatchObject({
        remoteAudioTracks: 0,
        blocked: false,
        resumeError: null,
      });
      graph.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('primes remote decoding silently and releases the media element on last detach', () => {
    vi.stubGlobal('MediaStream', class {});
    try {
      const { attach, graph, playbacks, node, limiter } = audioFixture();
      const detach = attach();
      const second = attach();
      expect(playbacks).toHaveLength(1);
      expect(playbacks[0]!.muted).toBe(true);
      expect(playbacks[0]!.play).toHaveBeenCalledOnce();
      expect(playbacks[0]!.srcObject).not.toBeNull();
      const gain = node.connect.mock.calls[0]![0] as typeof limiter;
      expect(node.connect).toHaveBeenCalledExactlyOnceWith(gain);
      expect(gain.connect).toHaveBeenCalledExactlyOnceWith(limiter);
      detach();
      expect(playbacks[0]!.pause).not.toHaveBeenCalled();
      second();
      expect(playbacks[0]!.pause).toHaveBeenCalledOnce();
      expect(playbacks[0]!.srcObject).toBeNull();
      graph.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('retains a safe error name when the browser rejects playback recovery', async () => {
    vi.stubGlobal('MediaStream', class {});
    try {
      const { graph, context, attach } = audioFixture();
      attach();
      context.resume.mockRejectedValueOnce(new DOMException('private details', 'NotAllowedError'));
      graph.resume();
      await vi.waitFor(() =>
        expect(graph.getDiagnostics()).toMatchObject({
          contextState: 'suspended',
          blocked: true,
          remoteAudioTracks: 1,
          resumeError: 'NotAllowedError',
        }),
      );
      graph.resume();
      expect(graph.getDiagnostics()).toMatchObject({
        contextState: 'running',
        blocked: false,
        remoteAudioTracks: 1,
        resumeError: null,
      });
      graph.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('shares one audible route and disconnects after the last detach', () => {
    vi.stubGlobal('MediaStream', class {});
    try {
      const { node, limiter, outputGain, context, graph, attach } = audioFixture();
      const first = attach();
      const second = attach();
      expect(graph.blocked).toBe(true);
      expect(node.connect).toHaveBeenCalledExactlyOnceWith(
        context.createGain.mock.results[1]!.value,
      );
      expect(context.createGain.mock.results[1]!.value.connect).toHaveBeenCalledExactlyOnceWith(
        limiter,
      );
      expect(limiter.connect).toHaveBeenCalledExactlyOnceWith(outputGain);
      expect(outputGain.connect).toHaveBeenCalledExactlyOnceWith(context.destination);
      first();
      first();
      expect(node.disconnect).not.toHaveBeenCalled();
      second();
      expect(node.disconnect).toHaveBeenCalledOnce();
      expect(graph.blocked).toBe(false);
      graph.dispose();
      expect(context.close).toHaveBeenCalledOnce();
      expect(limiter.disconnect).toHaveBeenCalledOnce();
      expect(outputGain.disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps one limiter and a stable output gain across source changes', () => {
    vi.stubGlobal('MediaStream', class {});
    try {
      const { outputGain, limiter, context, node, graph, attach } = audioFixture();
      const releaseMic = attach();
      const initialGain = outputGain.gain.value;
      const other = Object.assign(new EventTarget(), {
        id: 'screen-audio',
        kind: 'audio',
        readyState: 'live',
      });
      const detach = graph.attach(other as unknown as MediaStreamTrack);
      expect(node.connect).toHaveBeenCalledTimes(2);
      expect(node.connect).toHaveBeenLastCalledWith(context.createGain.mock.results[2]!.value);
      expect(context.createGain.mock.results[2]!.value.connect).toHaveBeenCalledExactlyOnceWith(
        limiter,
      );
      expect(outputGain.gain.value).toBe(initialGain);
      detach();
      const detachReplacement = graph.attach(
        Object.assign(new EventTarget(), {
          id: 'replacement',
          kind: 'audio',
          readyState: 'live',
        }) as unknown as MediaStreamTrack,
      );
      expect(outputGain.gain.value).toBe(initialGain);
      expect(context.createDynamicsCompressor).toHaveBeenCalledOnce();
      releaseMic();
      detachReplacement();
      graph.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resumes from the user action and drops ended tracks', () => {
    vi.stubGlobal('MediaStream', class {});
    try {
      const { track, node, context, graph, attach, notify } = audioFixture();
      const detach = attach();
      expect(context.resume).not.toHaveBeenCalled();
      graph.resume();
      expect(context.resume).toHaveBeenCalledOnce();
      expect(graph.blocked).toBe(false);
      expect(notify).toHaveBeenCalledTimes(3); // output settings + blocked / recovery
      track.dispatchEvent(new Event('ended'));
      detach();
      expect(node.disconnect).toHaveBeenCalledOnce();
      graph.dispose();
      attach();
      expect(node.connect).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('SCRUM-142 microphone meters', () => {
  function fixture() {
    vi.useFakeTimers();
    vi.stubGlobal('MediaStream', class {});
    const f = audioFixture();
    Object.assign(f.track, { enabled: true, muted: false, stop: vi.fn() });
    f.context.state = 'running';
    const levels: number[] = [];
    const analysers: {
      fftSize: number;
      getFloatTimeDomainData: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }[] = [];
    const createAnalyser = vi.fn(() => {
      const i = analysers.length;
      const analyser = {
        fftSize: 512,
        getFloatTimeDomainData: vi.fn((data: Float32Array) => data.fill(levels[i] ?? 0)),
        disconnect: vi.fn(),
      };
      analysers.push(analyser);
      return analyser;
    });
    Object.assign(f.context, { createAnalyser });
    const finish = () => {
      f.graph.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    };
    return { ...f, levels, analysers, createAnalyser, finish };
  }
  it('distinguishes silence/noise from speech and holds through brief gaps', () => {
    const f = fixture();
    const listener = vi.fn();
    try {
      f.graph.observeMic(f.track as unknown as MediaStreamTrack, listener);
      vi.advanceTimersByTime(500);
      expect(listener).toHaveBeenLastCalledWith('silent');
      f.levels[0] = 0.008;
      vi.advanceTimersByTime(500);
      expect(listener).toHaveBeenLastCalledWith('silent');
      f.levels[0] = 0.07;
      vi.advanceTimersByTime(100);
      expect(listener).toHaveBeenLastCalledWith('silent');
      vi.advanceTimersByTime(100);
      expect(listener).toHaveBeenLastCalledWith('speaking');
      const before = listener.mock.calls.length;
      vi.advanceTimersByTime(1000);
      expect(listener).toHaveBeenCalledTimes(before);
      f.levels[0] = 0;
      vi.advanceTimersByTime(200);
      expect(listener).toHaveBeenLastCalledWith('speaking');
      vi.advanceTimersByTime(100);
      expect(listener).toHaveBeenLastCalledWith('silent');
      expect(f.analysers[0]!.getFloatTimeDomainData.mock.calls.length).toBeLessThanOrEqual(27);
    } finally {
      f.finish();
    }
  });
  it('reuses the remote node and refcounts meters without creating another playback route', () => {
    const f = fixture();
    try {
      const detach = f.attach();
      const first = f.graph.observeMic(f.track as unknown as MediaStreamTrack, vi.fn());
      const second = f.graph.observeMic(f.track as unknown as MediaStreamTrack, vi.fn());
      expect(f.context.createMediaStreamSource).toHaveBeenCalledOnce();
      expect(f.createAnalyser).toHaveBeenCalledOnce();
      expect(f.playbacks).toHaveLength(1);
      const gain = f.context.createGain.mock.results[1]!.value;
      expect(f.node.connect.mock.calls.filter(([target]) => target === gain)).toHaveLength(1);
      expect(gain.connect).toHaveBeenCalledExactlyOnceWith(f.limiter);
      first();
      first();
      expect(f.graph.getDiagnostics()).toMatchObject({
        micMeters: 1,
        meterListeners: 1,
        meterTimerActive: true,
      });
      second();
      expect(f.graph.getDiagnostics()).toMatchObject({
        remoteAudioTracks: 1,
        micMeters: 0,
        meterTimerActive: false,
      });
      expect(f.analysers[0]!.disconnect).toHaveBeenCalledOnce();
      detach();
      expect(f.track.stop).not.toHaveBeenCalled();
    } finally {
      f.finish();
    }
  });
  it('never connects a borrowed local MIC to speakers or creates capture/playback', () => {
    const f = fixture();
    try {
      const release = f.graph.observeMic(f.track as unknown as MediaStreamTrack, vi.fn());
      expect(f.playbacks).toHaveLength(0);
      expect(f.node.connect).toHaveBeenCalledExactlyOnceWith(f.analysers[0]);
      expect(f.graph.getDiagnostics()).toMatchObject({ remoteAudioTracks: 0, micMeters: 1 });
      release();
      expect(f.track.stop).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      f.finish();
    }
  });
  it('meters simultaneous microphones independently and tears down all five listeners', () => {
    const f = fixture();
    const heard = Array.from({ length: 5 }, () => vi.fn());
    try {
      for (let i = 0; i < 5; i++) {
        const track = Object.assign(new EventTarget(), {
          id: 'mic-' + i,
          kind: 'audio',
          readyState: 'live',
          enabled: true,
          muted: false,
        });
        f.graph.observeMic(track as unknown as MediaStreamTrack, heard[i]!);
        f.levels[i] = i < 2 ? 0.08 : 0;
      }
      vi.advanceTimersByTime(500);
      heard.forEach((fn, i) => expect(fn).toHaveBeenLastCalledWith(i < 2 ? 'speaking' : 'silent'));
      expect(f.graph.getDiagnostics()).toMatchObject({ micMeters: 5, meterListeners: 5 });
      expect(vi.getTimerCount()).toBe(1);
      f.graph.dispose();
      expect(f.graph.getDiagnostics()).toMatchObject({
        micMeters: 0,
        meterListeners: 0,
        meterTimerActive: false,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      f.finish();
    }
  });
  it('resets speaking for mute, pause and suspended context and removes ended tracks', async () => {
    const f = fixture();
    const listener = vi.fn();
    try {
      f.graph.observeMic(f.track as unknown as MediaStreamTrack, listener);
      f.levels[0] = 0.07;
      vi.advanceTimersByTime(300);
      expect(listener).toHaveBeenLastCalledWith('speaking');
      f.track.enabled = false;
      vi.advanceTimersByTime(100);
      expect(listener).toHaveBeenLastCalledWith('unavailable');
      f.track.enabled = true;
      f.context.state = 'suspended';
      f.context.dispatchEvent(new Event('statechange'));
      expect(listener).toHaveBeenLastCalledWith('unavailable');
      expect(f.graph.blocked).toBe(true);
      f.graph.resume();
      await Promise.resolve();
      vi.advanceTimersByTime(300);
      expect(listener).toHaveBeenLastCalledWith('speaking');
      f.track.muted = true;
      f.track.dispatchEvent(new Event('mute'));
      expect(listener).toHaveBeenLastCalledWith('unavailable');
      f.track.dispatchEvent(new Event('ended'));
      expect(f.graph.getDiagnostics()).toMatchObject({ micMeters: 0, meterTimerActive: false });
      expect(f.track.stop).not.toHaveBeenCalled();
    } finally {
      f.finish();
    }
  });
});
