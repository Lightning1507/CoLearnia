import { useEffect, useRef, useState } from 'react';
import { attachmentBytes, textAttachmentMaxCount } from '@colearnia/contracts';
import {
  AttachmentApiError,
  attachmentUploadId,
  type createTextAttachmentApi,
} from './text-attachment-api';
import type { createTextMemory, UploadDraft } from './text-memory';

const noAttachments: UploadDraft[] = [];

export function useTextAttachments(
  memory: ReturnType<typeof createTextMemory>,
  scope: string,
  entries = noAttachments,
  api?: ReturnType<typeof createTextAttachmentApi>,
  enabled = false,
) {
  const [availability, setAvailability] = useState<'checking' | 'ready' | 'unavailable'>(
    'checking',
  );
  const lifetime = useRef<AbortController | null>(null);
  const active = useRef(false);
  function setEntries(update: (rows: UploadDraft[]) => UploadDraft[]) {
    memory.update(scope, (current) => {
      const rows = current.attachments ?? noAttachments;
      const next = update(rows);
      return next === rows ? current : { ...current, attachments: next };
    });
  }
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      memory.update(scope, (current) => {
        if (!current.attachments?.some((entry) => entry.file || entry.state === 'uploading'))
          return current;
        return {
          ...current,
          attachments: current.attachments.map((entry) => ({
            ...entry,
            file: undefined,
            state: entry.state === 'uploading' ? 'pending' : entry.state,
          })),
        };
      });
    };
  }, [memory, scope]);

  useEffect(() => {
    if (!api || !enabled) return;
    const controller = new AbortController();
    let checking = false;
    async function refresh() {
      if (!api || checking) return;
      checking = true;
      const ready = await api.available(controller.signal).catch(() => false);
      if (!controller.signal.aborted) setAvailability(ready ? 'ready' : 'unavailable');
      checking = false;
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [api, enabled]);

  async function run(entry: UploadDraft, retry: boolean) {
    const signal = lifetime.current?.signal;
    if (!api || !enabled || availability !== 'ready' || !signal || signal.aborted || active.current)
      return;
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
      let receipt = checked;
      if (!receipt) {
        if (!entry.file)
          throw new AttachmentApiError('CONFLICT', 'Tệp chưa được lưu. Hãy bỏ tệp và chọn lại.');
        if (!(await api.available(signal).catch(() => false))) {
          if (!signal.aborted) setAvailability('unavailable');
          if (retry) update({ state: 'pending' });
          else if (!signal.aborted) setEntries((rows) => rows.filter((row) => row.id !== entry.id));
          return;
        }
        signal.throwIfAborted();
        receipt = await api.upload(entry.id, entry.file, signal, (progress) =>
          update({ progress }),
        );
      }
      if (receipt.uploadId !== entry.id) throw new AttachmentApiError('CONFLICT');
      if (receipt.state === 'STAGED') update({ state: 'staged', staged: receipt, file: undefined });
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
    if (
      !api ||
      !enabled ||
      availability !== 'ready' ||
      active.current ||
      entries.length >= textAttachmentMaxCount
    )
      return;
    const entry: UploadDraft = {
      id: attachmentUploadId(),
      name: file.name,
      file,
      state: 'uploading',
      progress: 0,
    };
    if (file.size < 1 || file.size > attachmentBytes) {
      setEntries((rows) => [
        ...rows,
        {
          ...entry,
          file: undefined,
          state: 'expired',
          message: 'Chọn tệp có dung lượng từ 1 byte đến 10 MiB.',
        },
      ]);
      return;
    }
    setEntries((rows) => [...rows, entry]);
    void run(entry, false);
  }

  return {
    entries,
    availability,
    add,
    busy: entries.some(({ state }) => state === 'uploading'),
    retry: (entry: UploadDraft) => void run(entry, true),
    remove: (id: string) => setEntries((rows) => rows.filter((row) => row.id !== id)),
  };
}
