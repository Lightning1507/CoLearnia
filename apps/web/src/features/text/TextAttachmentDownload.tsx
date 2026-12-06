import { useEffect, useRef, useState } from 'react';
import type { createTextAttachmentApi } from './text-attachment-api';

export function TextAttachmentDownload({
  api,
  fileId,
  name,
  enabled,
}: {
  api: ReturnType<typeof createTextAttachmentApi>;
  fileId: string;
  name: string;
  enabled: boolean;
}) {
  const [state, setState] = useState<'idle' | 'loading' | 'error' | 'stale'>('idle');
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!enabled) active.current?.abort();
    return () => active.current?.abort();
  }, [api, enabled, fileId]);

  async function download() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState('loading');
    try {
      const blob = await api.download(fileId, controller.signal);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setState('idle');
    } catch {
      setState(controller.signal.aborted ? 'stale' : 'error');
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  return (
    <>
      <button
        type="button"
        disabled={!enabled || state === 'loading'}
        onClick={() => void download()}
      >
        {state === 'loading' ? 'Đang tải…' : 'Tải xuống'}
      </button>
      {state === 'error' && <small role="status"> Không tải được tệp. Vui lòng thử lại.</small>}
      {state === 'stale' && <small role="status"> Lượt tải đã dừng khi đổi phạm vi.</small>}
    </>
  );
}
