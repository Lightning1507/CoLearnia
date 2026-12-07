import { open, statfs } from 'node:fs/promises';

export class RecordingWriterError extends Error {
  constructor(readonly code: 'STALE' | 'BUSY' | 'CAPACITY' | 'CLOSED') {
    super(code);
    this.name = 'RecordingWriterError';
  }
}

// The producer must await writes. Reject concurrent chunks instead of retaining their buffers.
export async function openRecordingWriter(input: {
  path: string;
  reservedBytes: number;
  maxChunkBytes: number;
  leaseExpiresAt: number;
  now: () => number;
  onClosed: (bytes: number, complete: boolean) => Promise<void>;
}) {
  const file = await open(input.path, 'wx', 0o600);
  let bytes = 0;
  let closing = false;
  let failed = false;
  let writing: Promise<void> | undefined;
  let closed: Promise<void> | undefined;

  async function writeChunk(chunk: Uint8Array) {
    for (let offset = 0; offset < chunk.length;) {
      const result = await file.write(chunk, offset, chunk.length - offset, bytes);
      if (!result.bytesWritten) throw new Error('Recording writer made no progress');
      bytes += result.bytesWritten;
      offset += result.bytesWritten;
    }
  }

  function close(cancel = false) {
    closing = true;
    failed ||= cancel;
    closed ??= (async () => {
      await writing?.catch(() => undefined);
      try {
        if (!failed) await file.sync();
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        await file.close();
        await input.onClosed(bytes, !failed && bytes > 0);
      }
    })();
    return closed;
  }

  return {
    async write(chunk: Uint8Array) {
      if (closing) throw new RecordingWriterError('CLOSED');
      if (writing) throw new RecordingWriterError('BUSY');
      if (input.now() >= input.leaseExpiresAt) {
        await close(true);
        throw new RecordingWriterError('STALE');
      }
      if (
        chunk.byteLength > input.maxChunkBytes ||
        bytes + chunk.byteLength > input.reservedBytes
      ) {
        await close(true);
        throw new RecordingWriterError('CAPACITY');
      }
      writing = writeChunk(chunk);
      try {
        await writing;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        writing = undefined;
      }
    },
    close,
    cancel: () => close(true),
  };
}

export async function hasRecordingDiskBudget(root: string, bytes: number) {
  const disk = await statfs(root, { bigint: true });
  return disk.bavail * disk.bsize >= BigInt(bytes);
}
