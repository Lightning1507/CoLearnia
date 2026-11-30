import { describe, expect, it, vi } from 'vitest';
import { AudioGraph } from './audioGraph';

function audioFixture() {
  const track = Object.assign(new EventTarget(), {
    id: 'remote',
    kind: 'audio',
    readyState: 'live',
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
    createGain: vi.fn(() => outputGain),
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
      expect(node.connect).toHaveBeenCalledExactlyOnceWith(limiter);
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
      expect(node.connect).toHaveBeenCalledExactlyOnceWith(limiter);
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
      expect(node.connect).toHaveBeenLastCalledWith(limiter);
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
      expect(notify).toHaveBeenCalledTimes(2);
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
