import {
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useEffectEvent,
} from 'react';
import type { FormEvent } from 'react';
import {
  attachmentBytes,
  meetingChatImageMimeSchema,
  meetingChatHistoryAckSchema,
  meetingChatInboxAckSchema,
  meetingChatSendAckSchema,
  meetingChatEventSchema,
  sameSessionScope,
} from '@colearnia/contracts';
import type {
  MeetingChatMessage,
  MeetingChatSendInput,
  SessionProjection,
} from '@colearnia/contracts';
import { ChatImage, ChatDraftImage } from '../../text/ChatImage';
import { attachmentUploadId } from '../../text/text-attachment-api';
import type { MainCall } from '../runtime/mainCall';
import { WorkspaceIcon } from '../../workspaces/WorkspaceIcon';
import { workspaceInitials } from '../../workspaces/workspace-appearance';
import { BoardCaptureContext } from '../board/boardCaptureContext';
import type { BoardCapture } from '../board/boardCaptureContext';

type Inbox = Extract<ReturnType<typeof meetingChatInboxAckSchema.parse>, { data: unknown }>['data'];
type Pair = Inbox['conversations'][number];
const historyLimit = 240;
const emptyHistory = {
  messages: [] as MeetingChatMessage[],
  cursor: null as string | null,
  browsingOlder: false,
};

function recentHistory(
  history: typeof emptyHistory,
  messages: MeetingChatMessage[],
  cursor: string | null,
  reset = false,
) {
  const merged = merge(reset ? [] : history.messages, messages);
  const retained = merged.slice(-historyLimit);
  return {
    messages: retained,
    cursor: merged.length > historyLimit ? retained[0]!.id : cursor,
    browsingOlder: false,
  };
}

