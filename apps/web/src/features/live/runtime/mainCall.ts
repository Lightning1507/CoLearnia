import { io, type Socket } from 'socket.io-client';
import {
  sessionJoinAckSchema,
  sessionEndAckSchema,
  sessionLeaveAckSchema,
  sessionEndedEventSchema,
  sessionTransferredEventSchema,
} from '@colearnia/contracts';
import type {
  AuthenticatedData,
  MainBoardCommand,
  BoardIntentCommand,
  MeetingChatSendInput,
  SessionProjection,
} from '@colearnia/contracts';
import { createTextAttachmentApi } from '../../text/text-attachment-api';
import { authApi } from '../../auth/session';
import { createBoardFrameApi } from '../board/boardFrameApi';
import type { CallControllerOwner, CallIdentity, CallHandle } from './callController';
import type { LobbyDevicePreferences } from '../lobby/LobbyDeviceCheck';
import { createSessionProjectionInitializer } from './sessionProjectionSocket';
import { initializeMainMedia, type MainMediaView } from './mainMedia';
import { createCallTabPresence } from './callTabPresence';
import {
  mainCommand,
  mainCallMessage,
  MainCallError,
  requestMainTicket,
  readMainOwnership,
  waitForMain,
} from './mainConnection';

export type MainCallTarget = { channelId: string; channelName: string; workspaceId: string };
type Resources = Awaited<ReturnType<typeof initializeMainMedia>>;
export type MainCallState = {
  phase:
    'idle' | 'lobby' | 'joining' | 'active' | 'reconnecting' | 'leaving' | 'error' | 'transferred';
  expanded: boolean;
  target?: MainCallTarget | undefined;
  message?: string | undefined;
  projection: SessionProjection | null;
  handle?: CallHandle | undefined;
  resources?: Resources | undefined;
  stream?: MediaStream | undefined;
  stageSource?: MainMediaView['stageSource'];
  shareLabel?: string | undefined;
  cleanupPending?: boolean;
  departureConfirmationRequired?: boolean;
  otherTabActive?: boolean;
  ownershipConflict?: boolean;
  transferPending?: boolean;
  transferAvailable?: boolean;
};
type Joined = { identity: CallIdentity; resumeTicket: string };

function waitForRetry(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  }).then(() => signal.throwIfAborted());
}

