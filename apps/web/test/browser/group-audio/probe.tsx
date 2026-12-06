import { io } from 'socket.io-client';
import { createRoot } from 'react-dom/client';
import { CallControllerOwner } from '../../../src/features/live/runtime/callController';
import { createSessionProjectionInitializer } from '../../../src/features/live/runtime/sessionProjectionSocket';
import { initializeMainMedia } from '../../../src/features/live/runtime/mainMedia';
import { requestMainTicket } from '../../../src/features/live/runtime/mainConnection';
import { waitForMain } from '../../../src/features/live/runtime/mainConnection';
import { authApi } from '../../../src/features/auth/session';
import { RoomAudioControls } from '../../../src/features/live/room/RoomAudioControls';
import type { RoomCommandEvent } from '../../../src/features/live/runtime/discussionRuntime';
import type { SessionProjectionRuntime } from '../../../src/features/live/runtime/sessionProjectionRuntime';
import '../../../src/features/live/live-v11.css';
import { NativeAudioContext, MeasuredContext, getAnalyser } from './measurement';

// Test-only capture consists of deterministic tones. Media/control/output below
// are production implementations; no physical microphone or recording is used.
window.AudioContext = MeasuredContext;
const root = createRoot(document.querySelector('#root')!);
const owner = new CallControllerOwner();
let socket: ReturnType<typeof io>, projection: SessionProjectionRuntime;
let resources: Awaited<ReturnType<typeof initializeMainMedia>>;
let identity: Parameters<CallControllerOwner['acquire']>[0];
let input: AudioContext | undefined;
const lifetime = new AbortController();
const synchronize = async () => {
  await waitForMain(
    () =>
      projection.getSnapshot().status === 'ready'
        ? (projection.getSnapshot().cursor ?? undefined)
        : undefined,
    projection.subscribe,
    lifetime.signal,
  );
};
const render = () => {
  if (resources && identity)
    root.render(
      <>
        <button onClick={() => owner.enableAudio(identity)}>Bật tiếng</button>
        <RoomAudioControls
          owner={owner}
          identity={identity}
          projection={projection.getSnapshot().projection}
          commands={resources.discussion}
        />
      </>,
    );
};
owner.subscribe(render);
const probe = {
  async start(target: { channelId: string; workspaceId: string }, frequency: number) {
    const csrf = await authApi.csrf(lifetime.signal);
    socket = io(location.origin, {
      transports: ['websocket'],
      withCredentials: true,
      reconnection: false,
      auth: { csrfToken: csrf, sessionProjectionVersion: 2 },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', () => reject(new Error('socket connect failed')));
    });
    const ticket = await requestMainTicket(target.channelId, crypto.randomUUID(), lifetime.signal);
    const joined = await socket
      .timeout(10_000)
      .emitWithAck('session.join', { requestId: crypto.randomUUID(), ticket: ticket.ticket });
    if (joined.error) throw new Error(joined.error.code);
    identity = {
      sessionId: ticket.sessionId,
      epoch: ticket.epoch,
      participantId: joined.data.result.participantId,
      callGeneration: joined.data.result.callGeneration,
    };
    const getUserMedia = async () => {
      input ??= new NativeAudioContext();
      await input.resume();
      const oscillator = input.createOscillator();
      oscillator.frequency.value = frequency;
      const gain = input.createGain();
      gain.gain.value = 0.08;
      const destination = input.createMediaStreamDestination();
      oscillator.connect(gain).connect(destination);
      oscillator.start();
      return destination.stream;
    };
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: getUserMedia,
      configurable: true,
    });
    const handle = await owner.acquire(
      identity,
      createSessionProjectionInitializer({
        owner,
        socket,
        onRuntime: (value) => {
          projection = value;
          value.subscribe(render);
        },
        initialize: async (accepted, signal, media) => {
          resources = await initializeMainMedia({
            identity: accepted,
            signal,
            media,
            projection,
            socket,
            preferences: {
              microphone: { enabled: false, deviceId: '' },
              camera: { enabled: false, deviceId: '' },
            },
            onView: render,
            onError: () => {},
          });
          return resources.dispose;
        },
      }),
      { userId: `probe-${frequency}`, workspaceId: target.workspaceId },
    );
    identity = handle.identity;
    render();
    return { participantId: identity.participantId, socketId: socket.id };
  },
  async mic() {
    await resources.devices.start('microphone');
    owner.enableAudio(identity);
  },
  async stopMic() {
    await resources.devices.stop('microphone');
  },
  async control(event: RoomCommandEvent, payload: object) {
    if (!event.startsWith('host.help.') && !event.startsWith('announcement.')) projection.resync();
    await synchronize();
    await resources.discussion.run(event, payload);
    await synchronize();
    return resources.discussion.getSnapshot();
  },
  enable() {
    owner.enableAudio(identity);
  },
  suspendAudio() {
    const context = getAnalyser()?.context;
    if (context instanceof NativeAudioContext) return context.suspend();
  },
  async command(event: string, payload: object) {
    await synchronize();
    const cursor = projection.getSnapshot().cursor;
    if (!cursor) throw new Error('projection not ready');
    const ack = await socket.timeout(10_000).emitWithAck(event, {
      requestId: crypto.randomUUID(),
      sessionId: identity.sessionId,
      epoch: identity.epoch,
      callGeneration: identity.callGeneration,
      expectedPolicyRevision: cursor.policyRevision,
      payload,
    });
    if (ack.error) throw new Error(ack.error.code);
    if (!event.startsWith('announcement.')) {
      projection.resync();
      await synchronize();
    }
    return ack.data.result;
  },
  state() {
    return {
      projection: projection.getSnapshot().projection,
      audio: owner.getAudioSettings(),
      devices: resources.devices.getSnapshot(),
      diagnostics: owner.getAudioDiagnostics(),
    };
  },
  level(key: string, volume: number, muted = false) {
    owner.setAudioLevel(identity, key, { volume, muted });
  },
  spectrum(frequency: number) {
    const analyser = getAnalyser();
    if (!analyser) return -200;
    const values = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(values);
    const bin = Math.round((frequency * analyser.fftSize) / analyser.context.sampleRate);
    return Math.max(-200, ...values.slice(bin - 2, bin + 3));
  },
  dispose() {
    owner.shutdown();
    lifetime.abort();
    socket?.disconnect();
    void input?.close();
  },
};
Object.assign(window, { audioProbe: probe });
