import type { Request } from 'express';
import type {
  AuthenticatedContext,
  LiveContext,
  MeetingChatFileContext,
} from '@colearnia/contracts';
import { meetingChatFileContextSchema } from '@colearnia/contracts';
import { UploadError } from './upload-error.js';

export type MeetingFileGate = {
  destination: MeetingChatFileContext['destination'];
  boardCapture?: MeetingChatFileContext['boardCapture'];
  run<T>(work: (context: LiveContext) => Promise<T>): Promise<T>;
};

export type ResolveMeetingFile = (
  request: MeetingChatFileContext,
  actor: AuthenticatedContext,
) => MeetingFileGate | undefined;

export function requestMeetingGate(
  req: Request,
  actor: AuthenticatedContext,
  resolve?: ResolveMeetingFile,
) {
  const header = req.get('X-Meeting-Chat-Context');
  if (header === undefined) return;
  if (header.length > 2048) throw new UploadError('VALIDATION_ERROR');
  let value: unknown;
  try {
    value = JSON.parse(header);
  } catch {
    throw new UploadError('VALIDATION_ERROR');
  }
  const parsed = meetingChatFileContextSchema.safeParse(value);
  if (!parsed.success) throw new UploadError('VALIDATION_ERROR');
  const gate = resolve?.(parsed.data, actor);
  if (!gate) throw new UploadError('DEPENDENCY_UNAVAILABLE');
  return gate;
}

export function meetingFileStamp({
  epoch,
  callGeneration,
  audienceEpoch,
  policyRevision,
}: LiveContext) {
  return JSON.stringify([epoch, callGeneration, audienceEpoch, policyRevision]);
}