// Authenticated application lifetime, never a panel/route lifetime. The existing
// CallControllerOwner remains the sole owner of native media and AudioGraph.
export class MainCall {
  frames = createBoardFrameApi(import.meta.env.VITE_API_BASE_URL ?? '/api/v1', () => {
    if (!this.#socket?.connected || this.#state.phase !== 'active')
      throw new MainCallError('CONFLICT');
    return this.#socket.id!;
  });
  #state: MainCallState = { phase: 'idle', expanded: false, projection: null };
  #listeners = new Set<() => void>();
  #auth: AuthenticatedData | null = null;
  #socket: Socket | undefined;
  #attempt: AbortController | undefined;
  #joined: Joined | undefined;
  #navigationDeparture = false;
  // A retry may reduce the effect (end -> leave), never silently increase it.
  // Keep this consent across resync/reconnect until this departure is retired.
  #departureMayEnd: boolean | undefined;
  #lastKnownRole: 'HOST' | 'MEMBER' | undefined;
  #resumeIntent: { requestId: string; identity: CallIdentity; resumeTicket: string } | undefined;
  #preferences?: LobbyDevicePreferences;
  #ticketIntent:
    { requestId: string; ticket?: Awaited<ReturnType<typeof requestMainTicket>> } | undefined;
  #joinId: string | undefined;
  #takeover: { confirmed: true; expectedCallGeneration: number } | undefined;
  #ownershipProbe: AbortController | undefined;
  #leaveIntent:
    | {
        event: 'session.end' | 'session.leave';
        input: {
          requestId: string;
          sessionId: string;
          epoch: string;
          callGeneration: number;
          expectedPolicyRevision: number;
          action?: 'HOST_LEAVE';
        };
      }
    | undefined;
  #retry?: ReturnType<typeof setTimeout>;
  #resumeFailures = 0;
  #resumeDeadline = 0;
  #leaving = false;
  #leaveAbort: AbortController | undefined;
  #terminalEnded = false;
  #tabs: ReturnType<typeof createCallTabPresence> | undefined;
  constructor(private readonly owner: CallControllerOwner) {}
  getSnapshot = () => this.#state;
  subscribeMeetingChat(listener: (event: unknown) => void) {
    const socket = this.#socket;
    if (!socket) return () => {};
    socket.on('meeting.chat.message', listener);
    return () => {
      socket.off('meeting.chat.message', listener);
    };
  }
  async meetingImageApi(
    projection: SessionProjection,
    signal: AbortSignal,
    destination?: MeetingChatSendInput['destination'],
    boardCapture?: MeetingChatSendInput['boardCapture'],
  ) {
    const socket = this.#socket;
    const channelId = this.#state.target?.channelId;
    if (!socket?.connected || !channelId || this.#state.projection !== projection)
      throw new MainCallError('CONFLICT');
    const csrf = destination ? await authApi.csrf(signal) : undefined;
    signal.throwIfAborted();
    if (this.#socket !== socket || this.#state.projection !== projection)
      throw new MainCallError('CONFLICT');
    const scope = projection.viewer.scope;
    const input = {
      socketId: socket.id,
      sessionId: projection.sessionId,
      epoch: projection.epoch,
      callGeneration: projection.viewer.callGeneration,
      audienceEpoch: projection.viewer.audienceEpoch,
      expectedPolicyRevision: projection.policyRevision,
      scope: scope.type === 'GROUP' ? { type: 'GROUP', groupId: scope.groupId } : { type: 'MAIN' },
      ...(destination && { destination }),
      ...(boardCapture && { boardCapture }),
    };
    return createTextAttachmentApi(
      import.meta.env.VITE_API_BASE_URL ?? '/api/v1',
      channelId,
      csrf ?? '',
      { 'X-Meeting-Chat-Context': JSON.stringify(input) },
    );
  }
  async meetingChatCommand(
    projection: SessionProjection,
    event: 'meeting.chat.history' | 'meeting.chat.inbox' | 'meeting.chat.send',
    payload: object,
    signal: AbortSignal,
  ) {
    const socket = this.#socket;
    if (
      !socket?.connected ||
      this.#state.phase !== 'active' ||
      this.#state.projection !== projection
    )
      throw new MainCallError('CONFLICT');
    const scope = projection.viewer.scope;
    const result = await mainCommand(
      socket,
      event,
      {
        ...payload,
        receiptVersion: 2,
        requestId: crypto.randomUUID(),
        sessionId: projection.sessionId,
        epoch: projection.epoch,
        scope:
          scope.type === 'GROUP' ? { type: 'GROUP', groupId: scope.groupId } : { type: 'MAIN' },
        callGeneration: projection.viewer.callGeneration,
        audienceEpoch: projection.viewer.audienceEpoch,
        expectedPolicyRevision: projection.policyRevision,
      },
      signal,
    );
    if (this.#socket !== socket || this.#state.projection !== projection)
      throw new MainCallError('CONFLICT');
    return result;
  }
  canResume = () => Boolean(this.#joined);
  requestBoard = async (input: MainBoardCommand, signal: AbortSignal): Promise<unknown> => {
    const socket = this.#socket;
    signal.throwIfAborted();
    if (!socket?.connected || this.#state.phase !== 'active') throw new MainCallError('CONFLICT');
    if (input.kind === 'PREVIEW')
      return socket.volatile.timeout(500).emitWithAck('board.main.command', input);
    return mainCommand(socket, 'board.main.command', input, signal);
  };
  subscribeBoard = (listener: (packet: unknown) => void) => {
    const socket = this.#socket;
    socket?.on('board.main.changed', listener);
    return () => {
      socket?.off('board.main.changed', listener);
    };
  };
  requestFreeze = async (input: BoardIntentCommand, signal: AbortSignal): Promise<unknown> => {
    const socket = this.#socket;
    signal.throwIfAborted();
    if (!socket?.connected || this.#state.phase !== 'active') throw new MainCallError('CONFLICT');
    return mainCommand(socket, 'board.freeze.command', input, signal);
  };
  inspectAudio = async () => ({
    phase: this.#state.phase,
    playback: this.owner.getAudioDiagnostics(),
    media: await this.#state.resources?.inspectAudio(),
  });
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  #set(value: Partial<MainCallState>) {
    if (value.projection) this.#lastKnownRole = value.projection.viewer.role;
    this.#state = { ...this.#state, ...value };
    this.#tabs?.setActive(Boolean(this.#joined));
    for (const listener of this.#listeners) listener();
  }
  setAuth(auth: AuthenticatedData | null) {
    if (this.#auth?.user.id !== auth?.user.id || this.#auth?.expiresAt !== auth?.expiresAt)
      this.clear();
    this.#auth = auth;
    this.#ensureTabs();
  }
  #ensureTabs() {
    if (this.#tabs || !this.#auth) return;
    this.#tabs = createCallTabPresence(
      this.#auth.user.id,
      (active) => {
        if (this.#state.otherTabActive !== active) this.#set({ otherTabActive: active });
      },
      () => {
        if (this.#joined) {
          window.focus();
          this.expand(true);
        }
      },
    );
  }
  focusOtherTab = () => this.#tabs?.focusOther();
  checkOtherTab = () => this.#tabs?.probe();
  open(target: MainCallTarget) {
    if (!this.#auth) return;
    if (this.#state.cleanupPending) return;
    this.#ensureTabs();
    this.#tabs?.probe();
    if (this.#joined || this.#state.phase === 'joining') {
      this.expand(true);
      return;
    }
    this.#ticketIntent = undefined;
    this.#joinId = undefined;
    this.#takeover = undefined;
    this.#departureMayEnd = undefined;
    this.#lastKnownRole = undefined;
    this.#set({
      phase: 'lobby',
      target,
      expanded: true,
      message: undefined,
      ownershipConflict: false,
      transferPending: false,
      transferAvailable: false,
    });
    this.#ownershipProbe?.abort();
    const probe = new AbortController();
    this.#ownershipProbe = probe;
    void readMainOwnership(target.channelId, probe.signal)
      .then((result) => {
        if (
          !probe.signal.aborted &&
          this.#ownershipProbe === probe &&
          this.#state.phase === 'lobby'
        )
          this.#set({ transferAvailable: !!result.activeCallGeneration });
      })
      .catch(() => {
        /* A hint failure never decides ownership; join still checks server authority. */
      });
  }
  expand(expanded: boolean) {
    this.#set({ expanded });
  }
  cancel() {
    if (this.#joined) {
      void this.leave();
      return;
    }
    this.clear();
  }
  clear() {
    this.#navigationDeparture = false;
    this.#departureMayEnd = undefined;
    this.#lastKnownRole = undefined;
    this.#ownershipProbe?.abort();
    this.#ownershipProbe = undefined;
    this.#tabs?.dispose();
    this.#tabs = undefined;
    clearTimeout(this.#retry);
    this.#leaveAbort?.abort();
    this.#leaveAbort = undefined;
    this.#attempt?.abort();
    this.#attempt = undefined;
    if (this.#joined) this.owner.end(this.#joined.identity);
    this.#socket?.removeAllListeners();
    this.#socket?.disconnect();
    this.#socket = undefined;
    this.#joined = undefined;
    this.#resumeIntent = undefined;
    this.#projection = undefined;
    this.#leaving = false;
    this.#leaveIntent = undefined;
    this.#ticketIntent = undefined;
    this.#joinId = undefined;
    this.#takeover = undefined;
    this.#terminalEnded = false;
    this.#set({
      phase: 'idle',
      expanded: false,
      projection: null,
      handle: undefined,
      resources: undefined,
      stream: undefined,
      stageSource: undefined,
      shareLabel: undefined,
      cleanupPending: false,
      departureConfirmationRequired: false,
      message: undefined,
      otherTabActive: false,
      ownershipConflict: false,
      transferPending: false,
      transferAvailable: false,
    });
  }
  async join(preferences: LobbyDevicePreferences, transfer = false) {
    if (
      !this.#auth ||
      !this.#state.target ||
      this.#state.phase === 'joining' ||
      (this.#state.cleanupPending && !this.#navigationDeparture) ||
      this.#joined ||
      (this.#state.otherTabActive && !transfer && !this.#joinId)
    )
      return;
    this.#preferences = preferences;
    this.#attempt?.abort();
    const attempt = new AbortController();
    this.#attempt = attempt;
    const signal = attempt.signal;
    this.#ensureTabs();
    this.#set({
      phase: 'joining',
      expanded: !this.#navigationDeparture,
      message: undefined,
      ownershipConflict: false,
      transferPending: transfer,
    });
    try {
      const csrf = await authApi.csrf(signal);
      signal.throwIfAborted();
      const socket = this.#socket?.connected ? this.#socket : await this.#connect(csrf, signal);
      let ownershipWaitDeadline: number | undefined;
      for (let retry = 0; ; retry++) {
        if (this.#state.otherTabActive && !transfer && !this.#joinId) {
          if (this.#navigationDeparture) {
            this.clear();
            return;
          }
          this.#set({ phase: 'lobby', ownershipConflict: false });
          return;
        }
        this.#ticketIntent ??= { requestId: crypto.randomUUID() };
        const intent = this.#ticketIntent;
        if (!intent.ticket)
          intent.ticket = await requestMainTicket(
            this.#state.target.channelId,
            intent.requestId,
            signal,
          );
        signal.throwIfAborted();
        if (this.#state.otherTabActive && !transfer && !this.#joinId) {
          if (this.#navigationDeparture) {
            this.clear();
            return;
          }
          this.#ticketIntent = undefined;
          this.#joinId = undefined;
          this.#set({ phase: 'lobby', ownershipConflict: false });
          return;
        }
        this.#joinId ??= crypto.randomUUID();
        if (transfer && !this.#takeover && intent.ticket.activeCallGeneration) {
          this.#takeover = {
            confirmed: true,
            expectedCallGeneration: intent.ticket.activeCallGeneration,
          };
        }
        const joined = sessionJoinAckSchema.parse(
          await mainCommand(
            socket,
            'session.join',
            {
              requestId: this.#joinId,
              ticket: intent.ticket.ticket,
              ...(this.#takeover ? { takeover: this.#takeover } : {}),
            },
            signal,
          ),
        );
        if ('error' in joined) {
          if (joined.error.code !== 'CALL_ALREADY_ACTIVE')
            throw new MainCallError(joined.error.code);
          if (intent.ticket.activeCallGeneration) this.#set({ transferAvailable: true });
          if (transfer || intent.ticket.activeCallGeneration)
            throw new MainCallError('CALL_ALREADY_ACTIVE');
          ownershipWaitDeadline ??= Date.now() + 35000;
          if (retry >= 7 || Date.now() >= ownershipWaitDeadline)
            throw new MainCallError('CALL_ALREADY_ACTIVE');
          this.#set({
            ownershipConflict: true,
            message: 'Tài khoản đang có kết nối cuộc gọi chưa được giải phóng.',
          });
          this.#ticketIntent = undefined;
          this.#joinId = undefined;
          await waitForRetry(Math.min(5000, ownershipWaitDeadline - Date.now()), signal);
          continue;
        }
        // Obtain session/epoch from the matching HTTP ticket, not from client route state.
        await this.#activate(
          {
            sessionId: intent.ticket.sessionId,
            epoch: intent.ticket.epoch,
            participantId: joined.data.result.participantId,
            callGeneration: joined.data.result.callGeneration,
          },
          joined.data.result.resumeTicket,
          signal,
          this.#navigationDeparture ? undefined : preferences,
        );
        this.#leaveIntent = undefined;
        this.#takeover = undefined;
        this.#set({ transferPending: false });
        if (this.#navigationDeparture) await this.leave();
        break;
      }
    } catch (error) {
      if (signal.aborted || this.#attempt !== attempt) return;
      // Ticket reservation alone cannot have consumed server call ownership.
      // Keep replay only once session.join may actually have reached the server.
      if (this.#navigationDeparture && !this.#joined && !this.#joinId) {
        this.clear();
        return;
      }
      if (error instanceof MainCallError && error.code === 'CALL_ALREADY_ACTIVE') {
        if (this.#navigationDeparture) {
          this.clear();
          return;
        }
        this.#ticketIntent = undefined;
        this.#joinId = undefined;
        this.#takeover = undefined;
        this.#set({
          phase: 'lobby',
          ownershipConflict: true,
          message: transfer
            ? 'Không thể chuyển vào phòng này. Hãy kiểm tra cuộc gọi đang mở trên thiết bị khác.'
            : undefined,
        });
        return;
      }
      if (transfer && error instanceof MainCallError && error.code === 'CONFLICT') {
        if (this.#navigationDeparture) {
          this.clear();
          return;
        }
        this.#ticketIntent = undefined;
        this.#joinId = undefined;
        this.#takeover = undefined;
        this.#set({
          phase: 'lobby',
          transferPending: false,
          message:
            'Cuộc gọi đã thay đổi. Hãy kiểm tra và bấm chuyển lại nếu bạn vẫn muốn tiếp tục.',
        });
        return;
      }
      if (this.#joined) {
        await this.leave();
        if (signal.aborted || this.#attempt !== attempt) return;
        this.#set({ message: mainCallMessage(error) });
      } else this.#set({ phase: 'error', message: mainCallMessage(error) });
    }
  }
  retryJoin() {
    if (this.#preferences) void this.join(this.#preferences, this.#state.transferPending);
  }
  transferHere = () => {
    void this.join(
      { microphone: { enabled: false, deviceId: '' }, camera: { enabled: false, deviceId: '' } },
      true,
    );
  };
  async #connect(csrf: string, signal: AbortSignal) {
    signal.throwIfAborted();
    this.#socket?.removeAllListeners();
    this.#socket?.disconnect();
    const origin = new URL(import.meta.env.VITE_API_BASE_URL ?? '/api/v1', window.location.href)
      .origin;
    const socket = io(origin, {
      transports: ['websocket'],
      withCredentials: true,
      auth: { csrfToken: csrf, sessionProjectionVersion: 2, meetingChatReceipts: 2 },
      autoConnect: false,
      reconnection: false,
    });
    this.#socket = socket;
    await new Promise<void>((resolve, reject) => {
      const done = (error?: unknown) => {
        clearTimeout(timer);
        socket.off('connect', connected);
        socket.off('connect_error', failed);
        signal.removeEventListener('abort', aborted);
        if (error) reject(error);
        else resolve();
      };
      const connected = () => done();
      const failed = () => {
        socket.disconnect();
        done(new MainCallError('DEPENDENCY_UNAVAILABLE'));
      };
      const aborted = () => {
        socket.disconnect();
        done(signal.reason);
      };
      const timer = setTimeout(failed, 8000);
      socket.once('connect', connected);
      socket.once('connect_error', failed);
      signal.addEventListener('abort', aborted, { once: true });
      socket.connect();
    });
    signal.throwIfAborted();
    socket.on('session.ended', (raw: unknown) => {
      const result = sessionEndedEventSchema.safeParse(raw);
      const identity = this.#joined?.identity;
      if (!result.success || !identity || this.#socket !== socket) return;
      const packet = result.data;
      const cursor = this.#projection?.getSnapshot().cursor;
      if (
        packet.sessionId !== identity.sessionId ||
        packet.epoch !== identity.epoch ||
        packet.participantId !== identity.participantId ||
        packet.callGeneration !== identity.callGeneration ||
        (cursor &&
          (packet.audienceEpoch < cursor.audienceEpoch ||
            packet.projectionSequence < cursor.projectionSequence))
      )
        return;
      if (this.#leaving) {
        this.#terminalEnded = true;
        return;
      }
      this.clear();
      this.#set({ message: 'Phiên gọi đã kết thúc.' });
    });
    socket.on('disconnect', () => {
      if (this.#socket === socket && this.#joined && !this.#leaving) this.#disconnected();
    });
    socket.on('session.transferred', (raw: unknown) => {
      const notice = sessionTransferredEventSchema.safeParse(raw);
      const identity = this.#joined?.identity;
      if (
        !notice.success ||
        !identity ||
        this.#socket !== socket ||
        notice.data.sessionId !== identity.sessionId ||
        notice.data.epoch !== identity.epoch ||
        notice.data.callGeneration !== identity.callGeneration
      )
        return;
      const target = this.#state.target;
      this.clear();
      this.#set({ phase: 'transferred', target, expanded: true });
    });
    return socket;
  }
  async #activate(
    identity: CallIdentity,
    resumeTicket: string,
    signal: AbortSignal,
    preferences?: LobbyDevicePreferences,
  ) {
    signal.throwIfAborted();
    const socket = this.#socket!;
    this.#joined = { identity, resumeTicket };
    let resources: Resources | undefined;
    let view: MainMediaView = { projection: null, stream: undefined, shareLabel: undefined };
    const handle = await this.#acquireProjection(
      identity,
      socket,
      preferences
        ? async (acceptedIdentity, lifetime, media) => {
            resources = await initializeMainMedia({
              identity: acceptedIdentity,
              socket,
              signal: AbortSignal.any([lifetime, signal]),
              media,
              projection: this.#projection!,
              preferences,
              onView: (next) => {
                view = next;
                if (
                  this.#joined?.identity === identity &&
                  !signal.aborted &&
                  !this.#state.cleanupPending
                )
                  this.#set(next);
              },
              onError: (error) => {
                if (this.#joined?.identity === identity && !signal.aborted) {
                  if (
                    this.#state.phase === 'active' &&
                    !this.#leaving &&
                    error instanceof MainCallError &&
                    error.code === 'FORBIDDEN'
                  )
                    this.clear();
                  this.#set({ message: mainCallMessage(error) });
                }
              },
            });
            // A provider may finish after cancellation. Never hand its resources to
            // the owner or publish active/capture after the departure intent began.
            if (signal.aborted || this.#leaving || this.#joined?.identity !== identity) {
              resources.dispose();
              throw new DOMException('Activation cancelled', 'AbortError');
            }
            return resources.dispose;
          }
        : undefined,
    );
    signal.throwIfAborted();
    if (this.#joined?.identity !== identity) throw new DOMException('Superseded', 'AbortError');
    this.#resumeFailures = 0;
    if (this.#state.cleanupPending) {
      resources?.dispose();
      return;
    }
    if (preferences) this.#set({ phase: 'active', handle, resources, ...view, message: undefined });
    void resources?.startDevices().catch((error: unknown) => {
      if (!signal.aborted && this.#joined?.identity === identity)
        this.#set({ message: mainCallMessage(error) });
    });
  }
  #projection: import('./sessionProjectionRuntime').SessionProjectionRuntime | undefined;
  #acquireProjection(
    identity: CallIdentity,
    socket: Socket,
    initialize?: Parameters<CallControllerOwner['acquire']>[1],
  ) {
    return this.owner.acquire(
      identity,
      createSessionProjectionInitializer({
        owner: this.owner,
        socket,
        onRuntime: (projection) => {
          this.#projection = projection;
        },
        onTerminalResync: (errorCode) => {
          if (this.#joined?.identity !== identity || this.#socket !== socket) return;
          this.clear();
          this.#set({ message: mainCallMessage(new MainCallError(errorCode)) });
        },
        ...(initialize && { initialize }),
      }),
      this.#auth && this.#state.target
        ? { userId: this.#auth.user.id, workspaceId: this.#state.target.workspaceId }
        : undefined,
    );
  }
  #disconnected() {
    if (!this.#joined) return;
    this.owner.end(this.#joined.identity);
    this.#attempt?.abort();
    this.#set({
      phase: 'reconnecting',
      resources: undefined,
      handle: undefined,
      stream: undefined,
      stageSource: undefined,
      projection: null,
      message: 'Mất kết nối. Đang thử nối lại; mic và camera đã tắt.',
    });
    if (!this.#resumeFailures) this.#resumeDeadline = Date.now() + 25000;
    this.#scheduleResume();
  }
  #scheduleResume() {
    if (this.#resumeFailures >= 4 || Date.now() >= this.#resumeDeadline) {
      this.#set({
        phase: 'error',
        message: 'Chưa nối lại được. Bạn có thể thử kết nối lại hoặc đóng cuộc gọi.',
      });
      return;
    }
    this.#retry = setTimeout(
      () => {
        void this.resume();
      },
      500 * 2 ** this.#resumeFailures++,
    );
  }
  async resume() {
    const previous = this.#joined;
    if (!previous || !this.#auth || this.#leaving) return;
    const departing = this.#state.cleanupPending;
    clearTimeout(this.#retry);
    this.#attempt?.abort();
    const attempt = new AbortController();
    this.#attempt = attempt;
    const signal = attempt.signal;
    try {
      this.#set({
        phase: 'reconnecting',
        ...(departing && { message: 'Đang kết nối lại để xác nhận rời cuộc gọi…' }),
      });
      this.owner.end(previous.identity);
      // A committed resume with a lost ACK can only replay on the same
      // socket while that socket is still connected.
      const socket =
        this.#resumeIntent && this.#socket?.connected
          ? this.#socket
          : await this.#connect(await authApi.csrf(signal), signal);
      const intent = (this.#resumeIntent ??= {
        requestId: crypto.randomUUID(),
        identity: previous.identity,
        resumeTicket: previous.resumeTicket,
      });
      const input = {
        requestId: intent.requestId,
        ...intent.identity,
        resumeTicket: intent.resumeTicket,
      };
      const { participantId: _participantId, ...command } = input;
      void _participantId;
      const ack = sessionJoinAckSchema.parse(
        await mainCommand(socket, 'session.resume', command, signal),
      );
      if ('error' in ack) throw new MainCallError(ack.error.code);
      this.#resumeIntent = undefined;
      this.#leaveIntent = undefined;
      await this.#activate(
        { ...previous.identity, callGeneration: ack.data.result.callGeneration },
        ack.data.result.resumeTicket,
        signal,
        this.#state.cleanupPending
          ? undefined
          : {
              microphone: {
                deviceId: this.#preferences?.microphone.deviceId ?? '',
                enabled: false,
              },
              camera: { deviceId: this.#preferences?.camera.deviceId ?? '', enabled: false },
            },
      );
      if (this.#state.cleanupPending) {
        await this.#depart();
        return;
      }
      this.#set({
        cleanupPending: false,
        message: 'Đã nối lại. Mic và camera vẫn tắt; bạn có thể bật khi sẵn sàng.',
      });
    } catch (error) {
      if (signal.aborted) return;
      if (
        error instanceof MainCallError &&
        ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND', 'SESSION_ENDED', 'CONFLICT'].includes(
          error.code,
        )
      ) {
        this.clear();
        this.#set({ message: mainCallMessage(error) });
      } else {
        this.#set({ message: mainCallMessage(error) });
        if (this.#state.cleanupPending && this.#joined !== previous && this.#socket?.connected)
          this.#set({ phase: 'error' });
        else this.#scheduleResume();
      }
    }
  }
  async retryDeparture() {
    if (this.#state.phase !== 'error' || !this.#state.cleanupPending) return;
    if (this.#state.departureConfirmationRequired) return;
    if (this.#navigationDeparture && !this.#joined) {
      this.retryJoin();
      return;
    }
    await this.leave();
  }
  departForNavigation() {
    if (this.#state.cleanupPending) return;
    if (!this.#joined && !this.#joinId && this.#state.phase !== 'joining') {
      this.cancel();
      return;
    }
    this.#navigationDeparture = true;
    // The pending-join dialog explicitly warns that becoming host ends the
    // newly joined session. A known member only approved their own departure.
    this.#departureMayEnd =
      this.#state.projection?.viewer.role === 'HOST' ||
      (!this.#joined && this.#state.phase === 'joining');
    this.#state.resources?.dispose();
    this.#set({
      expanded: false,
      cleanupPending: true,
      resources: undefined,
      stream: undefined,
      stageSource: undefined,
      message: 'Đang xác nhận rời cuộc gọi trước khi mở cuộc gọi khác…',
    });
    if (this.#joined) void this.leave();
    else if (this.#state.phase === 'error') this.retryJoin();
  }
  async leave() {
    if (!this.#joined || this.#leaving) return;
    this.#departureMayEnd ??=
      (this.#state.projection?.viewer.role ?? this.#lastKnownRole) === 'HOST';
    if (this.#state.phase === 'reconnecting' || this.#resumeIntent || !this.#socket?.connected) {
      const reconnecting = this.#state.phase === 'reconnecting';
      this.#set({
        expanded: false,
        cleanupPending: true,
        message: 'Đang kết nối lại để xác nhận rời cuộc gọi…',
      });
      if (!reconnecting) await this.resume();
      return;
    }
    await this.#depart();
  }
  async confirmDeparture(expected: SessionProjection) {
    if (
      !this.#state.departureConfirmationRequired ||
      this.#state.projection !== expected ||
      !this.#joined ||
      this.#leaving
    )
      return;
    const latest = this.#projection?.getSnapshot();
    if (latest?.status !== 'ready' || !latest.projection) return;
    // The dialog may still be open while role/session/generation changes.
    // Refresh its context, requiring the user to read the new consequence.
    if (
      latest.projection.sessionId !== expected.sessionId ||
      latest.projection.epoch !== expected.epoch ||
      latest.projection.viewer.callGeneration !== expected.viewer.callGeneration ||
      latest.projection.viewer.role !== expected.viewer.role
    ) {
      this.#set({ projection: latest.projection });
      return;
    }
    const { identity } = this.#joined;
    if (
      expected.sessionId !== identity.sessionId ||
      expected.epoch !== identity.epoch ||
      expected.viewer.callGeneration !== identity.callGeneration
    )
      return;
    this.#departureMayEnd = expected.viewer.role === 'HOST';
    this.#set({ departureConfirmationRequired: false });
    await this.leave();
  }
  async #depart() {
    const socket = this.#socket;
    const ownership = this.#joined;
    if (!socket || !ownership || this.#leaving || this.#resumeIntent) return;
    const retrying = this.#state.phase === 'error';
    // Cancel bootstrap/capture immediately without aborting the independent
    // departure command or discarding its server ownership/replay identity.
    this.#attempt?.abort();
    this.#state.resources?.dispose();
    this.#leaving = true;
    const leaveAbort = new AbortController();
    this.#leaveAbort = leaveAbort;
    clearTimeout(this.#retry);
    this.#set({
      phase: 'leaving',
      expanded: false,
      resources: undefined,
      handle: undefined,
      stream: undefined,
      stageSource: undefined,
      cleanupPending: true,
      message: 'Đang xác nhận dọn tài nguyên trên máy chủ…',
    });
    try {
      if (!this.#leaveIntent) {
        const { identity } = ownership;
        if (!this.#projection || this.#projection.getSnapshot().status === 'closed') {
          this.owner.end(identity);
          await this.#acquireProjection(identity, socket);
        }
        const runtime = this.#projection!;
        const readProjection = () => {
          const snapshot = runtime.getSnapshot();
          return snapshot.status === 'ready' ? (snapshot.projection ?? undefined) : undefined;
        };
        if (!readProjection() && (retrying || runtime.getSnapshot().status === 'error'))
          runtime.resync();
        const projection = await waitForMain(readProjection, runtime.subscribe, leaveAbort.signal);
        leaveAbort.signal.throwIfAborted();
        const host = projection.viewer.role === 'HOST';
        if (host && !this.#departureMayEnd) {
          this.#set({
            phase: 'error',
            projection,
            departureConfirmationRequired: true,
            message: 'Bạn hiện là host. Cần xác nhận kết thúc phiên cho mọi người trước khi rời.',
          });
          return;
        }
        this.#leaveIntent = {
          event: host ? 'session.end' : 'session.leave',
          input: {
            requestId: crypto.randomUUID(),
            sessionId: identity.sessionId,
            epoch: identity.epoch,
            callGeneration: identity.callGeneration,
            expectedPolicyRevision: projection.policyRevision,
            ...(host ? { action: 'HOST_LEAVE' as const } : {}),
          },
        };
      }
      const intent = this.#leaveIntent;
      for (let attempt = 0; attempt < 3; attempt++) {
        const ack = (
          intent.event === 'session.end' ? sessionEndAckSchema : sessionLeaveAckSchema
        ).parse(await mainCommand(socket, intent.event, intent.input, leaveAbort.signal));
        if (this.#joined !== ownership) return;
        if ('error' in ack) throw new MainCallError(ack.error.code);
        if (
          ack.data.result.sessionId !== intent.input.sessionId ||
          ack.data.result.epoch !== intent.input.epoch
        )
          throw new MainCallError('DEPENDENCY_UNAVAILABLE');
        if (
          ack.data.status === 'completed' &&
          (!('left' in ack.data.result) || ack.data.result.left)
        ) {
          // Completed confirms authority/pending revocation. Per session-end.md,
          // adapter byte/ref finalization may still report cleanupPending=true.
          // Only a pending operation requires another departure confirmation.
          this.clear();
          return;
        }
        if (this.#terminalEnded) {
          this.clear();
          return;
        }
        if (attempt === 2) throw new MainCallError('DEPENDENCY_UNAVAILABLE');
        this.#set({ message: 'Máy chủ đang dọn tài nguyên. Đang tự xác nhận lại…' });
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            leaveAbort.signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, 500 * (attempt + 1));
          leaveAbort.signal.addEventListener('abort', done, { once: true });
          if (leaveAbort.signal.aborted) done();
        });
        leaveAbort.signal.throwIfAborted();
      }
    } catch (error) {
      if (this.#joined !== ownership) return;
      if (this.#terminalEnded) this.clear();
      else if (
        error instanceof MainCallError &&
        error.code === 'CONFLICT' &&
        this.#projection &&
        this.#projection.getSnapshot().status !== 'closed'
      ) {
        this.#leaveIntent = undefined;
        this.#projection!.resync();
        try {
          await waitForMain(
            () =>
              this.#projection?.getSnapshot().status === 'ready'
                ? (this.#projection.getSnapshot().cursor ?? undefined)
                : undefined,
            this.#projection!.subscribe,
            leaveAbort.signal,
          );
        } catch {
          /* Remain pending; a later explicit retry can reconcile. */
        }
        if (this.#joined !== ownership) return;
        const current = this.#projection.getSnapshot();
        const projection = current.status === 'ready' ? current.projection : null;
        const confirmationRequired = projection?.viewer.role === 'HOST' && !this.#departureMayEnd;
        this.#set({
          phase: 'error',
          cleanupPending: true,
          projection,
          departureConfirmationRequired: confirmationRequired,
          message: confirmationRequired
            ? 'Bạn hiện là host. Cần xác nhận kết thúc phiên cho mọi người trước khi rời.'
            : 'Trạng thái phòng đã thay đổi. Thiết bị đã tắt; hãy thử xác nhận rời lại.',
        });
      } else
        this.#set({
          phase: 'error',
          cleanupPending: true,
          message:
            'Thiết bị đã tắt. Chưa xác nhận dọn tài nguyên trên máy chủ; hãy thử lại cùng yêu cầu.',
        });
    } finally {
      if (this.#leaveAbort === leaveAbort) this.#leaveAbort = undefined;
      if (this.#joined === ownership) this.#leaving = false;
    }
  }
}
