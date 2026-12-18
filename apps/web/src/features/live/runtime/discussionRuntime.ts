import {
  discussionCommandAckSchema,
  discussionCreateInputSchema,
  discussionGroupInputSchema,
  discussionCloseAllInputSchema,
  hostTransferInputSchema,
  hostTransferAckSchema,
  sessionEligibilityInputSchema,
  sessionEligibilityAckSchema,
  sessionControlBudget,
  activityStartInputSchema,
  activityCancelInputSchema,
  activityMembershipInputSchema,
  activityLifecycleAckSchema,
  hostHelpEnterInputSchema,
  hostHelpLeaveInputSchema,
  hostControlsAckSchema,
  announcementStartInputSchema,
  announcementStopInputSchema,
  activityDraftGetInputSchema,
  activityDraftSaveInputSchema,
  activityDraftAckSchema,
} from '@colearnia/contracts';
import type {
  SessionEligibilityAck,
  HostControlsAck,
  ActivityDraft,
  ActivityDraftSaveInput,
} from '@colearnia/contracts';
import type { SessionProjectionRuntime } from './sessionProjectionRuntime';

export type RoomCommandEvent =
  | 'discussion.create'
  | 'discussion.join'
  | 'discussion.leave'
  | 'discussion.close'
  | 'discussion.closeAll'
  | 'host.transfer'
  | 'activity.start'
  | 'activity.draft.save'
  | 'activity.cancel'
  | 'activity.join'
  | 'activity.leave'
  | 'host.help.enter'
  | 'host.help.leave'
  | 'announcement.start'
  | 'announcement.stop';
type Event = RoomCommandEvent;
type Input =
  | ReturnType<typeof discussionCreateInputSchema.parse>
  | ReturnType<typeof discussionGroupInputSchema.parse>
  | ReturnType<typeof discussionCloseAllInputSchema.parse>
  | ReturnType<typeof hostTransferInputSchema.parse>
  | ReturnType<typeof activityStartInputSchema.parse>
  | ActivityDraftSaveInput
  | ReturnType<typeof activityCancelInputSchema.parse>
  | ReturnType<typeof activityMembershipInputSchema.parse>
  | ReturnType<typeof hostHelpEnterInputSchema.parse>
  | ReturnType<typeof hostHelpLeaveInputSchema.parse>
  | ReturnType<typeof announcementStartInputSchema.parse>
  | ReturnType<typeof announcementStopInputSchema.parse>;
export type RoomMediaTransition = {
  complete(ack: Extract<HostControlsAck, { data: unknown }>['data']): void;
  cancel(): void;
};
export type RoomMediaTransitionPort = (
  event: Event,
  input: Input,
) => RoomMediaTransition | undefined;
type EligibilityInput = ReturnType<typeof sessionEligibilityInputSchema.parse>;
type DraftInput = ReturnType<typeof activityDraftGetInputSchema.parse>;
type EligibilityResult = Extract<SessionEligibilityAck, { data: unknown }>['data']['result'];
function boundedAck(packet: unknown) {
  if (
    new TextEncoder().encode(JSON.stringify(packet)).byteLength >
    sessionControlBudget.maxControlBytes
  )
    throw new Error('Control ACK exceeds budget');
  return packet;
}
export type EligibilityState = Readonly<{
  phase: 'idle' | 'loading' | 'ready' | 'error';
  result?: EligibilityResult;
  message?: string;
}>;
export type ActivityDraftState = Readonly<{
  phase: 'idle' | 'loading' | 'ready' | 'error';
  draft?: ActivityDraft | null;
  policyRevision?: number;
  message?: string;
}>;
export type DiscussionInvitation = Readonly<{ groupId: string; name: string }>;
type State = Readonly<{
  phase: 'idle' | 'sending' | 'pending' | 'unknown' | 'error';
  message?: string;
  event?: Event;
  outcome?: 'STARTING' | 'STARTED' | 'CANCELLING' | 'CANCELLED' | 'JOINED' | 'LEFT';
}>;

