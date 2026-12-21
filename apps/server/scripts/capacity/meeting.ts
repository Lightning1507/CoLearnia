import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import type { Socket } from 'socket.io-client';
import {
  sessionJoinTicketResponseSchema,
  sessionJoinAckSchema,
  sessionSnapshotPartSchema,
  sessionProjectionEventSchema,
  sessionEndAckSchema,
  sessionLeaveAckSchema,
  meetingChatSendAckSchema,
  meetingChatEventSchema,
  meetingChatInboxAckSchema,
  meetingChatHistoryAckSchema,
} from '@colearnia/contracts';
import { Types } from 'mongoose';
import {
  ackData,
  command,
  httpRequest,
  CapacityRequestError,
  Deliveries,
  measured,
} from './client.js';
import type { CapacityFixture } from './fixture.js';
import type { Measurements } from './measure.js';
import type { MessageIntegrity } from './message-integrity.js';

export async function prepareMeeting(
  f: CapacityFixture,
  origin: string,
  sockets: Socket[],
  metrics: Measurements,
  deliveries: Deliveries,
  messageChars: number,
  integrity: MessageIntegrity,
) {
  const states: {
    sessionId: string;
    epoch: string;
    callGeneration: number;
    audienceEpoch: number;
    participantId: string;
  }[] = [];
  let revision = 0,
    invalidEvents = 0;
  const handlers: { socket: Socket; event: string; fn: (raw: unknown) => void }[] = [];
  const listen = (socket: Socket, event: string, fn: (raw: unknown) => void) => {
    socket.on(event, fn);
    handlers.push({ socket, event, fn });
  };
  try {
    for (let i = 0; i < sockets.length; i++) {
      const socket = sockets[i]!;
      let snapshotEpoch: number | undefined;
      listen(socket, 'session.snapshot', (raw) => {
        const part = sessionSnapshotPartSchema.safeParse(raw);
        if (!part.success) {
          invalidEvents++;
          return;
        }
        snapshotEpoch = part.data.audienceEpoch;
        revision = Math.max(revision, part.data.policyRevision);
      });
      listen(socket, 'session.changed', (raw) => {
        const event = sessionProjectionEventSchema.safeParse(raw);
        if (!event.success) {
          invalidEvents++;
          return;
        }
        revision = Math.max(revision, event.data.policyRevision);
      });
      const ticket = sessionJoinTicketResponseSchema.parse(
        (
          await httpRequest(
            origin,
            '/api/v1/channels/' + f.liveChannelId + '/live-session/join',
            f.actors[i],
            { requestId: randomUUID() },
          )
        ).json,
      ).data;
      const joined = ackData(
        sessionJoinAckSchema.parse(
          await command(socket, 'session.join', { requestId: randomUUID(), ticket: ticket.ticket }),
        ),
      ).result;
      const until = performance.now() + 3000;
      while (snapshotEpoch === undefined && performance.now() < until) await delay(10);
      if (snapshotEpoch === undefined) throw new CapacityRequestError('MEETING_SNAPSHOT_TIMEOUT');
      states.push({
        sessionId: ticket.sessionId,
        epoch: ticket.epoch,
        callGeneration: joined.callGeneration,
        audienceEpoch: snapshotEpoch,
        participantId: joined.participantId,
      });
      listen(socket, 'meeting.chat.message', (raw) => {
        const parsed = meetingChatEventSchema.safeParse(raw);
        if (!parsed.success || !parsed.data.message.clientMessageId) {
          invalidEvents++;
          return;
        }
        const event = parsed.data,
          own = states[i]!;
        const allowed =
          event.sessionId === own.sessionId &&
          event.epoch === own.epoch &&
          event.callGeneration === own.callGeneration &&
          event.scope.type === 'MAIN' &&
          (event.destination === 'EVERYONE' || (event.destination === 'HOST' && i === 0));
        if (
          integrity.observe(event.message, 'event', {
            sessionId: event.sessionId,
            destination: event.destination,
          })
        )
          deliveries.receive(event.message.clientMessageId!, i, allowed);
      });
    }
  } catch (error) {
    for (const entry of handlers) entry.socket.off(entry.event, entry.fn);
    throw error; // Owned server cleanup terminates partially joined fixture sessions.
  }
  const context = (i: number) => {
    const state = states[i]!;
    return {
      sessionId: state.sessionId,
      epoch: state.epoch,
      callGeneration: state.callGeneration,
      scope: { type: 'MAIN' as const },
      audienceEpoch: state.audienceEpoch,
      expectedPolicyRevision: revision,
      requestId: randomUUID(),
      receiptVersion: 2 as const,
    };
  };
  const intend = (sender: number, id: string, text: string, host = false) => {
    const scope = { sessionId: states[sender]!.sessionId, destination: host ? 'HOST' : 'EVERYONE' };
    const body = { clientMessageId: id, senderId: f.actors[sender]!.id, text };
    integrity.expect(
      id,
      { ...body, ...scope },
      {
        ...body,
        sessionId: scope.sessionId,
        workspaceId: f.workspaceId,
        channelId: f.liveChannelId,
        rootMessageId: null,
        kind: host ? 'HOST_PRIVATE' : 'SESSION',
        pairKey: host ? [f.actors[0]!.id, f.actors[sender]!.id].sort().join(':') : null,
      },
      false,
    );
    return scope;
  };
  return {
    invalidEvents: () => invalidEvents,
    async everyone(index: number, scheduledAt: number) {
      const sender = Math.floor(index / 9) % sockets.length,
        clientMessageId = randomUUID();
      const scope = intend(sender, clientMessageId, 'm'.repeat(messageChars));
      const done = deliveries.expect(
        clientMessageId,
        'meetingDelivery',
        sockets.map((_, i) => i).filter((i) => i !== sender),
        scheduledAt,
      );
      await measured(
        metrics,
        'meetingEveryone',
        async () => {
          const result = ackData(
            meetingChatSendAckSchema.parse(
              await command(sockets[sender]!, 'meeting.chat.send', {
                ...context(sender),
                clientMessageId,
                text: 'm'.repeat(messageChars),
                destination: { type: 'EVERYONE' },
              }),
            ),
          );
          integrity.acknowledge(clientMessageId, result.message, scope);
        },
        scheduledAt,
      );
      await done;
    },
    async hostPollProbe(probes: Measurements) {
      const clientMessageId = randomUUID(),
        start = performance.now();
      const scope = intend(1, clientMessageId, 'Synthetic host-only', true);
      // Match the existing UI fallback interval; this is an API-client probe, not a UI benchmark.
      const result = ackData(
        meetingChatSendAckSchema.parse(
          await command(sockets[1]!, 'meeting.chat.send', {
            ...context(1),
            clientMessageId,
            text: 'Synthetic host-only',
            destination: { type: 'HOST', participantId: states[0]!.participantId },
          }),
        ),
      );
      integrity.acknowledge(clientMessageId, result.message, scope);
      await delay(4000);
      await measured(
        probes,
        'meetingHostDelivery',
        async () => {
          const inbox = ackData(
            meetingChatInboxAckSchema.parse(
              await command(sockets[0]!, 'meeting.chat.inbox', context(0)),
            ),
          );
          const conversation = inbox.conversations.find(
            (item) => item.partnerId === f.actors[1]!.id,
          );
          if (!conversation) throw new CapacityRequestError('HOST_INBOX_MISSING');
          const history = ackData(
            meetingChatHistoryAckSchema.parse(
              await command(sockets[0]!, 'meeting.chat.history', {
                ...context(0),
                conversationId: conversation.id,
              }),
            ),
          );
          const message = history.messages.find((row) => row.clientMessageId === clientMessageId);
          if (!message) throw new CapacityRequestError('HOST_HISTORY_MISSING');
          if (!integrity.observe(message, 'history', scope))
            throw new CapacityRequestError('MESSAGE_HISTORY_MISMATCH');
        },
        start,
      );
    },
    async leave() {
      async function refresh(index: number) {
        const requestId = randomUUID();
        const parts = new Set<number>();
        let finish!: () => void;
        const done = new Promise<void>((yes) => {
          finish = yes;
        });
        const receive = (raw: unknown) => {
          const parsed = sessionSnapshotPartSchema.safeParse(raw);
          if (parsed.success && parsed.data.requestId === requestId) {
            parts.add(parsed.data.partIndex);
            if (parts.size === parsed.data.partCount) finish();
          }
        };
        const socket = sockets[index]!,
          own = states[index]!;
        socket.on('session.snapshot', receive);
        let timer: NodeJS.Timeout | undefined;
        try {
          await command(socket, 'session.resync', {
            requestId,
            sessionId: own.sessionId,
            epoch: own.epoch,
            callGeneration: own.callGeneration,
            payload: {},
          });
          await Promise.race([
            done,
            new Promise<never>((_, no) => {
              timer = setTimeout(() => no(new CapacityRequestError('RESYNC_TIMEOUT')), 3000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
          socket.off('session.snapshot', receive);
        }
      }
      for (let i = sockets.length - 1; i > 0; i--) {
        await refresh(i);
        const {
          scope: _scope,
          audienceEpoch: _audience,
          receiptVersion: _version,
          ...input
        } = context(i);
        void _scope;
        void _audience;
        void _version;
        ackData(sessionLeaveAckSchema.parse(await command(sockets[i]!, 'session.leave', input)));
      }
      await refresh(0);
      const host = states[0]!;
      const end = ackData(
        sessionEndAckSchema.parse(
          await command(sockets[0]!, 'session.end', {
            requestId: randomUUID(),
            sessionId: host.sessionId,
            epoch: host.epoch,
            callGeneration: host.callGeneration,
            expectedPolicyRevision: revision,
            action: 'HOST_LEAVE',
          }),
        ),
      );
      // Read ACK status independently from cleanupPending; then confirm durable end.
      const until = performance.now() + 5000;
      let ended = false;
      while (performance.now() < until) {
        const row = await f.database.connection
          .db!.collection('liveSessions')
          .findOne({ _id: new Types.ObjectId(host.sessionId) }, { maxTimeMS: 1000 });
        if (row?.status === 'ENDED') {
          ended = true;
          break;
        }
        await delay(50);
      }
      for (const entry of handlers) entry.socket.off(entry.event, entry.fn);
      return {
        ackStatus: end.status,
        cleanupPending: end.result.cleanupPending,
        durableEnded: ended,
      };
    },
  };
}
