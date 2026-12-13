import { sameSessionScope, sessionControlBudget } from '@colearnia/contracts';
import type { SessionProjectionCursor } from '@colearnia/contracts';
import type { DeviceKind } from '../lobby/lobbyPreview';

export type DeviceMediaContext = Pick<
  SessionProjectionCursor,
  'sessionId' | 'epoch' | 'callGeneration' | 'audienceEpoch' | 'policyRevision' | 'scope'
>;

export function sameDeviceBinding(left: DeviceMediaContext, right: DeviceMediaContext) {
  return (
    left.sessionId === right.sessionId &&
    left.epoch === right.epoch &&
    left.callGeneration === right.callGeneration &&
    left.audienceEpoch === right.audienceEpoch &&
    sameSessionScope(left.scope, right.scope)
  );
}

type DevicePhase = 'off' | 'starting' | 'on' | 'stopping';
type DeviceState = { phase: DevicePhase; error?: string; cleanupUnconfirmed?: true };
type Snapshot = Record<DeviceKind, DeviceState> & { available: boolean };
type Publication = { close(): Promise<void> };
type MicrophoneContinuation = { token: object; deadline: number };
type Attempt = {
  context: DeviceMediaContext;
  abort: AbortController;
  track?: MediaStreamTrack;
  publication?: Publication;
  detachEnded?: () => void;
  continuation?: MicrophoneContinuation;
  timer?: ReturnType<typeof setTimeout>;
};
type CameraCarry = {
  context: DeviceMediaContext;
  track: MediaStreamTrack;
  closed: Promise<void>;
  timer: ReturnType<typeof setTimeout>;
  resuming: boolean;
  detachEnded: () => void;
};
type MicrophoneCarry = CameraCarry &
  MicrophoneContinuation & { target: DeviceMediaContext['scope'] };

const kinds = ['microphone', 'camera'] as const;
const unconfirmedClose = 'Thiết bị đã tắt. Chưa xác nhận được việc đóng nguồn trên máy chủ.';
const cleanupUnconfirmed = { error: unconfirmedClose, cleanupUnconfirmed: true } as const;

export class DeviceCleanupUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super(unconfirmedClose, { cause });
  }
}

