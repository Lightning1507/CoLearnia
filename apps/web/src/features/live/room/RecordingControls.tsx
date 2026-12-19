import { useEffect, useState, useSyncExternalStore } from 'react';
import type { RecordingRuntime } from '../runtime/recordingRuntime';
import { useTransientNotice } from '../../../app/useTransientNotice';

const labels = {
  STARTING: 'Đang chuẩn bị ghi',
  RECORDING: 'Đang ghi phòng chung',
  STOPPING: 'Đang dừng đầu vào ghi',
  PROCESSING: 'Đang xử lý và lưu bản ghi',
  READY: 'Bản ghi đã sẵn sàng',
  FAILED: 'Bản ghi không hoàn tất',
};
const compactLabels = {
  STARTING: 'Chuẩn bị ghi',
  RECORDING: 'Đang ghi',
  STOPPING: 'Đang dừng',
  PROCESSING: 'Đang xử lý',
  READY: 'Đã lưu bản ghi',
  FAILED: 'Ghi thất bại',
};
export function RecordingIndicator({
  runtime,
  compact = false,
}: {
  runtime: RecordingRuntime;
  compact?: boolean;
}) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const readyKey =
    state.recording?.state === 'READY'
      ? [state.recording.recordingId, state.recording.attemptId, state.recording.generation].join(
          ':',
        )
      : undefined;
  const savedNotice = useTransientNotice(readyKey);
  if (compact && state.synchronized && !state.pending && !state.recording) return null;
  if (
    compact &&
    state.synchronized &&
    !state.pending &&
    state.phase === 'ready' &&
    readyKey &&
    !savedNotice
  )
    return null;
  const active = ['STARTING', 'RECORDING', 'STOPPING', 'PROCESSING'].includes(
    state.recording?.state ?? '',
  );
  const stoppable = state.recording?.state === 'RECORDING' || state.recording?.state === 'STARTING';
  return (
    <div
      className={`flex! min-w-0! flex-wrap! items-center! gap-2! rounded-xl! px-2! py-2! text-xs! ${active ? 'bg-red-50! text-red-700! dark:bg-red-950! dark:text-red-200!' : 'text-[var(--meeting-muted)]!'}`}
    >
      {active && (
        <span aria-hidden="true" className="size-2! shrink-0! rounded-full! bg-current!" />
      )}
      <small
        role="status"
        className="min-w-0! max-w-[140px]! truncate! text-inherit! max-sm:max-w-16!"
      >
        {!state.synchronized
          ? 'Trạng thái ghi chưa đồng bộ'
          : state.pending
            ? 'Đang đối soát ghi hình'
            : state.recording
              ? (compact ? compactLabels : labels)[state.recording.state]
              : 'Chưa ghi hình'}
      </small>
      {state.canControl && stoppable && (
        <button
          type="button"
          className="min-h-8! rounded-lg! border! border-current! bg-transparent! px-2! py-1! text-xs! font-semibold! text-inherit! disabled:opacity-50! focus-visible:outline-2! focus-visible:outline-offset-2!"
          disabled={!state.synchronized || state.phase === 'sending' || state.phase === 'unknown'}
          onClick={() =>
            void runtime.run(state.recording?.state === 'STARTING' ? 'CANCEL' : 'STOP')
          }
        >
          {state.phase === 'sending'
            ? 'Đang gửi…'
            : state.recording?.state === 'STARTING'
              ? 'Hủy ghi'
              : 'Dừng ghi'}
        </button>
      )}
      {state.canControl && state.phase === 'unknown' && state.action && (
        <button
          type="button"
          className="min-h-8! rounded-lg! border! border-current! bg-transparent! px-2! text-xs! text-inherit!"
          onClick={() => void runtime.retry()}
        >
          Kiểm tra yêu cầu
        </button>
      )}
    </div>
  );
}
function clock(seconds: number) {
  return `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
export function RecordingControls({
  runtime,
  onOpenPlayback,
}: {
  runtime: RecordingRuntime;
  onOpenPlayback: () => void;
}) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const [now, tick] = useState(() => performance.now());
  const recording = state.recording;
  useEffect(() => {
    const timer = setInterval(() => tick(performance.now()), 1000);
    const visible = () => {
      if (document.visibilityState === 'visible') {
        tick(performance.now());
        void runtime.refresh();
      }
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [runtime]);
  const remaining =
    state.deadline === null ? null : Math.max(0, Math.ceil((state.deadline - now) / 1000));
  const busy = state.phase === 'sending' || state.phase === 'unknown';
  const writable = state.synchronized && state.canControl && !busy;
  const start =
    !state.pending &&
    (!recording || (['READY', 'FAILED'].includes(recording.state) && !recording.cleanupPending));
  return (
    <section
      className="recording-controls flex! max-h-none! flex-col! items-stretch! gap-4! overflow-visible! border-0! p-5! text-sm!"
      aria-label="Ghi hình phòng chung"
    >
      <div role="status">
        {!state.synchronized && <span>Chưa đồng bộ trạng thái ghi. </span>}
        {state.pending
          ? 'Đang đối soát yêu cầu bắt đầu ghi'
          : recording
            ? labels[recording.state]
            : state.synchronized
              ? 'Chưa có bản ghi trong phiên'
              : 'Đang kiểm tra bộ ghi…'}
        {recording?.cleanupPending &&
          ['READY', 'FAILED'].includes(recording.state) &&
          ' · Đang dọn tài nguyên trước lượt ghi mới'}
      </div>
      {recording?.state === 'RECORDING' && (
        <>
          <span role="timer" aria-live="off" aria-label="Thời gian ghi còn lại">
            {remaining === null
              ? 'Chưa đồng bộ thời gian còn lại'
              : remaining === 0
                ? 'Đã đến hạn · chờ máy chủ xác nhận dừng'
                : `Còn ${clock(remaining)}`}
          </span>
          {recording.captureDeadlineAt && (
            <span>
              Hạn ghi:{' '}
              <time dateTime={recording.captureDeadlineAt}>
                {new Date(recording.captureDeadlineAt).toLocaleTimeString('vi-VN')}
              </time>
            </span>
          )}
          {state.canControl && remaining !== null && remaining <= 300 && remaining > 0 && (
            <p role="status">Bản ghi sắp đủ 3 giờ. Máy chủ sẽ tự dừng; cuộc gọi vẫn tiếp tục.</p>
          )}
        </>
      )}
      {recording && ['STARTING', 'RECORDING'].includes(recording.state) && (
        <small>Chỉ ghi hình và âm thanh phòng chung; không ghi nội dung nhóm riêng.</small>
      )}
      {state.message && <p role="status">{state.message}</p>}
      <div className="recording-actions grid! grid-cols-1! gap-2! [&_button]:min-h-10! [&_button]:rounded-xl! [&_button]:px-4! [&_button]:py-2! [&_button]:text-sm! [&_button]:font-medium!">
        {state.canControl && start && (
          <button
            type="button"
            className="border-blue-600! bg-blue-600! text-white! hover:bg-blue-700!"
            disabled={!writable}
            onClick={() => void runtime.run('START')}
          >
            Bắt đầu ghi
          </button>
        )}
        {state.canControl && recording?.state === 'RECORDING' && (
          <button
            type="button"
            className="border-[var(--meeting-danger,#a92d40)]! bg-[var(--meeting-danger,#a92d40)]! text-white! hover:brightness-90!"
            disabled={!writable}
            onClick={() => void runtime.run('STOP')}
          >
            Dừng và lưu bản ghi
          </button>
        )}
        {state.canControl && recording?.state === 'STARTING' && (
          <button type="button" disabled={!writable} onClick={() => void runtime.run('CANCEL')}>
            Hủy bắt đầu ghi
          </button>
        )}
        {state.phase === 'sending' && <span>Đang gửi yêu cầu…</span>}
        {state.canControl && state.phase === 'unknown' && state.action && (
          <button type="button" onClick={() => void runtime.retry()}>
            {state.action === 'START' ? 'Đối soát yêu cầu ghi trước' : 'Gửi lại cùng yêu cầu'}
          </button>
        )}
        {(!state.synchronized || state.phase === 'error' || state.phase === 'unknown') && (
          <button
            type="button"
            disabled={state.phase === 'sending' || state.phase === 'closed'}
            onClick={() => void runtime.refresh()}
          >
            Kiểm tra trạng thái ghi
          </button>
        )}
        <button type="button" data-meeting-panel="recordings" onClick={onOpenPlayback}>
          Xem bản ghi
        </button>
      </div>
    </section>
  );
}
