import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createSafeLogger, logger, safeLogFields } from './logger.js';
import { createSecurityAudit } from '../security/audit.js';
it('drops complete request/error/env objects and arbitrary nested private content', () => {
  let output = '';
  const log = createSafeLogger('info', {
    write: (chunk) => {
      output += chunk;
    },
  });
  const marker = 'SYNTHETIC-PRIVATE-MARKER',
    requestId = randomUUID();
  log.error(
    {
      requestId,
      req: { headers: { authorization: marker, cookie: marker }, body: { text: marker } },
      password: marker,
      token: marker,
      deep: { secret: marker },
      env: { MONGO_URI: marker },
      url: `/invite#${marker}`,
      err: new Error(marker),
      registry: { rooms: 3, auth: { accessToken: marker }, password: 123456 },
      sessions: { ended: 2 },
    },
    'Static event',
  );
  log.error(new Error(marker));
  log.info('Static event %s', marker);
  expect(output).not.toContain(marker);
  expect(output).not.toContain('123456');
  expect(JSON.parse(output.split('\n')[0]!).requestId).toBe(requestId);
  expect(JSON.parse(output.split('\n')[0]!).registry.rooms).toBe(3);
  expect(safeLogFields({ requestId: marker })).toEqual({});
});
it('keeps preflight diagnostics while excluding unknown fields', () => {
  expect(
    safeLogFields({
      issues: [
        {
          collection: 'memberships',
          index: 'uq_membership',
          code: 'MISSING_INDEX',
          uri: 'private',
        },
      ],
    }),
  ).toEqual({
    issues: [{ collection: 'memberships', index: 'uq_membership', code: 'MISSING_INDEX' }],
  });
});
it('bounds security outcome logging and never records path, query, identity or headers', () => {
  let now = 0;
  const record = createSecurityAudit(() => now),
    info = vi.spyOn(logger, 'info');
  for (let i = 0; i < 50; i++)
    record('/api/v1/auth/login?token=private', 'POST', 403, randomUUID());
  expect(info).toHaveBeenCalledTimes(30);
  expect(JSON.stringify(info.mock.calls)).not.toContain('private');
  record('/api/v1/workspaces/a/channels/b/access-grants/c', 'DELETE', 200, randomUUID());
  expect(info).toHaveBeenCalledTimes(31);
  record('/api/v1/workspaces/a/invitations/rotate', 'POST', 200, randomUUID());
  expect(info).toHaveBeenLastCalledWith(
    expect.objectContaining({ category: 'authority' }),
    'Security HTTP outcome',
  );
  now = 60000;
  record('/api/v1/auth/login', 'POST', 200, randomUUID());
  expect(info).toHaveBeenCalledTimes(33);
});
