import { randomUUID } from 'node:crypto';
import {
  requestIdSchema,
  sessionControlBudget,
  discussionCreateInputSchema,
  discussionGroupInputSchema,
  discussionCloseAllInputSchema,
  sessionEligibilityInputSchema,
} from '@colearnia/contracts';
import type { AuthenticatedContext } from '@colearnia/contracts';
import { CoordinationError } from '../../lib/operation-coordinator.js';
import { MainJoinError } from './main-join-registry.js';
import type { createMainJoinRegistry } from './main-join-registry.js';

const commands = {
  'discussion.create': 'create',
  'discussion.join': 'join',
  'discussion.leave': 'leave',
  'discussion.close': 'close',
  'discussion.closeAll': 'closeAll',
} as const;
type Event = keyof typeof commands | 'session.eligibility';
type SocketPort = {
  id: string;
  connected: boolean;
  on(event: Event, listener: (raw: unknown, ack?: (reply: unknown) => void) => void): unknown;
};

export function attachDiscussionSocket(
  registry: Pick<ReturnType<typeof createMainJoinRegistry>, 'discussion' | 'eligibility'>,
  socket: SocketPort,
  readAuth: () => AuthenticatedContext | null,
  ready: () => boolean,
) {
  for (const event of [...Object.keys(commands), 'session.eligibility'] as Event[]) {
    socket.on(event, (raw, ack) => {
      if (typeof ack !== 'function') return;
      const candidate =
        raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined;
      const requestId = requestIdSchema.safeParse(candidate).data ?? randomUUID();
      const fail = (code: string) =>
        ack({ requestId, error: { code, message: 'Không thể xử lý yêu cầu nhóm học.' } });
      let size: number;
      try {
        size = Buffer.byteLength(JSON.stringify(raw) ?? 'null');
      } catch {
        return fail('VALIDATION_ERROR');
      }
      if (size > sessionControlBudget.maxControlBytes) return fail('PAYLOAD_TOO_LARGE');
      const schema =
        event === 'session.eligibility'
          ? sessionEligibilityInputSchema
          : event === 'discussion.create'
            ? discussionCreateInputSchema
            : event === 'discussion.closeAll'
              ? discussionCloseAllInputSchema
              : discussionGroupInputSchema;
      const parsed = schema.safeParse(raw);
      if (!parsed.success) return fail('VALIDATION_ERROR');
      const auth = readAuth();
      if (!auth || !socket.connected) return fail('AUTH_REQUIRED');
      if (!ready()) return fail('DEPENDENCY_UNAVAILABLE');
      const binding = { auth, socketId: socket.id, isConnected: () => socket.connected };
      const task =
        event === 'session.eligibility'
          ? registry.eligibility(binding, parsed.data)
          : registry.discussion(binding, commands[event], parsed.data);
      void task.then(ack, (error: unknown) =>
        fail(
          error instanceof MainJoinError
            ? error.code
            : error instanceof CoordinationError
              ? 'SERVER_BUSY'
              : 'DEPENDENCY_UNAVAILABLE',
        ),
      );
    });
  }
}
