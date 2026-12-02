import {
  discussionCommandAckSchema,
  discussionCreateInputSchema,
  discussionGroupInputSchema,
  discussionCloseAllInputSchema,
} from '@colearnia/contracts';
import type { SessionProjectionRuntime } from './sessionProjectionRuntime';

type Event =
  | 'discussion.create'
  | 'discussion.join'
  | 'discussion.leave'
  | 'discussion.close'
  | 'discussion.closeAll';
type Input =
  | ReturnType<typeof discussionCreateInputSchema.parse>
  | ReturnType<typeof discussionGroupInputSchema.parse>
  | ReturnType<typeof discussionCloseAllInputSchema.parse>;
type State = Readonly<{
  phase: 'idle' | 'sending' | 'pending' | 'unknown' | 'error';
  message?: string;
}>;

// Commands use the existing call socket. ACKs are outcomes, not a media grant.
export class DiscussionRuntime {
  #state: State = { phase: 'idle' };
  #listeners = new Set<() => void>();
  #intent: { event: Event; input: Input } | undefined;
  constructor(
    private readonly projection: Pick<SessionProjectionRuntime, 'getSnapshot' | 'resync'>,
    private readonly command: (event: Event, input: Input) => Promise<unknown>,
    private readonly signal: AbortSignal,
  ) {}
  getSnapshot = () => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  #set(state: State) {
    if (this.signal.aborted) return;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
  async run(event: Event, payload: object) {
    if (this.signal.aborted || this.#intent) return;
    const snapshot = this.projection.getSnapshot();
    if (snapshot.status !== 'ready' || !snapshot.cursor) return;
    const cursor = snapshot.cursor;
    const input = {
      requestId: crypto.randomUUID(),
      sessionId: cursor.sessionId,
      epoch: cursor.epoch,
      callGeneration: cursor.callGeneration,
      expectedPolicyRevision: cursor.policyRevision,
      payload,
    };
    const parsed = (
      event === 'discussion.create'
        ? discussionCreateInputSchema
        : event === 'discussion.closeAll'
          ? discussionCloseAllInputSchema
          : discussionGroupInputSchema
    ).safeParse(input);
    if (!parsed.success) {
      this.#set({ phase: 'error', message: 'Kiểm tra tên, mục đích và danh sách thành viên.' });
      return;
    }
    this.#intent = { event, input: parsed.data };
    await this.retry();
  }
  retry = async () => {
    const intent = this.#intent;
    if (!intent || this.signal.aborted || this.#state.phase === 'sending') return;
    this.#set({ phase: 'sending' });
    try {
      const ack = discussionCommandAckSchema.parse(await this.command(intent.event, intent.input));
      if (this.signal.aborted || this.#intent !== intent) return;
      if (ack.requestId !== intent.input.requestId) throw new Error('Wrong discussion request');
      if ('error' in ack) {
        this.#intent = undefined;
        this.#set({
          phase: 'error',
          message: 'Trạng thái hoặc quyền nhóm đã thay đổi. Hãy kiểm tra lại nhóm.',
        });
      } else if (ack.data.status === 'pending') {
        this.#set({
          phase: 'pending',
          message: 'Đang xử lý yêu cầu nhóm. Hãy kiểm tra lại trước khi thao tác tiếp.',
        });
      } else {
        this.#intent = undefined;
        this.#set({
          phase: 'idle',
          ...(ack.data.result.cleanupPending
            ? { message: 'Yêu cầu đã hoàn tất; kết nối cũ đang được dọn dẹp.' }
            : {}),
        });
      }
      this.projection.resync();
    } catch {
      if (!this.signal.aborted && this.#intent === intent) {
        this.#set({
          phase: 'unknown',
          message: 'Chưa xác nhận kết quả. Kiểm tra lại cùng yêu cầu.',
        });
        this.projection.resync();
      }
    }
  };
}