export function MeetingChatPanel({
  call,
  projection,
  viewerUserId,
  senderNames,
}: {
  call: MainCall;
  projection: SessionProjection;
  viewerUserId?: string | undefined;
  senderNames?: Readonly<Record<string, string>> | undefined;
}) {
  const [tab, setTab] = useState<'EVERYONE' | 'HOST'>('EVERYONE');
  const [pairs, setPairs] = useState<Pair[]>([]);
  const [pairId, setPairId] = useState<string>();
  const pair = pairs.find(({ id }) => id === pairId);
  const [pairCursor, setPairCursor] = useState<string | null>(null);
  const [history, setHistory] = useState(emptyHistory);
  const { messages, cursor, browsingOlder } = history;
  const [text, setText] = useState('');
  const [file, setFile] = useState<File>();
  const boardBridge = useContext(BoardCaptureContext);
  const boardImage = useRef<BoardCapture | undefined>(undefined);
  const filePicker = useRef<HTMLInputElement>(null);
  const [imageApi, setImageApi] = useState<{
    projection: SessionProjection;
    api: Awaited<ReturnType<MainCall['meetingImageApi']>>;
  }>();
  type Pending = {
    id: string;
    text: string;
    status: 'sending' | 'unknown' | 'failed';
    createdAt: string;
    progress?: number;
    destination: NonNullable<typeof destination>;
    context: SessionProjection;
    file?: File | undefined;
    board?: BoardCapture | undefined;
    uploadId: string;
    imageId?: string;
    capture: boolean;
    history: boolean;
  };
  const [pending, setPending] = useState<Pending[]>([]);
  const pendingRef = useRef<Pending[]>([]);
  const activeSends = useRef(new Set<string>());
  const sendTail = useRef(Promise.resolve());
  function updatePending(apply: (rows: Pending[]) => Pending[]) {
    pendingRef.current = apply(pendingRef.current);
    setPending(pendingRef.current);
  }
  const acceptMessages = useEffectEvent((incoming: MeetingChatMessage[]) => {
    if (!pendingRef.current.length) return;
    updatePending((rows) =>
      rows.filter(
        (row) =>
          !incoming.some(
            (message) =>
              message.senderId === viewerUserId &&
              message.clientMessageId === row.id &&
              message.text === row.text &&
              (message.image?.fileId ?? undefined) === row.imageId,
          ),
      ),
    );
  });
  useEffect(() => {
    if (!call.meetingImageApi) return;
    const controller = new AbortController();
    void call
      .meetingImageApi(projection, controller.signal)
      .then((api) => {
        if (!controller.signal.aborted) setImageApi({ projection, api });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [call, projection]);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [historyFailed, setHistoryFailed] = useState(false);
  const retryHistory = useRef<() => void>(() => {});
  const [notice, setNotice] = useState('');
  const lifetime = useRef(new AbortController());
  const latest = useRef(projection);
  const operation = useRef(false);
  const historyElement = useRef<HTMLDivElement>(null);
  const followingLatest = useRef(true);
  useLayoutEffect(() => {
    if (!browsingOlder && followingLatest.current && historyElement.current)
      historyElement.current.scrollTop = historyElement.current.scrollHeight;
  }, [messages, pending, browsingOlder, tab, pairId]);
  const selection = useRef(0);
  const sendAbort = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    latest.current = projection;
  }, [projection]);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  const group =
    projection.viewer.scope.type === 'GROUP'
      ? (projection.groups.find(
          ({ groupId }) =>
            projection.viewer.scope.type === 'GROUP' && groupId === projection.viewer.scope.groupId,
        )?.name ?? 'Nhóm hiện tại')
      : 'Phòng chung';
  const hostId = projection.hostParticipantId;
  const currentHost = projection.viewer.role === 'HOST';
  const hostName = projection.participants.find(
    (person) => person.participantId === hostId,
  )?.displayName;
  const tabHasHistory = tab === 'EVERYONE' || pairId !== undefined;
  const destination: MeetingChatSendInput['destination'] | undefined =
    tab === 'EVERYONE'
      ? { type: 'EVERYONE' }
      : pair && currentHost && pair.canReply
        ? { type: 'HOST_REPLY', conversationId: pair.id }
        : !pairId && !currentHost && hostId
          ? { type: 'HOST', participantId: hostId }
          : undefined;

  useEffect(() => {
    const abort = new AbortController();
    let head: string | undefined;
    let loaded = false;
    const received = new Map<string, MeetingChatMessage>();
    async function refresh() {
      if (operation.current || activeSends.current.size || abort.signal.aborted) return;
      operation.current = true;
      const context = latest.current;
      try {
        if (tab === 'HOST') {
          const readInbox = async (input: { conversationId?: string }) => {
            const reply = meetingChatInboxAckSchema.parse(
              await call.meetingChatCommand(context, 'meeting.chat.inbox', input, abort.signal),
            );
            if ('error' in reply) throw new Error(reply.error.message);
            return reply.data;
          };
          const page = await readInbox({});
          const selectedId = String(pairId ?? '');
          const refreshSelected =
            selectedId !== '' && !page.conversations.some(({ id }) => id === selectedId);
          const selected = refreshSelected
            ? (await readInbox({ conversationId: selectedId })).conversations.find(
                ({ id }) => id === selectedId,
              )
            : undefined;
          if (!abort.signal.aborted) {
            setPairs((existing) => {
              const incoming = new Set(page.conversations.map(({ id }) => id));
              return [
                ...page.conversations,
                ...existing.flatMap((pair) => {
                  if (incoming.has(pair.id)) return [];
                  if (refreshSelected && pair.id === selectedId) return selected ? [selected] : [];
                  return [pair];
                }),
              ].slice(0, 100);
            });
            if (!loaded && !pairId) setPairCursor(page.nextBefore);
          }
        }
        if (tabHasHistory && !browsingOlder) {
          const read = async (before?: string) => {
            const reply = meetingChatHistoryAckSchema.parse(
              await call.meetingChatCommand(
                context,
                'meeting.chat.history',
                { ...(pairId && { conversationId: pairId }), ...(before && { before }) },
                abort.signal,
              ),
            );
            if ('error' in reply) throw new Error(reply.error.message);
            return reply.data;
          };
          const page = await read();
          const catchUp = [...page.messages];
          let before = page.nextBefore;
          let found = !head || catchUp.some((message) => message.id === head);
          for (let pages = 1; before && !found && pages < 8; pages++) {
            const older = await read(before);
            catchUp.push(...older.messages);
            before = older.nextBefore;
            found = older.messages.some((message) => message.id === head);
          }
          if (!abort.signal.aborted) {
            const reset = !loaded || !found;
            acceptMessages([...catchUp, ...received.values()]);
            setHistory((existing) =>
              recentHistory(
                existing,
                [...catchUp, ...received.values()],
                reset ? before : existing.cursor,
                reset,
              ),
            );
            if (!found && before) setNotice('Có thêm tin cũ. Chọn Xem tin cũ hơn để tải tiếp.');
            head = page.messages[0]?.id;
          }
        }
        if (!loaded && !abort.signal.aborted) setNotice('');
        loaded = true;
        if (!abort.signal.aborted) setHistoryFailed(false);
      } catch {
        if (!loaded && !abort.signal.aborted) {
          setHistoryFailed(true);
          setNotice('Chưa tải được chat. Bạn có thể thử lại.');
        }
      } finally {
        operation.current = false;
        if (!abort.signal.aborted) setLoading(false);
      }
    }
    const unsubscribe = call.subscribeMeetingChat((raw) => {
      const parsed = meetingChatEventSchema.safeParse(raw);
      if (!parsed.success) {
        void refresh();
        return;
      }
      const event = parsed.data,
        context = latest.current;
      if (
        abort.signal.aborted ||
        event.sessionId !== context.sessionId ||
        event.epoch !== context.epoch ||
        event.callGeneration !== context.viewer.callGeneration ||
        event.audienceEpoch !== context.viewer.audienceEpoch ||
        !sameSessionScope(event.scope, context.viewer.scope) ||
        (event.recipientUserId && event.recipientUserId !== viewerUserId)
      )
        return;
      if (event.destination === 'EVERYONE' && tab === 'EVERYONE' && !browsingOlder) {
        acceptMessages([event.message]);
        received.set(event.message.id, event.message);
        if (received.size > historyLimit) received.delete(received.keys().next().value!);
        setHistory((existing) => recentHistory(existing, [event.message], existing.cursor));
      } else void refresh();
    });
    retryHistory.current = () => void refresh();
    void refresh();
    const timer = setInterval(() => void refresh(), 4000);
    return () => {
      abort.abort();
      clearInterval(timer);
      unsubscribe();
    };
  }, [browsingOlder, call, pairId, tab, tabHasHistory, viewerUserId]);

  function select(nextTab: typeof tab, nextPairId?: string) {
    if (sending || (nextTab === tab && nextPairId === pairId)) return;
    selection.current++;
    followingLatest.current = true;
    setTab(nextTab);
    setPairId(nextPairId);
    setHistory(emptyHistory);
    setText('');
    setFile(undefined);
    boardImage.current = undefined;
    if (filePicker.current) filePicker.current.value = '';
    updatePending(() => []);
    setNotice('');
    setLoading(true);
  }

  async function older(isInbox: boolean) {
    if (operation.current) return;
    operation.current = true;
    const view = selection.current;
    try {
      const signal = lifetime.current.signal;
      if (isInbox) {
        const reply = meetingChatInboxAckSchema.parse(
          await call.meetingChatCommand(
            projection,
            'meeting.chat.inbox',
            { before: pairCursor },
            signal,
          ),
        );
        if ('error' in reply) throw new Error(reply.error.message);
        if (view !== selection.current) return;
        setPairs((existing) =>
          [
            ...new Map(
              [...existing, ...reply.data.conversations].map((item) => [item.id, item]),
            ).values(),
          ].slice(0, 100),
        );
        setPairCursor(reply.data.nextBefore);
      } else {
        const reply = meetingChatHistoryAckSchema.parse(
          await call.meetingChatCommand(
            projection,
            'meeting.chat.history',
            { before: cursor, ...(pairId && { conversationId: pairId }) },
            signal,
          ),
        );
        if ('error' in reply) throw new Error(reply.error.message);
        if (view !== selection.current) return;
        setHistory((existing) => {
          const merged = merge(existing.messages, reply.data.messages);
          return {
            messages: merged.slice(0, historyLimit),
            cursor: reply.data.nextBefore,
            browsingOlder: existing.browsingOlder || merged.length > historyLimit,
          };
        });
      }
    } catch {
      setNotice('Chưa tải được tin trước đó. Vui lòng thử lại.');
    } finally {
      operation.current = false;
    }
  }

  function send(event?: FormEvent<HTMLFormElement>, capture = false) {
    event?.preventDefault();
    if (!destination || (!capture && !text.trim() && !file)) return;
    if (pendingRef.current.length >= 8) {
      setNotice('Có 8 tin đang chờ. Hãy xử lý tin chờ trước khi gửi tiếp.');
      return;
    }
    if (boardImage.current && !boardImage.current.isCurrent()) {
      setNotice('Bảng hoặc đích gửi đã đổi. Bỏ ảnh cũ và chụp lại trước khi gửi.');
      return;
    }
    const entry: Pending = {
      id: crypto.randomUUID(),
      text: text.trim() ? text : '',
      status: 'sending',
      createdAt: new Date().toISOString(),
      destination,
      context: projection,
      file,
      board: boardImage.current,
      uploadId: attachmentUploadId(),
      capture,
      history: tabHasHistory,
    };
    updatePending((rows) => [...rows, entry]);
    setText('');
    setFile(undefined);
    boardImage.current = undefined;
    if (filePicker.current) filePicker.current.value = '';
    enqueue(entry);
  }

  function enqueue(entry: Pending) {
    if (activeSends.current.has(entry.id)) return;
    activeSends.current.add(entry.id);
    setNotice('');
    setSending(true);
    updatePending((rows) =>
      rows.map((row) => (row.id === entry.id ? { ...entry, status: 'sending' } : row)),
    );
    sendTail.current = sendTail.current
      .catch(() => {})
      .then(() => transmit(entry))
      .finally(() => {
        activeSends.current.delete(entry.id);
        if (!lifetime.current.signal.aborted) setSending(activeSends.current.size > 0);
      });
  }

  async function transmit(entry: Pending) {
    const cancellation = new AbortController();
    sendAbort.current = cancellation;
    const signal = AbortSignal.any([
      lifetime.current.signal,
      cancellation.signal,
      AbortSignal.timeout(120000),
    ]);
    let unknown = false,
      acquired = false;
    try {
      while (operation.current) {
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      signal.throwIfAborted();
      const currentContext = latest.current;
      if (
        currentContext.sessionId !== entry.context.sessionId ||
        currentContext.epoch !== entry.context.epoch ||
        !sameSessionScope(currentContext.viewer.scope, entry.context.viewer.scope) ||
        (entry.destination.type === 'HOST' &&
          currentContext.hostParticipantId !== entry.destination.participantId)
      )
        throw new Error('SOURCE_CHANGED');
      entry.context = currentContext;
      operation.current = true;
      acquired = true;
      if (entry.capture && !entry.board) {
        if (!boardBridge) throw new Error('VIDEO_NOT_READY');
        entry.board = await boardBridge.capture(signal);
        entry.file = entry.board.file;
      }
      if (entry.board && !entry.board.isCurrent()) throw new Error('SOURCE_CHANGED');
      if (entry.file && !entry.imageId) {
        const api = await call.meetingImageApi(
          entry.context,
          signal,
          entry.destination,
          entry.board && { board: entry.board.board, frameId: entry.board.frameId },
        );
        // An unknown upload outcome is checked by the same upload ID on retry.
        const staged = await api.upload(entry.uploadId, entry.file, signal, (progress) => {
          if (!signal.aborted)
            updatePending((rows) =>
              rows.map((row) => (row.id === entry.id ? { ...row, progress } : row)),
            );
        });
        if (staged.state !== 'STAGED') throw new Error('IMAGE_NOT_READY');
        entry.imageId = staged.fileId;
      }
      signal.throwIfAborted();
      if (entry.board && !entry.board.isCurrent()) throw new Error('SOURCE_CHANGED');
      unknown = true;
      const reply = meetingChatSendAckSchema.parse(
        await call.meetingChatCommand(
          entry.context,
          'meeting.chat.send',
          {
            clientMessageId: entry.id,
            text: entry.text,
            destination: entry.destination,
            ...(entry.imageId && { imageId: entry.imageId }),
            ...(entry.board && {
              boardCapture: { board: entry.board.board, frameId: entry.board.frameId },
            }),
          },
          signal,
        ),
      );
      if ('error' in reply) {
        unknown = ![
          'AUTH_REQUIRED',
          'FORBIDDEN',
          'NOT_FOUND',
          'CONFLICT',
          'VALIDATION_ERROR',
          'PAYLOAD_TOO_LARGE',
        ].includes(reply.error.code);
        throw new Error(reply.error.message);
      }
      signal.throwIfAborted();
      if (latest.current !== entry.context) throw new Error('SOURCE_CHANGED');
      if (
        reply.data.message.text !== entry.text ||
        (reply.data.message.image?.fileId ?? undefined) !== entry.imageId ||
        (viewerUserId && reply.data.message.senderId !== viewerUserId)
      )
        throw new Error('WRONG_RECEIPT');
      if (reply.data.message.clientMessageId && reply.data.message.clientMessageId !== entry.id)
        throw new Error('WRONG_RECEIPT');
      unknown = false;
      if (entry.history)
        setHistory((existing) =>
          existing.browsingOlder
            ? existing
            : recentHistory(existing, [reply.data.message], existing.cursor),
        );
      else setNotice('Đã gửi riêng cho Host. Tin sẽ xuất hiện trong Hộp thư Host.');
      updatePending((rows) => rows.filter((row) => row.id !== entry.id));
    } catch (error) {
      if (!lifetime.current.signal.aborted) {
        updatePending((rows) =>
          rows.map((row) =>
            row.id === entry.id ? { ...entry, status: unknown ? 'unknown' : 'failed' } : row,
          ),
        );
        setNotice(
          error instanceof Error && error.message === 'SOURCE_CHANGED'
            ? 'Bảng hoặc đích gửi đã đổi. Kiểm tra tin chờ trước khi gửi lại.'
            : unknown
              ? 'Chưa xác định kết quả gửi. Thử lại giữ nguyên mã tin để tránh gửi trùng.'
              : 'Chưa thể chụp hoặc gửi ảnh. Kiểm tra nguồn hình, quyền và đích chat trước khi thử lại.',
        );
      }
    } finally {
      if (acquired) operation.current = false;
      sendAbort.current = undefined;
    }
  }

  const displayed: MeetingChatMessage[] = [
    ...messages,
    ...pending
      .filter(
        (entry) =>
          !messages.some(
            (message) => message.senderId === viewerUserId && message.clientMessageId === entry.id,
          ),
      )
      .map((entry) => ({
        id: entry.id,
        clientMessageId: entry.id,
        senderId: viewerUserId ?? 'self',
        text: entry.text,
        createdAt: entry.createdAt,
      })),
  ];
  return (
    <div className="meeting-chat">
      <div className="meeting-chat-tabs" aria-label="Phạm vi chat">
        <button
          type="button"
          aria-label={`Everyone · ${group}`}
          aria-pressed={tab === 'EVERYONE'}
          disabled={sending}
          onClick={() => {
            if (tab !== 'EVERYONE') select('EVERYONE');
          }}
        >
          <WorkspaceIcon name="people" />
          Mọi người
        </button>
        <button
          type="button"
          aria-label="Hộp thư Host"
          aria-pressed={tab === 'HOST'}
          disabled={sending}
          onClick={() => {
            if (tab !== 'HOST') select('HOST');
          }}
        >
          <WorkspaceIcon name="shield" />
          Host
        </button>
      </div>
      {tab === 'HOST' && (currentHost || pairs.length > 0) && (
        <div className="meeting-chat-pairs">
          <label>
            Cặp trao đổi riêng
            <select
              value={pairId ?? ''}
              disabled={sending}
              onChange={(event) => select('HOST', event.target.value || undefined)}
            >
              <option value="">Chọn cuộc trò chuyện</option>
              {pairs.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.partnerName}
                </option>
              ))}
            </select>
          </label>
          {pairCursor && (
            <button type="button" onClick={() => void older(true)}>
              Tải thêm cặp
            </button>
          )}
        </div>
      )}
      <div
        className="meeting-chat-history"
        aria-label="Lịch sử chat"
        tabIndex={0}
        ref={historyElement}
        onScroll={(event) => {
          const el = event.currentTarget;
          followingLatest.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
        }}
      >
        <div className="meeting-chat-scope">
          <WorkspaceIcon name={tab === 'EVERYONE' ? 'people' : 'lock'} />
          <div>
            <strong>
              {tab === 'EVERYONE' ? 'Cuộc trò chuyện chung' : 'Trao đổi riêng với Host'}
            </strong>
            <p>
              {tab === 'EVERYONE'
                ? projection.viewer.scope.type === 'GROUP'
                  ? 'Mọi người trong nhóm hiện tại đều có thể xem.'
                  : 'Mọi người trong phòng chung đều có thể xem.'
                : 'Chỉ bạn và người trong cặp trao đổi được xem nội dung này.'}
            </p>
          </div>
        </div>
        {loading && <p role="status">Đang tải chat…</p>}
        {historyFailed && (
          <div role="alert">
            <p>Chưa tải được lịch sử chat.</p>
            <button
              type="button"
              onClick={() => {
                setLoading(true);
                retryHistory.current();
              }}
            >
              Thử tải chat
            </button>
          </div>
        )}
        {(tabHasHistory || pending.length > 0) && (
          <>
            {browsingOlder && (
              <button
                type="button"
                disabled={sending}
                onClick={() => {
                  selection.current++;
                  setHistory(emptyHistory);
                  setNotice('');
                  setLoading(true);
                }}
              >
                Về tin mới nhất
              </button>
            )}
            {cursor && (
              <button type="button" onClick={() => void older(false)}>
                Xem tin cũ hơn
              </button>
            )}
            {!loading && !historyFailed && messages.length === 0 && pending.length === 0 && (
              <div className="meeting-chat-empty">
                <span>
                  <WorkspaceIcon name="chat" />
                </span>
                <strong>Chưa có tin nhắn.</strong>
                <p>Bắt đầu bằng một lời chào hoặc câu hỏi.</p>
              </div>
            )}
            <ul className="meeting-chat-messages">
              {displayed.map((message, index) => {
                const entry = pending.find((row) => row.id === message.clientMessageId);
                const mine = Boolean(entry) || viewerUserId === message.senderId;
                const author = mine
                  ? 'Bạn'
                  : (senderNames?.[message.senderId] ??
                    'Người gửi · ' + message.senderId.slice(-6));
                const date = new Date(message.createdAt).toLocaleDateString('vi-VN');
                const previous = displayed[index - 1];
                const newDay =
                  !previous || new Date(previous.createdAt).toLocaleDateString('vi-VN') !== date;
                return (
                  <Fragment key={`${message.senderId}:${message.clientMessageId ?? message.id}`}>
                    {newDay && (
                      <li role="presentation" className="meeting-chat-date">
                        {new Date(message.createdAt).toDateString() === new Date().toDateString()
                          ? 'Hôm nay'
                          : date}
                      </li>
                    )}
                    <li className={`meeting-chat-message${mine ? ' is-mine' : ''}`}>
                      <span className="meeting-message-avatar" aria-hidden="true">
                        {mine ? (
                          workspaceInitials(senderNames?.[message.senderId] ?? 'Bạn')
                        ) : senderNames?.[message.senderId] ? (
                          workspaceInitials(author)
                        ) : (
                          <WorkspaceIcon name="user" />
                        )}
                      </span>
                      <div className="meeting-message-content">
                        <div className="meeting-message-meta">
                          <strong>{author}</strong>
                          <time dateTime={message.createdAt}>
                            {new Date(message.createdAt).toLocaleTimeString('vi-VN', {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </time>
                        </div>
                        {message.text && <p className="meeting-message-bubble">{message.text}</p>}
                        {message.image && imageApi?.projection === projection && (
                          <ChatImage
                            api={imageApi.api}
                            fileId={message.image.fileId}
                            name="Ảnh gửi trong cuộc họp"
                            byteSize={message.image.byteSize}
                            enabled
                          />
                        )}
                        {!entry && mine && (
                          <span className="chat-delivery-space" aria-hidden="true" />
                        )}
                        {entry && (
                          <>
                            {entry.file && <ChatDraftImage file={entry.file} />}
                            <span
                              className={`chat-pending-state${entry.status === 'sending' ? ' is-sending' : ''}`}
                              role="status"
                            >
                              {entry.status === 'sending'
                                ? entry.progress !== undefined && entry.progress < 100
                                  ? `Đang tải ảnh ${entry.progress}%`
                                  : 'Đang gửi'
                                : entry.status === 'unknown'
                                  ? 'Chưa xác định kết quả gửi.'
                                  : 'Chưa gửi được tin.'}
                            </span>
                            {entry.status !== 'sending' && (
                              <button type="button" onClick={() => enqueue(entry)}>
                                Thử gửi lại tin chờ
                              </button>
                            )}
                            {entry.status !== 'sending' && (
                              <button
                                type="button"
                                onClick={() => {
                                  updatePending((rows) =>
                                    rows.filter((row) => row.id !== entry.id),
                                  );
                                  setNotice(
                                    'Đã ẩn tin chờ. Tin đã lưu trên máy chủ vẫn có thể xuất hiện trong lịch sử.',
                                  );
                                }}
                              >
                                Ẩn khỏi tin chờ
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </li>
                  </Fragment>
                );
              })}
            </ul>
          </>
        )}
        {tab === 'HOST' && !destination && (
          <p className="meeting-chat-empty">
            {hostId ? 'Chọn cặp để đọc hoặc trả lời khi có quyền.' : 'Chưa có Host nhận tin.'}
          </p>
        )}
        {notice && (
          <p
            className={notice === 'Đã gửi ảnh hoặc tin nhắn.' ? 'sr-only' : 'meeting-chat-notice'}
            role="status"
          >
            {notice}
          </p>
        )}
      </div>
      {destination && (
        <form onSubmit={(event) => void send(event)} className="meeting-chat-composer">
          <div className="meeting-composer-shell">
            <label>
              <span className="sr-only">
                {tab === 'EVERYONE'
                  ? `Gửi tới Everyone · ${group}`
                  : pair
                    ? `Trả lời riêng ${pair.partnerName}`
                    : `Gửi riêng tới Host${hostName ? ' · ' + hostName : ''}`}
              </span>
              <textarea
                placeholder="Nhập tin nhắn…"
                value={text}
                maxLength={4000}
                rows={2}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key !== 'Enter' ||
                    event.nativeEvent.isComposing ||
                    event.nativeEvent.keyCode === 229
                  )
                    return;
                  if (event.ctrlKey || event.metaKey) {
                    event.preventDefault();
                    const field = event.currentTarget,
                      start = field.selectionStart,
                      end = field.selectionEnd;
                    const next = text.slice(0, start) + '\n' + text.slice(end);
                    if (next.length > 4000) return;
                    setText(next);
                    requestAnimationFrame(() => {
                      if (field.isConnected) field.setSelectionRange(start + 1, start + 1);
                    });
                    return;
                  }
                  if (event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  if (!event.repeat && !loading) void send();
                }}
              />
            </label>
            <div className="meeting-chat-actions">
              <button
                type="button"
                className="meeting-chat-icon"
                aria-label="Đính kèm ảnh"
                title="Đính kèm ảnh"
                disabled={sending}
                onClick={() => filePicker.current?.click()}
              >
                <WorkspaceIcon name="paperclip" />
              </button>
              <input
                ref={filePicker}
                className="sr-only"
                tabIndex={-1}
                aria-label="Chọn ảnh đính kèm"
                type="file"
                accept={meetingChatImageMimeSchema.options.join(',')}
                disabled={sending}
                onChange={(event) => {
                  const selected = event.target.files?.[0];
                  if (
                    selected &&
                    (!meetingChatImageMimeSchema.safeParse(selected.type).success ||
                      !selected.size ||
                      selected.size > attachmentBytes)
                  ) {
                    setNotice('Chọn ảnh JPEG, PNG hoặc WebP tối đa 10 MiB.');
                    return;
                  }
                  boardImage.current = undefined;
                  setFile(selected);
                }}
              />
              {file && <ChatDraftImage file={file} />}
              {file && (
                <button
                  type="button"
                  className="meeting-image-chip"
                  disabled={sending}
                  onClick={() => {
                    setFile(undefined);
                    boardImage.current = undefined;
                    if (filePicker.current) filePicker.current.value = '';
                  }}
                >
                  <span>Bỏ ảnh {file.name}</span>
                  <WorkspaceIcon name="close" />
                </button>
              )}
              {boardBridge && (
                <button
                  type="button"
                  className="meeting-chat-icon"
                  title="Chụp bảng và gửi ảnh"
                  aria-label={`Chụp bảng và gửi tới ${tab === 'EVERYONE' ? `Everyone · ${group}` : 'Host'}`}
                  disabled={loading || sending || Boolean(file)}
                  onClick={() => void send(undefined, true)}
                >
                  <WorkspaceIcon name="pin" />
                  <span className="sr-only">
                    Chụp bảng và gửi tới {tab === 'EVERYONE' ? `Everyone · ${group}` : 'Host'}
                  </span>
                </button>
              )}
              <span className="meeting-chat-spacer" />
              {sending && (
                <button
                  type="button"
                  className="meeting-chat-icon"
                  aria-label="Hủy thao tác gửi"
                  title="Hủy thao tác gửi"
                  onClick={() => sendAbort.current?.abort()}
                >
                  <WorkspaceIcon name="close" />
                </button>
              )}
              <button
                type="submit"
                className="auth-primary meeting-chat-send"
                aria-label="Gửi tin nhắn"
                disabled={loading || (!text.trim() && !file)}
              >
                <WorkspaceIcon name="send" />
                <span className="sr-only">{sending ? 'Đang gửi…' : 'Gửi tin'}</span>
              </button>
            </div>
          </div>
          <small className="meeting-chat-hint">Enter gửi tin · Ctrl / ⌘ + Enter xuống dòng</small>
        </form>
      )}
    </div>
  );
}

function merge(previous: MeetingChatMessage[], next: MeetingChatMessage[]) {
  return [...new Map([...previous, ...next].map((message) => [message.id, message])).values()].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}
