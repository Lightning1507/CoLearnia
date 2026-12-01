import { randomUUID } from 'node:crypto';
import {
  activityStartInputSchema,
  activityCancelInputSchema,
  activityMembershipInputSchema,
  requestIdSchema,
  sessionControlBudget,
} from '@colearnia/contracts';
import type { AuthenticatedContext } from '@colearnia/contracts';
import { CoordinationError } from '../../lib/operation-coordinator.js';
import { MainJoinError } from './main-join-registry.js';
import type { createMainJoinRegistry } from './main-join-registry.js';
const commands = {
  'activity.start': 'start',
  'activity.cancel': 'cancel',
  'activity.join': 'join',
  'activity.leave': 'leave',
} as const;
type SocketPort = {
  id: string;
  connected: boolean;
  on(
    event: keyof typeof commands,
    listener: (raw: unknown, ack?: (value: unknown) => void) => void,
  ): unknown;
};
export function attachActivitySocket(
  registry: Pick<ReturnType<typeof createMainJoinRegistry>, 'activity'>,
  socket: SocketPort,
  readAuth: () => AuthenticatedContext | null,
  ready: () => boolean,
) {
  for (const event of Object.keys(commands) as (keyof typeof commands)[])
    socket.on(event, (raw, ack) => {
      if (typeof ack !== 'function') return;
      const requestId =
        requestIdSchema.safeParse(
          raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined,
        ).data ?? randomUUID();
      const fail = (code: string) =>
        ack({
          requestId,
          error: {
            code,
            message: 'Không thể xử lý hoạt động nhóm. Vui lòng đồng bộ lại cuộc gọi.',
          },
        });
      try {
        if (Buffer.byteLength(JSON.stringify(raw) ?? 'null') > sessionControlBudget.maxControlBytes)
          return fail('PAYLOAD_TOO_LARGE');
      } catch {
        return fail('VALIDATION_ERROR');
      }
      const input = (
        event === 'activity.start'
          ? activityStartInputSchema
          : event === 'activity.cancel'
            ? activityCancelInputSchema
            : activityMembershipInputSchema
      ).safeParse(raw);
      if (!input.success) return fail('VALIDATION_ERROR');
      const auth = readAuth();
      if (!auth || !socket.connected) return fail('AUTH_REQUIRED');
      if (!ready()) return fail('DEPENDENCY_UNAVAILABLE');
      void registry
        .activity(
          { auth, socketId: socket.id, isConnected: () => socket.connected },
          commands[event],
          input.data,
        )
        .then(ack, (error: unknown) =>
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
