import { randomUUID } from 'node:crypto';
import { requestIdSchema, sessionControlBudget } from '@colearnia/contracts';
import type { AuthenticatedContext } from '@colearnia/contracts';
import { CoordinationError } from '../../lib/operation-coordinator.js';
import { MainJoinError } from './main-join-registry.js';
import type { createMainJoinRegistry } from './main-join-registry.js';
import { hostControlSchemas } from './host-controls.js';

const commands = {
  'host.help.enter': 'help.enter',
  'host.help.leave': 'help.leave',
  'announcement.start': 'announcement.start',
  'announcement.stop': 'announcement.stop',
} as const;
type SocketPort = {
  id: string;
  connected: boolean;
  on(
    event: keyof typeof commands,
    listener: (raw: unknown, ack?: (value: unknown) => void) => void,
  ): unknown;
};
export function attachHostControlsSocket(
  registry: Pick<ReturnType<typeof createMainJoinRegistry>, 'hostControl'>,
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
        ack({ requestId, error: { code, message: 'Không thể thay đổi phạm vi điều hành.' } });
      try {
        if (Buffer.byteLength(JSON.stringify(raw) ?? 'null') > sessionControlBudget.maxControlBytes)
          return fail('PAYLOAD_TOO_LARGE');
      } catch {
        return fail('VALIDATION_ERROR');
      }
      const input = hostControlSchemas[commands[event]].safeParse(raw);
      if (!input.success) return fail('VALIDATION_ERROR');
      const auth = readAuth();
      if (!auth || !socket.connected) return fail('AUTH_REQUIRED');
      if (!ready()) return fail('DEPENDENCY_UNAVAILABLE');
      void registry
        .hostControl(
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
