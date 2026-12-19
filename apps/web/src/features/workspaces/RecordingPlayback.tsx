import { useContext, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { recordingListSchema } from '@colearnia/contracts';
import type { AuthenticatedData } from '@colearnia/contracts';
import { ArrowLeft, ArrowRight, Clock3, Film, Play } from 'lucide-react';
import { recordingPageUrl } from './recording-links';
import { sessionKey } from '../auth/session';
import { MainCallContext } from '../live/runtime/mainCallContext';

const base = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';
const action =
  'inline-flex! min-h-10! items-center! justify-center! gap-2! rounded-xl! border! border-slate-200! bg-white! px-4! py-2! text-sm! font-medium! text-slate-700! no-underline! hover:bg-slate-50! disabled:opacity-50! focus-visible:outline-2! focus-visible:outline-offset-2! focus-visible:outline-blue-600! dark:border-slate-700! dark:bg-slate-900! dark:text-slate-100!';

class RecordingListError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super('Recording list request failed');
  }
}
function recordingListMessage(error: unknown) {
  if (error instanceof RecordingListError) {
    if (error.status === 401) return 'Không thể tải bản ghi. Phiên đăng nhập đã hết hạn.';
    if (error.status === 403 || error.status === 404)
      return 'Không thể tải bản ghi. Kênh không còn khả dụng hoặc bạn không còn quyền xem.';
    if (error.code === 'SERVER_BUSY' || error.status === 429)
      return 'Máy chủ đang bận. Vui lòng thử lại sau.';
    if (error.code === 'DEPENDENCY_UNAVAILABLE')
      return 'Dịch vụ video tạm thời chưa sẵn sàng. Vui lòng thử lại sau.';
  }
  return 'Chưa kết nối được dịch vụ bản ghi. Kiểm tra mạng rồi thử lại.';
}

type Props = {
  workspaceId: string;
  channelId: string;
  initiallyExpanded?: boolean;
  sessionId?: string;
  standalone?: boolean;
  recordingId?: string;
};

function RecordingLink({ href, ...props }: ComponentProps<'a'> & { href: string }) {
  const inRouter = useInRouterContext();
  return inRouter ? <Link to={href} {...props} /> : <a href={href} {...props} />;
}

export function RecordingPlayback(props: Props) {
  return (
    <Playback
      key={[props.workspaceId, props.channelId, props.sessionId, props.recordingId].join(':')}
      {...props}
    />
  );
}

