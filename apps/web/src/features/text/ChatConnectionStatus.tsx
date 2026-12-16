export function ChatConnectionStatus({
  initial,
  offline,
  error,
  needsRetry = false,
  onRetry,
}: {
  initial: boolean;
  offline: boolean;
  error?: string;
  needsRetry?: boolean;
  onRetry: () => void;
}) {
  if (error || offline || needsRetry)
    return (
      <div className="text-channel-status text-connection-notice" role="status">
        <p>
          {error ||
            (offline
              ? 'Mất kết nối. Chưa thể gửi tin nhắn.'
              : 'Chưa thể tải tin nhắn. Vui lòng thử lại.')}
        </p>
        <button type="button" onClick={onRetry}>
          {needsRetry && !offline ? 'Thử lại' : 'Kết nối lại'}
        </button>
      </div>
    );
  if (initial)
    return (
      <div
        className="text-loading-skeleton"
        role="status"
        aria-label="Đang tải tin nhắn"
        aria-busy="true"
      >
        {[0, 1, 2].map((row) => (
          <div key={row} aria-hidden="true">
            <span />
            <i />
            <i />
          </div>
        ))}
      </div>
    );
  return null;
}
