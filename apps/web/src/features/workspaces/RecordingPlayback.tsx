import { useLayoutEffect, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { recordingListSchema } from '@colearnia/contracts';

const base = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';

export function RecordingPlayback({
  workspaceId,
  channelId,
  initiallyExpanded = false,
  sessionId,
}: {
  workspaceId: string;
  channelId: string;
  initiallyExpanded?: boolean;
  sessionId?: string;
}) {
  return (
    <Playback
      key={[workspaceId, channelId, sessionId].join(':')}
      workspaceId={workspaceId}
      channelId={channelId}
      initiallyExpanded={initiallyExpanded}
      {...(sessionId ? { sessionId } : {})}
    />
  );
}
function Playback({
  workspaceId,
  channelId,
  initiallyExpanded,
  sessionId,
}: {
  workspaceId: string;
  channelId: string;
  initiallyExpanded: boolean;
  sessionId?: string;
}) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [playing, setPlaying] = useState<string>();
  const url = `${base}/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/recordings`;
  const page = useInfiniteQuery({
    queryKey: ['recording-playback', workspaceId, channelId, sessionId ?? 'all'],
    enabled: expanded,
    gcTime: 0,
    initialPageParam: null as string | null,
    async queryFn({ signal, pageParam }) {
      const response = await fetch(
        url +
          '?' +
          new URLSearchParams({
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(sessionId ? { sessionId } : {}),
          }).toString(),
        {
          credentials: 'include',
          cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        },
      );
      if (!response.ok) throw new Error('Không thể mở danh sách bản ghi.');
      return recordingListSchema.parse(await response.json());
    },
    getNextPageParam: (last) => last.cursor,
    retry: false,
  });
  const rows = page.data?.pages.flatMap((item) => item.recordings) ?? [];
  return (
    <details
      open={expanded}
      onToggle={(event) => {
        setExpanded(event.currentTarget.open);
        if (!event.currentTarget.open) {
          setPlaying(undefined);
        }
      }}
    >
      <summary>Bản ghi cuộc họp</summary>
      {expanded && (
        <>
          <p>Chỉ hiển thị video đã lưu hoàn tất và bạn còn quyền xem.</p>
          <button type="button" disabled={page.isFetching} onClick={() => void page.refetch()}>
            Làm mới bản ghi
          </button>
          {page.isPending && <p role="status">Đang tải bản ghi…</p>}
          {page.isError ? (
            <p role="status">
              Không thể tải bản ghi.{' '}
              <button type="button" onClick={() => void page.refetch()}>
                Thử lại
              </button>
            </p>
          ) : (
            <>
              {page.isSuccess && !rows.length && <p>Chưa có bản ghi.</p>}
              {rows.length > 0 && (
                <ul>
                  {rows.map((row) => (
                    <li key={row.recordingId}>
                      <button
                        type="button"
                        onClick={() => {
                          setPlaying(row.recordingId);
                        }}
                      >
                        {new Date(row.readyAt).toLocaleString('vi-VN')}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {page.hasNextPage && (
                <button
                  type="button"
                  disabled={page.isFetchingNextPage}
                  onClick={() => void page.fetchNextPage()}
                >
                  Xem thêm
                </button>
              )}
              {playing && rows.some((row) => row.recordingId === playing) && (
                <RecordingPlayer
                  key={playing}
                  src={url + '/' + encodeURIComponent(playing) + '/content'}
                  refresh={() => void page.refetch()}
                />
              )}
            </>
          )}
        </>
      )}
    </details>
  );
}

function RecordingPlayer({ src, refresh }: { src: string; refresh: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const element = video.current;
    return () => {
      if (!element) return;
      element.pause();
      element.removeAttribute('src');
      element.load(); // Stop buffering/Range requests on close, revoke or context change.
    };
  }, [failed]);
  return failed ? (
    <p role="status">
      Không thể phát bản ghi hoặc quyền xem đã thay đổi.{' '}
      <button type="button" onClick={() => setFailed(false)}>
        Thử phát lại
      </button>
    </p>
  ) : (
    <video
      ref={video}
      aria-label="Phát bản ghi cuộc họp"
      controls
      playsInline
      crossOrigin="use-credentials"
      preload="metadata"
      style={{ maxWidth: '100%' }}
      src={src}
      onError={() => {
        setFailed(true);
        refresh();
      }}
    />
  );
}