export class DeviceMedia {
  #context: DeviceMediaContext | null = null;
  #disposed = false;
  #listeners = new Set<() => void>();
  #attempts: Partial<Record<DeviceKind, Attempt>> = {};
  #deviceIds: Partial<Record<DeviceKind, string>>;
  #allowed = { microphone: true, camera: true };
  #discussionGroup: string | undefined;
  #cameraCarry: CameraCarry | undefined;
  #microphoneCarry: MicrophoneCarry | undefined;
  #snapshot: Snapshot = {
    available: false,
    microphone: { phase: 'off' },
    camera: { phase: 'off' },
  };

  constructor(
    private readonly capture: (constraints: MediaStreamConstraints) => Promise<MediaStream>,
    private readonly publish: (
      track: MediaStreamTrack,
      context: DeviceMediaContext,
      signal: AbortSignal,
    ) => Promise<Publication>,
    deviceIds: Partial<Record<DeviceKind, string>> = {},
    private readonly retryClose?: (kind: DeviceKind, context: DeviceMediaContext) => Promise<void>,
  ) {
    this.#deviceIds = { ...deviceIds };
  }

  getDeviceId = (kind: DeviceKind) => this.#deviceIds[kind] ?? '';

  // Preference only. Existing start() remains the sole capture/publication path.
  setDeviceId(kind: DeviceKind, deviceId: string) {
    if (
      this.#disposed ||
      !this.#context ||
      this.#snapshot[kind].phase !== 'off' ||
      this.#snapshot[kind].cleanupUnconfirmed ||
      this.#attempts[kind] ||
      (kind === 'camera' ? this.#cameraCarry : this.#microphoneCarry)
    )
      return false;
    this.#deviceIds[kind] = deviceId;
    this.#snapshot = { ...this.#snapshot };
    this.#notify();
    return true;
  }

  getSnapshot = () => this.#snapshot;
  isAllowed = (kind: DeviceKind) => this.#allowed[kind];
  setPermissions(allowed: Record<DeviceKind, boolean>) {
    if (kinds.every((kind) => allowed[kind] === this.#allowed[kind])) return;
    this.#allowed = { ...allowed };
    for (const kind of kinds) if (!allowed[kind]) void this.stop(kind);
    this.#snapshot = { ...this.#snapshot };
    this.#notify();
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  setDiscussionGroup(groupId: string | undefined) {
    this.#discussionGroup = groupId;
  }

  updateContext(
    context: DeviceMediaContext | null,
    retainCameraForMain = false,
    microphoneToken?: object,
  ) {
    if (this.#disposed) return;
    const previous = this.#context;
    this.#context = context;
    const mic = this.#microphoneCarry;
    if (
      mic &&
      (mic.token !== microphoneToken ||
        (context &&
          (context.sessionId !== mic.context.sessionId ||
            context.epoch !== mic.context.epoch ||
            context.callGeneration !== mic.context.callGeneration ||
            (!sameDeviceBinding(context, mic.context) &&
              (context.audienceEpoch <= mic.context.audienceEpoch ||
                !sameSessionScope(context.scope, mic.target))))))
    )
      void this.stop('microphone');
    if (previous && (!context || !sameDeviceBinding(previous, context))) {
      if (retainCameraForMain) this.#holdCamera(previous);
      if (!this.#microphoneCarry) {
        if (context) this.#retire('microphone');
        else void this.stop('microphone');
      }
      if (!this.#cameraCarry) {
        if (context) this.#retire('camera');
        else void this.stop('camera');
      }
    }
    if (context)
      for (const kind of kinds) {
        const attempt = this.#attempts[kind];
        if (attempt?.abort.signal.aborted && !sameDeviceBinding(attempt.context, context))
          this.#retire(kind);
      }
    const carry = this.#cameraCarry;
    if (carry) {
      if (!context) {
        if (!retainCameraForMain) void this.stop('camera');
      } else if (!sameDeviceBinding(carry.context, context)) {
        if (
          context.sessionId === carry.context.sessionId &&
          context.epoch === carry.context.epoch &&
          context.callGeneration === carry.context.callGeneration &&
          context.audienceEpoch > carry.context.audienceEpoch &&
          context.scope.type === 'MAIN' &&
          this.#allowed.camera
        )
          void this.#resumeCamera(carry, context);
        else void this.stop('camera');
      }
    }
    if (this.#snapshot.available !== Boolean(context)) {
      this.#snapshot = { ...this.#snapshot, available: Boolean(context) };
      this.#notify();
    }
  }

  async start(kind: DeviceKind) {
    if (kind === 'camera' && this.#cameraCarry) return;
    if (kind === 'microphone' && this.#microphoneCarry) return;
    return this.#start(kind);
  }

  async #start(
    kind: DeviceKind,
    retained?: MediaStreamTrack,
    continuation?: MicrophoneContinuation,
  ) {
    const context = this.#context;
    if (
      !context ||
      this.#disposed ||
      this.#attempts[kind] ||
      this.#snapshot[kind].phase !== 'off' ||
      !this.#allowed[kind]
    ) {
      retained?.stop();
      return;
    }
    const unresolved = this.#snapshot[kind].cleanupUnconfirmed ? cleanupUnconfirmed : {};
    const attempt: Attempt = {
      context,
      abort: new AbortController(),
      ...(continuation && { continuation }),
    };
    this.#attempts[kind] = attempt;
    if (continuation) {
      attempt.timer = setTimeout(
        () => {
          if (this.#attempts[kind] === attempt) void this.stop(kind);
        },
        Math.max(0, continuation.deadline - performance.now()),
      );
    }
    this.#set(kind, { phase: 'starting', ...unresolved });
    let stopped: DeviceState = { phase: 'off', ...unresolved };
    try {
      const deviceId = this.#deviceIds[kind];
      const constraints = deviceId ? { deviceId: { exact: deviceId } } : true;
      const stream = retained
        ? { getTracks: () => [retained] }
        : await this.capture(
            kind === 'microphone'
              ? { audio: constraints, video: false }
              : { audio: false, video: constraints },
          );
      const track = stream
        .getTracks()
        .find((candidate) => candidate.kind === (kind === 'microphone' ? 'audio' : 'video'));
      for (const candidate of stream.getTracks()) {
        if (candidate !== track) candidate.stop();
      }
      if (!track) throw new DOMException('Device track unavailable', 'NotFoundError');
      attempt.track = track;
      track.enabled = false;
      attempt.abort.signal.throwIfAborted();
      if (track.readyState !== 'live')
        throw new DOMException('Device track ended', 'NotReadableError');
      const ended = () => {
        if (this.#attempts[kind] === attempt) void this.stop(kind);
      };
      track.addEventListener('ended', ended, { once: true });
      attempt.detachEnded = () => track.removeEventListener('ended', ended);
      const current = this.#context;
      if (!current) throw new DOMException('Call unavailable', 'AbortError');
      const publication = await this.publish(track, current, attempt.abort.signal);
      if (
        attempt.abort.signal.aborted ||
        (continuation && performance.now() >= continuation.deadline)
      ) {
        // Capture must stop synchronously: close may never settle, and the
        // timeout callback cannot stop an attempt once its signal is aborted.
        attempt.detachEnded?.();
        track.enabled = false;
        track.stop();
        attempt.abort.abort();
        try {
          await publication.close();
        } catch (error) {
          throw new DeviceCleanupUnconfirmedError(error);
        }
        return;
      }
      attempt.publication = publication;
      track.enabled = true;
      this.#set(kind, { phase: 'on' });
    } catch (error) {
      if (error instanceof DeviceCleanupUnconfirmedError) {
        stopped = { phase: 'off', ...cleanupUnconfirmed };
      } else if (!attempt.abort.signal.aborted && !stopped.cleanupUnconfirmed) {
        const message =
          error instanceof Error &&
          (error.name === 'NotAllowedError' || error.name === 'SecurityError')
            ? 'Trình duyệt chưa cấp quyền cho thiết bị.'
            : error instanceof Error &&
                (error.name === 'NotFoundError' || error.name === 'OverconstrainedError')
              ? 'Không tìm thấy thiết bị đã chọn.'
              : 'Không thể bật thiết bị. Hãy thử lại.';
        stopped = { phase: 'off', error: message };
      }
    } finally {
      clearTimeout(attempt.timer);
      if (!attempt.publication) {
        attempt.detachEnded?.();
        attempt.track?.stop();
        if (this.#attempts[kind] === attempt) {
          delete this.#attempts[kind];
          this.#set(kind, stopped);
        }
      }
    }
  }

  invalidateContext(context: DeviceMediaContext) {
    if (this.#context && sameDeviceBinding(this.#context, context)) {
      this.#holdCamera(context);
      this.updateContext(null, !!this.#cameraCarry, this.#microphoneCarry?.token);
    }
  }

  // Only the explicit help command adapter can request a bounded hold. A token
  // does not grant the destination; resume also requires the accepted binding.
  holdMicrophone(
    context: DeviceMediaContext,
    target: DeviceMediaContext['scope'],
    deadline = Infinity,
    token: object = {},
  ) {
    const attempt = this.#attempts.microphone;
    if (
      this.#disposed ||
      !this.#context ||
      !sameDeviceBinding(this.#context, context) ||
      this.#microphoneCarry ||
      this.#snapshot.microphone.phase !== 'on' ||
      !attempt?.publication ||
      attempt.track?.readyState !== 'live'
    )
      return;
    const track = attempt.track;
    track.enabled = false;
    attempt.abort.abort();
    attempt.detachEnded?.();
    delete this.#attempts.microphone;
    const until = Math.min(
      deadline,
      performance.now() + sessionControlBudget.foregroundTransitionTimeoutMs,
    );
    const carry: MicrophoneCarry = {
      token,
      deadline: until,
      context,
      target: { ...target },
      track,
      resuming: false,
      closed: Promise.resolve()
        .then(() => attempt.publication!.close())
        .catch(() => {}),
      timer: setTimeout(
        () => this.discardMicrophone(carry.token),
        Math.max(0, until - performance.now()),
      ),
      detachEnded: () => track.removeEventListener('ended', ended),
    };
    const ended = () => this.discardMicrophone(carry.token);
    this.#microphoneCarry = carry;
    track.addEventListener('ended', ended, { once: true });
    this.#set('microphone', { phase: 'starting' });
    return carry.token;
  }

  discardMicrophone(token: object) {
    if (
      this.#microphoneCarry?.token === token ||
      this.#attempts.microphone?.continuation?.token === token
    )
      void this.stop('microphone');
  }

  async resumeMicrophone(token: object, target: DeviceMediaContext) {
    const carry = this.#microphoneCarry;
    if (!carry || carry.token !== token || carry.resuming) return;
    carry.resuming = true;
    await carry.closed;
    if (this.#disposed || this.#microphoneCarry !== carry) return;
    if (
      !this.#context ||
      !sameDeviceBinding(this.#context, target) ||
      !this.#allowed.microphone ||
      performance.now() >= carry.deadline ||
      target.sessionId !== carry.context.sessionId ||
      target.epoch !== carry.context.epoch ||
      target.callGeneration !== carry.context.callGeneration ||
      target.audienceEpoch <= carry.context.audienceEpoch ||
      !sameSessionScope(target.scope, carry.target)
    ) {
      this.discardMicrophone(token);
      return;
    }
    this.#microphoneCarry = undefined;
    clearTimeout(carry.timer);
    carry.detachEnded();
    this.#set('microphone', { phase: 'off' });
    await this.#start('microphone', carry.track, { token, deadline: carry.deadline });
  }

  #retire(kind: DeviceKind) {
    const previous = this.#attempts[kind];
    void this.stop(kind);
    // Old cleanup may be slow, but its captured generation must not keep the
    // new accepted scope locked or let the old completion overwrite new state.
    if (previous && this.#attempts[kind] === previous) {
      delete this.#attempts[kind];
      this.#set(kind, { phase: 'off' });
    }
  }

  #holdCamera(context: DeviceMediaContext) {
    const attempt = this.#attempts.camera;
    if (
      this.#cameraCarry ||
      context.scope.type !== 'GROUP' ||
      context.scope.groupId !== this.#discussionGroup ||
      this.#snapshot.camera.phase !== 'on' ||
      !attempt?.publication ||
      attempt.track?.readyState !== 'live'
    )
      return;
    const track = attempt.track;
    track.enabled = false;
    attempt.abort.abort();
    attempt.detachEnded?.();
    delete this.#attempts.camera;
    // Close only the old publication; keep the existing capture disabled until
    // an accepted newer MAIN binding confirms that old group rights are gone.
    const closed = Promise.resolve()
      .then(() => attempt.publication!.close())
      .catch(() => {});
    const ended = () => {
      if (this.#cameraCarry === carry) void this.stop('camera');
    };
    const carry: CameraCarry = {
      context,
      track,
      closed,
      resuming: false,
      detachEnded: () => track.removeEventListener('ended', ended),
      timer: setTimeout(() => {
        if (this.#cameraCarry === carry) void this.stop('camera');
      }, sessionControlBudget.foregroundTransitionTimeoutMs),
    };
    this.#cameraCarry = carry;
    track.addEventListener('ended', ended, { once: true });
    this.#set('camera', { phase: 'starting' });
  }

  async #resumeCamera(carry: CameraCarry, target: DeviceMediaContext) {
    if (carry.resuming) return;
    carry.resuming = true;
    await carry.closed;
    if (this.#disposed || this.#cameraCarry !== carry) return;
    if (!this.#context || !sameDeviceBinding(this.#context, target) || !this.#allowed.camera) {
      await this.stop('camera');
      return;
    }
    this.#cameraCarry = undefined;
    clearTimeout(carry.timer);
    carry.detachEnded();
    this.#set('camera', { phase: 'off' });
    await this.#start('camera', carry.track);
  }

  async stop(kind: DeviceKind) {
    if (kind === 'microphone' && this.#microphoneCarry) {
      const carry = this.#microphoneCarry;
      this.#microphoneCarry = undefined;
      clearTimeout(carry.timer);
      carry.detachEnded();
      carry.track.enabled = false;
      carry.track.stop();
      this.#set(kind, { phase: 'off' });
    }
    if (kind === 'camera' && this.#cameraCarry) {
      const carry = this.#cameraCarry;
      this.#cameraCarry = undefined;
      clearTimeout(carry.timer);
      carry.detachEnded();
      carry.track.enabled = false;
      carry.track.stop();
      this.#set('camera', { phase: 'off' });
    }
    const attempt = this.#attempts[kind];
    if (!attempt || attempt.abort.signal.aborted) return;
    clearTimeout(attempt.timer);
    attempt.abort.abort();
    attempt.detachEnded?.();
    if (attempt.track) {
      attempt.track.enabled = false;
      attempt.track.stop();
    }
    if (!attempt.track) {
      delete this.#attempts[kind];
      this.#set(kind, { ...this.#snapshot[kind], phase: 'off' });
      return;
    }
    this.#set(kind, { ...this.#snapshot[kind], phase: 'stopping' });
    if (!attempt.publication) return; // start() disposes any late result.
    try {
      await attempt.publication.close();
      if (this.#attempts[kind] === attempt) this.#set(kind, { phase: 'off' });
    } catch {
      if (this.#attempts[kind] === attempt)
        this.#set(kind, {
          phase: 'off',
          ...cleanupUnconfirmed,
        });
    } finally {
      if (this.#attempts[kind] === attempt) delete this.#attempts[kind];
    }
  }

  async retryCleanup(kind: DeviceKind) {
    const context = this.#context;
    const state = this.#snapshot[kind];
    if (
      !context ||
      this.#disposed ||
      !this.retryClose ||
      state.phase !== 'off' ||
      !state.cleanupUnconfirmed
    )
      return;
    this.#set(kind, { phase: 'stopping', ...cleanupUnconfirmed });
    let confirmed = false;
    try {
      await this.retryClose(kind, context);
      confirmed = true;
    } catch {
      // Keep the unresolved server state visible until a close is confirmed.
    }
    if (!this.#disposed)
      this.#set(kind, confirmed ? { phase: 'off' } : { phase: 'off', ...cleanupUnconfirmed });
  }

  dispose() {
    this.updateContext(null);
    this.#disposed = true;
    this.#listeners.clear();
  }

  #set(kind: DeviceKind, state: DeviceState) {
    this.#snapshot = { ...this.#snapshot, [kind]: state };
    this.#notify();
  }

  #notify() {
    for (const listener of this.#listeners) listener();
  }
}
