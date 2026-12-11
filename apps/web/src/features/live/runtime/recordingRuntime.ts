import { recordingCommandAckSchema } from '@colearnia/contracts';
import type {
  RecordingCommand,
  RecordingStartPending,
  RecordingStatus,
} from '@colearnia/contracts';
import type { SessionProjectionRuntime } from './sessionProjectionRuntime';

export type RecordingView = Readonly<{
  phase: 'loading' | 'ready' | 'sending' | 'unknown' | 'error' | 'closed';
  synchronized: boolean;
  recording: RecordingStatus | null;
  pending: RecordingStartPending | null;
  action?: RecordingCommand['action'] | undefined;
  message?: string | undefined;
  canControl: boolean;
  deadline: number | null;
}>;
type Projection = Pick<SessionProjectionRuntime, 'getSnapshot' | 'subscribe'>;
type Intent = { input: RecordingCommand; previousId: string | null; uncertain?: boolean };
const messages: Record<string, string> = {
  FORBIDDEN: 'Bạn không còn quyền điều khiển bản ghi.',
  AUTH_REQUIRED: 'Phiên đăng nhập đã hết hạn.',
  CONFLICT: 'Trạng thái phòng hoặc bản ghi đã thay đổi. Hãy kiểm tra trạng thái mới.',
  SERVER_BUSY: 'Bộ ghi đang bận xử lý hoặc dọn tài nguyên. Hãy kiểm tra lại sau.',
  CAPACITY: 'Chưa đủ dung lượng để bắt đầu ghi.',
  DEPENDENCY_UNAVAILABLE: 'Bộ ghi chưa sẵn sàng. Cuộc gọi vẫn tiếp tục.',
};
function sameRecording(a: RecordingStatus, b: RecordingStatus) {
  return (
    a.recordingId === b.recordingId && a.attemptId === b.attemptId && a.generation === b.generation
  );
}

