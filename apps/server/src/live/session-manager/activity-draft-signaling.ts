import { randomUUID } from 'node:crypto';
import {
  activityDraftGetInputSchema,
  activityDraftSaveInputSchema,
  requestIdSchema,
  sessionControlBudget,
} from '@colearnia/contracts';
import type { AuthenticatedContext } from '@colearnia/contracts';
import { CoordinationError } from '../../lib/operation-coordinator.js';
import { MainJoinError } from './main-join-registry.js';
import type { createMainJoinRegistry } from './main-join-registry.js';

type Event = 'activity.draft.save' | 'activity.draft.get';
type Socket = {
  id: string;
  connected: boolean;
  on(event: Event, listener: (raw: unknown, ack?: (value: unknown) => void) => void): unknown;
};
export function attachActivityDraftSocket(
  registry: Pick<
    ReturnType<typeof createMainJoinRegistry>,
    'saveActivityDraft' | 'getActivityDraft'
  >,
  socket: Socket,
  readAuth: () => AuthenticatedContext | null,
  ready: () => boolean,
) {
  for (const event of ['activity.draft.save', 'activity.draft.get'] as const) {
    socket.on(event, (raw, ack) => {
      if (typeof ack !== 'function') return;
      const requestId =
        requestIdSchema.safeParse(
          raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined,
        ).data ?? randomUUID();
      const fail = (code: string) =>
        ack({ requestId, error: { code, message: 'Không thể xử lý bản chia nhóm.' } });
      let bytes: number;
      try {
        bytes = Buffer.byteLength(JSON.stringify(raw) ?? 'null');
      } catch {
        return fail('VALIDATION_ERROR');
      }
      if (bytes > sessionControlBudget.maxControlBytes) return fail('PAYLOAD_TOO_LARGE');
      const parsed = (
        event === 'activity.draft.save' ? activityDraftSaveInputSchema : activityDraftGetInputSchema
      ).safeParse(raw);
      if (!parsed.success) return fail('VALIDATION_ERROR');
      const auth = readAuth();
      if (!auth || !socket.connected) return fail('AUTH_REQUIRED');
      if (!ready()) return fail('DEPENDENCY_UNAVAILABLE');
      const binding = { auth, socketId: socket.id, isConnected: () => socket.connected };
      void (
        event === 'activity.draft.save'
          ? registry.saveActivityDraft(binding, parsed.data)
          : registry.getActivityDraft(binding, parsed.data)
      ).then(ack, (error: unknown) =>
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
