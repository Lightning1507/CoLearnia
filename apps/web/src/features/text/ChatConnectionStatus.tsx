export function ChatConnectionStatus({
  initial,
  offline,
  error,
  onRetry,
}: {
  initial: boolean;
  offline: boolean;
  error?: string;
  onRetry: () => void;
}) {
  if (error || offline)
    return (
      <div className="text-channel-status text-connection-notice" role="status">
        <p>{error || 'Mất kết nối. Chưa thể gửi tin nhắn.'}</p>
        <button type="button" onClick={onRetry}>
          Kết nối lại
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
