import { useEffect, useRef, useState } from 'react';
import { meetingChatImageMimeSchema } from '@colearnia/contracts';
import './chat-image.css';

import { acquireChatImage, type ImageApi as Api } from './chat-image-pool';

export function ChatImage(props: {
  api: Api;
  fileId: string;
  name: string;
  enabled: boolean;
  byteSize: number;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (!element.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      ([entry]) => setNear(Boolean(entry?.isIntersecting)),
      { rootMargin: '160px' },
    );
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={element} className="chat-image">
      {props.enabled && near ? (
        <LoadedChatImage {...props} key={props.fileId} />
      ) : (
        <span>Ảnh chưa tải</span>
      )}
    </div>
  );
}

function LoadedChatImage({
  api,
  fileId,
  name,
  enabled,
  byteSize,
}: {
  api: Api;
  fileId: string;
  name: string;
  enabled: boolean;
  byteSize: number;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [resource, setResource] = useState<{
    url: string;
    api: Api;
    fileId: string;
    attempt: number;
  }>();
  const url =
    enabled && resource?.api === api && resource.fileId === fileId && resource.attempt === attempt
      ? resource.url
      : '';
  const [error, setError] = useState(false);
  const [large, setLarge] = useState(false);
  useEffect(() => {
    const held = acquireChatImage(api, fileId, byteSize);
    let active = true;
    void held.result.then(
      (url) => {
        if (active) {
          setError(false);
          setResource({ url, api, fileId, attempt });
        }
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
      held.release();
    };
  }, [api, fileId, attempt, byteSize]);
  return (
    <div className="chat-image-content">
      {enabled && url ? (
        <button
          type="button"
          ref={opener}
          className="chat-image-open"
          aria-label={`Phóng to ảnh ${name}`}
          onClick={() => setLarge(true)}
        >
          <img src={url} alt={name} />
        </button>
      ) : error ? (
        <button type="button" disabled={!enabled} onClick={() => setAttempt((n) => n + 1)}>
          Chưa tải được ảnh · Thử lại
        </button>
      ) : (
        <span role="status">{enabled ? 'Đang tải ảnh…' : 'Ảnh chưa khả dụng'}</span>
      )}
      {enabled && url && large && (
        <ImageDialog
          url={url}
          name={name}
          close={() => {
            setLarge(false);
            opener.current?.focus();
          }}
        />
      )}
    </div>
  );
}

function ImageDialog({ url, name, close }: { url: string; name: string; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="chat-image-dialog"
      aria-label={`Ảnh ${name}`}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <button autoFocus type="button" onClick={close}>
        Đóng ảnh
      </button>
      <img src={url} alt={name} />
    </dialog>
  );
}

export function ChatDraftImage({ file }: { file: File }) {
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (!meetingChatImageMimeSchema.safeParse(file.type).success) return;
    const value = URL.createObjectURL(file);
    if (image.current) image.current.src = value;
    return () => URL.revokeObjectURL(value);
  }, [file]);
  return meetingChatImageMimeSchema.safeParse(file.type).success ? (
    <img ref={image} className="chat-draft-image" alt={`Ảnh đã chọn ${file.name}`} />
  ) : null;
}
