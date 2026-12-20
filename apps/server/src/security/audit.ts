import { createLoginAttemptLimit } from '../auth/login-attempts.js';
import { logger } from '../lib/logger.js';

// Sample metadata only, at most 30/category/minute; never log bodies, paths,
// query strings, headers, identities supplied by the client or Error objects.
export function createSecurityAudit(now = () => performance.now()) {
  const admit = createLoginAttemptLimit(30, now);
  return (path: string, method: string, status: number, requestId: string) => {
    const normalized = path.toLowerCase();
    const category = normalized.startsWith('/api/v1/auth/')
      ? 'authentication'
      : !['GET', 'HEAD', 'OPTIONS'].includes(method) &&
          /\/(?:members|access-grants|invitations)(?:\/|$)/.test(normalized)
        ? 'authority'
        : [401, 403, 429].includes(status)
          ? 'denied'
          : undefined;
    if (category && admit(category) === undefined)
      logger.info({ event: 'security.http', category, status, requestId }, 'Security HTTP outcome');
  };
}
