import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { SessionProjection } from '@colearnia/contracts';
import { MeetingTiles } from './CameraTiles';
import { camera, context } from '../../../../test/browser/camera-tiles/fixtures';

it.each(['allowed', 'unsynchronized', 'activity', 'main', 'other host', 'private source'] as const)(
  'shows the inherited MAIN host camera only in its accepted DISCUSSION audience (%s)',
  (scenario) => {
    const projection = {
      hostParticipantId: scenario === 'other host' ? '4'.repeat(24) : camera.ownerParticipantId,
      viewer: {
        scope:
          scenario === 'main'
            ? { type: 'MAIN' }
            : {
                type: 'GROUP',
                groupId: 'group',
                mode: scenario === 'activity' ? 'ACTIVITY' : 'DISCUSSION',
              },
      },
    } as unknown as SessionProjection;
    const source = {
      ...camera,
      scope:
        scenario === 'private source'
          ? { type: 'GROUP' as const, groupId: 'elsewhere' }
          : camera.scope,
    };
    const html = renderToStaticMarkup(
      createElement(MeetingTiles, {
        snapshot: {
          synchronized: scenario !== 'unsynchronized',
          cameras: [
            {
              source,
              local: false,
              track: { id: 'host-track', readyState: 'live' } as MediaStreamTrack,
            },
          ],
        },
        projection,
        participantNames: { [context.participantId]: 'Group member' },
        localParticipantId: context.participantId,
        shared: false,
      }),
    );
    expect(html.includes('<video')).toBe(scenario === 'allowed');
    expect(html.includes('<strong>Host</strong>')).toBe(scenario === 'allowed');
  },
);

it('keeps a speaking MAIN host tile in DISCUSSION when only the authorized mic is present', () => {
  const scope = { type: 'GROUP' as const, groupId: crypto.randomUUID() };
  const projection = {
    sessionId: context.sessionId,
    epoch: context.epoch,
    policyRevision: context.policyRevision,
    hostParticipantId: camera.ownerParticipantId,
    participants: [],
    viewer: { ...context, scope: { ...scope, mode: 'DISCUSSION' } },
  } as unknown as SessionProjection;
  const html = renderToStaticMarkup(
    createElement(MeetingTiles, {
      snapshot: { synchronized: true, cameras: [] },
      projection,
      participantNames: { [context.participantId]: 'Group member' },
      localParticipantId: context.participantId,
      shared: false,
      participantMedia: {
        synchronized: true,
        context: { ...context, scope },
        participants: {
          [camera.ownerParticipantId]: {
            microphone: 'on',
            camera: 'Camera tắt',
            speaking: 'speaking',
          },
        },
      },
    }),
  );
  expect(html).toContain('<strong>Host</strong>');
  expect(html).toContain('data-speaking="true"');
  expect(html).not.toContain('<video');
});
