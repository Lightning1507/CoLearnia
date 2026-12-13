import type {
  LiveContext,
  RecordingCommand,
  RecordingStatus,
  RecordingStartPending,
  RecordingStartResolution,
  SessionCleanupRequest,
} from '@colearnia/contracts';
import type { types as Media } from 'mediasoup';
import type { CoordinationContext } from '../lib/operation-coordinator.js';
import type { createRecordingRuntime } from './recording-runtime.js';
import { RecordingStartUncertainError } from './recording-runtime.js';
import type { RecordingIdentity } from './recording-model.js';
import { openRecordingHelper } from './recording-helper.js';
import type { RecordingParticipant } from './recording-helper.js';

type Store = Awaited<ReturnType<typeof createRecordingRuntime>>;
const sourceReadFailureLimit = 3;

// The composition classifies a confirmed authority/session denial separately
// from a dependency failure. Neither case authorizes reuse of an old snapshot.
export class RecorderSnapshotError extends Error {
  constructor(readonly retryable: boolean) {
    super('Recorder source authority unavailable');
  }
}
type Source = {
  native: Media.Producer;
  callGeneration: number;
  descriptor: {
    sourceId: string;
    sourceGeneration: number;
    sourceKind: string;
    ownerParticipantId: string;
  };
};
type Pipe = { close(): void; cut?(): void };
function boundedNative<T>(work: Promise<T>, late?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(new Error('Recording native deadline'));
    }, 5000).unref();
    void work.then(
      (value) => {
        clearTimeout(timer);
        if (expired) late?.(value);
        else resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
type Attempt = {
  sessionId: string;
  epoch: string;
  identity?: RecordingIdentity;
  revision: number;
  requestId: string;
  actorId: string;
  stopping: boolean;
  cancelled: boolean;
  captured: boolean;
  startup?: Promise<void>;
  cut?: Promise<void>;
  finishing?: Promise<void>;
  stoppedState?: Promise<void>;
  allocation?: Promise<unknown>;
  inputStoppedAt?: Date;
  retry?: boolean;
  terminal?: boolean;
  handingOff?: boolean;
  startInput?: Parameters<Store['reserveRecording']>[0];
  uncertainStart?: boolean;
  sourceReadFailures?: number;
  rosterKey?: string;
  helper?: ReturnType<typeof openRecordingHelper>;
  pipes: Map<string, Pipe>;
  pending: Set<Pipe>;
  deadline?: NodeJS.Timeout;
};
export class RecorderError extends Error {
  constructor(readonly code: 'CONFLICT' | 'FORBIDDEN' | 'DEPENDENCY_UNAVAILABLE' | 'SERVER_BUSY') {
    super(code);
  }
}

// Owns one bounded recording attempt, not call ownership or a second media registry.
export function createMainRecorder(options: {
  store: Store;
  python: string;
  script: string;
  reservedBytes: number;
  sourceLimit: number;
  authorize(
    socketId: string,
    input: RecordingCommand,
    host: boolean,
    use?: () => void,
  ): Promise<LiveContext>;
  snapshot(
    sessionId: string,
    epoch: string,
  ): Promise<{ router: Media.Router; sources: Source[]; participants: RecordingParticipant[] }>;
  status(sessionId: string, epoch: string, recordingId?: string): Promise<RecordingStatus | null>;
  replayStart?(
    sessionId: string,
    epoch: string,
    actorId: string,
    requestId: string,
  ): Promise<RecordingStatus | null>;
  processBusy(): Promise<boolean>;
  ready(): boolean;
  report(): void;
  helper?: typeof openRecordingHelper;
}) {
  let active: Attempt | undefined;
  let admitting = false;
  let closed = false;
  let syncing = false;
  const helperFactory = options.helper ?? openRecordingHelper;
  const pendingStart = (attempt: Attempt): RecordingStartPending => ({
    state: 'START_UNCERTAIN',
    sessionId: attempt.sessionId,
    epoch: attempt.epoch,
    startRequestId: attempt.requestId,
    cleanupPending: true,
  });
  let reservation: { socketId: string; input: RecordingCommand; actorId: string } | undefined;

  function stopInputs(attempt: Attempt, cancel = false) {
    attempt.cancelled ||= cancel;
    attempt.stopping = true;
    clearTimeout(attempt.deadline);
    // Native close is synchronous, including in-flight consumers not yet registered.
    for (const pipe of [...attempt.pipes.values(), ...attempt.pending]) {
      if (pipe.cut) pipe.cut();
      else pipe.close();
    }
    attempt.pipes.clear();
    attempt.pending.clear();
    attempt.cut ??= (async () => {
      // STARTING may be awaiting reservation/sink; startup checks stopping before spawn.
      if (attempt.helper) {
        try {
          if (!attempt.captured) {
            await attempt.helper.kill();
            attempt.cancelled = true;
          } else await attempt.helper.cut();
        } catch {
          await attempt.helper.kill();
          attempt.cancelled = true;
        }
      }
      cutComplete.add(attempt);
      attempt.inputStoppedAt = new Date();
    })();
    attempt.stoppedState ??= (async () => {
      await attempt.cut;
      await attempt.allocation?.catch(() => {});
      await attempt.startup?.catch(() => {});
      if (!attempt.identity) return;
      for (let tries = 0; tries < 2; tries++) {
        try {
          await options.store.stopRecording(
            attempt.identity,
            attempt.revision,
            attempt.inputStoppedAt,
          );
          attempt.revision++;
          return;
        } catch (error) {
          const current = await options.status(
            attempt.sessionId,
            attempt.epoch,
            attempt.identity.recordingId,
          );
          if (
            !current ||
            current.recordingId !== attempt.identity.recordingId ||
            current.attemptId !== attempt.identity.attemptId ||
            current.generation !== attempt.identity.generation
          )
            throw error;
          if (['PROCESSING', 'READY', 'FAILED'].includes(current.state)) {
            attempt.terminal = true;
            return;
          }
          if (current.revision < attempt.revision) throw error;
          attempt.revision = current.revision;
          if (current.state === 'STOPPING') return;
          // captureReady may have committed before its ACK was lost. Only the
          // same identity's confirmed writable revision may be used for a retry.
          if (!['STARTING', 'RECORDING'].includes(current.state) || tries === 1) throw error;
        }
      }
    })();
    attempt.finishing ??= (async () => {
      await attempt.stoppedState;
      if (!attempt.identity || attempt.terminal) return;
      try {
        if (!attempt.captured || attempt.cancelled) throw new Error('Recording cancelled');
        await attempt.helper!.drain();
        if (attempt.cancelled) throw new Error('Recording cancelled');
        await sinkFor.get(attempt)?.close();
        if (attempt.cancelled) throw new Error('Recording cancelled');
        attempt.handingOff = true;
        await options.store.handoffClosedRecording(attempt.identity, attempt.revision);
      } catch {
        await attempt.helper?.kill();
        await sinkFor.get(attempt)?.cancel();
        await options.store.discardStoppedRecording(attempt.identity, attempt.revision);
      }
    })().catch(async () => {
      // Unknown DB outcomes retain the identity/slot. Re-read the same attempt;
      // never infer that a successful handoff/receipt can be deleted.
      attempt.cancelled = true;
      await attempt.helper?.kill();
      await sinkFor
        .get(attempt)
        ?.cancel()
        .catch(() => {});
      attempt.retry = true;
      options.report();
    });
    return attempt.cut;
  }
  const sinkFor = new WeakMap<Attempt, Awaited<ReturnType<Store['openRecordingSink']>>>();

  async function readSnapshot(attempt: Attempt) {
    try {
      return await options.snapshot(attempt.sessionId, attempt.epoch);
    } catch (error) {
      if (error instanceof RecorderSnapshotError) throw error;
      throw new RecorderSnapshotError(true);
    }
  }

  function quarantineInputs(attempt: Attempt) {
    // Revoke native exports synchronously, then remove their helper branches
    // (including cached frames). Keep only black/silent fallback until a fresh
    // authorized snapshot succeeds; do not cut the capture clock or writer.
    for (const pipe of [...attempt.pipes.values(), ...attempt.pending]) pipe.close();
    attempt.pipes.clear();
    attempt.pending.clear();
    delete attempt.rosterKey;
    void attempt.helper?.participants([]).catch(() => {
      void stopInputs(attempt, true);
    });
  }

  async function attach(attempt: Attempt, router: Media.Router, source: Source) {
    const key = source.native.id;
    const native = await boundedNative(
      router.createPlainTransport({
        listenInfo: { protocol: 'udp', ip: '127.0.0.1' },
        rtcpMux: false,
        comedia: false,
      }),
      (value) => value.close(),
    );
    const pipe: Pipe = { close: () => native.close() };
    attempt.pending.add(pipe);
    const name =
      (source.descriptor.sourceKind === 'SCREEN' ? 'screen_' : 'source_') +
      source.descriptor.sourceId.replaceAll('-', '_');
    const generation = source.descriptor.sourceGeneration;
    let removed = false;
    function retire(remove: boolean) {
      if (removed) return;
      removed = true;
      native.close();
      if (attempt.pipes.get(key) === pipe) attempt.pipes.delete(key);
      attempt.pending.delete(pipe);
      if (remove)
        void attempt.helper?.remove(name, generation).catch(() => {
          void stopInputs(attempt, true);
        });
    }
    function close() {
      retire(true);
    }
    pipe.close = close;
    // Stop gates native input without flushing already accepted branch buffers;
    // those drain through EOS outside the input-stop gate, as in the PoC.
    pipe.cut = () => retire(false);
    try {
      if (attempt.stopping || source.native.closed || source.native.paused) return close();
      const consumer = await boundedNative(
        native.consume({
          producerId: key,
          rtpCapabilities: router.rtpCapabilities,
          paused: true,
          enableRtx: false,
        }),
        (value) => value.close(),
      );
      consumer.on('producerclose', close);
      consumer.on('producerpause', close);
      if (attempt.stopping || removed) return close();
      const ports = await attempt.helper!.add({
        name,
        generation,
        kind: consumer.kind,
        scope: 'MAIN',
        ip: '127.0.0.1',
        rtpPort: 0,
        rtcpPort: 0,
        rtpParameters: consumer.rtpParameters,
        participantId: source.descriptor.ownerParticipantId,
        sourceKind: source.descriptor.sourceKind,
        callGeneration: source.callGeneration,
      });
      // ACK can cross a source revoke, host help or a scope transition.
      const current = await readSnapshot(attempt);
      if (
        attempt.stopping ||
        removed ||
        !current.sources.some((item) => item.native === source.native) ||
        !current.participants.some(
          (person) =>
            person.participantId === source.descriptor.ownerParticipantId &&
            person.callGeneration === source.callGeneration,
        )
      )
        return close();
      await boundedNative(
        native.connect({ ip: '127.0.0.1', port: ports.rtpPort, rtcpPort: ports.rtcpPort }),
      );
      if (attempt.stopping || removed || source.native.closed || source.native.paused)
        return close();
      await boundedNative(consumer.resume());
      if (attempt.stopping || removed) return close();
      attempt.pending.delete(pipe);
      attempt.pipes.set(key, pipe);
      if (consumer.kind === 'video') await boundedNative(consumer.requestKeyFrame());
    } catch (error) {
      close();
      throw error;
    }
  }

  async function sync() {
    const attempt = active;
    if (attempt?.uncertainStart && attempt.startInput) {
      if (syncing) return;
      syncing = true;
      try {
        const resolved = await options.store.resolveReservation(attempt.startInput);
        if (!resolved) return; // No confirmed abort: keep the process slot and operation.
        if (resolved.writerClaimed) throw new Error('Uncertain Start has a foreign writer');
        attempt.identity = resolved;
        attempt.revision = resolved.revision;
        delete attempt.uncertainStart;
        delete attempt.stoppedState;
        delete attempt.finishing;
        void stopInputs(attempt, true);
      } catch {
        options.report();
      } finally {
        syncing = false;
      }
      return;
    }
    if (attempt?.retry) {
      attempt.retry = false;
      delete attempt.stoppedState;
      delete attempt.finishing;
      void stopInputs(attempt, true);
    }
    if (!attempt || attempt.stopping || !attempt.helper || syncing) return;
    syncing = true;
    try {
      const snapshot = await readSnapshot(attempt);
      if (snapshot.participants.length > 64) throw new Error('Recording participant budget');
      const sources = snapshot.sources.filter((source) =>
        snapshot.participants.some(
          (person) =>
            person.participantId === source.descriptor.ownerParticipantId &&
            person.callGeneration === source.callGeneration,
        ),
      );
      const wanted = new Set(sources.map((source) => source.native.id));
      for (const [key, pipe] of attempt.pipes) if (!wanted.has(key)) pipe.close();
      const rosterKey = JSON.stringify(snapshot.participants);
      if (!attempt.stopping && rosterKey !== attempt.rosterKey) {
        await attempt.helper.participants(snapshot.participants);
        if (attempt.stopping) return;
        attempt.rosterKey = rosterKey;
      }
      if (sources.length > options.sourceLimit) throw new Error('Recording source budget');
      for (const source of sources) {
        if (attempt.stopping) break;
        if (!attempt.pipes.has(source.native.id)) await attach(attempt, snapshot.router, source);
      }
      attempt.sourceReadFailures = 0;
    } catch (error) {
      if (!attempt.stopping) {
        if (error instanceof RecorderSnapshotError) {
          quarantineInputs(attempt);
          attempt.sourceReadFailures = (attempt.sourceReadFailures ?? 0) + 1;
          if (!error.retryable || attempt.sourceReadFailures >= sourceReadFailureLimit) {
            // Input is denied, but already captured media is still valid.
            void stopInputs(attempt);
          } else options.report();
        } else void stopInputs(attempt, true); // Native/helper/writer failure.
      }
    } finally {
      syncing = false;
    }
  }
  const timer = setInterval(() => {
    void sync();
  }, 250).unref();
  // Bounded operation fences inside the existing recorder. Never evict a fence
  // while the call can still authorize an old command. Capacity fails closed.
  const retiredStarts = new Map<string, { sessionId: string; epoch: string }>();
  const pendingStarts = new Map<string, number>();
  const startKey = (input: RecordingCommand, requestId = input.requestId) =>
    JSON.stringify([input.sessionId, input.epoch, requestId]);
  const actorKey = (input: RecordingCommand, actorId: string, requestId = input.requestId) =>
    JSON.stringify([actorId, startKey(input, requestId)]);
  return {
    // The store calls this with the application's existing coordinator held.
    async verifyStart(
      start: { actorId: string; sessionId: string; epoch: string; startRequestId: string },
      held: CoordinationContext,
      verify: (
        socketId: string,
        input: RecordingCommand & { actorId: string },
        held: CoordinationContext,
      ) => Promise<void>,
    ) {
      const current = reservation;
      if (
        !current ||
        current.actorId !== start.actorId ||
        current.input.requestId !== start.startRequestId ||
        current.input.sessionId !== start.sessionId ||
        current.input.epoch !== start.epoch ||
        active?.stopping
      )
        throw new RecorderError('CONFLICT');
      await verify(current.socketId, { ...current.input, actorId: current.actorId }, held);
    },
    async command(socketId: string, input: RecordingCommand) {
      const pendingKey = input.action === 'START' ? startKey(input) : null;
      if (pendingKey) pendingStarts.set(pendingKey, (pendingStarts.get(pendingKey) ?? 0) + 1);
      try {
        const context = await options.authorize(socketId, input, input.action !== 'STATUS');
        if (input.action === 'RESOLVE_START') {
          if (!input.startRequestId || !options.replayStart)
            throw new RecorderError('DEPENDENCY_UNAVAILABLE');
          const original = input.startRequestId;
          const found = await options.replayStart(
            input.sessionId,
            input.epoch,
            context.auth.userId,
            original,
          );
          const result: RecordingStartResolution = {
            state: 'START_RESOLVED',
            sessionId: input.sessionId,
            epoch: input.epoch,
            startRequestId: original,
            outcome: 'PENDING',
            recording: null,
          };
          // Recheck current authority under the SAME Workspace gate before fencing.
          // Every Start is registered before its first await, so a null read cannot
          // retire an operation whose admission/transaction might still commit.
          await options.authorize(socketId, input, true, () => {
            if (found) {
              result.outcome = 'FOUND';
              result.recording = found;
              return;
            }
            if (
              pendingStarts.has(startKey(input, original)) ||
              (active?.sessionId === input.sessionId &&
                active.epoch === input.epoch &&
                active.actorId === context.auth.userId &&
                active.requestId === original)
            )
              return;
            const key = actorKey(input, context.auth.userId, original);
            if (!retiredStarts.has(key) && retiredStarts.size >= 256)
              throw new RecorderError('SERVER_BUSY');
            retiredStarts.set(key, { sessionId: input.sessionId, epoch: input.epoch });
            result.outcome = 'FENCED';
          });
          return result;
        }
        if (input.action === 'STATUS') {
          if (
            active?.uncertainStart &&
            active.sessionId === input.sessionId &&
            active.epoch === input.epoch
          )
            return pendingStart(active);
          return options.status(input.sessionId, input.epoch, input.recordingId);
        }
        if (input.action !== 'START') {
          const attempt = active;
          if (
            !attempt ||
            !attempt.identity ||
            attempt.sessionId !== input.sessionId ||
            attempt.epoch !== input.epoch ||
            attempt.identity?.recordingId !== input.recordingId ||
            attempt.identity.attemptId !== input.attemptId ||
            attempt.identity.generation !== input.generation
          )
            throw new RecorderError('CONFLICT');
          let cut: Promise<void> | undefined;
          await options.authorize(socketId, input, true, () => {
            if (input.action === 'CANCEL' && (attempt.handingOff || attempt.terminal))
              throw new RecorderError('CONFLICT');
            cut = stopInputs(attempt, input.action === 'CANCEL');
          });
          await cut;
          await attempt.stoppedState;
          return options.status(input.sessionId, input.epoch, input.recordingId);
        }
        // Lost ACK uses STATUS or the same start key; it never creates a replacement attempt.
        if (retiredStarts.has(actorKey(input, context.auth.userId)))
          throw new RecorderError('CONFLICT');
        if (active?.uncertainStart) {
          if (
            active.sessionId === input.sessionId &&
            active.epoch === input.epoch &&
            active.actorId === context.auth.userId &&
            active.requestId === input.requestId
          )
            return pendingStart(active);
          throw new RecorderError('SERVER_BUSY');
        }
        const previous = await options.status(input.sessionId, input.epoch);
        if (
          active?.sessionId === input.sessionId &&
          active.requestId === input.requestId &&
          active.actorId === context.auth.userId
        )
          return previous;
        const replay = await options.replayStart?.(
          input.sessionId,
          input.epoch,
          context.auth.userId,
          input.requestId,
        );
        if (replay) return replay;
        if (closed || !options.ready()) throw new RecorderError('DEPENDENCY_UNAVAILABLE');
        if (admitting) throw new RecorderError('SERVER_BUSY');
        admitting = true;
        try {
          if (active && !active.stopping) throw new RecorderError('SERVER_BUSY');
          if (await options.processBusy()) throw new RecorderError('SERVER_BUSY');
          if (active) {
            await active.finishing;
            active = undefined;
          }
          const attempt: Attempt = {
            sessionId: input.sessionId,
            epoch: input.epoch,
            requestId: input.requestId,
            actorId: context.auth.userId,
            revision: 0,
            stopping: false,
            cancelled: false,
            captured: false,
            pipes: new Map(),
            pending: new Set(),
          };
          active = attempt;
          reservation = { socketId, input, actorId: context.auth.userId };
          const startInput = {
            workspaceId: context.access.workspaceId,
            channelId: context.access.channelId,
            sessionId: input.sessionId,
            epoch: input.epoch,
            actorId: context.auth.userId,
            startRequestId: input.requestId,
            reservedBytes: options.reservedBytes,
          };
          attempt.startInput = startInput;
          const allocation = options.store.reserveRecording(startInput);
          attempt.allocation = allocation;
          const identity = await allocation;
          attempt.identity = identity;
          attempt.revision = identity.revision;
          attempt.startup = (async () => {
            if (attempt.stopping) return;
            const sink = await options.store.openRecordingSink(identity);
            sinkFor.set(attempt, sink);
            if (attempt.stopping) return;
            const helper = helperFactory({
              python: options.python,
              script: options.script,
              write: sink.write,
              fault: () => {
                void stopInputs(attempt, true);
              },
              deadline: () => {
                void stopInputs(attempt);
              },
            });
            attempt.helper = helper;
            const captureStartedAt = await helper.ready;
            if (attempt.stopping) return;
            await options.store.captureReady(identity, attempt.revision, captureStartedAt);
            attempt.revision++;
            if (attempt.stopping) return;
            attempt.captured = true;
            attempt.deadline = setTimeout(
              () => {
                void stopInputs(attempt);
              },
              Math.max(0, captureStartedAt.getTime() + 10_800_000 - Date.now()),
            ).unref();
          })();
          void attempt.startup.catch(() => {
            void stopInputs(attempt, true);
          });
          return options.status(input.sessionId, input.epoch, identity.recordingId);
        } catch (error) {
          if (error instanceof RecordingStartUncertainError && active) {
            // No helper or writer was opened without a confirmed reservation.
            active.uncertainStart = true;
            active.stopping = true;
            active.cancelled = true;
            return pendingStart(active);
          }
          if (active?.identity) void stopInputs(active, true);
          else active = undefined;
          throw error;
        } finally {
          reservation = undefined;
          admitting = false;
        }
      } finally {
        if (pendingKey) {
          const count = (pendingStarts.get(pendingKey) ?? 1) - 1;
          if (count) pendingStarts.set(pendingKey, count);
          else pendingStarts.delete(pendingKey);
        }
      }
    },
    revoke(request: SessionCleanupRequest) {
      if (request.reason === 'SESSION_ENDED')
        for (const [key, scope] of retiredStarts) {
          if (scope.sessionId === request.sessionId && scope.epoch === request.epoch)
            retiredStarts.delete(key);
        }
      const attempt = active;
      if (
        !attempt ||
        attempt.sessionId !== request.sessionId ||
        attempt.epoch !== request.epoch ||
        request.reason !== 'SESSION_ENDED'
      )
        return true;
      void stopInputs(attempt);
      // Native senders are already closed; helper/fallback cut must also settle before ACK.
      return cutComplete.has(attempt);
    },
    async close() {
      closed = true;
      clearInterval(timer);
      if (active) {
        await stopInputs(active);
        await active.finishing;
      }
    },
  };
}
const cutComplete = new WeakSet<object>();
