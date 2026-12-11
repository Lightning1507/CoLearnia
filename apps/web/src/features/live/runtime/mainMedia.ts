import { Device, type types as MediaTypes } from 'mediasoup-client';
import type { Socket } from 'socket.io-client';
import {
  mediaTransportCreateAckSchema,
  mediaTransportConnectAckSchema,
} from '@colearnia/contracts';
import type { MediaSourceDescriptor, SessionProjection } from '@colearnia/contracts';
import type { CallIdentity } from './callController';
import type { MediaSnapshotRuntime } from './mediaSnapshotRuntime';
import type { SessionProjectionRuntime } from './sessionProjectionRuntime';
import type { LobbyDevicePreferences } from '../lobby/LobbyDeviceCheck';
import { bindMediaBootstrapSocket } from './mediaBootstrap';
import { bindMediaSourceSocket } from './mediaSourceSocket';
import { createDeviceMediaSocket } from './deviceMediaSocket';
import { bindScreenShareSocket } from './screenShareSocket';
import { receiveMainSource } from './receiveMainAudio';
import { mainCommand, MainCallError, waitForMain } from './mainConnection';
import { summarizeAudioStats } from './audioDiagnostics';
import { sameDeviceBinding } from './deviceMedia';
import type { DeviceMediaContext } from './deviceMedia';
import { DiscussionRuntime } from './discussionRuntime';
import { RecordingRuntime } from './recordingRuntime';
import { activityMediaControls, bindActivityMediaTransitions } from './activityMedia';

export type MainMediaView = {
  projection: SessionProjection | null;
  stream: MediaStream | undefined;
  stageSource?: MediaSourceDescriptor | undefined;
  shareLabel: string | undefined;
};

