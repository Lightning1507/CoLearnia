import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { RecordingMedia } from './recording-model.js';

const probeSchema = z.object({
  format: z.object({ format_name: z.string(), duration: z.coerce.number().positive() }),
  streams: z.array(
    z.object({
      codec_type: z.string(),
      codec_name: z.string().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
    }),
  ),
});

export class InvalidRecordingMediaError extends Error {}

export async function preflightRecordingInspector(executable: string) {
  const { stdout } = await promisify(execFile)(executable, ['-version'], {
    timeout: 5000,
    maxBuffer: 16 * 1024,
    windowsHide: true,
  });
  if (!stdout.startsWith('ffprobe version ')) throw new Error('Recording inspector unavailable');
}

export async function inspectRecordingMedia(
  ffprobeExecutable: string,
  path: string,
  signal: AbortSignal,
): Promise<RecordingMedia> {
  const { stdout } = await promisify(execFile)(
    ffprobeExecutable,
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-f',
      'mov',
      '-enable_drefs',
      '0',
      '-show_format',
      '-show_streams',
      '-of',
      'json',
      '-i',
      path,
    ],
    { maxBuffer: 64 * 1024, signal, windowsHide: true },
  ).catch((error: NodeJS.ErrnoException & { stderr?: string }) => {
    if (
      !signal.aborted &&
      /Invalid data found when processing input|moov atom not found/iu.test(error.stderr ?? '')
    ) {
      throw new InvalidRecordingMediaError('Invalid recording container', { cause: error });
    }
    throw error;
  });
  const { format, streams } = probeSchema.parse(JSON.parse(stdout));
  const video = streams.filter((stream) => stream.codec_type === 'video');
  const audio = streams.filter((stream) => stream.codec_type === 'audio');
  const track = video[0];
  const durationMs = Math.round(format.duration * 1000);
  if (
    !format.format_name.split(',').includes('mp4') ||
    video.length !== 1 ||
    track?.codec_name !== 'h264' ||
    !track.width ||
    !track.height ||
    audio.length !== 1 ||
    audio[0]?.codec_name !== 'aac' ||
    !Number.isSafeInteger(durationMs) ||
    durationMs < 1
  ) {
    throw new InvalidRecordingMediaError('Unsupported recording media');
  }
  return {
    container: 'MP4',
    videoCodec: 'H264',
    audioCodec: 'AAC',
    durationMs,
    width: track.width,
    height: track.height,
  };
}
