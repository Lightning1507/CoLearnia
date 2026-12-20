import pino from 'pino';
import type { DestinationStream } from 'pino';

const ids = new Set([
  'requestId',
  'traceRequestId',
  'operationRequestId',
  'actorUserId',
  'workspaceId',
]);
const counters = new Set(['registry', 'sessions', 'coordination']);
const counterNames = new Set([
  'rooms',
  'ownerships',
  'intents',
  'pendingRouters',
  'creatingRooms',
  'pendingOwnerships',
  'queued',
  'revocations',
  'endRecords',
  'uncertainRooms',
  'ended',
  'operations',
  'keys',
  'pending',
  'completed',
  'rejected',
  'waitMs',
  'holdMs',
  'workspaceVisits',
  'workspaceRejected',
  'workspaceWaitMs',
  'workspaceHoldMs',
]);
function numericMetadata(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, item]) =>
        (counterNames.has(key) && typeof item === 'number' && Number.isFinite(item)) ||
        (key === 'state' &&
          typeof item === 'string' &&
          ['COLD', 'RUNNING', 'READY', 'FAILED'].includes(item)),
    ),
  );
}

// Allow metadata, rather than trying to enumerate every nested credential name.
// Never pass user input as the message string: messages are static source literals.
export function safeLogFields(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || input instanceof Error) return {};
  return Object.fromEntries(
    Object.entries(input).flatMap<[string, unknown]>(([key, value]) => {
      if (
        ids.has(key) &&
        typeof value === 'string' &&
        /^(?:[a-f\d]{24}|[a-f\d-]{36})$/i.test(value)
      )
        return [[key, value]];
      if (counters.has(key)) return [[key, numericMetadata(value)]];
      if (key === 'issues' && Array.isArray(value))
        return [
          [
            key,
            value.slice(0, 128).map((issue: unknown) => {
              if (!issue || typeof issue !== 'object') return {};
              return Object.fromEntries(
                Object.entries(issue).filter(
                  ([k, v]) =>
                    ['collection', 'index', 'code'].includes(k) &&
                    typeof v === 'string' &&
                    /^[a-zA-Z_][\w.]{0,95}$/.test(v),
                ),
              );
            }),
          ],
        ];
      if (
        ['code', 'stage', 'event', 'category'].includes(key) &&
        typeof value === 'string' &&
        /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(value)
      )
        return [[key, value]];
      if (
        ['port', 'status', 'count'].includes(key) &&
        typeof value === 'number' &&
        Number.isFinite(value)
      )
        return [[key, value]];
      if (key === 'committed' && typeof value === 'boolean') return [[key, value]];
      if (key === 'host' && typeof value === 'string' && /^[\w.:[\]-]{1,253}$/.test(value))
        return [[key, value]];
      return [];
    }),
  );
}

export function createSafeLogger(level: string, destination?: DestinationStream) {
  const options: pino.LoggerOptions = {
    level,
    hooks: {
      logMethod(args, method) {
        if (typeof args[0] === 'string') method.call(this, args[0]);
        else
          method.call(
            this,
            safeLogFields(args[0]),
            typeof args[1] === 'string' ? args[1] : 'Structured event',
          );
      },
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
export const logger = createSafeLogger(process.env.NODE_ENV === 'test' ? 'silent' : 'info');