// Commands use the existing call socket. ACKs are outcomes, not a media grant.
export class DiscussionRuntime {
  #state: State = { phase: 'idle' };
  #listeners = new Set<() => void>();
  #intent: { event: Event; input: Input; media?: RoomMediaTransition } | undefined;
  #eligibility: EligibilityState = { phase: 'idle' };
  #eligibilityListeners = new Set<() => void>();
  #read: object | undefined;
  #lastReadKey: string | null = null;
  #contextKey: string | null;
  #closed = false;
  #draft: ActivityDraftState = { phase: 'idle' };
  #draftListeners = new Set<() => void>();
  #draftRead: object | undefined;
  #lastDraftKey: string | null = null;
  #invitations: readonly DiscussionInvitation[] = [];
  #invitationListeners = new Set<() => void>();
  #dismissedInvitations = new Set<string>();
  #invitationBinding: string | null = null;
  constructor(
    private readonly projection: Pick<
      SessionProjectionRuntime,
      'getSnapshot' | 'resync' | 'subscribe'
    > &
      Partial<Pick<SessionProjectionRuntime, 'getActivityDeadline'>>,
    private readonly command: (
      event: Event | 'session.eligibility' | 'activity.draft.get',
      input: Input | EligibilityInput | DraftInput,
    ) => Promise<unknown>,
    private readonly signal: AbortSignal,
    private readonly prepareMedia?: RoomMediaTransitionPort,
  ) {
    this.#contextKey = this.#key();
    this.#closed = projection.getSnapshot().status === 'closed';
    this.#refreshInvitations();
    if (signal.aborted || this.#closed) return;
    const unsubscribe = projection.subscribe(() => {
      // Syncing/error and closed all have a null cursor. Terminal status must
      // retire the intent even when the binding key itself did not change.
      if (projection.getSnapshot().status === 'closed') {
        if (this.#closed) return;
        this.#closed = true;
        this.#refreshInvitations();
        this.#contextKey = null;
        this.#intent?.media?.cancel();
        this.#intent = undefined;
        this.#clearEligibility();
        this.#clearDraft();
        this.#set({ phase: 'error', message: 'Kết nối cuộc gọi này đã kết thúc.' });
        return;
      }
      this.#refreshInvitations();
      const key = this.#key();
      if (key === this.#contextKey) return;
      this.#contextKey = key;
      this.#clearEligibility();
      this.#clearDraft();
      const view = projection.getSnapshot().projection;
      if (view && this.#intent?.event === 'activity.draft.save' && !this.#canReadDraft()) {
        this.#intent = undefined;
        this.#set({ phase: 'idle' });
      }
    });
    signal.addEventListener(
      'abort',
      () => {
        unsubscribe();
        this.#closed = true;
        this.#refreshInvitations();
        this.#intent?.media?.cancel();
        this.#intent = undefined;
        this.#clearEligibility();
        this.#clearDraft();
        this.#listeners.clear();
        this.#eligibilityListeners.clear();
        this.#draftListeners.clear();
        this.#invitationListeners.clear();
      },
      { once: true },
    );
  }
  getInvitations = () => this.#invitations;
  getPendingDiscussionJoin = () => {
    const intent = this.#intent;
    return intent?.event === 'discussion.join' && 'groupId' in intent.input.payload
      ? String(intent.input.payload.groupId)
      : undefined;
  };
  subscribeInvitations = (listener: () => void) => {
    this.#invitationListeners.add(listener);
    return () => {
      this.#invitationListeners.delete(listener);
    };
  };
  dismissInvitation = (groupId: string) => {
    this.#dismissedInvitations.add(groupId);
    this.#refreshInvitations();
  };
  #refreshInvitations() {
    const state = this.projection.getSnapshot();
    const view =
      !this.#closed && !this.signal.aborted && state.status === 'ready' ? state.projection : null;
    // Some media adapters provide only their projection subset. Missing group
    // metadata must produce no invitations, without breaking media startup.
    const groups = Array.isArray(view?.groups) ? view.groups : [];
    if (view) {
      const binding = JSON.stringify([
        view.sessionId,
        view.epoch,
        view.viewer.participantId,
        view.viewer.callGeneration,
      ]);
      if (binding !== this.#invitationBinding) {
        this.#invitationBinding = binding;
        this.#dismissedInvitations.clear();
      }
      // Closed group IDs cannot return. Keep UI dismissal memory bounded by
      // the currently visible group metadata, but retain it through resync.
      const currentGroups = new Set(groups.map((group) => group.groupId));
      for (const groupId of this.#dismissedInvitations) {
        if (!currentGroups.has(groupId)) this.#dismissedInvitations.delete(groupId);
      }
    }
    const next =
      view?.phase === 'GUIDANCE' &&
      view.viewer.role === 'MEMBER' &&
      view.viewer.scope.type === 'MAIN'
        ? groups
            .filter(
              (group) =>
                group.mode === 'DISCUSSION' &&
                group.canJoin &&
                !this.#dismissedInvitations.has(group.groupId),
            )
            .map(({ groupId, name }) => ({ groupId, name }))
        : [];
    if (
      next.length === this.#invitations.length &&
      next.every(
        (group, i) =>
          group.groupId === this.#invitations[i]?.groupId &&
          group.name === this.#invitations[i]?.name,
      )
    )
      return;
    this.#invitations = next;
    for (const listener of this.#invitationListeners) listener();
  }
  #key() {
    const state = this.projection.getSnapshot();
    const c = state.status === 'ready' ? state.cursor : null;
    return c
      ? JSON.stringify([
          c.sessionId,
          c.epoch,
          c.participantId,
          c.callGeneration,
          c.audienceEpoch,
          c.scope,
          c.policyRevision,
          state.projection?.hostParticipantId,
          state.projection?.viewer.role,
        ])
      : null;
  }
  getEligibility = () => this.#eligibility;
  getActivityDeadline = () => this.projection.getActivityDeadline?.() ?? null;
  getActivityDraft = () => this.#draft;
  subscribeActivityDraft = (listener: () => void) => {
    this.#draftListeners.add(listener);
    return () => {
      this.#draftListeners.delete(listener);
    };
  };
  #setDraft(state: ActivityDraftState) {
    this.#draft = state;
    for (const listener of this.#draftListeners) listener();
  }
  #clearDraft() {
    this.#draftRead = undefined;
    this.#lastDraftKey = null;
    this.#setDraft({ phase: 'idle' });
  }
  #canReadDraft() {
    const state = this.projection.getSnapshot();
    const view = state.status === 'ready' ? state.projection : null;
    return (
      view?.phase === 'GUIDANCE' &&
      view.viewer.scope.type === 'MAIN' &&
      view.viewer.role === 'HOST' &&
      view.hostParticipantId === view.viewer.participantId
    );
  }
  ensureActivityDraft = async () => {
    const key = this.#key();
    if (!key || key === this.#lastDraftKey) return;
    await this.refreshActivityDraft();
  };
  refreshActivityDraft = async () => {
    const key = this.#key(),
      cursor = this.projection.getSnapshot().cursor;
    if (
      this.#closed ||
      this.signal.aborted ||
      !this.#canReadDraft() ||
      !key ||
      !cursor ||
      this.#draftRead ||
      this.#intent
    )
      return;
    const read = {};
    this.#draftRead = read;
    this.#lastDraftKey = key;
    this.#setDraft({ phase: 'loading' });
    const current = () =>
      !this.signal.aborted &&
      this.#draftRead === read &&
      key === this.#key() &&
      this.#canReadDraft();
    if (!current()) return;
    const { sessionId, epoch, callGeneration } = cursor;
    const input = activityDraftGetInputSchema.parse({
      requestId: crypto.randomUUID(),
      sessionId,
      epoch,
      callGeneration,
      payload: {},
    });
    try {
      const ack = activityDraftAckSchema.parse(
        boundedAck(await this.command('activity.draft.get', input)),
      );
      if (!current()) return;
      if (
        ack.requestId !== input.requestId ||
        'error' in ack ||
        ack.data.result.policyRevision !== cursor.policyRevision
      ) {
        this.#setDraft({
          phase: 'error',
          message: 'Bản chuẩn bị đã thay đổi hoặc chưa đọc được. Tải lại trước khi tiếp tục.',
        });
      } else this.#setDraft({ phase: 'ready', ...ack.data.result });
    } catch {
      if (current())
        this.#setDraft({ phase: 'error', message: 'Chưa đọc được bản chuẩn bị. Hãy tải lại.' });
    } finally {
      if (this.#draftRead === read) this.#draftRead = undefined;
    }
  };
  saveActivityDraft = (payload: ActivityDraftSaveInput['payload'], revision: number) =>
    this.run('activity.draft.save', payload, revision);
  subscribeEligibility = (listener: () => void) => {
    this.#eligibilityListeners.add(listener);
    return () => {
      this.#eligibilityListeners.delete(listener);
    };
  };
  #setEligibility(state: EligibilityState) {
    this.#eligibility = state;
    for (const listener of this.#eligibilityListeners) listener();
  }
  #clearEligibility() {
    this.#read = undefined;
    // Invalidation discards both the data and its read marker. Automatic
    // resync may return to the same revision and still needs one fresh read.
    this.#lastReadKey = null;
    this.#setEligibility({ phase: 'idle' });
  }
  ensureEligibility = async () => {
    if (this.#closed || this.signal.aborted) return;
    const key = this.#key();
    if (!key || key === this.#lastReadKey) return;
    await this.refreshEligibility();
  };
  resync = () => {
    if (this.#closed || this.signal.aborted) return;
    // Explicit user refresh admits one new eligibility read even when the
    // accepted policy revision is unchanged. A failed read still cannot poll.
    this.#lastReadKey = null;
    this.projection.resync();
  };
  refreshEligibility = async () => {
    const key = this.#key();
    const cursor = this.projection.getSnapshot().cursor;
    if (this.#closed || this.signal.aborted || !key || !cursor || this.#read) return;
    this.#lastReadKey = key;
    const read = {};
    this.#read = read;
    this.#setEligibility({ phase: 'loading' });
    if (this.#closed || this.signal.aborted || this.#read !== read || key !== this.#key()) return;
    const { sessionId, epoch, callGeneration } = cursor;
    const input = sessionEligibilityInputSchema.parse({
      requestId: crypto.randomUUID(),
      sessionId,
      epoch,
      callGeneration,
      payload: {},
    });
    try {
      const raw = await this.command('session.eligibility', input);
      if (this.signal.aborted || this.#read !== read || key !== this.#key()) return;
      const ack = sessionEligibilityAckSchema.parse(boundedAck(raw));
      if (ack.requestId !== input.requestId) throw new Error('Wrong eligibility request');
      if ('error' in ack || ack.data.result.policyRevision !== cursor.policyRevision) {
        this.#setEligibility({
          phase: 'error',
          message: 'Danh sách hoặc quyền đã thay đổi. Tải lại danh sách để chọn lại.',
        });
      } else this.#setEligibility({ phase: 'ready', result: ack.data.result });
    } catch {
      if (!this.signal.aborted && this.#read === read && key === this.#key())
        this.#setEligibility({
          phase: 'error',
          message: 'Chưa tải được danh sách người đang tham gia. Hãy thử lại.',
        });
    } finally {
      if (this.#read === read) this.#read = undefined;
    }
  };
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
  async run(event: Event, payload: object, expectedPolicyRevision?: number) {
    if (this.#closed || this.signal.aborted || this.#intent) return;
    const snapshot = this.projection.getSnapshot();
    if (snapshot.status !== 'ready' || !snapshot.cursor) return;
    const cursor = snapshot.cursor;
    const until = this.getActivityDeadline();
    if (
      (event === 'activity.join' || event === 'host.help.enter') &&
      until !== null &&
      until <= performance.now()
    ) {
      this.#set({
        phase: 'error',
        event,
        message: 'Lượt hoạt động đã hết hạn. Đang đồng bộ về phòng chung.',
      });
      this.projection.resync();
      return;
    }
    if (event === 'activity.draft.save' && (!this.#canReadDraft() || this.#draftRead)) return;
    if (expectedPolicyRevision !== undefined && cursor.policyRevision !== expectedPolicyRevision) {
      this.#set({
        phase: 'error',
        message: 'Danh sách đã cũ. Tải lại và chọn lại người tham gia.',
      });
      this.projection.resync();
      return;
    }
    const input = {
      requestId: crypto.randomUUID(),
      sessionId: cursor.sessionId,
      epoch: cursor.epoch,
      callGeneration: cursor.callGeneration,
      expectedPolicyRevision: cursor.policyRevision,
      payload,
    };
    const parsed = (
      event === 'activity.draft.save'
        ? activityDraftSaveInputSchema
        : event === 'announcement.start'
          ? announcementStartInputSchema
          : event === 'announcement.stop'
            ? announcementStopInputSchema
            : event === 'activity.start'
              ? activityStartInputSchema
              : event === 'activity.cancel'
                ? activityCancelInputSchema
                : event === 'activity.join' || event === 'activity.leave'
                  ? activityMembershipInputSchema
                  : event === 'host.help.enter'
                    ? hostHelpEnterInputSchema
                    : event === 'host.help.leave'
                      ? hostHelpLeaveInputSchema
                      : event === 'host.transfer'
                        ? hostTransferInputSchema
                        : event === 'discussion.create'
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
    const transition = this.prepareMedia?.(event, parsed.data);
    if (transition) this.#intent.media = transition;
    await this.retry();
  }
  retry = async () => {
    const intent = this.#intent;
    if (!intent || this.#closed || this.signal.aborted || this.#state.phase === 'sending') return;
    this.#set({ phase: 'sending', event: intent.event });
    if (this.#closed || this.signal.aborted || this.#intent !== intent) return;
    try {
      const raw = await this.command(intent.event, intent.input);
      if (this.#closed || this.signal.aborted || this.#intent !== intent) return;
      const ack = (
        intent.event === 'activity.draft.save'
          ? activityDraftAckSchema
          : intent.event.startsWith('activity.')
            ? activityLifecycleAckSchema
            : intent.event.startsWith('host.help.') || intent.event.startsWith('announcement.')
              ? hostControlsAckSchema
              : intent.event === 'host.transfer'
                ? hostTransferAckSchema
                : discussionCommandAckSchema
      ).parse(boundedAck(raw));
      if (ack.requestId !== intent.input.requestId) throw new Error('Wrong discussion request');
      if ('error' in ack) {
        intent.media?.cancel();
        this.#intent = undefined;
        this.#clearEligibility();
        this.#set({
          phase: 'error',
          event: intent.event,
          message:
            ack.error.code === 'CONFLICT' || ack.error.code === 'FORBIDDEN'
              ? 'Trạng thái, người được chọn hoặc quyền đã thay đổi. Tải lại và chọn lại trước khi gửi.'
              : 'Không thể thực hiện yêu cầu lúc này. Hãy đồng bộ và thử lại.',
        });
      } else if (intent.event === 'activity.draft.save') {
        this.#intent = undefined;
        // Read the canonical current draft after save/replay; ACK is not a grant
        // and a newer host/context must never inherit the previous editor.
        this.#clearDraft();
        this.#set({
          phase: 'idle',
          event: intent.event,
          message: 'Đã nhận kết quả lưu. Đang đối soát bản chuẩn bị.',
        });
      } else if (ack.data.status === 'pending') {
        const lifecycle = intent.event.startsWith('activity.')
          ? activityLifecycleAckSchema.parse(raw)
          : null;
        this.#set({
          phase: 'pending',
          event: intent.event,
          ...(lifecycle && 'data' in lifecycle ? { outcome: lifecycle.data.result.outcome } : {}),
          message:
            intent.event === 'host.transfer'
              ? 'Đang xác nhận chuyển host. Chưa cấp quyền mới; hãy kiểm tra lại yêu cầu.'
              : 'Đang xử lý yêu cầu nhóm. Hãy kiểm tra lại trước khi thao tác tiếp.',
        });
      } else {
        if (intent.event.startsWith('host.help.')) {
          const hostAck = hostControlsAckSchema.parse(raw);
          if ('data' in hostAck) intent.media?.complete(hostAck.data);
        }
        this.#intent = undefined;
        const lifecycle = intent.event.startsWith('activity.')
          ? activityLifecycleAckSchema.parse(raw)
          : null;
        this.#set({
          phase: 'idle',
          event: intent.event,
          ...(lifecycle && 'data' in lifecycle ? { outcome: lifecycle.data.result.outcome } : {}),
          ...('cleanupPending' in ack.data.result && ack.data.result.cleanupPending
            ? { message: 'Yêu cầu đã hoàn tất; kết nối cũ đang được dọn dẹp.' }
            : {}),
        });
      }
      this.projection.resync();
    } catch {
      if (!this.signal.aborted && this.#intent === intent) {
        this.#set({
          phase: 'unknown',
          event: intent.event,
          message: 'Chưa xác nhận kết quả. Kiểm tra lại cùng yêu cầu.',
        });
        this.projection.resync();
      }
    }
  };
}
