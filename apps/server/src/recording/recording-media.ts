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
      '-show_format',
      '-show_streams',
      '-of',
      'json',
      '-i',
      path,
    ],
    { maxBuffer: 64 * 1024, signal, windowsHide: true },
  );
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
    throw new Error('Unsupported recording media');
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