// One control/status observer per accepted call generation, above panel lifetime.
// It never owns capture or stops a recording from a client-side display timer.
export class RecordingRuntime {
  #state: RecordingView = {
    phase: 'loading',
    synchronized: false,
    recording: null,
    pending: null,
    canControl: false,
    deadline: null,
  };
  #listeners = new Set<() => void>();
  #intent: Intent | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #job: Promise<void> | undefined;
  #serial = 0;
  #closed = false;
  #key: string | null = null;
  #failures = 0;
  #cleanup: (() => void) | undefined;
  #needsStatus = false;
  constructor(
    private readonly projection: Projection,
    private readonly command: (input: RecordingCommand) => Promise<unknown>,
    signal: AbortSignal,
  ) {
    const change = () => {
      const snapshot = projection.getSnapshot();
      const view = snapshot.status === 'ready' ? snapshot.projection : null;
      const key = view
        ? JSON.stringify([
            view.sessionId,
            view.epoch,
            view.viewer.participantId,
            view.viewer.callGeneration,
            view.policyRevision,
            view.hostParticipantId,
            view.viewer.role,
          ])
        : null;
      if (snapshot.status === 'closed') return this.close();
      if (this.#closed || key === this.#key) return;
      this.#key = key;
      if (this.#intent?.input.action === 'START') this.#intent.uncertain = true;
      ++this.#serial;
      clearTimeout(this.#timer);
      this.#set({
        synchronized: false,
        canControl: false,
        phase: this.#intent ? 'unknown' : 'loading',
      });
      if (view) void this.refresh();
    };
    const unsubscribe = projection.subscribe(change);
    const abort = () => this.close();
    signal.addEventListener('abort', abort, { once: true });
    this.#cleanup = () => {
      unsubscribe();
      signal.removeEventListener('abort', abort);
    };
    if (signal.aborted) {
      unsubscribe();
      this.close();
    } else change();
  }
  getSnapshot = () => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  #set(patch: Partial<RecordingView>) {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }
  #view() {
    const snapshot = this.projection.getSnapshot();
    return !this.#closed && snapshot.status === 'ready' ? snapshot.projection : null;
  }
  #host() {
    const view = this.#view();
    return (
      !!view && view.viewer.role === 'HOST' && view.hostParticipantId === view.viewer.participantId
    );
  }
  #envelope(action: RecordingCommand['action']): RecordingCommand | null {
    const view = this.#view();
    return view
      ? {
          action,
          requestId: crypto.randomUUID(),
          sessionId: view.sessionId,
          epoch: view.epoch,
          callGeneration: view.viewer.callGeneration,
          expectedPolicyRevision: view.policyRevision,
        }
      : null;
  }
  #schedule() {
    clearTimeout(this.#timer);
    if (!this.#closed && this.#key)
      this.#timer = setTimeout(
        () => void this.refresh(),
        Math.min(30_000, 5000 * 2 ** Math.min(this.#failures, 3)),
      );
  }
  #accept(
    data: Exclude<ReturnType<typeof recordingCommandAckSchema.parse>, { error: unknown }>['data'],
    sent: number,
  ) {
    if (data.status === 'pending') {
      const view = this.#view();
      if (data.result.sessionId !== view?.sessionId || data.result.epoch !== view.epoch)
        throw new Error('Wrong recording context');
      if (this.#intent) this.#intent.uncertain = true;
      this.#set({
        pending: data.result,
        synchronized: true,
        canControl: this.#host(),
        phase: 'unknown',
        action: this.#intent?.input.action,
        message: 'Máy chủ đang đối soát yêu cầu ghi; chưa xác nhận capture đã bắt đầu.',
      });
      return;
    }
    const next = data.result;
    if (next?.state === 'START_RESOLVED') {
      const intent = this.#intent;
      if (
        !intent ||
        intent.input.action !== 'START' ||
        next.startRequestId !== intent.input.requestId ||
        next.sessionId !== intent.input.sessionId ||
        next.epoch !== intent.input.epoch
      )
        throw new Error('Wrong Start operation');
      if (next.outcome === 'PENDING') {
        this.#set({
          phase: 'unknown',
          synchronized: true,
          canControl: this.#host(),
          message: 'Máy chủ chưa xác nhận xong yêu cầu ghi trước. Đang tiếp tục đối soát.',
        });
        return;
      }
      this.#intent = undefined;
      // FOUND resolves only the old operation; it may no longer be the latest
      // recording. Neither FOUND nor FENCED replaces the current admission read.
      this.#needsStatus = true;
      this.#set({
        phase: 'loading',
        synchronized: false,
        canControl: false,
        pending: null,
        action: undefined,
      });
      return;
    }
    const old = this.#state.recording;
    if (!next && old && !['READY', 'FAILED'].includes(old.state))
      throw new Error('Missing active recording status');
    if (next && old && sameRecording(old, next) && next.revision < old.revision)
      throw new Error('Stale recording status');
    let deadline: number | null = null;
    if (next?.captureDeadlineAt && data.serverTime) {
      // Start at request send, not arrival: network latency cannot extend the display.
      deadline =
        sent + Math.max(0, Date.parse(next.captureDeadlineAt) - Date.parse(data.serverTime));
      if (old && sameRecording(old, next) && this.#state.deadline !== null)
        deadline = Math.min(deadline, this.#state.deadline);
    }
    const intent = this.#intent;
    if (intent && next) {
      const input = intent.input;
      if (
        input.action !== 'START' &&
        input.recordingId === next.recordingId &&
        input.attemptId === next.attemptId &&
        input.generation === next.generation &&
        ['STOPPING', 'PROCESSING', 'READY', 'FAILED'].includes(next.state)
      )
        this.#intent = undefined;
    }
    this.#set({
      recording: next,
      pending: null,
      deadline,
      synchronized: true,
      canControl: this.#host(),
      phase: this.#intent ? 'unknown' : 'ready',
      action: this.#intent?.input.action,
      message: this.#intent
        ? 'Chưa xác định kết quả yêu cầu trước. Kiểm tra hoặc gửi lại cùng yêu cầu.'
        : undefined,
    });
  }
  refresh = (): Promise<void> => {
    if (this.#closed) return Promise.resolve();
    if (this.#job) return this.#job;
    const resolving =
      this.#host() && this.#intent?.input.action === 'START' && this.#intent.uncertain;
    const input = this.#envelope(resolving ? 'RESOLVE_START' : 'STATUS');
    if (!input) return Promise.resolve();
    if (resolving) input.startRequestId = this.#intent!.input.requestId;
    const serial = this.#serial;
    const sent = performance.now();
    clearTimeout(this.#timer);
    const job = (async () => {
      try {
        const ack = recordingCommandAckSchema.parse(await this.command(input));
        if (this.#closed || serial !== this.#serial) return;
        if (ack.requestId !== input.requestId) throw new Error('Wrong request');
        if ('error' in ack)
          throw new Error(messages[ack.error.code] ?? 'Chưa tải được trạng thái ghi.');
        if (
          resolving &&
          (ack.data.status !== 'completed' || ack.data.result?.state !== 'START_RESOLVED')
        )
          throw new Error('Start operation resolution unavailable');
        if (
          !resolving &&
          ack.data.status === 'completed' &&
          ack.data.result?.state === 'START_RESOLVED'
        )
          throw new Error('Unexpected resolution');
        this.#accept(ack.data, sent);
        this.#failures = 0;
      } catch (error) {
        if (this.#closed || serial !== this.#serial) return;
        this.#failures++;
        this.#set({
          phase: this.#intent ? 'unknown' : 'error',
          synchronized: false,
          canControl: false,
          message:
            error instanceof Error && Object.values(messages).includes(error.message)
              ? error.message
              : 'Chưa tải được trạng thái ghi. Hãy kiểm tra lại.',
        });
      }
    })().finally(() => {
      if (this.#job === job) this.#job = undefined;
      if (!this.#closed && ((serial !== this.#serial && this.#view()) || this.#needsStatus)) {
        this.#needsStatus = false;
        void this.refresh();
      } else this.#schedule();
    });
    this.#job = job;
    return job;
  };
  run = async (action: 'START' | 'STOP' | 'CANCEL') => {
    if (this.#job) await this.#job;
    if (this.#closed || this.#intent || !this.#host() || !this.#state.synchronized) return;
    const recording = this.#state.recording;
    if (
      action === 'START' &&
      (this.#state.pending ||
        (recording && (!['READY', 'FAILED'].includes(recording.state) || recording.cleanupPending)))
    )
      return;
    if (action === 'STOP' && !['STARTING', 'RECORDING'].includes(recording?.state ?? '')) return;
    if (
      action === 'CANCEL' &&
      !['STARTING', 'RECORDING', 'STOPPING'].includes(recording?.state ?? '')
    )
      return;
    const input = this.#envelope(action);
    if (!input) return;
    if (action !== 'START' && recording)
      Object.assign(input, {
        recordingId: recording.recordingId,
        attemptId: recording.attemptId,
        generation: recording.generation,
      });
    this.#intent = { input, previousId: recording?.recordingId ?? null };
    await this.#send();
  };
  retry = async () => {
    if (this.#job) await this.#job;
    if (this.#intent?.input.action === 'START' && this.#intent.uncertain) {
      await this.refresh();
      return;
    }
    if (!this.#closed && this.#intent && this.#host()) await this.#send();
  };
  async #send() {
    const intent = this.#intent;
    if (!intent || !this.#host() || this.#closed || this.#job) return;
    clearTimeout(this.#timer);
    const serial = this.#serial;
    const sent = performance.now();
    this.#set({ phase: 'sending', action: intent.input.action, message: undefined });
    const job = (async () => {
      try {
        const ack = recordingCommandAckSchema.parse(await this.command(intent.input));
        if (this.#closed || serial !== this.#serial || this.#intent !== intent) return;
        if (ack.requestId !== intent.input.requestId) throw new Error('Wrong request');
        if ('error' in ack) {
          if (
            intent.uncertain ||
            ['DEPENDENCY_UNAVAILABLE', 'TIMEOUT', 'INTERNAL_ERROR'].includes(ack.error.code)
          ) {
            intent.uncertain = true;
            this.#set({
              phase: 'unknown',
              synchronized: false,
              message:
                'Chưa xác định kết quả ghi trên máy chủ. Kiểm tra trạng thái hoặc gửi lại cùng yêu cầu.',
            });
            return;
          }
          this.#intent = undefined;
          this.#set({
            phase: 'error',
            synchronized: false,
            canControl: false,
            message:
              messages[ack.error.code] ?? 'Không thể xử lý bản ghi. Hãy kiểm tra lại trạng thái.',
          });
          return;
        }
        if (ack.data.status === 'completed' && ack.data.result?.state === 'START_RESOLVED')
          throw new Error('Unexpected resolution');
        if (
          ack.data.status === 'completed' &&
          ack.data.result &&
          ack.data.result.state !== 'START_RESOLVED' &&
          intent.input.action !== 'START' &&
          (ack.data.result.recordingId !== intent.input.recordingId ||
            ack.data.result.attemptId !== intent.input.attemptId ||
            ack.data.result.generation !== intent.input.generation)
        )
          throw new Error('Wrong recording attempt');
        if (
          intent.input.action === 'START' &&
          ack.data.status === 'completed' &&
          ack.data.result &&
          ack.data.result.state !== 'START_RESOLVED'
        ) {
          if (ack.data.result.recordingId === intent.previousId)
            throw new Error('Wrong Start outcome');
          this.#intent = undefined;
        }
        if (intent.input.action === 'START' && ack.data.status === 'completed' && !ack.data.result)
          intent.uncertain = true;
        this.#accept(ack.data, sent);
      } catch {
        if (this.#closed || serial !== this.#serial) return;
        intent.uncertain = true;
        this.#set({
          phase: 'unknown',
          synchronized: false,
          message:
            'Chưa xác định kết quả yêu cầu. Không bắt đầu bản ghi mới; hãy kiểm tra trạng thái hoặc gửi lại cùng yêu cầu.',
        });
      }
    })().finally(() => {
      if (this.#job === job) this.#job = undefined;
      if (serial !== this.#serial && this.#view()) void this.refresh();
      else this.#schedule();
    });
    this.#job = job;
    await job;
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    ++this.#serial;
    clearTimeout(this.#timer);
    this.#intent = undefined;
    this.#cleanup?.();
    this.#set({
      phase: 'closed',
      recording: null,
      pending: null,
      synchronized: false,
      canControl: false,
      deadline: null,
    });
    this.#listeners.clear();
  }
}
