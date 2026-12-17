import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  textMessageMaxCodePoints,
  textAttachmentMaxCount,
  textMessageSendBodySchema,
  directMessageSendBodySchema,
  type TextHistoryMessage,
} from '@colearnia/contracts';
import {
  matchesTextIntent,
  mergeTextMessage,
  newTextIntent,
  type OutgoingText,
} from './text-intent';
import type { createTextAttachmentApi } from './text-attachment-api';
import { ChatImage, ChatDraftImage } from './ChatImage';
import { TextAttachmentDownload } from './TextAttachmentDownload';
import { useTextAttachments } from './useTextAttachments';
import { createTextFixture, type FixtureSendMode, type TextPort } from './text-fixture';
import { useStore } from 'zustand';
import { createTextMemory, emptyConversation } from './text-memory';
import { WorkspaceIcon } from '../workspaces/WorkspaceIcon';
import { workspaceInitials } from '../workspaces/workspace-appearance';
import { useTransientNotice } from '../../app/useTransientNotice';
import './text-timeline.css';
import { ThreadReplyAction } from './ThreadReplyAction';

const messageTime = new Intl.DateTimeFormat('vi-VN', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function TextTimeline({
  port,
  senderId,
  displayName,
  projection,
  visible = true,
  connected = true,
  channelName,
  memory,
  scope = 'fixture',
  onLoadOlder,
  attachmentApi,
  direct = false,
  rootMessageId,
  onOpenThread,
}: {
  port: TextPort;
  direct?: boolean;
  rootMessageId?: string;
  onOpenThread?: (message: TextHistoryMessage, opener: HTMLButtonElement) => void;
  senderId: string;
  displayName: string;
  projection?: TextHistoryMessage[];
  visible?: boolean;
  connected?: boolean;
  channelName?: string | undefined;
  memory?: ReturnType<typeof createTextMemory>;
  scope?: string;
  onLoadOlder?: () => void;
  attachmentApi?: ReturnType<typeof createTextAttachmentApi>;
}) {
  const [fallbackMemory] = useState(createTextMemory);
  const conversation = memory ?? fallbackMemory;
  const {
    draft,
    outbox,
    attachments: attachmentDraft,
  } = useStore(conversation.store, (records) => records.get(scope) ?? emptyConversation);
  const [messages, setMessages] = useState<TextHistoryMessage[]>([]);
  const [historyState, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const state = projection ? 'ready' : historyState;
  const displayed = projection ?? messages;
  const [reload, setReload] = useState(0);
  const [validation, setValidation] = useState('');
  const [draftNotice, setDraftNotice] = useState('');
  const visibleDraftNotice = useTransientNotice(draftNotice);
  const draftLength = [...draft].length;
  const composerId = useId();
  const attachments = useTextAttachments(
    conversation,
    scope,
    attachmentDraft,
    attachmentApi,
    visible && connected && state === 'ready',
  );
  const attachmentsReady = attachments.entries.every(({ state }) => state === 'staged');
  const attachmentInput = useRef<HTMLInputElement>(null);
  const attachmentDisabled =
    state !== 'ready' ||
    !connected ||
    attachments.availability !== 'ready' ||
    attachments.busy ||
    attachments.entries.length >= textAttachmentMaxCount;
  const input = useRef<HTMLTextAreaElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const followingLatest = useRef(true);
  const prepend = useRef<{ first: string; row: HTMLElement; offset: number } | undefined>(
    undefined,
  );
  const lifetime = useRef<AbortController | null>(null);
  const sending = useRef(new Set<string>());

  useLayoutEffect(() => {
    const panel = history.current;
    if (!visible || !panel?.clientHeight) return;
    const anchor = prepend.current;
    if (anchor && displayed[0]?.id !== anchor.first) {
      prepend.current = undefined;
      if (panel.contains(anchor.row)) {
        const offset =
          anchor.row.getBoundingClientRect().top -
          panel.getBoundingClientRect().top +
          panel.scrollTop;
        panel.scrollTop += offset - anchor.offset;
      }
    } else if (followingLatest.current) panel.scrollTop = panel.scrollHeight;
  }, [displayed, draft, outbox, visible]);

  // Resolve an outbox row when the committed event wins the race with its ACK.
  useEffect(() => {
    if (!projection) return;
    const committed = new Map(
      projection
        .filter((row) => row.senderId === senderId)
        .map((row) => [row.clientMessageId, row]),
    );
    conversation.update(scope, (current) => {
      const pending = current.outbox.filter((row) => {
        const message = committed.get(row.payload.clientMessageId);
        return !message || !matchesTextIntent(message, row.payload);
      });
      return pending.length === current.outbox.length ? current : { ...current, outbox: pending };
    });
  }, [conversation, projection, scope, senderId]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    if (projection) return;
    const controller = new AbortController();
    port.history(controller.signal).then(
      (rows) => {
        if (!controller.signal.aborted) {
          setMessages(rows);
          setState('ready');
        }
      },
      () => {
        if (!controller.signal.aborted) setState('error');
      },
    );
    return () => {
      controller.abort();
    };
  }, [port, reload, projection]);

  async function send(intent: OutgoingText) {
    const signal = lifetime.current?.signal;
    const key = intent.payload.clientMessageId;
    if (!signal || signal.aborted || sending.current.has(key)) return;
    sending.current.add(key);
    function updateIntent(next: 'sending' | 'failed' | 'confirmed', error?: string) {
      conversation.update(scope, (current) => {
        if (!current.outbox.some((row) => row.payload.clientMessageId === key)) return current;
        const outbox = current.outbox.flatMap((row) =>
          row.payload.clientMessageId !== key
            ? [row]
            : next === 'confirmed'
              ? []
              : [
                  {
                    payload: row.payload,
                    createdAt: row.createdAt,
                    status: next,
                    ...(row.attachmentNames && { attachmentNames: row.attachmentNames }),
                    ...(error && { error }),
                  },
                ],
        );
        return { ...current, outbox };
      });
    }
    updateIntent('sending');
    const interrupted = () => updateIntent('failed');
    signal.addEventListener('abort', interrupted, { once: true });
    try {
      const message = await port.send(intent.payload, signal);
      if (signal.aborted) return;
      if (!matchesTextIntent(message, intent.payload))
        throw new Error('Unexpected message receipt');
      if (!projection) setMessages((rows) => mergeTextMessage(rows, message));
      updateIntent('confirmed');
    } catch (error) {
      if (signal.aborted) return;
      updateIntent(
        'failed',
        intent.attachmentNames &&
          error instanceof Error &&
          'code' in error &&
          error.code === 'CONFLICT'
          ? error.message
          : undefined,
      );
    } finally {
      signal.removeEventListener('abort', interrupted);
      sending.current.delete(key);
    }
  }
  function setDraft(value: string) {
    conversation.update(scope, (current) => ({ ...current, draft: value }));
  }

  function submit() {
    if (!connected || state !== 'ready' || !attachmentsReady) return;
    const staged = attachments.entries.flatMap(({ staged }) => (staged ? [staged] : []));
    if (staged.some(({ expiresAt }) => Date.parse(expiresAt) <= Date.now())) {
      setValidation('Tệp tạm đã hết hạn. Hãy bỏ tệp hết hạn và chọn lại.');
      return;
    }
    const valid = (direct ? directMessageSendBodySchema : textMessageSendBodySchema).safeParse({
      text: draft,
      clientMessageId: '00000000-0000-4000-8000-000000000001',
      ...(staged.length && { attachmentIds: staged.map((file) => file.fileId) }),
    });
    if (!valid.success) {
      setValidation('Nhập nội dung từ 1 đến 4.000 ký tự, gồm ít nhất một ký tự có nghĩa.');
      input.current?.focus();
      return;
    }
    const intent = newTextIntent(draft, staged, direct, rootMessageId);
    conversation.update(scope, (current) => ({ draft: '', outbox: [...current.outbox, intent] }));
    setDraftNotice('');
    setValidation('');
    void send(intent);
  }

  return (
    <section className="text-chat" aria-label="Tin nhắn văn bản">
      <div
        className="text-chat-scroll"
        ref={history}
        aria-label="Vùng cuộn tin nhắn"
        role="region"
        tabIndex={0}
        aria-busy={state === 'loading'}
        onScroll={({ currentTarget }) => {
          if (currentTarget.clientHeight)
            followingLatest.current =
              currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop <
              32;
        }}
      >
        {!rootMessageId && channelName && (
          <div className="text-conversation-intro">
            <span aria-hidden="true">
              {direct ? workspaceInitials(channelName) : <WorkspaceIcon name="hash" />}
            </span>
            <div>
              <h2>{direct ? channelName : `# ${channelName}`}</h2>
              <p>
                {direct
                  ? 'Trao đổi riêng trong workspace.'
                  : 'Trao đổi nội dung và chia sẻ tài liệu cùng nhóm.'}
              </p>
            </div>
          </div>
        )}
        {state === 'loading' && (
          <p role="status" className="text-chat-state">
            Đang tải tin nhắn…
          </p>
        )}
        {state === 'error' && (
          <div className="text-chat-state" role="alert">
            <p>Chưa tải được tin nhắn.</p>
            <button
              onClick={() => {
                setState('loading');
                setReload((value) => value + 1);
              }}
            >
              Thử tải lại
            </button>
          </div>
        )}
        {state === 'ready' && (
          <>
            {onLoadOlder && (
              <div className="text-history-control">
                <button
                  type="button"
                  onClick={() => {
                    const panel = history.current;
                    const first = displayed[0];
                    const row = panel?.querySelector<HTMLElement>('.text-message[id]');
                    followingLatest.current = false;
                    if (panel && first && row) {
                      // Capture the row's content offset, independent of where the reader scrolls.
                      prepend.current = {
                        first: first.id,
                        row,
                        offset:
                          row.getBoundingClientRect().top -
                          panel.getBoundingClientRect().top +
                          panel.scrollTop,
                      };
                    }
                    onLoadOlder();
                  }}
                >
                  Xem tin nhắn cũ
                </button>
              </div>
            )}
            {displayed.length === 0 && outbox.length === 0 && (
              <div className="text-chat-state">
                <h2>Bắt đầu cuộc trò chuyện</h2>
                <p>
                  {direct
                    ? 'Gửi tin nhắn hoặc chia sẻ tài liệu với người này.'
                    : 'Gửi lời chào hoặc chia sẻ một câu hỏi với nhóm.'}
                </p>
              </div>
            )}
            <ol className="text-message-list" aria-label="Lịch sử tin nhắn">
              {[
                ...displayed,
                ...outbox
                  .filter(
                    (intent) =>
                      !displayed.some(
                        (message) =>
                          message.senderId === senderId &&
                          matchesTextIntent(message, intent.payload),
                      ),
                  )
                  .map((intent) => ({
                    channelId: '',
                    conversationId: '',
                    id: intent.payload.clientMessageId,
                    clientMessageId: intent.payload.clientMessageId,
                    senderId,
                    senderDisplayName: displayName,
                    text: intent.payload.text,
                    createdAt: intent.createdAt ?? new Date().toISOString(),
                    rootMessageId: rootMessageId ?? null,
                    attachments: undefined,
                    replyCount: 0,
                  })),
              ].map((message) => {
                const intent = outbox.find(
                  (row) =>
                    row.payload.clientMessageId === message.clientMessageId &&
                    message.senderId === senderId,
                );
                const authorName =
                  message.senderDisplayName ??
                  (message.senderId === senderId
                    ? displayName
                    : projection
                      ? `Thành viên ${message.senderId.slice(-6)}`
                      : 'Linh · Fixture');
                return (
                  <li
                    key={`${message.senderId}:${message.clientMessageId}`}
                    className="text-message"
                    id={visible ? `workspace-message-${message.id}` : undefined}
                    tabIndex={-1}
                  >
                    <span className="text-avatar" aria-hidden="true">
                      {workspaceInitials(authorName)}
                    </span>
                    <div>
                      <div className="text-message-meta">
                        <strong>{authorName}</strong>
                        <time dateTime={message.createdAt}>
                          {messageTime.format(new Date(message.createdAt))}
                        </time>
                      </div>
                      <p>{message.text}</p>
                      {message.attachments && (
                        <ul className="text-attachment-list" aria-label="Tệp đính kèm">
                          {message.attachments.map((file) => (
                            <li key={file.fileId}>
                              {attachmentApi && file.mimeType.startsWith('image/') && (
                                <ChatImage
                                  api={attachmentApi}
                                  fileId={file.fileId}
                                  name={file.originalName}
                                  byteSize={file.byteSize}
                                  enabled={visible && connected && state === 'ready'}
                                />
                              )}
                              {file.originalName}{' '}
                              <small>
                                · {Math.ceil(file.byteSize / 1024).toLocaleString('vi-VN')} KB
                              </small>
                              {attachmentApi && (
                                <TextAttachmentDownload
                                  api={attachmentApi}
                                  fileId={file.fileId}
                                  name={file.originalName}
                                  enabled={visible && connected && state === 'ready'}
                                />
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                      {intent && (
                        <>
                          {intent.attachmentNames?.map((name) => (
                            <span key={name}>{name}</span>
                          ))}
                          <div
                            className="text-send-state"
                            data-sending={intent.status === 'sending'}
                            role="status"
                          >
                            {intent.status === 'sending' ? (
                              <>
                                <span className="text-sending-dot" aria-hidden="true" />
                                <span>Đang gửi</span>
                              </>
                            ) : (
                              <>
                                <span>{intent.error ?? 'Chưa nhận được xác nhận gửi.'}</span>
                                <button disabled={!connected} onClick={() => void send(intent)}>
                                  Thử gửi lại
                                </button>
                                <button
                                  onClick={() => {
                                    if (draft.length > 0 || attachments.entries.length > 0) {
                                      setDraftNotice(
                                        'Bạn đang có bản nháp. Hãy gửi hoặc xóa nháp trước khi soạn từ tin lỗi.',
                                      );
                                      input.current?.focus();
                                      return;
                                    }
                                    setDraftNotice('');
                                    setDraft(intent.payload.text);
                                    setValidation('');
                                    input.current?.focus();
                                  }}
                                >
                                  Soạn tin mới từ nội dung này
                                </button>
                                {intent.attachmentNames && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      conversation.update(scope, (current) => ({
                                        ...current,
                                        outbox: current.outbox.filter(
                                          (row) =>
                                            row.payload.clientMessageId !==
                                            intent.payload.clientMessageId,
                                        ),
                                      }))
                                    }
                                  >
                                    Bỏ lượt gửi này
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </>
                      )}
                      {!intent && message.senderId === senderId && (
                        <span className="chat-delivery-space" aria-hidden="true" />
                      )}
                      {!intent &&
                        !direct &&
                        message.rootMessageId === null &&
                        onOpenThread &&
                        (message.replyCount ?? 0) > 0 && (
                          <button
                            type="button"
                            className="text-thread-summary"
                            onClick={(event) => onOpenThread(message, event.currentTarget)}
                            aria-label={`Mở thread: ${message.replyCount} trả lời`}
                          >
                            <WorkspaceIcon name="chat" />
                            {message.replyCount} trả lời
                          </button>
                        )}
                    </div>
                    {!intent && !direct && message.rootMessageId === null && onOpenThread && (
                      <ThreadReplyAction
                        label={`Trả lời trong thread: ${message.text.slice(0, 80)}`}
                        onReply={(opener) => onOpenThread(message, opener)}
                      />
                    )}
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>
      <form
        className="text-composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="text-composer-box">
          {(attachmentApi || attachments.entries.length > 0) && (
            <div className="text-attachments">
              <button
                className="text-attachment-trigger"
                type="button"
                disabled={attachmentDisabled}
                onClick={() => attachmentInput.current?.click()}
              >
                <WorkspaceIcon name="paperclip" />
                Đính kèm tệp
              </button>
              <input
                id={`${composerId}-files`}
                ref={attachmentInput}
                className="sr-only"
                tabIndex={-1}
                aria-label="Chọn tệp đính kèm"
                type="file"
                accept=".jpg,.jpeg,.png,.webp,.pdf,.txt"
                disabled={attachmentDisabled}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  if (file) attachments.add(file);
                  event.currentTarget.value = '';
                  setValidation('');
                }}
              />
              {attachments.availability !== 'ready' && (
                <small role="status">
                  {attachments.availability === 'checking'
                    ? 'Đang kiểm tra trạng thái tải tệp…'
                    : 'Tải tệp hiện chưa khả dụng.'}
                </small>
              )}
              {attachments.entries.length > 0 && (
                <ul className="text-attachment-list" aria-label="Tệp đã chọn">
                  {attachments.entries.map((entry) => (
                    <li key={entry.id}>
                      <>
                        {entry.file && <ChatDraftImage file={entry.file} />}
                        <span>{entry.name}</span>
                      </>{' '}
                      <small role="status">
                        {entry.state === 'staged'
                          ? 'Sẵn sàng gửi'
                          : entry.state === 'uploading'
                            ? `Đang tải ${entry.progress}%`
                            : entry.state === 'pending'
                              ? 'Máy chủ đang xử lý tệp'
                              : (entry.message ?? 'Tệp tạm không còn dùng được')}
                      </small>{' '}
                      {(entry.state === 'pending' || entry.state === 'failed') && (
                        <button
                          type="button"
                          disabled={
                            attachments.busy || !connected || attachments.availability !== 'ready'
                          }
                          onClick={() => attachments.retry(entry)}
                        >
                          Kiểm tra lại
                        </button>
                      )}{' '}
                      <button
                        type="button"
                        disabled={entry.state === 'uploading'}
                        onClick={() => {
                          attachments.remove(entry.id);
                          setValidation('');
                        }}
                      >
                        Bỏ tệp
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="text-composer-row">
            <label className="sr-only" htmlFor={composerId}>
              Tin nhắn mới
            </label>
            <textarea
              ref={input}
              id={composerId}
              rows={1}
              value={draft}
              disabled={state !== 'ready' || !connected}
              aria-invalid={!!validation}
              aria-describedby={validation ? `${composerId}-validation` : `${composerId}-help`}
              placeholder={
                rootMessageId
                  ? 'Nhập trả lời trong thread…'
                  : direct
                    ? `Nhắn cho ${channelName ?? 'người nhận'}…`
                    : channelName
                      ? `Nhắn vào #${channelName}…`
                      : 'Viết tin nhắn cho nhóm…'
              }
              onChange={(event) => {
                const characters = [...event.target.value];
                setDraft(characters.slice(0, textMessageMaxCodePoints).join(''));
                setDraftNotice('');
                setValidation('');
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== 'Enter' ||
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229
                )
                  return;
                if (event.ctrlKey || event.metaKey) {
                  event.preventDefault();
                  const field = event.currentTarget;
                  const start = field.selectionStart,
                    end = field.selectionEnd;
                  const next = draft.slice(0, start) + '\n' + draft.slice(end);
                  if ([...next].length > textMessageMaxCodePoints) {
                    setValidation('Tin nhắn không được vượt quá 4.000 ký tự.');
                    return;
                  }
                  setDraft(next);
                  setDraftNotice('');
                  setValidation('');
                  requestAnimationFrame(() => {
                    if (field.isConnected) field.setSelectionRange(start + 1, start + 1);
                  });
                  return;
                }
                if (event.shiftKey || event.altKey) return;
                event.preventDefault();
                if (!event.repeat) submit();
              }}
            />
            <button
              type="submit"
              aria-label="Gửi tin nhắn"
              disabled={
                state !== 'ready' ||
                !connected ||
                (!draft.trim() && !(direct && attachments.entries.length > 0)) ||
                !attachmentsReady
              }
            >
              <span>Gửi tin</span>
              <WorkspaceIcon name="send" />
            </button>
          </div>
        </div>
        <div className="text-composer-help" id={`${composerId}-help`}>
          <small>
            Enter gửi tin <span>· Ctrl / ⌘ + Enter xuống dòng</span>
          </small>
          {draftLength > 0 && (
            <small>
              {draftLength.toLocaleString('vi-VN')} /{' '}
              {textMessageMaxCodePoints.toLocaleString('vi-VN')}
            </small>
          )}
        </div>
        {visibleDraftNotice && (
          <p className="text-draft-notice" role="status">
            {visibleDraftNotice}
          </p>
        )}
        {validation && (
          <p id={`${composerId}-validation`} className="text-composer-validation" role="alert">
            {validation}
          </p>
        )}
      </form>
    </section>
  );
}

export function TextFixturePanel({
  channelId,
  senderId,
  displayName,
  channelName,
}: {
  channelId: string;
  senderId: string;
  displayName: string;
  channelName?: string;
}) {
  const [fixture] = useState(() => createTextFixture(channelId, senderId));
  const [view, setView] = useState<'messages' | 'empty' | 'error'>('messages');
  const [port, setPort] = useState(() => fixture.port('messages'));
  return (
    <div className="text-fixture-panel">
      <div className="text-fixture-controls">
        <span>Dữ liệu fixture · SCRUM-46</span>
        <label>
          Lịch sử{' '}
          <select
            value={view}
            onChange={(event) => {
              const next = event.target.value as typeof view;
              setView(next);
              setPort(fixture.port(next));
            }}
          >
            <option value="messages">Có tin nhắn</option>
            <option value="empty">Trống</option>
            <option value="error">Lỗi tải</option>
          </select>
        </label>
        <label>
          Lượt gửi mới{' '}
          <select onChange={(event) => fixture.setMode(event.target.value as FixtureSendMode)}>
            <option value="success">Thành công</option>
            <option value="failure">Lỗi lần đầu</option>
            <option value="lost-ack">Mất xác nhận</option>
          </select>
        </label>
      </div>
      <TextTimeline
        key={view}
        port={port}
        senderId={senderId}
        displayName={displayName}
        channelName={channelName}
      />
    </div>
  );
}
