import { audioPreferences, boundLevels, defaultLevel, validLevelKey } from './audioPreferences';
import type { AudioBus, AudioLevel, AudioLevels, AudioPreferenceScope } from './audioPreferences';
export type AudioRoute = Readonly<{ participantId: string; bus: AudioBus }>;
export type AudioSettings = Readonly<{
  levels: AudioLevels;
  speakers: readonly AudioRoute[];
  announcement: boolean;
}>;
export const emptyAudioSettings: AudioSettings = Object.freeze({
  levels: {},
  speakers: [],
  announcement: false,
});
export type SpeakingState = 'speaking' | 'silent' | 'unavailable';
type MicMeter = {
  track: MediaStreamTrack;
  node: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  samples: Float32Array<ArrayBuffer>;
  listeners: Set<(state: SpeakingState) => void>;
  state: SpeakingState;
  attack: number;
  release: number;
  onEnded: () => void;
  onAvailability: () => void;
};

type AudioOutput = {
  track: MediaStreamTrack;
  node: MediaStreamAudioSourceNode;
  onEnded: () => void;
  references: number;
  playback: HTMLAudioElement;
  gain: GainNode;
  route: AudioRoute;
};

// The call owns this graph. Consumers own their tracks and the graph borrows them.
export class AudioGraph {
  #context: AudioContext | undefined;
  #limiter: DynamicsCompressorNode | undefined;
  #outputGain: GainNode | undefined;
  #outputs = new Map<string, AudioOutput>();
  #meters = new Map<string, MicMeter>();
  #meterTimer: ReturnType<typeof setInterval> | undefined;
  #blocked = false;
  #closed = false;
  #resumeError: string | null = null;
  #preferences = audioPreferences();
  #levels: AudioLevels = {};
  #settings: AudioSettings = emptyAudioSettings;
  #announcement: { key: string; participantId: string; deadline: number } | undefined;
  #announcing = false;
  #announcementTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly notify: () => void,
    private readonly createContext = () => new AudioContext(),
    private readonly createPlayback = () => new Audio(),
  ) {}

  get blocked() {
    return this.#blocked;
  }

  configurePreferences(scope: AudioPreferenceScope) {
    this.#preferences = audioPreferences(scope);
    this.#levels = this.#preferences.read();
    this.#applyLevels();
    this.#publishSettings();
  }

  getSettings = () => this.#settings;
  setLevel(key: string, patch: Partial<AudioLevel>) {
    if (
      this.#closed ||
      !validLevelKey(key) ||
      (patch.volume !== undefined &&
        (!Number.isFinite(patch.volume) || patch.volume < 0 || patch.volume > 1)) ||
      (patch.muted !== undefined && typeof patch.muted !== 'boolean')
    )
      return;
    const previous = this.#levels[key] ?? defaultLevel;
    const next: AudioLevel = {
      volume: patch.volume ?? previous.volume,
      muted: patch.muted ?? previous.muted,
    };
    if (next.volume === previous.volume && next.muted === previous.muted) return;
    const entries = Object.entries(this.#levels).filter(([name]) => name !== key);
    this.#levels = boundLevels(Object.fromEntries([...entries, [key, next]]));
    this.#preferences.write(this.#levels);
    this.#applyLevels();
    this.#publishSettings();
  }

  setAnnouncement(next: { key: string; participantId: string; deadline: number } | null) {
    if (this.#closed) return;
    clearTimeout(this.#announcementTimer);
    const previous = this.#announcement;
    if (next) {
      this.#announcement = {
        ...next,
        deadline: Math.min(
          next.deadline,
          performance.now() + 30_000,
          previous?.key === next.key ? previous.deadline : Infinity,
        ),
      };
      const announcement = this.#announcement;
      this.#announcing =
        Number.isFinite(announcement.deadline) && announcement.deadline > performance.now();
      if (this.#announcing)
        this.#announcementTimer = setTimeout(
          () => {
            if (this.#announcement !== announcement) return;
            this.#announcing = false;
            this.#applyLevels();
            this.#publishSettings();
          },
          Math.max(0, announcement.deadline - performance.now()),
        );
    } else this.#announcing = false;
    this.#applyLevels();
    if (this.#settings.announcement !== this.#announcing) this.#publishSettings();
  }

  route(track: MediaStreamTrack, route: AudioRoute) {
    const output = this.#outputs.get(track.id);
    if (
      !output ||
      output.track !== track ||
      (output.route.participantId === route.participantId && output.route.bus === route.bus)
    )
      return;
    output.route = { ...route };
    this.#applyLevels();
    this.#publishSettings();
  }

  #level(key: string) {
    const level = this.#levels[key] ?? defaultLevel;
    return level.muted ? 0 : level.volume;
  }
  #ramp(parameter: AudioParam, value: number) {
    const time = this.#context?.currentTime ?? 0;
    if (typeof parameter.linearRampToValueAtTime !== 'function') {
      parameter.value = value;
      return;
    }
    if (typeof parameter.cancelAndHoldAtTime === 'function') parameter.cancelAndHoldAtTime(time);
    else {
      parameter.cancelScheduledValues(time);
      parameter.setValueAtTime(parameter.value, time);
    }
    parameter.linearRampToValueAtTime(value, time + 0.04);
  }
  #routeGain({ participantId, bus }: AudioRoute) {
    const factor =
      this.#announcing &&
      bus === 'discussion' &&
      participantId !== this.#announcement?.participantId
        ? 0.2
        : 1;
    return this.#level(`speaker:${participantId}`) * this.#level(bus) * factor;
  }
  #applyLevels() {
    if (this.#outputGain) this.#ramp(this.#outputGain.gain, 0.7 * this.#level('master'));
    for (const output of this.#outputs.values()) {
      this.#ramp(output.gain.gain, this.#routeGain(output.route));
    }
  }
  #publishSettings() {
    this.#settings = {
      levels: this.#levels,
      speakers: [
        ...new Map(
          [...this.#outputs.values()].map((o) => [o.route.participantId, o.route]),
        ).values(),
      ],
      announcement: this.#announcing,
    };
    this.notify();
  }

  getDiagnostics() {
    return {
      contextState: this.#context?.state ?? 'not-created',
      blocked: this.#blocked,
      remoteAudioTracks: this.#outputs.size,
      micMeters: this.#meters.size,
      meterListeners: [...this.#meters.values()].reduce(
        (sum, meter) => sum + meter.listeners.size,
        0,
      ),
      meterTimerActive: this.#meterTimer !== undefined,
      resumeError: this.#resumeError,
      gain: this.#outputGain?.gain.value ?? null,
      reductionDb: this.#limiter?.reduction ?? null,
      tracks: [...this.#outputs.values()].map(({ track }) => ({
        enabled: track.enabled,
        muted: track.muted,
        readyState: track.readyState,
      })),
    };
  }

  attach(
    track: MediaStreamTrack,
    route: AudioRoute = { participantId: track.id, bus: 'discussion' },
  ): () => void {
    if (this.#closed || track.kind !== 'audio' || track.readyState === 'ended') return () => {};

    let output = this.#outputs.get(track.id);
    if (output && output.track !== track) {
      this.#remove(track.id);
      output = undefined;
    }
    const meter = this.#meters.get(track.id);
    if (meter && meter.track !== track) this.#removeMeter(track.id);
    if (!output) {
      const context = this.#getContext();
      const stream = new MediaStream([track]);
      // Chromium remote WebRTC audio can receive RTP without pulling decoded
      // samples into WebAudio until a media element consumes the stream.
      // This element stays muted: the graph remains the sole audible route.
      const playback = this.createPlayback();
      playback.muted = true;
      playback.srcObject = stream;
      let node: MediaStreamAudioSourceNode;
      try {
        node = this.#meters.get(track.id)?.node ?? context.createMediaStreamSource(stream);
      } catch (error) {
        playback.srcObject = null;
        throw error;
      }
      const onEnded = () => this.#remove(track.id);
      track.addEventListener('ended', onEnded, { once: true });
      const gain = context.createGain();
      // Saved mute/volume must apply before the new Producer becomes audible.
      gain.gain.value = this.#routeGain(route);
      output = { track, node, playback, onEnded, references: 0, gain, route: { ...route } };
      this.#outputs.set(track.id, output);
      node.connect(gain);
      gain.connect(this.#limiter!);
      this.#applyLevels();
      this.#publishSettings();
      this.#startPlayback(output);
    }

    output.references++;
    const attached = output;
    this.#updateBlocked();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.#outputs.get(track.id) !== attached) return;
      if (--attached.references === 0) this.#remove(track.id);
    };
  }

  // Borrow an already authorized MIC. The owner chooses MIC, scope and source
  // generation; the graph never captures a track or publishes activity metadata.
  observeMic(track: MediaStreamTrack, listener: (state: SpeakingState) => void): () => void {
    if (this.#closed || track.kind !== 'audio' || track.readyState !== 'live') {
      listener('unavailable');
      return () => {};
    }
    let meter = this.#meters.get(track.id);
    if (!meter) {
      const context = this.#getContext();
      const output = this.#outputs.get(track.id);
      const node = output?.node ?? context.createMediaStreamSource(new MediaStream([track]));
      let analyser: AnalyserNode | undefined;
      try {
        analyser = context.createAnalyser();
        analyser.fftSize = 512;
        node.connect(analyser);
      } catch {
        analyser?.disconnect();
        if (!output) node.disconnect();
        listener('unavailable');
        return () => {};
      }
      const onEnded = () => this.#removeMeter(track.id);
      const onAvailability = () => this.#invalidateMeters();
      meter = {
        track,
        node,
        analyser,
        samples: new Float32Array(analyser.fftSize),
        listeners: new Set(),
        state: 'unavailable',
        attack: 0,
        release: 0,
        onEnded,
        onAvailability,
      };
      this.#meters.set(track.id, meter);
      track.addEventListener('ended', onEnded, { once: true });
      track.addEventListener('mute', onAvailability);
      track.addEventListener('unmute', onAvailability);
      // Local sources terminate at the analyser: never connect to the limiter,
      // speaker destination or another media element. Remote nodes are reused.
    }
    const subscribed = (state: SpeakingState) => listener(state);
    meter.listeners.add(subscribed);
    subscribed(meter.state);
    this.#meterTimer ??= setInterval(this.#sampleMeters, 100);
    this.#updateBlocked();
    const observed = meter;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      observed.listeners.delete(subscribed);
      if (this.#meters.get(track.id) === observed && observed.listeners.size === 0)
        this.#removeMeter(track.id);
    };
  }

  // Call directly from the user's click so the browser sees the activation.
  resume() {
    if (!this.#blocked || !this.#context) return;
    this.#resumeError = null;
    for (const output of this.#outputs.values()) this.#startPlayback(output);
    try {
      void this.#context.resume().then(this.#updateBlocked, (error: unknown) => {
        if (this.#closed) return;
        this.#resumeError = error instanceof Error ? error.name : 'UnknownError';
        this.#updateBlocked();
        this.notify();
      });
    } catch (error) {
      this.#resumeError = error instanceof Error ? error.name : 'UnknownError';
      this.notify();
    }
  }

  dispose() {
    this.#closed = true;
    clearTimeout(this.#announcementTimer);
    const context = this.#context;
    this.#context = undefined;
    for (const id of this.#outputs.keys()) this.#remove(id);
    for (const id of this.#meters.keys()) this.#removeMeter(id);
    this.#limiter?.disconnect();
    this.#limiter = undefined;
    this.#outputGain?.disconnect();
    this.#outputGain = undefined;
    if (context) {
      context.removeEventListener('statechange', this.#updateBlocked);
      if (context.state !== 'closed') void context.close().catch(() => {});
    }
  }

  #getContext() {
    if (!this.#context) {
      const context = this.createContext();
      const limiter = context.createDynamicsCompressor();
      // Apply headroom to the summed signal. Silent tracks do not change the gain.
      limiter.threshold.value = -6;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.001;
      limiter.release.value = 0.12;
      const outputGain = context.createGain();
      // Offset the browser compressor's makeup gain and leave peak margin.
      outputGain.gain.value = 0.7 * this.#level('master');
      limiter.connect(outputGain).connect(context.destination);
      this.#limiter = limiter;
      this.#outputGain = outputGain;
      this.#context = context;
      context.addEventListener('statechange', this.#updateBlocked);
    }
    return this.#context;
  }

  #remove(id: string) {
    const output = this.#outputs.get(id);
    if (!output) return;
    this.#outputs.delete(id);
    output.track.removeEventListener('ended', output.onEnded);
    if (this.#meters.get(id)?.node === output.node) output.node.disconnect(output.gain);
    else output.node.disconnect();
    output.gain.disconnect();
    output.playback.pause();
    output.playback.srcObject = null;
    this.#publishSettings();
    if (this.#outputs.size === 0) this.#resumeError = null;
    this.#updateBlocked();
  }

  #setMeter(meter: MicMeter, state: SpeakingState) {
    if (meter.state === state) return;
    meter.state = state;
    for (const listener of meter.listeners) listener(state);
  }

  #meterAvailable(meter: MicMeter) {
    return (
      !this.#closed &&
      this.#context?.state === 'running' &&
      (typeof document === 'undefined' || !document.hidden) &&
      meter.track.readyState === 'live' &&
      meter.track.enabled &&
      !meter.track.muted
    );
  }

  #invalidateMeters() {
    for (const meter of this.#meters.values())
      if (!this.#meterAvailable(meter)) {
        meter.attack = meter.release = 0;
        this.#setMeter(meter, 'unavailable');
      }
  }

  #sampleMeters = () => {
    for (const meter of this.#meters.values()) {
      if (!this.#meterAvailable(meter)) {
        meter.attack = meter.release = 0;
        this.#setMeter(meter, 'unavailable');
        continue;
      }
      try {
        meter.analyser.getFloatTimeDomainData(meter.samples);
      } catch {
        meter.attack = meter.release = 0;
        this.#setMeter(meter, 'unavailable');
        continue;
      }
      const rms = Math.sqrt(
        meter.samples.reduce((sum, sample) => sum + sample * sample, 0) / meter.samples.length,
      );
      if (!Number.isFinite(rms)) {
        this.#setMeter(meter, 'unavailable');
        continue;
      }
      // Two high samples to enter, three quiet samples to leave. Separate
      // thresholds avoid flicker; a silent enabled microphone remains silent.
      if (meter.state === 'speaking') {
        meter.release = rms < 0.015 ? meter.release + 1 : 0;
        if (meter.release >= 3) {
          meter.attack = 0;
          this.#setMeter(meter, 'silent');
        }
      } else {
        meter.attack = rms >= 0.025 ? meter.attack + 1 : 0;
        this.#setMeter(meter, meter.attack >= 2 ? 'speaking' : 'silent');
        meter.release = 0;
      }
    }
  };

  #removeMeter(id: string) {
    const meter = this.#meters.get(id);
    if (!meter) return;
    this.#meters.delete(id);
    meter.track.removeEventListener('ended', meter.onEnded);
    meter.track.removeEventListener('mute', meter.onAvailability);
    meter.track.removeEventListener('unmute', meter.onAvailability);
    meter.node.disconnect(meter.analyser);
    meter.analyser.disconnect();
    if (this.#outputs.get(id)?.node !== meter.node) meter.node.disconnect();
    this.#setMeter(meter, 'unavailable');
    meter.listeners.clear();
    if (this.#meters.size === 0) {
      clearInterval(this.#meterTimer);
      this.#meterTimer = undefined;
    }
    this.#updateBlocked();
  }

  #updateBlocked = () => {
    this.#invalidateMeters();
    const blocked =
      !this.#closed &&
      (this.#outputs.size > 0 || this.#meters.size > 0) &&
      (this.#context?.state !== 'running' || this.#resumeError !== null);
    if (blocked === this.#blocked) return;
    this.#blocked = blocked;
    this.notify();
  };

  #startPlayback(output: AudioOutput) {
    void output.playback.play().catch((error: unknown) => {
      if (this.#closed || this.#outputs.get(output.track.id) !== output) return;
      this.#resumeError = error instanceof Error ? error.name : 'UnknownError';
      this.#updateBlocked();
    });
  }
}
