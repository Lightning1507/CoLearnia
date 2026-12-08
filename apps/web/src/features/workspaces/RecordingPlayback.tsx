import { useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { recordingListSchema } from '@colearnia/contracts';

const base = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';

export function RecordingPlayback({
  workspaceId,
  channelId,
}: {
  workspaceId: string;
  channelId: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [playing, setPlaying] = useState<string>();
  const [playbackError, setPlaybackError] = useState(false);
  const url = `${base}/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/recordings`;
  const page = useInfiniteQuery({
    queryKey: ['recording-playback', workspaceId, channelId],
    enabled: expanded,
    gcTime: 0,
    initialPageParam: null as string | null,
    async queryFn({ signal, pageParam }) {
      const response = await fetch(
        url + (pageParam ? '?cursor=' + encodeURIComponent(pageParam) : ''),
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
      onToggle={(event) => {
        setExpanded(event.currentTarget.open);
        if (!event.currentTarget.open) {
          setPlaying(undefined);
          setPlaybackError(false);
        }
      }}
    >
      <summary>Bản ghi cuộc họp</summary>
      {expanded && (
        <>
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
                          setPlaybackError(false);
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
              {playing && !playbackError && (
                <video
                  key={playing}
                  aria-label="Phát bản ghi cuộc họp"
                  controls
                  playsInline
                  crossOrigin="use-credentials"
                  preload="metadata"
                  style={{ maxWidth: '100%' }}
                  src={url + '/' + encodeURIComponent(playing) + '/content'}
                  onError={() => {
                    setPlaybackError(true);
                    void page.refetch();
                  }}
                />
              )}
              {playbackError && (
                <p role="status">Không thể phát bản ghi. Chọn lại bản ghi để thử lại.</p>
              )}
            </>
          )}
        </>
      )}
    </details>
  );
}
