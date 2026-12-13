import { useCallback, useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { AuthenticatedData } from '@colearnia/contracts';
import { createDirectApi } from './direct-api';
import { memberApi } from '../workspaces/member-api';
import { DirectConversation } from './DirectConversation';
import { workspaceInitials } from '../workspaces/workspace-appearance';
import { WorkspaceIcon } from '../workspaces/WorkspaceIcon';
import { useTransientNotice } from '../../app/useTransientNotice';
import './direct.css';
import { NavigateDirect, OpenDirect } from './DirectNavigation';
export function useDirectWorkspace(
  workspaceId: string,
  session: AuthenticatedData | null | undefined,
  selectedId: string | undefined,
  onSelect: (id: string) => void,
) {
  const client = useQueryClient(),
    [picker, setPicker] = useState(false),
    [search, setSearch] = useState('');
  const [opening, setOpening] = useState<string>(),
    [error, setError] = useState('');
  const notice = useTransientNotice(error);
  const dialog = useRef<HTMLDialogElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const lifetime = useRef<AbortController | null>(null),
    openingRef = useRef(false);
  const navigation = useRef<() => void>(() => {});
  const pendingOpen = useRef<AbortController | null>(null);
  function closePicker() {
    pendingOpen.current?.abort();
    openingRef.current = false;
    setOpening(undefined);
    setPicker(false);
  }
  const key = ['direct', session?.user.id, session?.expiresAt, workspaceId];
  const api = createDirectApi(session?.csrfToken ?? '');
  const list = useInfiniteQuery({
    queryKey: [...key, 'list'],
    enabled: Boolean(session),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => api.list(workspaceId, pageParam, signal),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
    retry: false,
    staleTime: 5000,
    refetchInterval: 15_000,
  });
  const members = useInfiniteQuery({
    queryKey: [...key, 'members'],
    enabled: Boolean(session),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => memberApi.list(workspaceId, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    staleTime: 0,
  });
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const scope = ['direct', session?.user.id, session?.expiresAt, workspaceId];
    return () => {
      controller.abort();
      void client.cancelQueries({ queryKey: scope });
      client.removeQueries({ queryKey: scope });
    };
  }, [workspaceId, session?.user.id, session?.expiresAt, client]);
  useEffect(() => {
    if (picker) dialog.current?.showModal();
    else if (dialog.current?.open) dialog.current.close();
  }, [picker]);
  const denied =
    list.error &&
    typeof list.error === 'object' &&
    'code' in list.error &&
    ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(String(list.error.code));
  const rows = [
    ...new Map(
      (denied ? [] : (list.data?.pages.flatMap((p) => p.conversations) ?? [])).map((c) => [
        c.id,
        c,
      ]),
    ).values(),
  ];
  const current = rows.find((c) => c.id === selectedId);
  const { hasNextPage, isFetching, fetchNextPage } = list;
  const pageCount = list.data?.pages.length ?? 0;
  const names = new Map(
    members.data?.pages.flatMap((p) => p.items).map((m) => [m.userId, m.displayName]) ?? [],
  );
  const missingNames = rows.some((c) => !names.has(c.recipientId));
  const {
    hasNextPage: moreMembers,
    isFetching: fetchingMembers,
    fetchNextPage: loadMembers,
  } = members;
  const memberPages = members.data?.pages.length ?? 0;
  useEffect(() => {
    if (missingNames && moreMembers && !fetchingMembers && memberPages < 64) void loadMembers();
  }, [missingNames, moreMembers, fetchingMembers, memberPages, loadMembers]);
  // Deep links are confirmed by the authorized list before mounting private history.
  useEffect(() => {
    if (selectedId && !current && hasNextPage && !isFetching && pageCount < 64)
      void fetchNextPage();
  }, [selectedId, current, hasNextPage, isFetching, pageCount, fetchNextPage]);
  const revoked = useCallback(() => {
    void client.invalidateQueries({
      queryKey: ['direct', session?.user.id, session?.expiresAt, workspaceId, 'list'],
    });
  }, [client, session?.user.id, session?.expiresAt, workspaceId]);
  async function open(recipientId: string) {
    if (!session || openingRef.current) return;
    const parent = lifetime.current?.signal;
    if (!parent || parent.aborted) return;
    const attempt = new AbortController();
    pendingOpen.current = attempt;
    const signal = AbortSignal.any([parent, attempt.signal]);
    openingRef.current = true;
    setOpening(recipientId);
    setError('');
    try {
      const conversation = await api.open(workspaceId, recipientId, signal);
      if (signal.aborted) return;
      // API confirms the exact actor/Workspace/recipient; do not guess from a stale picker.
      client.setQueryData<NonNullable<typeof list.data>>([...key, 'list'], (data) => ({
        pages: data?.pages.length
          ? data.pages.map((page, index) => ({
              ...page,
              conversations:
                index === 0
                  ? [conversation, ...page.conversations.filter((c) => c.id !== conversation.id)]
                  : page.conversations.filter((c) => c.id !== conversation.id),
            }))
          : [{ conversations: [conversation], nextBefore: null }],
        pageParams: data?.pageParams ?? [null],
      }));
      setPicker(false);
      navigation.current();
      onSelect(conversation.id);
    } catch (failure) {
      if (!signal.aborted)
        setError(
          failure &&
            typeof failure === 'object' &&
            'code' in failure &&
            ['FORBIDDEN', 'NOT_FOUND'].includes(String(failure.code))
            ? 'Người nhận không còn khả dụng trong Workspace.'
            : 'Chưa xác nhận được hội thoại. Thử lại vẫn mở đúng cuộc trò chuyện, không tạo bản sao.',
        );
    } finally {
      if (!signal.aborted) {
        setOpening(undefined);
        openingRef.current = false;
      }
    }
  }
  const sidebar = (
    <section className="ws-channel-group" aria-label="Trò chuyện riêng">
      <div className="ws-section-heading">
        <h2>Trò chuyện</h2>
        <OpenDirect
          trigger={trigger}
          action={(close) => {
            navigation.current = close;
            setPicker(true);
            setSearch('');
          }}
        >
          <WorkspaceIcon name="plus" />
        </OpenDirect>
      </div>
      {list.isPending && <p role="status">Đang tải hội thoại…</p>}
      {list.isError && (
        <div role="alert">
          <p>Chưa tải được hội thoại.</p>
          <button type="button" onClick={() => void list.refetch()}>
            Tải lại hội thoại
          </button>
        </div>
      )}
      {!rows.length && list.isSuccess && (
        <p className="ws-section-empty">Chọn một thành viên để bắt đầu.</p>
      )}
      <ul className="direct-list">
        {rows.map((c) => (
          <li key={c.id}>
            <NavigateDirect id={c.id} selected={c.id === selectedId} onSelect={onSelect}>
              <span className="ws-monogram ws-avatar" aria-hidden="true">
                {workspaceInitials(names.get(c.recipientId) ?? 'Hội thoại')}
              </span>
              <span className="ws-truncate">
                {names.get(c.recipientId) ?? 'Hội thoại · ' + c.recipientId.slice(-6)}
              </span>
            </NavigateDirect>
          </li>
        ))}
      </ul>
      {list.hasNextPage && (
        <button
          type="button"
          className="channel-list-button"
          disabled={list.isFetching}
          onClick={() => void list.fetchNextPage()}
        >
          Xem thêm hội thoại
        </button>
      )}
      <dialog
        ref={dialog}
        className="direct-picker"
        aria-label="Chọn người nhận tin nhắn riêng"
        onCancel={closePicker}
        onClose={() => {
          closePicker();
          trigger.current?.focus();
        }}
      >
        <div className="ws-dialog-heading">
          <h2>Trò chuyện riêng</h2>
          <button
            type="button"
            className="ws-icon-button"
            aria-label="Đóng chọn người nhận"
            onClick={closePicker}
          >
            <WorkspaceIcon name="close" />
          </button>
        </div>
        <label>
          Tìm trong các thành viên đã tải
          <input autoFocus value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        {notice && <p role="alert">{notice}</p>}
        {members.isPending && <p role="status">Đang tải thành viên…</p>}
        {members.isError && (
          <div role="alert">
            <p>Chưa tải được thành viên.</p>
            <button type="button" onClick={() => void members.refetch()}>
              Thử lại
            </button>
          </div>
        )}
        <ul className="direct-list">
          {members.data?.pages
            .flatMap((p) => p.items)
            .filter(
              (m) =>
                m.userId !== session?.user.id &&
                m.displayName.toLocaleLowerCase().includes(search.toLocaleLowerCase()),
            )
            .map((m) => (
              <li key={m.userId}>
                <button
                  type="button"
                  disabled={Boolean(opening)}
                  className="channel-list-button"
                  onClick={() => void open(m.userId)}
                >
                  {m.displayName}
                  {opening === m.userId ? ' · Đang mở…' : ''}
                </button>
              </li>
            ))}
        </ul>
        {members.hasNextPage && (
          <button
            type="button"
            disabled={members.isFetching}
            onClick={() => void members.fetchNextPage()}
          >
            Xem thêm thành viên
          </button>
        )}
      </dialog>
    </section>
  );
  const panel =
    selectedId && session ? (
      current ? (
        <DirectConversation
          key={`${session.user.id}:${session.expiresAt}:${workspaceId}:${current.id}`}
          workspaceId={workspaceId}
          conversationId={current.id}
          recipientName={
            names.get(current.recipientId) ?? 'Thành viên ' + current.recipientId.slice(-6)
          }
          session={session}
          onRevoked={revoked}
        />
      ) : (
        <section className="direct-panel" role="status">
          <h2>{list.isFetching ? 'Đang mở hội thoại…' : 'Hội thoại không khả dụng'}</h2>
          <p>Đang kiểm tra danh sách được phép trong Workspace này.</p>
          <button type="button" onClick={() => void list.refetch()}>
            Kiểm tra lại
          </button>
        </section>
      )
    ) : undefined;
  return { sidebar, panel };
}
