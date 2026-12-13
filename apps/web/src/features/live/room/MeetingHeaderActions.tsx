import { useEffect, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { WorkspaceIcon } from '../../workspaces/WorkspaceIcon';

export function MeetingHeaderActions({
  target,
  theme,
  onToggleTheme,
  onMinimize,
  count,
  children,
}: {
  target: RefObject<HTMLElement | null>;
  theme: string;
  onToggleTheme: () => void;
  onMinimize: () => void;
  count: number | undefined;
  children?: ReactNode;
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const supported = typeof document !== 'undefined' && document.fullscreenEnabled;
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const changed = () => setFullscreen(document.fullscreenElement === target.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, [target]);
  async function toggleFullscreen() {
    setNotice('');
    try {
      if (document.fullscreenElement === target.current) await document.exitFullscreen();
      else await target.current?.requestFullscreen();
    } catch {
      setNotice('Trình duyệt chưa mở được toàn màn hình. Bạn có thể thử lại.');
    }
  }
  return (
    <div className="meeting-header-actions">
      {children}
      {count !== undefined && (
        <span className="meeting-participant-count">
          <WorkspaceIcon name="people" />
          {count}
          <span className="meeting-count-label"> người</span>
        </span>
      )}
      <button
        type="button"
        className="meeting-icon"
        aria-label={theme === 'dark' ? 'Chuyển chế độ sáng' : 'Chuyển chế độ tối'}
        onClick={onToggleTheme}
      >
        <WorkspaceIcon name={theme === 'dark' ? 'sun' : 'moon'} />
      </button>
      {supported && (
        <button
          type="button"
          className="meeting-icon meeting-fullscreen"
          aria-label={fullscreen ? 'Thoát toàn màn hình' : 'Toàn màn hình'}
          aria-pressed={fullscreen}
          onClick={() => void toggleFullscreen()}
        >
          <WorkspaceIcon name="fullscreen" />
        </button>
      )}
      <button
        type="button"
        className="meeting-icon"
        title="Thu gọn về Workspace"
        aria-label="Thu gọn về Workspace"
        onClick={onMinimize}
      >
        <WorkspaceIcon name="minimize" />
      </button>
      {notice && (
        <p className="meeting-header-notice" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
