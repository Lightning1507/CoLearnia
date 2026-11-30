import { randomUUID } from 'node:crypto';
import {
  hostTransferInputSchema,
  requestIdSchema,
  sessionControlBudget,
} from '@colearnia/contracts';
import type { AuthenticatedContext } from '@colearnia/contracts';
import { CoordinationError } from '../../lib/operation-coordinator.js';
import { MainJoinError } from './main-join-registry.js';
import type { createMainJoinRegistry } from './main-join-registry.js';

type SocketPort = {
  id: string;
  connected: boolean;
  on(
    event: 'host.transfer',
    listener: (raw: unknown, ack?: (reply: unknown) => void) => void,
  ): unknown;
};

export function attachHostTransferSocket(
  registry: Pick<ReturnType<typeof createMainJoinRegistry>, 'transferHost'>,
  socket: SocketPort,
  readAuth: () => AuthenticatedContext | null,
  ready: () => boolean,
) {
  socket.on('host.transfer', (raw, ack) => {
    if (typeof ack !== 'function') return;
    const candidate =
      raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined;
    const requestId = requestIdSchema.safeParse(candidate).data ?? randomUUID();
    const fail = (code: string) =>
      ack({ requestId, error: { code, message: 'Không thể chuyển quyền host.' } });
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(raw) ?? 'null');
    } catch {
      return fail('VALIDATION_ERROR');
    }
    if (size > sessionControlBudget.maxControlBytes) return fail('PAYLOAD_TOO_LARGE');
    const parsed = hostTransferInputSchema.safeParse(raw);
    if (!parsed.success) return fail('VALIDATION_ERROR');
    const auth = readAuth();
    if (!auth || !socket.connected) return fail('AUTH_REQUIRED');
    if (!ready()) return fail('DEPENDENCY_UNAVAILABLE');
    void registry
      .transferHost({ auth, socketId: socket.id, isConnected: () => socket.connected }, parsed.data)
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
