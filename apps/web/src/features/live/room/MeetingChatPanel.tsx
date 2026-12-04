import { useEffect, useRef, useState } from 'react';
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

type Inbox = Extract<ReturnType<typeof meetingChatInboxAckSchema.parse>, { data: unknown }>['data'];
type Pair = Inbox['conversations'][number];

export function MeetingChatPanel({
  call,
  projection,
}: {
  call: MainCall;
  projection: SessionProjection;
}) {
  const [tab, setTab] = useState<'EVERYONE' | 'HOST'>('EVERYONE');
  const [pairs, setPairs] = useState<Pair[]>([]);
  const [pair, setPair] = useState<Pair>();
  const [pairCursor, setPairCursor] = useState<string | null>(null);
  const [messages, setMessages] = useState<MeetingChatMessage[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [file, setFile] = useState<File>();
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
  const selection = useRef(0);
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
  const tabHasHistory = tab === 'EVERYONE' || Boolean(pair);
  const destination: MeetingChatSendInput['destination'] | undefined =
    tab === 'EVERYONE'
      ? { type: 'EVERYONE' }
      : pair && currentHost && pair.canReply
        ? { type: 'HOST_REPLY', conversationId: pair.id }
        : !pair && !currentHost && hostId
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
          const reply = meetingChatInboxAckSchema.parse(
            await call.meetingChatCommand(context, 'meeting.chat.inbox', {}, abort.signal),
          );
          if ('error' in reply) throw new Error(reply.error.message);
          if (!abort.signal.aborted) {
            setPairs((existing) =>
              [
                ...new Map(
                  [...reply.data.conversations, ...existing].map((item) => [item.id, item]),
                ).values(),
              ].slice(0, 100),
            );
            if (!loaded) setPairCursor(reply.data.nextBefore);
          }
        }
        if (tabHasHistory) {
          const read = async (before?: string) => {
            const reply = meetingChatHistoryAckSchema.parse(
              await call.meetingChatCommand(
                context,
                'meeting.chat.history',
                { ...(pair && { conversationId: pair.id }), ...(before && { before }) },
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
            if (before && !found) {
              setMessages(merge([], catchUp));
              setCursor(before);
              setNotice('Có thêm tin cũ. Chọn Xem tin cũ hơn để tải tiếp.');
            } else {
              setMessages((existing) => merge(existing, catchUp));
              if (!loaded) setCursor(page.nextBefore);
            }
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
  }, [call, pair, tab, tabHasHistory]);

  function select(nextTab: typeof tab, nextPair?: Pair) {
    if (sending) return;
    selection.current++;
    setTab(nextTab);
    setPair(nextPair);
    setMessages([]);
    setCursor(null);
    setText('');
    setFile(undefined);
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
            { before: cursor, ...(pair && { conversationId: pair.id }) },
            signal,
          ),
        );
        if ('error' in reply) throw new Error(reply.error.message);
        if (view !== selection.current) return;
        setMessages((existing) => merge(reply.data.messages, existing, 'older'));
        setCursor(reply.data.nextBefore);
      }
    } catch {
      setNotice('Chưa tải được tin trước đó. Vui lòng thử lại.');
    } finally {
      operation.current = false;
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!destination || sending || confirmImage || (!text.trim() && !file)) return;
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
    try {
      let imageId: string | undefined;
      if (file) {
        const pending =
          upload.current?.file === file
            ? upload.current
            : { file, id: attachmentUploadId(), revision: projection.policyRevision };
        upload.current = pending;
        const signal = lifetime.current.signal;
        if (!pending.imageId) {
          const api = await call.meetingImageApi(projection, signal, destination);
          const staged = await api.upload(pending.id, file, signal, () => {});
          if (staged.state !== 'STAGED') throw new Error('Ảnh chưa sẵn sàng.');
          pending.imageId = staged.fileId;
        }
        imageId = pending.imageId;
      }
      const reply = meetingChatSendAckSchema.parse(
        await call.meetingChatCommand(
          projection,
          'meeting.chat.send',
          {
            clientMessageId: current.id,
            text: text.trim() ? text : '',
            destination,
            ...(imageId && { imageId }),
          },
          lifetime.current.signal,
        ),
      );
      if ('error' in reply) throw new Error(reply.error.message);
      if (tabHasHistory) setMessages((existing) => merge(existing, [reply.data.message]));
      else setNotice('Đã gửi riêng cho Host. Tin sẽ xuất hiện trong Hộp thư Host.');
      intent.current = undefined;
      upload.current = undefined;
      setFile(undefined);
      if (filePicker.current) filePicker.current.value = '';
      setText('');
    } catch {
      setNotice('Chưa xác nhận được tin. Kiểm tra lại đích trước khi thử gửi.');
    } finally {
      operation.current = false;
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
    <div className="grid min-h-0 gap-3">
      <div className="flex flex-wrap gap-2" aria-label="Phạm vi chat">
        <button
          type="button"
          className="auth-secondary"
          aria-pressed={tab === 'EVERYONE'}
          disabled={sending}
          onClick={() => {
            if (tab !== 'EVERYONE') select('EVERYONE');
          }}
        >
          Everyone · {group}
        </button>
        <button
          type="button"
          className="auth-secondary"
          aria-pressed={tab === 'HOST'}
          disabled={sending}
          onClick={() => {
            if (tab !== 'HOST') select('HOST');
          }}
        >
          Hộp thư Host
        </button>
      </div>
      {tab === 'HOST' && (
        <div className="grid gap-2">
          <label className="grid gap-1">
            Cặp trao đổi riêng
            <select
              value={pair?.id ?? ''}
              disabled={sending}
              onChange={(event) =>
                select(
                  'HOST',
                  pairs.find((item) => item.id === event.target.value),
                )
              }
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
      {loading && <p role="status">Đang tải chat…</p>}
      {tabHasHistory && (
        <div className="max-h-80 overflow-auto" aria-label="Lịch sử chat" tabIndex={0}>
          {cursor && (
            <button type="button" onClick={() => void older(false)}>
              Xem tin cũ hơn
            </button>
          )}
          {!loading && messages.length === 0 && <p>Chưa có tin nhắn.</p>}
          <ul className="grid gap-2 text-sm">
            {messages.map((message) => (
              <li key={message.id} className="rounded-lg border p-2 wrap-anywhere">
                <time dateTime={message.createdAt} className="text-xs">
                  {new Date(message.createdAt).toLocaleTimeString('vi-VN', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </time>
                {message.text && <p className="whitespace-pre-wrap">{message.text}</p>}
                {message.image &&
                  (preview?.id === message.id ? (
                    <img
                      src={preview.url}
                      alt="Ảnh gửi trong cuộc họp"
                      className="max-h-56 max-w-full object-contain"
                    />
                  ) : (
                    <button type="button" onClick={() => void showImage(message)}>
                      Mở ảnh
                    </button>
                  ))}
              </li>
            ))}
          </ul>
        </div>
      )}
      {destination ? (
        <form onSubmit={(event) => void send(event)} className="grid gap-2">
          <label className="grid gap-1">
            {tab === 'EVERYONE'
              ? `Gửi tới Everyone · ${group}`
              : pair
                ? `Trả lời riêng ${pair.partnerName}`
                : `Gửi riêng tới Host${hostName ? ' · ' + hostName : ''}`}
            <textarea
              className="rounded-lg border p-2"
              value={text}
              maxLength={4000}
              rows={2}
              disabled={sending}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <label className="grid gap-1 text-sm">
            Đính kèm một ảnh
            <input
              ref={filePicker}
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
                setFile(selected);
                setConfirmImage(false);
                intent.current = undefined;
                upload.current = undefined;
              }}
            />
          </label>
          {file && (
            <button
              type="button"
              disabled={sending}
              onClick={() => {
                setFile(undefined);
                setConfirmImage(false);
                if (filePicker.current) filePicker.current.value = '';
                upload.current = undefined;
                intent.current = undefined;
              }}
            >
              Bỏ ảnh {file.name}
            </button>
          )}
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
          <button
            type="submit"
            className="auth-primary"
            disabled={sending || confirmImage || (!text.trim() && !file)}
          >
            {sending ? 'Đang gửi…' : 'Gửi tin'}
          </button>
        </form>
      ) : (
        tab === 'HOST' && (
          <p>{hostId ? 'Chọn cặp để đọc hoặc trả lời khi có quyền.' : 'Chưa có Host nhận tin.'}</p>
        )
      )}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}

function merge(
  previous: MeetingChatMessage[],
  next: MeetingChatMessage[],
  page: 'recent' | 'older' = 'recent',
) {
  const sorted = [
    ...new Map([...previous, ...next].map((message) => [message.id, message])).values(),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return page === 'recent' ? sorted.slice(-240) : sorted.slice(0, 240);
}
