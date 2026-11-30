import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage } from 'node:http';
import busboy from 'busboy';
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import { attachmentMimeSchema, attachmentRequestBytes } from '@colearnia/contracts';
import type { StagedAttachment } from '@colearnia/contracts';
import { UploadError } from './upload-error.js';

function sanitizedName(name: string) {
  return (
    Array.from(name.normalize('NFC').trim())
      .slice(0, 180)
      .map((char) =>
        char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 || char === '/' || char === '\\'
          ? '_'
          : char,
      )
      .join('') || 'attachment'
  );
}

export async function spoolUpload(
  req: IncomingMessage,
  path: string,
  byteSize: number,
  sha256: string,
  signal: AbortSignal,
) {
  let parser: ReturnType<typeof busboy>;
  try {
    parser = busboy({
      headers: req.headers,
      defParamCharset: 'utf8',
      limits: { files: 1, fields: 0, parts: 2, fileSize: byteSize + 1, headerPairs: 32 },
    });
  } catch {
    throw new UploadError('UNSUPPORTED_MEDIA_TYPE', 'Yêu cầu multipart/form-data.');
  }
  let result: Promise<{ originalName: string; declaredMime: string }> | undefined;
  const ingress = new AbortController();
  const cancellation = AbortSignal.any([signal, ingress.signal]);
  let failure: unknown;
  function fail(error: unknown) {
    failure ??= error;
    ingress.abort(error);
  }
  const invalid = () => fail(new UploadError('VALIDATION_ERROR', 'Chỉ chấp nhận trường file.'));
  parser.on('filesLimit', invalid).on('fieldsLimit', invalid).on('partsLimit', invalid);
  parser.on('file', (field, file, info) => {
    if (field !== 'file') {
      file.resume();
      invalid();
      return;
    }
    const hash = createHash('sha256');
    let count = 0;
    const check = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        count += chunk.length;
        if (count > byteSize) {
          callback(new UploadError('PAYLOAD_TOO_LARGE', 'Tệp vượt số byte đã khai báo.'));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    file.once('limit', () => fail(new UploadError('PAYLOAD_TOO_LARGE')));
    result = pipeline(file, check, createWriteStream(path, { flags: 'wx', mode: 0o600 }), {
      signal: cancellation,
    }).then(() => {
      if (count !== byteSize || hash.digest('hex') !== sha256)
        throw new UploadError('VALIDATION_ERROR', 'Kích thước hoặc SHA-256 của tệp không khớp.');
      return { originalName: sanitizedName(info.filename), declaredMime: info.mimeType };
    });
    void result.catch(fail);
  });
  let requestBytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      requestBytes += chunk.length;
      callback(
        requestBytes > attachmentRequestBytes ? new UploadError('PAYLOAD_TOO_LARGE') : null,
        chunk,
      );
    },
  });
  // Keep the HTTP socket open on parser errors so the caller can receive the error envelope.
  const disconnected = () => fail(new UploadError('DEPENDENCY_UNAVAILABLE'));
  req.once('error', disconnected);
  req.once('aborted', disconnected);
  const parse = pipeline(meter, parser, { signal: cancellation });
  req.pipe(meter);
  try {
    await parse;
    if (!result) throw new UploadError('VALIDATION_ERROR', 'Thiếu trường file.');
    return await result;
  } catch (error) {
    await result?.catch(() => {});
    const cause = failure ?? error;
    if (cause instanceof UploadError) throw cause;
    if (signal.aborted) throw signal.reason;
    if (cause instanceof Error && 'code' in cause)
      throw new UploadError('DEPENDENCY_UNAVAILABLE', 'Không thể ghi tệp tạm.');
    throw new UploadError('VALIDATION_ERROR', 'Multipart không hợp lệ.');
  } finally {
    req.unpipe(meter);
    req.off('error', disconnected);
    req.off('aborted', disconnected);
  }
}

export async function inspectUpload(
  path: string,
  byteSize: number,
  imagePixels: number,
  signal: AbortSignal,
): Promise<Pick<StagedAttachment, 'mimeType' | 'dimensions'>> {
  const sample = Buffer.alloc(Math.min(4100, byteSize));
  const file = await open(path);
  let pdfTrailer = false;
  try {
    await file.read(sample, 0, sample.length, 0);
    if (sample.subarray(0, 5).toString('ascii') === '%PDF-') {
      const tail = Buffer.alloc(Math.min(1024, byteSize));
      await file.read(tail, 0, tail.length, byteSize - tail.length);
      pdfTrailer = /%%EOF\s*$/.test(tail.toString('latin1'));
    }
  } finally {
    await file.close();
  }
  signal.throwIfAborted();
  const type = await fileTypeFromBuffer(sample).catch(() => undefined);
  const mime = attachmentMimeSchema.safeParse(type?.mime);
  if (type && !mime.success) throw new UploadError('UNSUPPORTED_MEDIA_TYPE');
  if (mime.success && mime.data.startsWith('image/')) {
    try {
      const image = sharp(path, { limitInputPixels: imagePixels, failOn: 'warning' }).timeout({
        seconds: 5,
      });
      const { width, height, pages } = await image.metadata();
      if (!width || !height || (pages ?? 1) !== 1) throw new Error('Unsupported image');
      // Decode all pixels without making a complete output image buffer in JavaScript.
      await image.stats();
      signal.throwIfAborted();
      return { mimeType: mime.data, dimensions: { width, height } };
    } catch {
      signal.throwIfAborted();
      throw new UploadError('UNSUPPORTED_MEDIA_TYPE', 'Ảnh hỏng hoặc vượt giới hạn ảnh.');
    }
  }
  if (mime.success && mime.data === 'application/pdf') {
    if (!pdfTrailer) throw new UploadError('UNSUPPORTED_MEDIA_TYPE', 'PDF thiếu dấu kết thúc.');
    return { mimeType: mime.data, dimensions: null };
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let previous = '';
  try {
    for await (const chunk of createReadStream(path, { signal })) {
      const text = decoder.decode(chunk as Buffer, { stream: true });
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13))
          throw new Error('Binary data');
      }
      // Markup is not accepted as plain text by the first attachment profile.
      const window = previous + text;
      if (/<\/?(?:html|script|svg|iframe|body)\b/i.test(window)) throw new Error('Active markup');
      previous = window.slice(-16);
    }
    decoder.decode();
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof Error &&
      'code' in error &&
      error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA'
    )
      throw error;
    throw new UploadError('UNSUPPORTED_MEDIA_TYPE', 'Chỉ chấp nhận ảnh, PDF hoặc TXT UTF-8.');
  }
  return { mimeType: 'text/plain', dimensions: null };
}

const extensions: Readonly<Record<string, StagedAttachment['mimeType']>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
  txt: 'text/plain',
};

export function checkUploadClaim(
  input: { originalName: string; declaredMime: string },
  actual: StagedAttachment['mimeType'],
) {
  const extension = input.originalName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const expected =
    extension && Object.hasOwn(extensions, extension) ? extensions[extension] : undefined;
  const declared = input.declaredMime.toLowerCase();
  if (
    (expected && expected !== actual) ||
    (declared !== 'application/octet-stream' && declared !== actual)
  )
    throw new UploadError('UNSUPPORTED_MEDIA_TYPE', 'Định dạng khai báo khác nội dung.');
}
