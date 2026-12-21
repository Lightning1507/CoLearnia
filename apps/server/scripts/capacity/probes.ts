import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  authenticatedResponseSchema,
  csrfResponseSchema,
  workspaceResponseSchema,
  invitationOperationResponseSchema,
  invitationPreviewResponseSchema,
  invitationAcceptResponseSchema,
} from '@colearnia/contracts';
import { csrfCookie } from '../../src/auth/csrf.js';
import type { CapacityFixture } from './fixture.js';
import { httpRequest, CapacityRequestError } from './client.js';
import type { Measurements } from './measure.js';

export async function accountWorkspaceProbes(
  f: CapacityFixture,
  origin: string,
  metrics: Measurements,
) {
  const start = performance.now();
  const csrf = await httpRequest(origin, '/api/v1/auth/csrf');
  const proof = csrfResponseSchema.parse(csrf.json).data.csrfToken;
  const cookie = csrf.response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0]!)
    .find((value) => value.startsWith(csrfCookie + '='));
  if (!cookie) throw new CapacityRequestError('BOOTSTRAP_COOKIE_MISSING');
  const registration = {
    id: '',
    email: randomUUID() + '@example.test',
    password: 'Capacity-probe-' + randomBytes(18).toString('base64url'),
    cookie,
    csrfToken: proof,
  };
  authenticatedResponseSchema.parse(
    (
      await httpRequest(origin, '/api/v1/auth/register', registration, {
        email: registration.email,
        displayName: 'Synthetic registration probe',
        password: registration.password,
      })
    ).json,
  );
  metrics.record('registerProbe', performance.now() - start, 'ok');
  const created = workspaceResponseSchema.parse(
    (
      await httpRequest(origin, '/api/v1/workspaces', f.actors[0], {
        requestId: randomUUID(),
        name: 'Capacity API-created fixture',
      })
    ).json,
  ).data;
  const link = invitationOperationResponseSchema.parse(
    (
      await httpRequest(origin, '/api/v1/workspaces/' + created.id + '/invitations', f.actors[0], {
        operationId: randomUUID(),
      })
    ).json,
  ).data;
  if (link.status !== 'confirmed' || link.current.status !== 'enabled')
    throw new CapacityRequestError('INVITATION_NOT_CONFIRMED');
  const actor = f.actors.at(-1)!;
  const who = authenticatedResponseSchema.parse(
    (await httpRequest(origin, '/api/v1/auth/me', actor)).json,
  ).data;
  const preview = invitationPreviewResponseSchema.parse(
    (await httpRequest(origin, '/api/v1/invitations/preview', actor, { token: link.current.token }))
      .json,
  ).data;
  const input = {
    operationId: randomUUID(),
    token: link.current.token,
    workspaceId: created.id,
    expectedInvitationRevision: preview.invitationRevision,
    expectedActor: { userId: who.user.id, expiresAt: who.expiresAt },
    expectedMembership: null,
  };
  const acceptAt = performance.now();
  const responses = await Promise.all(
    [0, 1].map(
      async () =>
        invitationAcceptResponseSchema.parse(
          (await httpRequest(origin, '/api/v1/invitations/accept', actor, input)).json,
        ).data,
    ),
  );
  for (const response of responses) {
    if (response.status !== 'confirmed' || !response.active)
      throw new CapacityRequestError('ACCEPT_NOT_CONFIRMED');
    metrics.record('invitationProbe', performance.now() - acceptAt, 'ok');
  }
  const { Types } = await import('mongoose');
  const memberships = await f.database.connection.db!.collection('memberships').countDocuments(
    {
      workspaceId: new Types.ObjectId(created.id),
      userId: new Types.ObjectId(actor.id),
      status: 'ACTIVE',
    },
    { maxTimeMS: 5000 },
  );
  if (memberships !== 1) throw new CapacityRequestError('DUPLICATE_MEMBERSHIP');
  return {
    registration: 'real API sample, not a throughput result',
    workspaceCreation: 'real API sample',
    invitationAcceptRace: 'same operation in parallel; one ACTIVE membership confirmed',
  };
}
