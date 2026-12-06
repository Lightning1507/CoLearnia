import { PassThrough, Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { loadR2Config } from './r2-config.js';

type R2Config = ReturnType<typeof loadR2Config>;

export class ObjectStorageError extends Error {
  constructor(readonly code: 'ABORTED' | 'TIMEOUT' | 'NOT_FOUND' | 'UNAVAILABLE') {
    super('Private object storage: ' + code);
  }
}

export function createR2Storage(config: R2Config) {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: 'auto',
    forcePathStyle: true,
    credentials: config.credentials,
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });

  async function run<T>(
    caller: AbortSignal | undefined,
    action: (signal: AbortSignal) => Promise<T>,
  ) {
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    try {
      signal.throwIfAborted();
      return await action(signal);
    } catch (error) {
      if (error instanceof ObjectStorageError) throw error;
      if (signal.aborted) {
        throw new ObjectStorageError(signal.reason === timeout.reason ? 'TIMEOUT' : 'ABORTED');
      }
      if (error instanceof Error && error.name === 'NoSuchKey') {
        throw new ObjectStorageError('NOT_FOUND');
      }
      throw new ObjectStorageError('UNAVAILABLE');
    }
  }

  return {
    async checkBucket(caller?: AbortSignal) {
      await run(caller, async (signal) => {
        await client.send(new HeadBucketCommand({ Bucket: config.bucket }), {
          abortSignal: signal,
        });
      });
    },
    async put(
      key: string,
      body: Uint8Array | Readable,
      contentLength: number,
      caller?: AbortSignal,
      attachmentFileId?: string,
    ) {
      if (
        !Number.isSafeInteger(contentLength) ||
        contentLength < 0 ||
        (body instanceof Uint8Array && body.byteLength !== contentLength)
      ) {
        throw new TypeError('Object upload requires a valid content length');
      }
      try {
        await run(caller, async (signal) => {
          const requestAbort = new AbortController();
          const requestSignal = AbortSignal.any([signal, requestAbort.signal]);
          const upload = body instanceof Readable ? new PassThrough() : body;
          // pipeline propagates source errors and preserves bounded stream backpressure.
          // Observe both promises immediately, then await both during failure cleanup.
          const pumping =
            body instanceof Readable
              ? pipeline(body, upload as PassThrough, { signal: requestSignal })
              : Promise.resolve();
          const request = client.send(
            new PutObjectCommand({
              Bucket: config.bucket,
              Key: key,
              Body: upload,
              ContentLength: contentLength,
              ...(attachmentFileId && { Metadata: { 'colearnia-file-id': attachmentFileId } }),
            }),
            { abortSignal: requestSignal },
          );
          try {
            await Promise.all([pumping, request]);
          } catch (error) {
            const ioFailedFirst = !signal.aborted;
            requestAbort.abort(error);
            await Promise.allSettled([pumping, request]);
            // Keep the original failure classification if cancellation arrives
            // while waiting for the source and HTTP request to close.
            if (ioFailedFirst) throw new ObjectStorageError('UNAVAILABLE');
            throw error;
          }
        });
      } finally {
        // The adapter owns the upload source for the duration of this call.
        if (body instanceof Readable) body.destroy();
      }
    },
    async matchesAttachment(key: string, fileId: string, byteSize: number) {
      return run(undefined, async (signal) => {
        const object = await client.send(
          new HeadObjectCommand({ Bucket: config.bucket, Key: key }),
          { abortSignal: signal },
        );
        return (
          object.ContentLength === byteSize && object.Metadata?.['colearnia-file-id'] === fileId
        );
      });
    },
    async readTo(
      key: string,
      destination: Writable,
      caller?: AbortSignal,
      expected?: { start: number; end: number; size: number; partial: boolean },
    ) {
      try {
        await run(caller, async (signal) => {
          const { Body, ContentLength, ContentRange } = await client.send(
            new GetObjectCommand({
              Bucket: config.bucket,
              Key: key,
              ...(expected?.partial && { Range: 'bytes=' + expected.start + '-' + expected.end }),
            }),
            { abortSignal: signal },
          );
          if (!(Body instanceof Readable)) throw new Error('Expected a Node readable stream');
          if (
            expected &&
            (ContentLength !== expected.end - expected.start + 1 ||
              ContentRange !==
                (expected.partial
                  ? 'bytes ' + expected.start + '-' + expected.end + '/' + expected.size
                  : undefined))
          ) {
            Body.destroy();
            throw new ObjectStorageError('UNAVAILABLE');
          }
          await pipeline(Body, destination, { signal });
        });
      } catch (error) {
        destination.destroy();
        throw error;
      }
    },
    async delete(key: string, caller?: AbortSignal) {
      await run(caller, async (signal) => {
        await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }), {
          abortSignal: signal,
        });
      });
    },
    close() {
      client.destroy();
    },
  };
}
