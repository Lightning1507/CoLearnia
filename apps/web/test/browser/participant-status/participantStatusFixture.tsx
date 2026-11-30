import { useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { MediaSourceDescriptor, SessionProjection } from '@colearnia/contracts';
import { AudioGraph } from '../../../src/features/audio/runtime/audioGraph';
import { MediaSnapshotRuntime } from '../../../src/features/live/runtime/mediaSnapshotRuntime';
import { CallControllerContext } from '../../../src/features/live/runtime/callControllerContext';
import { ParticipantRoster } from '../../../src/features/live/room/ParticipantRoster';
import { MeetingTiles } from '../../../src/features/live/room/CameraTiles';
import { applySnapshot, context } from '../camera-tiles/fixtures';
import '../../../src/styles/global.css';
import '../../../src/features/live/live-v11.css';

const abort = new AbortController();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
let audioContext: AudioContext;
let graph: AudioGraph;
let media = new MediaSnapshotRuntime(context, abort.signal);
media.updateContext(context);
media.subscribeParticipantMedia(notify);
const people = Array.from({ length: 5 }, (_, i) => ({
  participantId: String(i + 3).repeat(24),
  displayName: ['An', 'Bình', 'Chi', 'Dung', 'Em'][i]!,
  role: i === 0 ? ('HOST' as const) : ('MEMBER' as const),
}));
const projection = {
  sessionId: context.sessionId,
  epoch: context.epoch,
  policyRevision: context.policyRevision,
  viewer: context,
  participants: people,
} as unknown as SessionProjection;
const source = {
  subscribe: (fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  getSnapshot: () => ({ status: 'idle' as const }),
  getAudioBlocked: () => false,
  enableAudio: () => {},
  getCameraSnapshot: media.getCameraSnapshot,
  getParticipantMediaSnapshot: () => media.getParticipantMediaSnapshot(),
};
const gains: GainNode[] = [];
const sources: MediaSourceDescriptor[] = people.slice(0, 2).map((p, i) => ({
  sourceId: 'mic-' + i,
  producerId: 'producer-' + i,
  sourceGeneration: 1,
  sourceRevision: 1,
  sourceKind: 'MIC',
  kind: 'audio',
  scope: { type: 'MAIN' },
  ownerParticipantId: p.participantId,
  publicationState: 'PUBLISHING',
}));
const bindings = sources.map((s, i) => ({
  sourceId: s.sourceId,
  producerId: s.producerId,
  sourceGeneration: 1,
  sourceRevision: 1,
  consumerId: 'consumer-' + i,
  ready: true,
  paused: false,
}));
let sequence = 0;
async function snapshot() {
  return applySnapshot(media, sources, false, sequence++, bindings);
}
async function start() {
  audioContext = new AudioContext();
  // Fixture instrumentation sends mixed output to a stream sink, never speakers.
  const sink = audioContext.createMediaStreamDestination();
  Object.defineProperty(audioContext, 'destination', { value: sink });
  graph = new AudioGraph(notify, () => audioContext);
  media = new MediaSnapshotRuntime(context, abort.signal, graph);
  media.updateContext(context);
  media.subscribeParticipantMedia(notify);
  await audioContext.resume();
  const view = await snapshot();
  for (let i = 0; i < 2; i++) {
    const oscillator = audioContext.createOscillator();
    oscillator.frequency.value = 250 + i * 200;
    const gain = audioContext.createGain();
    gain.gain.value = 0;
    const destination = audioContext.createMediaStreamDestination();
    oscillator.connect(gain).connect(destination);
    oscillator.start();
    gains.push(gain);
    media.attachConsumer(view, bindings[i]!, {
      attach() {},
      close() {
        oscillator.stop();
        destination.stream.getTracks().forEach((track) => track.stop());
      },
      audioTrack: destination.stream.getAudioTracks()[0]!,
    });
  }
}
export function App() {
  const [started, setStarted] = useState(false);
  const [panel, setPanel] = useState(true);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const state = useSyncExternalStore(source.subscribe, source.getParticipantMediaSnapshot);
  const levels = (a: number, b: number) => {
    gains[0]!.gain.value = a;
    gains[1]!.gain.value = b;
  };
  return (
    <main className="live-v11 meeting-v11" data-workspace-theme={theme} style={{ padding: 24 }}>
      <h1>SCRUM-142 · Mic/camera và người đang nói</h1>
      <p>
        Fixture: snapshot/roster giả lập 5 người; Web Audio thật, nguồn âm tổng hợp. Không phải cuộc
        gọi hai tài khoản hoặc nghiệm thu media server.
      </p>
      <button onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>Đổi theme</button>
      {!started ? (
        <button onClick={() => void start().then(() => setStarted(true))}>Bắt đầu fixture</button>
      ) : (
        <>
          <button onClick={() => levels(0.07, 0)}>An nói</button>{' '}
          <button onClick={() => levels(0, 0.07)}>Bình nói</button>{' '}
          <button onClick={() => levels(0.07, 0.07)}>Cùng nói</button>{' '}
          <button onClick={() => levels(0, 0)}>Im lặng</button>
          <button
            onClick={() => {
              sources[0] = {
                ...sources[0]!,
                sourceRevision: sources[0]!.sourceRevision + 1,
                publicationState:
                  sources[0]!.publicationState === 'PAUSED' ? 'PUBLISHING' : 'PAUSED',
              };
              bindings[0]!.sourceRevision = sources[0]!.sourceRevision;
              void snapshot();
            }}
          >
            Pause/resume mic An
          </button>
          <button onClick={() => media.setSignalingAvailable(false)}>Mất đồng bộ</button>{' '}
          <button
            onClick={() => {
              media.setSignalingAvailable(true);
              void snapshot();
            }}
          >
            Đồng bộ lại
          </button>
          <button
            onClick={() => {
              media.updateContext(null);
              graph.dispose();
            }}
          >
            Rời / thu quyền
          </button>
          <button onClick={() => setPanel(!panel)}>Đóng/mở roster</button>
        </>
      )}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: panel ? '2fr 1fr' : '1fr',
          gap: 24,
          minHeight: 480,
          marginTop: 20,
        }}
      >
        <MeetingTiles
          snapshot={{ synchronized: state.synchronized, cameras: [] }}
          participantNames={Object.fromEntries(people.map((p) => [p.participantId, p.displayName]))}
          localParticipantId={undefined}
          shared={false}
          participantMedia={state}
          projection={projection}
        />
        {panel && <ParticipantRoster projection={projection} />}
      </div>
      <pre>{JSON.stringify(graph?.getDiagnostics() ?? {}, null, 2)}</pre>
    </main>
  );
}
window.addEventListener(
  'pagehide',
  () => {
    abort.abort();
    graph?.dispose();
  },
  { once: true },
);
createRoot(document.getElementById('root')!).render(
  <CallControllerContext.Provider value={source}>
    <App />
  </CallControllerContext.Provider>,
);
