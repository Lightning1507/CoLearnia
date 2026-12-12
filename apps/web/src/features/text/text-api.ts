import {
  apiErrorSchema,
  textConversationSubscribeAckSchema,
  textMessageSendBodySchema,
  textMessageSendResponseSchema,
  textSenderNamesHeader,
  textAttachmentsHeader,
  textThreadReplyCountsResponseSchema,
  textThreadReplyCountsQuerySchema,
} from '@colearnia/contracts';
import type { TextMessageSendBody } from '@colearnia/contracts';
import type { Socket } from 'socket.io-client';
import type { TextSyncPort } from './text-sync';

export class TextApiError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message);
  }
}

export function createTextApi(
  socket: Socket,
  channelId: string,
  csrfToken: string,
  base = '/api/v1',
  fetcher: typeof fetch = fetch,
  rootMessageId: string | null = null,
) {
  async function request(
    path: string,
    signal: AbortSignal,
    payload?: TextMessageSendBody | { rootMessageIds: string[] },
  ): Promise<unknown> {
    const round = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
    const delays = [100, 250, 500];
    for (let attempt = 0; ; attempt++) {
      round.throwIfAborted();
      try {
        return await requestOnce(path, round, payload);
      } catch (error) {
        if (
          (payload && !('rootMessageIds' in payload)) ||
          !(error instanceof TextApiError) ||
          error.code !== 'SERVER_BUSY' ||
          attempt >= delays.length
        )
          throw error;
        await new Promise<void>((resolve, reject) => {
          round.throwIfAborted();
          const abort = () => {
            clearTimeout(timer);
            reject(round.reason);
          };
          const timer = setTimeout(() => {
            round.removeEventListener('abort', abort);
            resolve();
          }, delays[attempt]);
          round.addEventListener('abort', abort, { once: true });
        });
      }
    }
  }
  async function requestOnce(
    path: string,
    signal: AbortSignal,
    payload?: TextMessageSendBody | { rootMessageIds: string[] },
  ) {
    const response = await fetcher(`${base}/channels/${encodeURIComponent(channelId)}/${path}`, {
      method: payload ? 'POST' : 'GET',
      credentials: 'include',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: {
        [textSenderNamesHeader]: '1',
        [textAttachmentsHeader]: '1',
        ...(payload && { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }),
      },
      ...(payload && {
        body: JSON.stringify(
          'rootMessageIds' in payload
            ? textThreadReplyCountsQuerySchema.parse(payload)
            : textMessageSendBodySchema.parse(payload),
        ),
      }),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = apiErrorSchema.safeParse(body);
      const denial: Record<number, string> = {
        401: 'AUTH_REQUIRED',
        403: 'FORBIDDEN',
        404: 'NOT_FOUND',
      };
      throw new TextApiError(
        error.success
          ? error.data.error.code
          : (denial[response.status] ?? 'DEPENDENCY_UNAVAILABLE'),
        error.success ? error.data.error.message : undefined,
      );
    }
    return body;
  }

  const sync: TextSyncPort = {
    listen(message, invalidated, disconnected) {
      socket.on('message.created', message);
      socket.on('conversation.invalidated', invalidated);
      socket.on('disconnect', disconnected);
      return () => {
        socket.off('message.created', message);
        socket.off('conversation.invalidated', invalidated);
        socket.off('disconnect', disconnected);
      };
    },
    subscribe(payload, signal) {
      return new Promise<unknown>((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (!socket.connected) {
          signal.removeEventListener('abort', abort);
          reject(new TextApiError('DEPENDENCY_UNAVAILABLE'));
          return;
        }
        socket.timeout(8000).emit(
          'conversation.subscribe',
          {
            requestId: crypto.randomUUID(),
            payload,
          },
          (error: Error | null, body: unknown) => {
            signal.removeEventListener('abort', abort);
            if (signal.aborted) {
              const ack = textConversationSubscribeAckSchema.safeParse(body);
              if (ack.success && 'data' in ack.data) sync.unsubscribe(ack.data.data.subscriptionId);
              return;
            }
            if (error) reject(error);
            else resolve(body);
          },
        );
      });
    },
    history(target, query, signal) {
      if (target !== channelId) throw new TextApiError('FORBIDDEN');
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query))
        if (value !== undefined) params.set(key, String(value));
      return request(
        (rootMessageId ? `messages/${encodeURIComponent(rootMessageId)}/replies` : 'messages') +
          '?' +
          params.toString(),
        signal,
      );
    },
    unsubscribe(subscriptionId) {
      if (socket.connected)
        socket.emit(
          'conversation.unsubscribe',
          {
            requestId: crypto.randomUUID(),
            payload: { subscriptionId },
          },
          () => {},
        );
    },
  };
  sync.listenCounts = (receive: (event: unknown) => void) => {
    socket.on('thread.reply-count.updated', receive);
    return () => {
      socket.off('thread.reply-count.updated', receive);
    };
  };
  sync.counts = async (ids: string[], signal: AbortSignal) => {
    const data = textThreadReplyCountsResponseSchema.parse(
      await request('thread-reply-counts', signal, { rootMessageIds: ids }),
    ).data;
    if (
      data.channelId !== channelId ||
      data.counts.length !== ids.length ||
      data.counts.some((c) => !ids.includes(c.rootMessageId))
    )
      throw new TextApiError('CONFLICT');
    return data;
  };
  return {
    sync,
    async send(payload: TextMessageSendBody, signal: AbortSignal) {
      if ((payload.rootMessageId ?? null) !== rootMessageId) throw new TextApiError('CONFLICT');
      const body = await request('messages', signal, payload);
      const message = textMessageSendResponseSchema.parse(body).data.message;
      if (message.channelId !== channelId || message.rootMessageId !== rootMessageId)
        throw new TextApiError('CONFLICT');
      return message;
    },
  };
}
