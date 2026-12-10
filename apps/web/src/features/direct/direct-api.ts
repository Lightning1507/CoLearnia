import {
  apiErrorSchema,
  directConversationListResponseSchema,
  directConversationOpenResponseSchema,
  directHistoryResponseSchema,
  directMessageSendResponseSchema,
  directMessageSendBodySchema,
  directSubscribeAckSchema,
} from '@colearnia/contracts';
import type { DirectMessageScope, DirectMessageSendBody } from '@colearnia/contracts';
import type { Socket } from 'socket.io-client';
export class DirectApiError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message);
  }
}
export function createDirectApi(
  csrf: string,
  base = import.meta.env.VITE_API_BASE_URL ?? '/api/v1',
  fetcher = fetch,
) {
  async function request(path: string, signal: AbortSignal, payload?: object) {
    const response = await fetcher(base + '/workspaces/' + path, {
      credentials: 'include',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      method: payload ? 'POST' : 'GET',
      ...(payload && {
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify(payload),
      }),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = apiErrorSchema.safeParse(body);
      throw new DirectApiError(
        error.success
          ? error.data.error.code
          : ({ 401: 'AUTH_REQUIRED', 403: 'FORBIDDEN', 404: 'NOT_FOUND' }[response.status] ??
              'DEPENDENCY_UNAVAILABLE'),
      );
    }
    return body;
  }
  const path = (s: DirectMessageScope) =>
    `${encodeURIComponent(s.workspaceId)}/direct-conversations/${encodeURIComponent(s.conversationId)}`;
  return {
    async list(workspaceId: string, before: string | null, signal: AbortSignal) {
      const data = directConversationListResponseSchema.parse(
        await request(
          `${workspaceId}/direct-conversations${before ? '?before=' + before : ''}`,
          signal,
        ),
      ).data;
      if (data.conversations.some((c) => c.workspaceId !== workspaceId))
        throw new DirectApiError('CONFLICT');
      return data;
    },
    async open(workspaceId: string, recipientId: string, signal: AbortSignal) {
      const data = directConversationOpenResponseSchema.parse(
        await request(`${workspaceId}/direct-conversations`, signal, { recipientId }),
      ).data;
      if (data.workspaceId !== workspaceId || data.recipientId !== recipientId)
        throw new DirectApiError('CONFLICT');
      return data;
    },
    async history(scope: DirectMessageScope, query: object, signal: AbortSignal) {
      const params = new URLSearchParams(
        Object.entries(query)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [k, String(v)]),
      );
      const data = directHistoryResponseSchema.parse(
        await request(path(scope) + '/messages?' + params, signal),
      ).data;
      if (
        data.messages.some(
          (m) => m.workspaceId !== scope.workspaceId || m.conversationId !== scope.conversationId,
        )
      )
        throw new DirectApiError('CONFLICT');
      return data;
    },
    async send(scope: DirectMessageScope, payload: DirectMessageSendBody, signal: AbortSignal) {
      const data = directMessageSendResponseSchema.parse(
        await request(
          path(scope) + '/messages',
          signal,
          directMessageSendBodySchema.parse(payload),
        ),
      ).data.message;
      if (data.workspaceId !== scope.workspaceId || data.conversationId !== scope.conversationId)
        throw new DirectApiError('CONFLICT');
      return data;
    },
    attach(socket: Socket, scope: DirectMessageScope) {
      const unsubscribe = (subscriptionId: string) => {
        if (socket.connected)
          socket.emit(
            'dm.unsubscribe',
            { requestId: crypto.randomUUID(), payload: { subscriptionId } },
            () => {},
          );
      };
      return {
        listen(
          message: (v: unknown) => void,
          invalid: (v: unknown) => void,
          disconnected: () => void,
        ) {
          socket.on('dm.message.created', message);
          socket.on('dm.invalidated', invalid);
          socket.on('disconnect', disconnected);
          return () => {
            socket.off('dm.message.created', message);
            socket.off('dm.invalidated', invalid);
            socket.off('disconnect', disconnected);
          };
        },
        subscribe(signal: AbortSignal): Promise<unknown> {
          return new Promise((resolve, reject) => {
            signal.throwIfAborted();
            const abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            if (!socket.connected) {
              signal.removeEventListener('abort', abort);
              reject(new DirectApiError('DEPENDENCY_UNAVAILABLE'));
              return;
            }
            socket
              .timeout(8000)
              .emit(
                'dm.subscribe',
                { requestId: crypto.randomUUID(), payload: scope },
                (error: Error | null, body: unknown) => {
                  signal.removeEventListener('abort', abort);
                  if (signal.aborted) {
                    const ack = directSubscribeAckSchema.safeParse(body);
                    if (ack.success && 'data' in ack.data)
                      unsubscribe(ack.data.data.subscriptionId);
                    return;
                  }
                  if (error) reject(error);
                  else resolve(body);
                },
              );
          });
        },
        unsubscribe,
        history: (query: object, signal: AbortSignal) => this.history(scope, query, signal),
      };
    },
  };
}