function Playback({
  workspaceId,
  channelId,
  initiallyExpanded = false,
  sessionId,
  standalone = false,
  recordingId,
}: Props) {
  const [expanded, setExpanded] = useState(initiallyExpanded || standalone);
  const inRouter = useInRouterContext();
  const call = useContext(MainCallContext);
  const client = useQueryClient();
  const session = client.getQueryData<AuthenticatedData | null>(sessionKey);
  const url = `${base}/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/recordings`;
  const page = useInfiniteQuery({
    queryKey: [
      'recording-playback',
      session?.user.id,
      session?.expiresAt,
      workspaceId,
      channelId,
      sessionId ?? 'all',
    ],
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
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        const code =
          body &&
          typeof body === 'object' &&
          'error' in body &&
          body.error &&
          typeof body.error === 'object' &&
          'code' in body.error &&
          typeof body.error.code === 'string'
            ? body.error.code
            : undefined;
        throw new RecordingListError(response.status, code);
      }
      return recordingListSchema.parse(await response.json());
    },
    getNextPageParam: (last) => last.cursor,
    retry: false,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: 'always',
  });
  const rows = [
    ...new Map(
      page.data?.pages.flatMap((item) =>
        item.recordings.map((row) => [row.recordingId, row] as const),
      ),
    ).values(),
  ];
  const unavailable =
    page.isError &&
    (!page.data ||
      (page.error instanceof RecordingListError && [401, 403, 404].includes(page.error.status)));
  const stale = page.isError && !unavailable;
  const selectedRecording = unavailable
    ? undefined
    : rows.find((row) => row.recordingId === recordingId);
  const content = expanded && (
    <div
      className={`flex! min-w-0! flex-col! ${recordingId ? 'overflow-hidden! rounded-2xl! border! border-slate-200! bg-white! shadow-sm! dark:border-slate-700! dark:bg-slate-900!' : 'gap-4!'}`}
    >
      {recordingId && (
        <header className="flex! min-w-0! items-center! gap-3! border-b! border-slate-100! px-4! py-3! dark:border-slate-800!">
          <RecordingLink
            href={recordingPageUrl(workspaceId, channelId)}
            aria-label="Tất cả bản ghi"
            title="Tất cả bản ghi"
            className="grid! size-9! shrink-0! place-items-center! rounded-xl! bg-slate-100! text-slate-600! transition-colors! hover:bg-blue-50! hover:text-blue-600! focus-visible:outline-2! focus-visible:outline-offset-2! focus-visible:outline-blue-600! dark:bg-slate-800! dark:text-slate-200!"
          >
            <ArrowLeft size={18} aria-hidden="true" />
            <span className="sr-only">Tất cả bản ghi</span>
          </RecordingLink>
          <div className="flex! min-w-0! flex-col! gap-0.5!">
            <h2 className="m-0! truncate! text-sm! font-semibold! tracking-normal!">
              {selectedRecording
                ? `Bản ghi ${new Date(selectedRecording.readyAt).toLocaleDateString('vi-VN')}`
                : 'Bản ghi cuộc họp'}
            </h2>
            <p className="m-0! text-xs! text-slate-500!">
              {selectedRecording
                ? `Đã lưu lúc ${new Date(selectedRecording.readyAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}`
                : 'Phòng chung'}
            </p>
          </div>
        </header>
      )}
      {(!recordingId || !standalone) && (
        <div className="flex! flex-wrap! items-center! justify-between! gap-2!">
          {standalone && !recordingId && (
            <div className="flex! items-center! gap-3!">
              <h2 className="m-0! text-base! font-semibold! tracking-normal!">Video đã lưu</h2>
              {page.isSuccess && (
                <span className="rounded-full! bg-slate-200/60! px-2.5! py-0.5! text-xs! font-medium! text-slate-600!">
                  {rows.length}
                  {page.hasNextPage ? '+' : ''}
                </span>
              )}
            </div>
          )}
          {!standalone &&
            (inRouter ? (
              <Link
                className={action}
                to={recordingPageUrl(workspaceId, channelId)}
                onClick={() => call?.expand(false)}
              >
                Mở kênh bản ghi
              </Link>
            ) : (
              <a className={action} href={recordingPageUrl(workspaceId, channelId)}>
                Mở kênh bản ghi <ArrowRight size={15} aria-hidden="true" />
              </a>
            ))}
        </div>
      )}
      {page.isPending && <p role="status">Đang tải bản ghi…</p>}
      {unavailable ? (
        <div
          role="alert"
          className="flex! flex-col! gap-3! rounded-xl! border! border-red-200! bg-red-50! p-4! text-sm! text-red-800!"
        >
          <p>{recordingListMessage(page.error)}</p>
          <button
            type="button"
            className={action + ' w-fit! self-start!'}
            disabled={page.isFetching}
            onClick={() => void page.refetch()}
          >
            Thử lại
          </button>
        </div>
      ) : (
        <>
          {stale && (
            <div
              role="status"
              className="flex! flex-wrap! items-center! gap-3! rounded-xl! bg-amber-50! p-3! text-sm! text-amber-900!"
            >
              <p className="m-0! flex-1!">{recordingListMessage(page.error)}</p>
              <button
                type="button"
                className={action + ' w-fit! shrink-0!'}
                disabled={page.isFetching}
                onClick={() => void page.refetch()}
              >
                Thử lại
              </button>
            </div>
          )}
          {recordingId && page.data && (
            <RecordingPlayer
              key={recordingId}
              src={url + '/' + encodeURIComponent(recordingId) + '/content'}
              refresh={() => void page.refetch()}
            />
          )}
          {!recordingId && page.isSuccess && !rows.length && (
            <div className="flex! flex-col! items-center! gap-3! rounded-2xl! border! border-dashed! border-slate-200! p-8! text-center! text-sm! text-slate-500!">
              <Film size={28} aria-hidden="true" />
              <p>Chưa có bản ghi sẵn sàng.</p>
              <p>Video sẽ xuất hiện khi xử lý xong.</p>
            </div>
          )}
          {!recordingId && rows.length > 0 && (
            <ul
              className="m-0! grid! grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))]! list-none! items-start! gap-5! p-0!"
              aria-label="Video đã lưu"
            >
              {rows.map((row) => (
                <li key={row.recordingId} className="min-w-0!">
                  <RecordingLink
                    className="group/clip flex! overflow-hidden! rounded-2xl! border! border-slate-200! bg-white! text-slate-900! no-underline! shadow-sm! transition! hover:-translate-y-0.5! hover:border-blue-300! hover:shadow-md! focus-visible:outline-2! focus-visible:outline-offset-4! focus-visible:outline-blue-600! dark:border-slate-700! dark:bg-slate-900! dark:text-slate-100! flex-col! motion-reduce:transform-none! motion-reduce:transition-none!"
                    href={recordingPageUrl(workspaceId, channelId, row.recordingId)}
                    onClick={() => call?.expand(false)}
                    aria-label={'Mở xem bản ghi ' + new Date(row.readyAt).toLocaleString('vi-VN')}
                  >
                    <div
                      className="relative! grid! aspect-video! w-full! place-items-center! overflow-hidden! bg-linear-to-br! from-blue-50! via-indigo-100/70! to-sky-100!"
                      aria-hidden="true"
                    >
                      <Film
                        size={100}
                        strokeWidth={1}
                        className="absolute! -right-4! -bottom-5! -rotate-12! text-blue-300/40!"
                      />
                      <span className="grid! size-14! place-items-center! rounded-full! border! border-white/80! bg-white/95! text-blue-600! shadow-sm! transition-transform! group-hover/clip:scale-110! motion-reduce:transform-none!">
                        <Play size={23} fill="currentColor" strokeWidth={1.5} className="ml-0.5!" />
                      </span>
                      <span className="absolute! top-3! left-3! rounded-md! bg-white/85! px-2! py-1! text-[10px]! font-semibold! tracking-wider! text-blue-700!">
                        VIDEO
                      </span>
                    </div>
                    <div className="flex! flex-col! gap-3! p-4!">
                      <div className="flex! flex-col! gap-1.5!">
                        <h3 className="m-0! text-sm! font-semibold! leading-normal! tracking-normal!">
                          Bản ghi {new Date(row.readyAt).toLocaleDateString('vi-VN')}
                        </h3>
                        <time
                          className="flex! items-center! gap-1.5! text-xs! text-slate-500!"
                          dateTime={row.readyAt}
                        >
                          <Clock3 size={13} aria-hidden="true" />
                          Đã lưu lúc{' '}
                          {new Date(row.readyAt).toLocaleTimeString('vi-VN', {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </time>
                      </div>
                      <div className="flex! items-center! justify-between! border-t! border-slate-100! pt-3! dark:border-slate-800!">
                        <span className="text-xs! text-slate-500!">Phòng chung</span>
                        <span className="inline-flex! items-center! gap-1.5! text-xs! font-semibold! text-blue-600!">
                          Mở xem <ArrowRight size={13} aria-hidden="true" />
                        </span>
                      </div>
                    </div>
                  </RecordingLink>
                </li>
              ))}
            </ul>
          )}
          {!recordingId && page.hasNextPage && (
            <button
              type="button"
              className={action}
              disabled={page.isFetching}
              onClick={() => void page.fetchNextPage()}
            >
              Xem thêm
            </button>
          )}
        </>
      )}
    </div>
  );
  return standalone ? (
    <section aria-label={recordingId ? 'Xem bản ghi' : 'Bản ghi cuộc họp'}>{content}</section>
  ) : (
    <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="mb-4! cursor-pointer! text-sm! font-semibold!">
        {initiallyExpanded ? 'Video đã lưu' : 'Bản ghi cuộc họp'}
      </summary>
      {content}
    </details>
  );
}

function RecordingPlayer({ src, refresh }: { src: string; refresh: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [failureCode, setFailureCode] = useState<number>();
  const [loaded, setLoaded] = useState(false);
  useLayoutEffect(() => {
    const element = video.current;
    if (!element) return;
    // StrictMode replays effect cleanup without replacing the DOM node.
    if (element.getAttribute('src') !== src) {
      element.setAttribute('src', src);
      element.load();
    }
    return () => {
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [failed, src]);
  return failed ? (
    <div
      role="alert"
      className="flex! flex-col! items-start! gap-3! rounded-xl! border! border-red-200! p-5! text-sm!"
    >
      <p>
        {failureCode === 2
          ? 'Kết nối tải video bị gián đoạn. Hãy thử phát lại.'
          : failureCode === 3
            ? 'Trình duyệt chưa giải mã được video này. Hãy thử phát lại.'
            : 'Không tải được nguồn video. Hãy thử phát lại.'}
      </p>
      <button
        type="button"
        className={action + ' w-fit! self-start!'}
        onClick={() => {
          setLoaded(false);
          setFailed(false);
          refresh();
        }}
      >
        Thử phát lại
      </button>
    </div>
  ) : (
    <div className="min-w-0! p-2! sm:p-3!">
      <div className="relative! grid! aspect-video! max-h-[64dvh]! w-full! place-items-center! overflow-hidden! rounded-xl! bg-slate-950!">
        {!loaded && (
          <div
            role="status"
            className="pointer-events-none! absolute! inset-0! z-10! flex! flex-col! items-center! justify-center! gap-3! bg-slate-950/90! text-sm! text-slate-200!"
          >
            <span
              aria-hidden="true"
              className="size-7! animate-spin! rounded-full! border-2! border-white/20! border-t-white! motion-reduce:animate-none!"
            />
            <span>Đang tải video…</span>
          </div>
        )}
        <video
          ref={video}
          aria-label="Phát bản ghi cuộc họp"
          controls
          playsInline
          crossOrigin="use-credentials"
          preload="metadata"
          className="block! h-full! max-h-[64dvh]! w-full! bg-slate-950! object-contain!"
          src={src}
          onLoadedMetadata={() => setLoaded(true)}
          onError={() => {
            setFailureCode(video.current?.error?.code);
            setFailed(true);
            refresh();
          }}
        />
      </div>
    </div>
  );
}
