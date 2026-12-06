import type { SessionProjection, SessionProjectionCursor } from '@colearnia/contracts';

// Test-only public metadata; no account, auth, private content or media grant.
export const groupId = '10000000-0000-4000-8000-000000000002';
export const hostId = '2'.repeat(24);
export const memberId = '3'.repeat(24);
export const roomProjection: SessionProjection = {
  sessionId: '1'.repeat(24),
  epoch: '10000000-0000-4000-8000-000000000001',
  phase: 'GUIDANCE',
  policyRevision: 1,
  hostParticipantId: hostId,
  viewer: {
    participantId: hostId,
    role: 'HOST',
    callGeneration: 1,
    audienceEpoch: 0,
    scope: { type: 'MAIN' },
  },
  participants: [{ participantId: hostId, displayName: 'Host An', role: 'HOST' }],
  groups: [{ groupId, name: 'Nhóm ôn tập', mode: 'DISCUSSION', memberCount: 1, canJoin: false }],
  permissions: {
    publishMic: true,
    publishCamera: true,
    publishScreen: true,
    readBoard: true,
    drawBoard: true,
    freezeBoard: false,
  },
};
export const eligibilityParticipants = [
  {
    participantId: hostId,
    displayName: 'Host An',
    role: 'HOST' as const,
    connected: true,
    scope: { type: 'MAIN' as const },
  },
  {
    participantId: memberId,
    displayName: 'Bình trong nhóm',
    role: 'MEMBER' as const,
    connected: true,
    scope: { type: 'GROUP' as const, groupId },
  },
];
export function roomCursor(p = roomProjection): SessionProjectionCursor {
  return {
    sessionId: p.sessionId,
    epoch: p.epoch,
    policyRevision: p.policyRevision,
    participantId: p.viewer.participantId,
    callGeneration: p.viewer.callGeneration,
    audienceEpoch: p.viewer.audienceEpoch,
    scope:
      p.viewer.scope.type === 'MAIN'
        ? { type: 'MAIN' }
        : { type: 'GROUP', groupId: p.viewer.scope.groupId },
    projectionSequence: 1,
  };
}
