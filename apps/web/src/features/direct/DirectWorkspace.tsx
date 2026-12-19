import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { AuthenticatedData } from '@colearnia/contracts';
import { createDirectApi } from './direct-api';
import { memberApi } from '../workspaces/member-api';
import { DirectConversation } from './DirectConversation';
import { workspaceInitials } from '../workspaces/workspace-appearance';
import { WorkspaceIcon } from '../workspaces/WorkspaceIcon';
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
  const pickerId = useId();
  const dialog = useRef<HTMLDialogElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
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
    if (picker) {
      dialog.current?.showModal();
      searchInput.current?.focus({ preventScroll: true });
    } else if (dialog.current?.open) dialog.current.close();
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
  const memberRows = [
    ...new Map(
      members.data?.pages.flatMap((p) => p.items).map((m) => [m.userId, m]) ?? [],
    ).values(),
  ].filter((m) => m.userId !== session?.user.id);
  const normalizeName = (value: string) =>
    value.trim().toLocaleLowerCase('vi').normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
  const query = normalizeName(search);
  const matches = memberRows.filter((m) => normalizeName(m.displayName).includes(query));
  const existingRecipients = new Set(rows.map((c) => c.recipientId));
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
            setError('');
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
        aria-labelledby={`${pickerId}-title`}
        aria-describedby={`${pickerId}-description`}
        onCancel={closePicker}
        onClose={() => {
          closePicker();
          trigger.current?.focus();
        }}
      >
        <header className="direct-picker-heading">
          <div>
            <h2 id={`${pickerId}-title`}>Tin nhắn mới</h2>
            <p id={`${pickerId}-description`}>Chọn một thành viên để bắt đầu trò chuyện.</p>
          </div>
          <button
            type="button"
            className="ws-icon-button"
            aria-label="Đóng chọn người nhận"
            onClick={closePicker}
          >
            <WorkspaceIcon name="close" />
          </button>
        </header>
        <label className="direct-picker-search">
          <WorkspaceIcon name="search" />
          <input
            ref={searchInput}
            autoFocus
            type="search"
            aria-label="Tìm thành viên theo tên"
            placeholder="Tìm theo tên…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        {error && (
          <p className="direct-picker-notice" role="alert">
            {error}
          </p>
        )}
        <div className="direct-picker-results" aria-busy={members.isFetching}>
          {members.isPending && (
            <p className="direct-picker-state" role="status">
              Đang tải thành viên…
            </p>
          )}
          {!members.isPending && !members.isError && !matches.length && (
            <p className="direct-picker-state" role="status">
              {members.hasNextPage
                ? 'Chưa thấy người phù hợp trong danh sách đã tải. Tải thêm để tìm tiếp.'
                : query
                  ? 'Không tìm thấy thành viên phù hợp. Thử tên khác.'
                  : 'Chưa có thành viên khác để trò chuyện.'}
            </p>
          )}
          <ul className="direct-picker-list" aria-label="Thành viên có thể trò chuyện">
            {matches.map((m) => (
              <li key={m.userId}>
                <button
                  type="button"
                  disabled={Boolean(opening)}
                  className="direct-picker-member"
                  aria-label={`Nhắn tin cho ${m.displayName}`}
                  onClick={() => void open(m.userId)}
                >
                  <span className="direct-picker-avatar" aria-hidden="true">
                    {workspaceInitials(m.displayName)}
                  </span>
                  <span className="direct-picker-identity">
                    <span className="direct-picker-name">{m.displayName}</span>
                    {(opening === m.userId || existingRecipients.has(m.userId)) && (
                      <span className="direct-picker-detail">
                        {opening === m.userId ? 'Đang mở…' : 'Tiếp tục trò chuyện'}
                      </span>
                    )}
                  </span>
                  <WorkspaceIcon name="arrow" />
                </button>
              </li>
            ))}
          </ul>
          {members.isError && (
            <div className="direct-picker-state" role="alert">
              <p>Chưa tải được {members.isFetchNextPageError ? 'thêm ' : ''}thành viên.</p>
              <button
                type="button"
                className="direct-picker-more"
                disabled={members.isFetching}
                onClick={() =>
                  void (members.isFetchNextPageError ? members.fetchNextPage() : members.refetch())
                }
              >
                Thử lại
              </button>
            </div>
          )}
          {members.hasNextPage && !members.isError && (
            <div className="direct-picker-pagination">
              {query && <p>Tìm trong danh sách đã tải. Có thể còn thành viên ở trang tiếp theo.</p>}
              <button
                type="button"
                className="direct-picker-more"
                disabled={members.isFetching}
                onClick={() => void members.fetchNextPage()}
              >
                {members.isFetching ? 'Đang tải thêm…' : 'Xem thêm thành viên'}
              </button>
            </div>
          )}
          {opening && (
            <p className="direct-picker-progress" role="status">
              Đang mở hội thoại…
            </p>
          )}
        </div>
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
