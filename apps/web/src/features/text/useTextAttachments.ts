import { useEffect, useRef, useState } from 'react';
import {
  attachmentBytes,
  textAttachmentMaxCount,
  type StagedAttachment,
} from '@colearnia/contracts';
import {
  AttachmentApiError,
  attachmentUploadId,
  type createTextAttachmentApi,
} from './text-attachment-api';

type UploadDraft = {
  id: string;
  file: File;
  state: 'uploading' | 'pending' | 'failed' | 'expired' | 'staged';
  progress: number;
  staged?: StagedAttachment;
  message?: string;
};

export function useTextAttachments(api?: ReturnType<typeof createTextAttachmentApi>) {
  const [entries, setEntries] = useState<UploadDraft[]>([]);
  const lifetime = useRef<AbortController | null>(null);
  const active = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  async function run(entry: UploadDraft, retry: boolean) {
    const signal = lifetime.current?.signal;
    if (!api || !signal || signal.aborted || active.current) return;
    active.current = true;
    const update = (next: Partial<UploadDraft>) => {
      if (!signal.aborted)
        setEntries((rows) => rows.map((row) => (row.id === entry.id ? { ...row, ...next } : row)));
    };
    update({ state: 'uploading', progress: 0 });
    try {
      const checked = retry
        ? await api.check(entry.id, signal).catch((error: unknown) => {
            if (error instanceof AttachmentApiError && error.code === 'NOT_FOUND') return undefined;
            throw error;
          })
        : undefined;
      const receipt =
        checked ??
        (await api.upload(entry.id, entry.file, signal, (progress) => update({ progress })));
      if (receipt.uploadId !== entry.id) throw new AttachmentApiError('CONFLICT');
      if (receipt.state === 'STAGED') update({ state: 'staged', staged: receipt });
      else if (receipt.state === 'UPLOADING') update({ state: 'pending' });
      else update({ state: 'expired' });
    } catch (error) {
      if (
        error instanceof AttachmentApiError &&
        ['CONFLICT', 'UNSUPPORTED_MEDIA_TYPE', 'PAYLOAD_TOO_LARGE', 'VALIDATION_ERROR'].includes(
          error.code,
        )
      ) {
        update({
          state: 'expired',
          message: error.message === error.code ? 'Tệp không hợp lệ. Hãy chọn lại.' : error.message,
        });
      } else {
        update({
          state: 'failed',
          message:
            error instanceof AttachmentApiError && error.message !== error.code
              ? error.message
              : 'Chưa nhận được xác nhận tải lên.',
        });
      }
    } finally {
      active.current = false;
    }
  }

  function add(file: File) {
    if (!api || active.current || entries.length >= textAttachmentMaxCount) return;
    const entry: UploadDraft = { id: attachmentUploadId(), file, state: 'uploading', progress: 0 };
    if (file.size < 1 || file.size > attachmentBytes) {
      setEntries((rows) => [
        ...rows,
        { ...entry, state: 'expired', message: 'Chọn tệp có dung lượng từ 1 byte đến 10 MiB.' },
      ]);
      return;
    }
    setEntries((rows) => [...rows, entry]);
    void run(entry, false);
  }

  return {
    entries,
    add,
    busy: entries.some(({ state }) => state === 'uploading'),
    retry: (entry: UploadDraft) => void run(entry, true),
    remove: (id: string) => setEntries((rows) => rows.filter((row) => row.id !== id)),
    clear: () => setEntries([]),
  };
}
