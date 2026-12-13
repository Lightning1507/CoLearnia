import { useEffect, useState, useSyncExternalStore } from 'react';
import type { RecordingRuntime } from '../runtime/recordingRuntime';

const labels = {
  STARTING: 'Đang chuẩn bị ghi',
  RECORDING: 'Đang ghi phòng chung',
  STOPPING: 'Đang dừng đầu vào ghi',
  PROCESSING: 'Đang xử lý và lưu bản ghi',
  READY: 'Bản ghi đã sẵn sàng',
  FAILED: 'Bản ghi không hoàn tất',
};
export function RecordingIndicator({
  runtime,
  compact = false,
}: {
  runtime: RecordingRuntime;
  compact?: boolean;
}) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  if (compact && state.synchronized && !state.pending && !state.recording) return null;
  return (
    <small role="status">
      {!state.synchronized
        ? 'Trạng thái ghi chưa đồng bộ'
        : state.pending
          ? 'Đang đối soát ghi hình'
          : state.recording
            ? labels[state.recording.state]
            : 'Chưa ghi hình'}
    </small>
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
    <section className="recording-controls" aria-label="Ghi hình phòng chung">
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
      <div className="recording-actions">
        {state.canControl && start && (
          <button type="button" disabled={!writable} onClick={() => void runtime.run('START')}>
            Bắt đầu ghi
          </button>
        )}
        {state.canControl && recording?.state === 'RECORDING' && (
          <button type="button" disabled={!writable} onClick={() => void runtime.run('STOP')}>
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
        <button
          type="button"
          disabled={state.phase === 'sending' || state.phase === 'closed'}
          onClick={() => void runtime.refresh()}
        >
          Kiểm tra trạng thái ghi
        </button>
        <button type="button" data-meeting-panel="recordings" onClick={onOpenPlayback}>
          Xem bản ghi
        </button>
      </div>
    </section>
  );
}
