import { expect, it } from 'vitest';
import type { SessionProjection } from '@colearnia/contracts';
import { participantMediaState } from './participantMedia';
import type { ParticipantMediaSnapshot } from './participantMedia';
import { context } from '../../../../test/browser/camera-tiles/fixtures';
const person = '3'.repeat(24);
const snapshot: ParticipantMediaSnapshot = {
  context,
  synchronized: true,
  participants: { [person]: { microphone: 'on', camera: 'Camera tắt', speaking: 'speaking' } },
};
const projection = {
  sessionId: context.sessionId,
  epoch: context.epoch,
  policyRevision: context.policyRevision,
  viewer: { ...context },
  participants: [{ participantId: person }],
} as unknown as SessionProjection;
it('fences participant status by the current session, generation, audience, policy and roster', () => {
  expect(participantMediaState(snapshot, person, projection).speaking).toBe('speaking');
  for (const changed of [
    { ...projection, epoch: 'another' },
    { ...projection, sessionId: '4'.repeat(24) },
    { ...projection, policyRevision: projection.policyRevision + 1 },
    { ...projection, viewer: { ...projection.viewer, callGeneration: context.callGeneration + 1 } },
    { ...projection, viewer: { ...projection.viewer, audienceEpoch: context.audienceEpoch + 1 } },
    { ...projection, viewer: { ...projection.viewer, scope: { type: 'GROUP', groupId: 'g' } } },
    { ...projection, viewer: { ...projection.viewer, participantId: '5'.repeat(24) } },
    { ...projection, participants: [] },
  ] as SessionProjection[]) {
    expect(participantMediaState(snapshot, person, changed)).toMatchObject({
      microphone: 'unknown',
      speaking: 'unavailable',
    });
  }
});