// One media composition per accepted generation. Lazy transports avoid creating
// idle native transports that cannot complete DTLS before their connect deadline.
export async function initializeMainMedia({
  identity,
  socket,
  signal,
  media,
  projection,
  preferences,
  onView,
  onError,
}: {
  identity: CallIdentity;
  socket: Socket;
  signal: AbortSignal;
  media: MediaSnapshotRuntime;
  projection: SessionProjectionRuntime;
  preferences: LobbyDevicePreferences;
  onView(view: MainMediaView): void;
  onError(error: unknown): void;
}) {
  const lifetime = new AbortController();
  signal = AbortSignal.any([signal, lifetime.signal]);
  const device = new Device();
  const bootstrap = bindMediaBootstrapSocket(
    socket,
    () => projection.getMediaBinding()?.cursor ?? null,
    {
      signal,
      subscribeContext: projection.subscribe,
    },
  );
  const unbindMedia = bindMediaSourceSocket(media, socket, signal);
  type Direction = 'SEND' | 'RECV';
  type Binding = { binding: DeviceMediaContext; abort: AbortController };
  type BoundTransport = Binding & { transport: MediaTypes.Transport };
  const transports = new Map<Direction, BoundTransport>();
  const pending = new Map<Direction, Binding & { job: Promise<MediaTypes.Transport> }>();
  const tracked = new Set<string>();
  let disposed = false;
  const current = () => {
    signal.throwIfAborted();
    if (disposed) throw new DOMException('Disposed', 'AbortError');
  };
  const envelope = () => {
    current();
    const cursor = projection.getMediaBinding()?.cursor;
    if (!cursor) throw new MainCallError('CONFLICT');
    return {
      sessionId: identity.sessionId,
      epoch: identity.epoch,
      callGeneration: identity.callGeneration,
      expectedPolicyRevision: cursor.policyRevision,
    };
  };
  type ProduceListener = Parameters<typeof bindScreenShareSocket>[4];
  const produceListeners = new Set<ProduceListener>();
  const matchesBinding = (entry: Binding) => {
    const cursor = projection.getMediaBinding()?.cursor;
    return !entry.abort.signal.aborted && !!cursor && sameDeviceBinding(entry.binding, cursor);
  };
  const pruneTransports = () => {
    for (const [direction, entry] of transports) {
      if (matchesBinding(entry) && !entry.transport.closed) continue;
      // Evict before close: native close callbacks can synchronously re-enter.
      transports.delete(direction);
      tracked.delete(entry.transport.id);
      entry.abort.abort();
      entry.transport.close();
    }
    for (const [direction, entry] of pending) {
      if (matchesBinding(entry)) continue;
      pending.delete(direction);
      entry.abort.abort();
    }
  };
  const assertTransport = (direction: Direction, transport: MediaTypes.Transport) => {
    current();
    const entry = transports.get(direction);
    if (!entry || entry.transport !== transport || transport.closed || !matchesBinding(entry))
      throw new DOMException('Transport binding changed', 'AbortError');
  };
  const ensureTransport = (direction: Direction) => {
    current();
    pruneTransports();
    const cursor = projection.getMediaBinding()?.cursor;
    if (!cursor) return Promise.reject(new DOMException('Media binding unavailable', 'AbortError'));
    const existing = transports.get(direction);
    if (existing) return Promise.resolve(existing.transport);
    const job = pending.get(direction);
    if (job) return job.job;
    const binding = { ...cursor, scope: { ...cursor.scope } };
    const abort = new AbortController();
    const requestSignal = AbortSignal.any([signal, abort.signal]);
    const assertBinding = () => {
      current();
      requestSignal.throwIfAborted();
      const latest = projection.getMediaBinding()?.cursor;
      if (!latest || !sameDeviceBinding(binding, latest))
        throw new DOMException('Transport binding changed', 'AbortError');
    };
    const request = (async () => {
      const servers = await bootstrap.getIceServers();
      assertBinding();
      const input = { ...envelope(), requestId: crypto.randomUUID(), payload: { direction } };
      const ack = mediaTransportCreateAckSchema.parse(
        await mainCommand(socket, 'media.transport.create', input, requestSignal),
      );
      assertBinding();
      if ('error' in ack) throw new MainCallError(ack.error.code);
      const { transportId, ...parameters } = ack.data.result;
      const options = {
        ...parameters,
        id: transportId,
        iceServers: servers,
      } as MediaTypes.TransportOptions;
      const transport =
        direction === 'SEND'
          ? device.createSendTransport(options)
          : device.createRecvTransport(options);
      transports.set(direction, { binding, abort, transport });
      transport.on('connect', ({ dtlsParameters }, callback, errback) => {
        void (async () => {
          assertBinding();
          assertTransport(direction, transport);
          const command = {
            ...envelope(),
            requestId: crypto.randomUUID(),
            payload: { transportId, dtlsParameters },
          };
          const connected = mediaTransportConnectAckSchema.parse(
            await mainCommand(socket, 'media.transport.connect', command, requestSignal),
          );
          assertBinding();
          assertTransport(direction, transport);
          if ('error' in connected || connected.data.result.transportId !== transportId)
            throw new MainCallError('CONFLICT');
          callback();
        })().catch(errback);
      });
      if (direction === 'SEND')
        for (const listener of produceListeners) transport.on('produce', listener);
      transport.on('connectionstatechange', (state) => {
        if (state === 'failed') {
          const entry = transports.get(direction);
          const wasCurrent = entry?.transport === transport && matchesBinding(entry);
          transport.close();
          const cursor = projection.getMediaBinding()?.cursor;
          const replacement = transports.get(direction);
          if (
            !wasCurrent ||
            signal.aborted ||
            !cursor ||
            !sameDeviceBinding(binding, cursor) ||
            (replacement && replacement.transport !== transport)
          )
            return;
          media.resync();
          onError(new MainCallError('DEPENDENCY_UNAVAILABLE'));
        }
      });
      media.resync();
      return transport;
    })();
    const entry = { binding, abort, job: request };
    pending.set(direction, entry);
    void request
      .finally(() => {
        if (pending.get(direction) === entry) pending.delete(direction);
      })
      .catch(() => {});
    return request;
  };
  // This port owns no extra native transport; it creates the shared SEND on demand.
  const send = {
    get id() {
      const entry = transports.get('SEND');
      return entry && matchesBinding(entry) && !entry.transport.closed ? entry.transport.id : '';
    },
    async produce<T extends MediaTypes.AppData = MediaTypes.AppData>(
      options: MediaTypes.ProducerOptions<T>,
    ): Promise<MediaTypes.Producer<T>> {
      current();
      const binding = projection.getMediaBinding()?.cursor;
      if (!binding) throw new DOMException('Publish binding unavailable', 'AbortError');
      const transport = await ensureTransport('SEND');
      assertTransport('SEND', transport);
      const cursor = projection.getMediaBinding()?.cursor;
      if (!cursor || !sameDeviceBinding(binding, cursor))
        throw new DOMException('Publish scope changed', 'AbortError');
      const producer = await transport.produce(options);
      try {
        assertTransport('SEND', transport);
      } catch (error) {
        producer.close();
        throw error;
      }
      return producer;
    },
    on(_event: 'produce', listener: ProduceListener) {
      produceListeners.add(listener);
      transports.get('SEND')?.transport.on('produce', listener);
    },
    off(_event: 'produce', listener: ProduceListener) {
      produceListeners.delete(listener);
      transports.get('SEND')?.transport.off('produce', listener);
    },
  };
  const { devices, produce } = createDeviceMediaSocket(socket, send, signal, preferences, media);
  const picker = bindScreenShareSocket(identity, socket, signal, send, produce);
  const transitions = bindActivityMediaTransitions(projection, devices, signal);
  const discussion = new DiscussionRuntime(
    projection,
    (event, input) => mainCommand(socket, event, input, signal),
    signal,
    transitions.prepare,
  );
  const recording = new RecordingRuntime(
    projection,
    (input) => mainCommand(socket, 'recording.command', input, signal),
    signal,
  );
  let stream: MediaStream | undefined;
  let stageTrack: MediaStreamTrack | undefined;
  let boardSource: MediaSourceDescriptor | undefined;
  const receivers = new Map<string, MediaTypes.Consumer | null>();
  let receiving = false;
  let initialized = false;
  let rerun = false;
  let stopRefresh = () => {};
  const renderView = () => {
    const snapshot = projection.getSnapshot();
    const accepted = snapshot.status === 'ready' ? snapshot.projection : null;
    const localTrack = picker.getStream()?.getVideoTracks()[0];
    const track = localTrack ?? media.getScreenTrack();
    if (track !== stageTrack) {
      stageTrack = track;
      stream = track ? new MediaStream([track]) : undefined;
    }
    const mediaSnapshot = media.getSnapshot();
    const source = mediaSnapshot?.payload.sources.find((item) => item.sourceKind === 'SCREEN');
    const localProducerId = localTrack ? picker.getVideoProducerId() : undefined;
    const screen = localTrack
      ? mediaSnapshot?.payload.ownProducers.find(
          ({ source }) =>
            source.producerId === localProducerId &&
            source.sourceKind === 'SCREEN' &&
            source.publicationState === 'PUBLISHING',
        )?.source
      : mediaSnapshot?.payload.sources.find(
          (item) => item.sourceKind === 'SCREEN' && item.publicationState === 'PUBLISHING',
        );
    const sameAudience = accepted && mediaSnapshot?.audienceEpoch === accepted.viewer.audienceEpoch;
    if (
      sameAudience &&
      media.getCameraSnapshot().synchronized &&
      mediaSnapshot?.policyRevision === accepted.policyRevision
    ) {
      boardSource = track ? screen : undefined;
    } else if (
      !sameAudience ||
      accepted.viewer.scope.type !== 'MAIN' ||
      !accepted.permissions.readBoard ||
      screen?.scope.type !== 'MAIN' ||
      boardSource?.sourceId !== screen.sourceId ||
      boardSource?.sourceGeneration !== screen?.sourceGeneration ||
      boardSource?.sourceRevision !== screen?.sourceRevision
    ) {
      boardSource = undefined;
    }
    // Retain board identity during same-audience media resync. The video binding
    // above continues to use only the track the media runtime currently exposes.
    const name = accepted?.participants.find(
      (item) => item.participantId === source?.ownerParticipantId,
    )?.displayName;
    onView({
      projection: accepted,
      stream,
      stageSource: boardSource,
      shareLabel: source ? `${name ?? 'Thành viên'} đang chia sẻ` : undefined,
    });
  };
  const updateView = () => {
    const binding = projection.getMediaBinding();
    media.updateAudioProjection?.(binding);
    const accepted = binding?.projection;
    const cursor = binding?.cursor ?? null;
    if (accepted)
      devices.setPermissions({
        microphone: !!accepted?.permissions.publishMic,
        camera: !!accepted?.permissions.publishCamera,
      });
    devices.updateContext(
      cursor,
      !!projection.getMediaTransition(),
      transitions.getMicrophoneToken(),
    );
    if (accepted)
      devices.setDiscussionGroup(
        accepted.viewer.scope.type === 'GROUP' ? accepted.viewer.scope.groupId : undefined,
      );
    picker.updateContext(cursor && accepted ? { ...cursor, projection: accepted } : null);
    renderView();
  };
  const receive = async () => {
    if (!initialized) return;
    if (receiving) {
      rerun = true;
      return;
    }
    receiving = true;
    try {
      do {
        rerun = false;
        current();
        const snapshot = media.getSnapshot();
        if (!snapshot || !media.getCameraSnapshot().synchronized) break;
        for (const { transport } of transports.values()) {
          const descriptor = snapshot.payload.ownTransports.find(
            (item) => item.transportId === transport.id,
          );
          if (descriptor && !tracked.has(transport.id)) {
            if (media.trackOwnTransport(snapshot, descriptor, transport)) tracked.add(transport.id);
          }
        }
        const sources = snapshot.payload.sources.filter(
          (item) => item.ownerParticipantId !== identity.participantId,
        );
        for (const source of sources) {
          current();
          const receiveBinding = projection.getMediaBinding()?.cursor;
          if (!receiveBinding) break;
          const key = `${source.sourceId}:${source.sourceGeneration}:${source.producerId}`;
          if (receivers.has(key) || receivers.size >= 64) continue;
          receivers.set(key, null);
          try {
            const recv = await ensureTransport('RECV');
            assertTransport('RECV', recv);
            // Transport creation may trigger a newer snapshot; attach only against that accepted baseline.
            const latest = await waitForMain(
              () => (media.getCameraSnapshot().synchronized ? media.getSnapshot() : undefined),
              media.subscribeCameras,
              signal,
            );
            assertTransport('RECV', recv);
            if (!latest.payload.sources.some((item) => item.producerId === source.producerId)) {
              receivers.delete(key);
              continue;
            }
            const currentSource = latest.payload.sources.find(
              (item) => item.producerId === source.producerId,
            )!;
            const consumer = await receiveMainSource({
              media,
              snapshot: latest,
              source: currentSource,
              transport: recv,
              rtpCapabilities: device.rtpCapabilities,
              command: (event, input) => mainCommand(socket, event, input, signal),
              signal,
            });
            try {
              assertTransport('RECV', recv);
              if (consumer.closed) throw new DOMException('Consumer binding changed', 'AbortError');
            } catch (error) {
              consumer.close();
              throw error;
            }
            receivers.set(key, consumer);
            consumer.observer.once('close', () => {
              receivers.delete(key);
            });
          } catch (error) {
            receivers.delete(key);
            if (
              !signal.aborted &&
              !disposed &&
              !!projection.getMediaBinding()?.cursor &&
              sameDeviceBinding(receiveBinding, projection.getMediaBinding()!.cursor) &&
              !(error instanceof DOMException && error.name === 'AbortError')
            )
              onError(error);
          }
        }
      } while (rerun);
    } finally {
      receiving = false;
    }
  };
  const changed = () => {
    if (!disposed && !signal.aborted) {
      pruneTransports();
      if (projection.getSnapshot().status === 'closed') {
        onError(new MainCallError('FORBIDDEN'));
        return;
      }
      updateView();
      void receive().catch(() => {});
    }
  };
  const unsubscribeProjection = projection.subscribe(changed);
  const unsubscribeMedia = media.subscribeCameras(changed);
  const unsubscribePicker = picker.subscribe(() => {
    if (!disposed) renderView();
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    media.updateAudioProjection?.(null);
    lifetime.abort();
    unsubscribeProjection();
    unsubscribeMedia();
    unsubscribePicker();
    unbindMedia();
    stopRefresh();
    devices.dispose();
    picker.dispose();
    for (const entry of transports.values()) {
      entry.abort.abort();
      entry.transport.close();
    }
    for (const entry of pending.values()) entry.abort.abort();
    transports.clear();
    pending.clear();
    receivers.clear();
    signal.removeEventListener('abort', dispose);
  };
  signal.addEventListener('abort', dispose, { once: true });
  try {
    for (;;) {
      await waitForMain(
        () => projection.getMediaBinding() ?? undefined,
        projection.subscribe,
        signal,
      );
      try {
        if (!device.loaded) await bootstrap.loadDevice(device);
        current();
        await bootstrap.getIceServers();
        current();
        break;
      } catch (error) {
        current();
        // A new audience can arrive while bootstrap is in flight. The old HTTP
        // job is aborted; retry the current binding without replacing the call.
        if (!(error instanceof DOMException && error.name === 'AbortError')) throw error;
      }
    }
    initialized = true;
    stopRefresh = bootstrap.maintainIceServers(
      () => [...transports.values()].filter(matchesBinding).map(({ transport }) => transport),
      onError,
    );
    changed();
    return {
      discussion,
      recording,
      activity: activityMediaControls(discussion),
      devices,
      picker,
      dispose,
      async inspectAudio() {
        current();
        const transportStats = await Promise.all(
          [...transports].map(async ([direction, { transport }]) => ({
            direction,
            state: transport.connectionState,
            closed: transport.closed,
            audio: summarizeAudioStats(await transport.getStats()),
          })),
        );
        current();
        return {
          microphone: devices.getSnapshot().microphone.phase,
          synchronized: media.getCameraSnapshot().synchronized,
          remoteMicSources:
            media
              .getSnapshot()
              ?.payload.sources.filter(
                (source) =>
                  source.sourceKind === 'MIC' &&
                  source.ownerParticipantId !== identity.participantId,
              ).length ?? 0,
          audioConsumers: [...receivers.values()].filter(
            (consumer) => consumer?.kind === 'audio' && !consumer.closed,
          ).length,
          audioReceiverTracks: [...receivers.values()]
            .filter(
              (consumer): consumer is MediaTypes.Consumer =>
                !!consumer && consumer.kind === 'audio',
            )
            .map((consumer) => ({
              closed: consumer.closed,
              paused: consumer.paused,
              enabled: consumer.track.enabled,
              muted: consumer.track.muted,
              readyState: consumer.track.readyState,
              currentSource:
                media
                  .getSnapshot()
                  ?.payload.sources.some(
                    (source) =>
                      source.producerId === consumer.producerId && source.sourceKind === 'MIC',
                  ) ?? false,
              serverReady:
                media
                  .getSnapshot()
                  ?.payload.ownConsumers.find((binding) => binding.consumerId === consumer.id)
                  ?.ready ?? null,
              serverPaused:
                media
                  .getSnapshot()
                  ?.payload.ownConsumers.find((binding) => binding.consumerId === consumer.id)
                  ?.paused ?? null,
            })),
          transports: transportStats,
        };
      },
      async startDevices() {
        if (preferences.microphone.enabled) await devices.start('microphone');
        current();
        if (preferences.camera.enabled) await devices.start('camera');
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
