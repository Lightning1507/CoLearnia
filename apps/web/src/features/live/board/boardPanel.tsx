import { useContext, useSyncExternalStore } from 'react';
import { BoardPanelContext } from './boardPanelContext';
import type { BoardPanelState } from './boardPanelContext';

const empty = () => undefined;
const noSubscription = () => () => {};

function describe(state: BoardPanelState) {
  if (state.frozen) {
    if (state.frameError) return 'Không tải được hình của nhóm.';
    return state.loadingFrame
      ? 'Đang tải hình đã tạm dừng…'
      : 'Hình đã tạm dừng · Âm thanh trực tiếp.';
  }
  if (state.pending) return 'Đang giữ chỗ; hình vẫn trực tiếp.';
  if (!state.hasSource) return 'Chưa có nguồn chia sẻ.';
  return state.connected
    ? 'Hình đang trực tiếp. Dùng công cụ trên sân khấu để vẽ.'
    : 'Đang đồng bộ bảng vẽ…';
}

export function LiveBoardPanel() {
  const bridge = useContext(BoardPanelContext);
  const state = useSyncExternalStore(
    bridge?.subscribe ?? noSubscription,
    bridge?.getSnapshot ?? empty,
  );
  if (!state) {
    return <p role="status">Bộ điều khiển bảng đang đồng bộ hoặc chưa được cấu hình.</p>;
  }
  return (
    <div className="live-board-panel">
      <p role="status">{state.status ?? describe(state)}</p>
      {state.begin && (
        <button type="button" disabled={state.busy || state.pending} onClick={state.begin}>
          Tạm dừng hình của nhóm
        </button>
      )}
      {state.cancel && (
        <button type="button" disabled={state.busy} onClick={state.cancel}>
          Hủy giữ chỗ
        </button>
      )}
      {state.resume && (
        <button type="button" disabled={state.busy} onClick={state.resume}>
          Cho nhóm trở lại trực tiếp
        </button>
      )}
      {state.frameError && state.reloadFrame && (
        <button type="button" onClick={state.reloadFrame}>
          Tải lại hình
        </button>
      )}
    </div>
  );
}
