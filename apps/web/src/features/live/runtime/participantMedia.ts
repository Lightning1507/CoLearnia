import { sameSessionScope } from '@colearnia/contracts';
import type { SessionProjection, SessionProjectionCursor } from '@colearnia/contracts';

export type SpeakingState = 'speaking' | 'silent' | 'unavailable';
export type MicrophoneState = 'unknown' | 'off' | 'on' | 'waiting' | 'paused' | 'switching';
export type ParticipantMediaState = Readonly<{
  microphone: MicrophoneState;
  camera: string;
  speaking: SpeakingState;
}>;
export type ParticipantMediaSnapshot = Readonly<{
  context?: SessionProjectionCursor;
  synchronized: boolean;
  participants: Readonly<Record<string, ParticipantMediaState>>;
}>;
export const emptyParticipantMediaSnapshot: ParticipantMediaSnapshot = {
  synchronized: false,
  participants: {},
};
const unknown: ParticipantMediaState = {
  microphone: 'unknown',
  camera: 'Đang đồng bộ camera',
  speaking: 'unavailable',
};
const off: ParticipantMediaState = {
  microphone: 'off',
  camera: 'Camera tắt',
  speaking: 'unavailable',
};
export function participantMediaState(
  snapshot: ParticipantMediaSnapshot,
  participantId: string,
  projection?: SessionProjection,
): ParticipantMediaState {
  const context = snapshot.context;
  if (
    !snapshot.synchronized ||
    (projection &&
      (!context ||
        context.sessionId !== projection.sessionId ||
        context.epoch !== projection.epoch ||
        context.participantId !== projection.viewer.participantId ||
        context.callGeneration !== projection.viewer.callGeneration ||
        context.audienceEpoch !== projection.viewer.audienceEpoch ||
        context.policyRevision !== projection.policyRevision ||
        !sameSessionScope(context.scope, projection.viewer.scope) ||
        (!projection.participants.some((p) => p.participantId === participantId) &&
          !(
            projection.viewer.scope.type === 'GROUP' &&
            projection.viewer.scope.mode === 'DISCUSSION' &&
            projection.hostParticipantId === participantId &&
            Object.hasOwn(snapshot.participants, participantId)
          ))))
  )
    return unknown;
  return snapshot.participants[participantId] ?? off;
}
export function microphoneLabel(state: MicrophoneState) {
  return {
    unknown: 'Đang đồng bộ mic',
    off: 'Mic tắt',
    on: 'Mic bật',
    waiting: 'Mic bật · Chưa nhận âm thanh',
    paused: 'Mic tạm dừng',
    switching: 'Đang chuyển mic',
  }[state];
}
