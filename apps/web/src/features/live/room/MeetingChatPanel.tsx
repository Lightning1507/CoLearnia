import { Fragment, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  attachmentBytes,
  meetingChatImageMimeSchema,
  meetingChatHistoryAckSchema,
  meetingChatInboxAckSchema,
  meetingChatSendAckSchema,
} from '@colearnia/contracts';
import type {
  MeetingChatMessage,
  MeetingChatSendInput,
  SessionProjection,
} from '@colearnia/contracts';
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
  const [confirmImage, setConfirmImage] = useState(false);
  const [preview, setPreview] = useState<{ id: string; url: string }>();
  const upload = useRef<{ file: File; id: string; revision: number; imageId?: string } | undefined>(
    undefined,
  );
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const intent = useRef<{ id: string; text: string } | undefined>(undefined);
  const lifetime = useRef(new AbortController());
  const latest = useRef(projection);
  const operation = useRef(false);
  const historyElement = useRef<HTMLDivElement>(null);
  const followingLatest = useRef(true);
  useLayoutEffect(() => {
    if (!browsingOlder && followingLatest.current && historyElement.current)
      historyElement.current.scrollTop = historyElement.current.scrollHeight;
  }, [messages, browsingOlder, tab, pairId]);
  const selection = useRef(0);
  const sendAbort = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    if (!file || !boardImage.current || sending) return;
    const timer = setTimeout(() => {
      boardImage.current = undefined;
      upload.current = undefined;
      intent.current = undefined;
      setFile(undefined);
      setNotice('Ảnh chờ đã hết hạn. Kiểm tra lịch sử trước khi chụp lại.');
    }, 120_000);
    return () => clearTimeout(timer);
  }, [file, sending]);
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview.url);
    },
    [preview],
  );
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
    async function refresh() {
      if (operation.current || abort.signal.aborted) return;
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
            setHistory((existing) =>
              recentHistory(existing, catchUp, reset ? before : existing.cursor, reset),
            );
            if (!found && before) setNotice('Có thêm tin cũ. Chọn Xem tin cũ hơn để tải tiếp.');
            head = page.messages[0]?.id;
          }
        }
        loaded = true;
      } catch {
        if (!loaded && !abort.signal.aborted)
          setNotice('Chưa tải được chat. Đang thử đồng bộ lại.');
      } finally {
        operation.current = false;
        if (!abort.signal.aborted) setLoading(false);
      }
    }
    void refresh();
    const unsubscribe = call.subscribeMeetingChat(() => void refresh());
    const timer = setInterval(() => void refresh(), 4000);
    return () => {
      abort.abort();
      clearInterval(timer);
      unsubscribe();
    };
  }, [browsingOlder, call, pairId, tab, tabHasHistory]);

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
    setConfirmImage(false);
    if (filePicker.current) filePicker.current.value = '';
    upload.current = undefined;
    setPreview(undefined);
    setNotice('');
    setLoading(true);
    intent.current = undefined;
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

  async function send(event?: FormEvent<HTMLFormElement>, capture = false) {
    event?.preventDefault();
    if (!destination || sending || confirmImage || (!capture && !text.trim() && !file)) return;
    if (boardImage.current && !boardImage.current.isCurrent()) {
      setNotice('Bảng hoặc đích gửi đã đổi. Bỏ ảnh cũ và chụp lại trước khi gửi.');
      return;
    }
    if (
      file &&
      upload.current?.revision !== undefined &&
      upload.current.revision !== projection.policyRevision
    ) {
      setConfirmImage(true);
      setNotice('Quyền hoặc đích chat đã đổi. Xác nhận lại trước khi gửi ảnh.');
      return;
    }
    if (operation.current) {
      setNotice('Đang đồng bộ chat. Vui lòng thử gửi lại.');
      return;
    }
    const current =
      intent.current?.text === text ? intent.current : { id: crypto.randomUUID(), text };
    intent.current = current;
    operation.current = true;
    setSending(true);
    setNotice('');
    const cancellation = new AbortController();
    sendAbort.current = cancellation;
    const signal = AbortSignal.any([
      lifetime.current.signal,
      cancellation.signal,
      AbortSignal.timeout(120_000),
    ]);
    let unknown = false;
    try {
      let selectedFile = file;
      if (capture) {
        if (!boardBridge) throw new Error('VIDEO_NOT_READY');
        setNotice('Đang chụp hình và nét vẽ…');
        const result = await boardBridge.capture(signal);
        boardImage.current = result;
        selectedFile = result.file;
        setFile(result.file);
        upload.current = undefined;
      }
      let imageId: string | undefined;
      if (selectedFile) {
        if (boardImage.current && !boardImage.current.isCurrent())
          throw new Error('SOURCE_CHANGED');
        let pending =
          upload.current?.file === selectedFile
            ? upload.current
            : { file: selectedFile, id: attachmentUploadId(), revision: projection.policyRevision };
        upload.current = pending;
        if (!pending.imageId) {
          setNotice('Đang tải ảnh…');
          const api = await call.meetingImageApi(
            projection,
            signal,
            destination,
            boardImage.current && {
              board: boardImage.current.board,
              frameId: boardImage.current.frameId,
            },
          );
          const staged = await api.upload(pending.id, selectedFile, signal, () => {});
          if (staged.state !== 'STAGED') throw new Error('Ảnh chưa sẵn sàng.');
          pending = { ...pending, imageId: staged.fileId };
          upload.current = pending;
        }
        imageId = pending.imageId;
      }
      signal.throwIfAborted();
      if (boardImage.current && !boardImage.current.isCurrent()) throw new Error('SOURCE_CHANGED');
      setNotice('Đang gửi tin…');
      unknown = true;
      const reply = meetingChatSendAckSchema.parse(
        await call.meetingChatCommand(
          projection,
          'meeting.chat.send',
          {
            clientMessageId: current.id,
            text: text.trim() ? text : '',
            destination,
            ...(imageId && { imageId }),
            ...(boardImage.current && {
              boardCapture: {
                board: boardImage.current.board,
                frameId: boardImage.current.frameId,
              },
            }),
          },
          signal,
        ),
      );
      unknown = false;
      if ('error' in reply) throw new Error(reply.error.message);
      setNotice('Đã gửi ảnh hoặc tin nhắn.');
      if (!tabHasHistory) setNotice('Đã gửi riêng cho Host. Tin sẽ xuất hiện trong Hộp thư Host.');
      if (tabHasHistory)
        setHistory((existing) =>
          existing.browsingOlder
            ? existing
            : recentHistory(existing, [reply.data.message], existing.cursor),
        );
      intent.current = undefined;
      upload.current = undefined;
      setFile(undefined);
      boardImage.current = undefined;
      if (filePicker.current) filePicker.current.value = '';
      setText('');
    } catch (error) {
      if (!lifetime.current.signal.aborted)
        setNotice(
          (error instanceof Error && error.message === 'SOURCE_CHANGED') ||
            (boardImage.current && !boardImage.current.isCurrent())
            ? 'Bảng hoặc đích gửi đã đổi. Bỏ ảnh cũ và chụp lại trước khi gửi.'
            : unknown
              ? 'Chưa xác định kết quả gửi. Kiểm tra lịch sử; thử lại giữ nguyên mã tin để tránh gửi trùng.'
              : error instanceof Error && error.message === 'VIDEO_NOT_READY'
                ? 'Chưa có hình nguồn hoặc FRAME sẵn sàng để chụp.'
                : error instanceof Error && error.message === 'FRAME_TOO_LARGE'
                  ? 'Ảnh vượt giới hạn kích thước hoặc dung lượng cho phép.'
                  : 'Chưa thể chụp hoặc gửi ảnh. Kiểm tra nguồn hình, quyền và đích chat trước khi thử lại.',
        );
    } finally {
      operation.current = false;
      sendAbort.current = undefined;
      setSending(false);
    }
  }

  async function showImage(message: MeetingChatMessage) {
    if (!message.image || operation.current) return;
    const view = selection.current;
    operation.current = true;
    try {
      const signal = lifetime.current.signal;
      const api = await call.meetingImageApi(projection, signal);
      const data = await api.download(message.image.fileId, signal);
      signal.throwIfAborted();
      if (
        view !== selection.current ||
        latest.current !== projection ||
        data.size !== message.image.byteSize ||
        !meetingChatImageMimeSchema.safeParse(data.type).success
      )
        throw new Error('Ảnh đã đổi quyền hoặc không hợp lệ.');
      setPreview({ id: message.id, url: URL.createObjectURL(data) });
    } catch {
      setNotice('Chưa mở được ảnh. Kiểm tra quyền và thử lại.');
    } finally {
      operation.current = false;
    }
  }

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
        {tabHasHistory && (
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
            {!loading && messages.length === 0 && (
              <div className="meeting-chat-empty">
                <span>
                  <WorkspaceIcon name="chat" />
                </span>
                <strong>Chưa có tin nhắn.</strong>
                <p>Bắt đầu bằng một lời chào hoặc câu hỏi.</p>
              </div>
            )}
            <ul className="meeting-chat-messages">
              {messages.map((message, index) => {
                const mine = viewerUserId === message.senderId;
                const author = mine
                  ? 'Bạn'
                  : (senderNames?.[message.senderId] ??
                    'Người gửi · ' + message.senderId.slice(-6));
                const date = new Date(message.createdAt).toLocaleDateString('vi-VN');
                const previous = messages[index - 1];
                const newDay =
                  !previous || new Date(previous.createdAt).toLocaleDateString('vi-VN') !== date;
                return (
                  <Fragment key={message.id}>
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
                        {message.image &&
                          (preview?.id === message.id ? (
                            <img src={preview.url} alt="Ảnh gửi trong cuộc họp" />
                          ) : (
                            <button type="button" onClick={() => void showImage(message)}>
                              Mở ảnh
                            </button>
                          ))}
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
                disabled={sending}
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
                  if (!event.repeat && !loading && !sending && !confirmImage) void send();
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
                  setConfirmImage(false);
                  intent.current = undefined;
                  upload.current = undefined;
                }}
              />
              {file && (
                <button
                  type="button"
                  className="meeting-image-chip"
                  disabled={sending}
                  onClick={() => {
                    setFile(undefined);
                    boardImage.current = undefined;
                    setConfirmImage(false);
                    if (filePicker.current) filePicker.current.value = '';
                    upload.current = undefined;
                    intent.current = undefined;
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
                  disabled={loading || sending || confirmImage || Boolean(file)}
                  onClick={() => void send(undefined, true)}
                >
                  <WorkspaceIcon name="pin" />
                  <span className="sr-only">
                    Chụp bảng và gửi tới {tab === 'EVERYONE' ? `Everyone · ${group}` : 'Host'}
                  </span>
                </button>
              )}
              <span className="meeting-chat-spacer" />
              <button
                type="submit"
                className="auth-primary meeting-chat-send"
                aria-label="Gửi tin nhắn"
                disabled={loading || sending || confirmImage || (!text.trim() && !file)}
              >
                <WorkspaceIcon name="send" />
                <span className="sr-only">{sending ? 'Đang gửi…' : 'Gửi tin'}</span>
              </button>
            </div>
          </div>
          {confirmImage && (
            <button
              type="button"
              onClick={() => {
                upload.current = undefined;
                intent.current = undefined;
                setConfirmImage(false);
                setNotice('Đã xác nhận đích chat. Bấm Gửi tin để tải ảnh lại.');
              }}
            >
              Xác nhận đích gửi ảnh
            </button>
          )}
          {sending && (
            <button type="button" onClick={() => sendAbort.current?.abort()}>
              Hủy thao tác gửi
            </button>
          )}
          <small className="meeting-chat-hint">Enter gửi tin · Ctrl / ⌘ + Enter xuống dòng</small>
        </form>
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
  );
}

function merge(previous: MeetingChatMessage[], next: MeetingChatMessage[]) {
  return [...new Map([...previous, ...next].map((message) => [message.id, message])).values()].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}
