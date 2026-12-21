import { MessageIntegrity } from './message-integrity.js';
import { Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { accountWorkspaceProbes } from './probes.js';
import { prepareMeeting } from './meeting.js';
import { directConsumer } from './direct-consumer.js';
import { textConsumer, textSubscriptionCommands } from './text-consumer.js';
import type { Socket } from 'socket.io-client';
import {
  authenticatedResponseSchema,
  directConversationOpenResponseSchema,
  directMessageCreatedEventSchema,
  directMessageSendAckSchema,
  directMessageSendResponseSchema,
  directHistoryResponseSchema,
  textMessageCreatedEventSchema,
  textMessageSendAckSchema,
  textMessageSendResponseSchema,
  textMessageHistoryResponseSchema,
} from '@colearnia/contracts';
import { authCookie } from '../../src/auth/session-credentials.js';
import { csrfCookie } from '../../src/auth/csrf.js';
import type { CapacityFixture } from './fixture.js';
import type { CapacityConfig } from './config.js';
import { Measurements, runArrivals } from './measure.js';
import {
  apiData,
  ackData,
  CapacityRequestError,
  httpRequest,
  socketConnect,
  command,
  envelope,
  measured,
  Deliveries,
  errorCode,
} from './client.js';

export class CapacityWorkloadError extends CapacityRequestError {
  constructor(
    code: string,
    readonly snapshot: {
      workload: ReturnType<Measurements['summary']>;
      probes: ReturnType<Measurements['summary']>;
      phase: string;
      disconnects: { actor: number; afterMs: number; reason: string }[];
      arrival?: Awaited<ReturnType<typeof runArrivals>>;
      invariants?: Record<string, number | boolean>;
      databaseRead?: Record<string, number | undefined>;
      directRecovery?: ReturnType<typeof directConsumer>['stats'][];
      textRecovery?: ReturnType<typeof textConsumer>['stats'][];
    },
  ) {
    super(code);
  }
}
export async function runControl(
  f: CapacityFixture,
  origin: string,
  config: CapacityConfig,
  signal: AbortSignal,
) {
  const metrics = new Measurements(),
    probes = new Measurements(),
    deliveries = new Deliveries(metrics),
    integrity = new MessageIntegrity();
  const sockets: Socket[] = [];
  const directConsumers: ReturnType<typeof directConsumer>[] = [];
  const textConsumers: ReturnType<typeof textConsumer>[] = [];
  const began = performance.now();
  const disconnects: { actor: number; afterMs: number; reason: string }[] = [];
  let tearingDown = false;
  let arrival: Awaited<ReturnType<typeof runArrivals>> | undefined;
  const actors = f.actors.slice(0, config.users),
    outsider = f.actors.at(-1)!;
  let phase = 'SETUP';
  let protocolErrors = 0,
    negativeFailures = 0,
    replayFailures = 0;
  let durableChecks: Record<string, number | boolean> = {};
  let databaseRead: Record<string, number | undefined> | undefined;
  let meetingInvalidEvents = () => 0;
  const invariants = () => ({
    ...durableChecks,
    messagePayloadMismatches: integrity.mismatches,
    duplicateEvents: deliveries.duplicateEvents,
    missingDeliveryEvents: deliveries.missingEvents,
    forbiddenEvents: deliveries.forbiddenEvents,
    protocolErrors:
      protocolErrors +
      meetingInvalidEvents() +
      textConsumers.reduce((n, c) => n + c.stats.protocolErrors, 0) +
      directConsumers.reduce((n, c) => n + c.stats.protocolErrors, 0),
    textRecoveryFailures: textConsumers.reduce((n, c) => n + c.stats.recoveryFailures, 0),
    directRecoveryFailures: directConsumers.reduce((n, c) => n + c.stats.recoveryFailures, 0),
    negativeFailures,
    replayFailures,
  });
  const probe = async (operation: string, work: () => Promise<unknown>, codes: string[]) => {
    const start = performance.now();
    try {
      await work();
      negativeFailures++;
      probes.record(operation, performance.now() - start, 'error', 'UNEXPECTED_ALLOW');
    } catch (error) {
      const code = errorCode(error);
      if (!codes.includes(code)) negativeFailures++;
      probes.record(
        operation,
        performance.now() - start,
        codes.includes(code) ? 'expected_rejection' : 'error',
        code,
        error instanceof CapacityRequestError ? error.status : 0,
      );
    }
  };
  try {
    // Real login probes, distinct from the pre-provisioned warm-session workload.
    // No bulk cold-login promise is inferred from the fixture setup.
    for (const actor of actors.slice(0, Math.min(2, actors.length))) {
      const result = await measured(probes, 'login', async () => {
        const response = await httpRequest(origin, '/api/v1/auth/login', actor, {
          email: actor.email,
          password: actor.password,
        });
        const data = authenticatedResponseSchema.parse(response.json).data;
        const cookies = response.response.headers
          .getSetCookie()
          .map((value) => value.split(';')[0]!)
          .filter(
            (value) => value.startsWith(authCookie + '=') || value.startsWith(csrfCookie + '='),
          );
        if (cookies.length !== 2) throw new CapacityRequestError('INVALID_COOKIES');
        actor.cookie = cookies.join('; ');
        actor.csrfToken = data.csrfToken;
        return data;
      });
      if (!result) throw new CapacityRequestError('LOGIN_PREFLIGHT_FAILED');
    }
    const accountProbes = await accountWorkspaceProbes(f, origin, probes);
    await probe(
      'privateDeny',
      () => httpRequest(origin, '/api/v1/channels/' + f.privateChannelId + '/messages', actors[0]),
      ['FORBIDDEN'],
    );
    await probe(
      'outsiderDeny',
      () => httpRequest(origin, '/api/v1/channels/' + f.channelId + '/messages', outsider),
      ['FORBIDDEN', 'NOT_FOUND'],
    );
    const direct = directConversationOpenResponseSchema.parse(
      (
        await httpRequest(
          origin,
          '/api/v1/workspaces/' + f.workspaceId + '/direct-conversations',
          actors[0],
          { recipientId: actors[1]!.id },
        )
      ).json,
    ).data;
    const directScope = { workspaceId: f.workspaceId, conversationId: direct.id };
    // Ensure real HTTP catch-up is exercised even when this run has no natural
    // RESYNC_REQUIRED notice. Outside the timed arrival schedule.
    const seedId = randomUUID(),
      seedText = 'Synthetic DM catch-up probe';
    const seedIntent = {
      ...directScope,
      clientMessageId: seedId,
      text: seedText,
      senderId: actors[0]!.id,
    };
    integrity.expect(seedId, seedIntent, { ...seedIntent, rootMessageId: null, kind: 'DIRECT' });
    const seededDirect = directMessageSendResponseSchema.parse(
      (
        await httpRequest(
          origin,
          '/api/v1/workspaces/' +
            f.workspaceId +
            '/direct-conversations/' +
            direct.id +
            '/messages',
          actors[0],
          {
            clientMessageId: seedId,
            text: seedText,
          },
        )
      ).json,
    ).data.message;
    integrity.acknowledge(seedId, seededDirect);
    for (let i = 0; i < actors.length; i++) {
      const socket = await socketConnect(origin, actors[i]!);
      sockets.push(socket);
      socket.on('disconnect', (reason: string) => {
        if (tearingDown) return;
        const safeReason = [
          'io server disconnect',
          'io client disconnect',
          'ping timeout',
          'transport close',
          'transport error',
        ].includes(reason)
          ? reason
          : 'other';
        disconnects.push({ actor: i, afterMs: performance.now() - began, reason: safeReason });
        metrics.record(
          'socketDisconnect',
          performance.now() - began,
          'error',
          'SOCKET_DISCONNECTED',
        );
      });
      socket.on('message.created', (raw: unknown) => {
        const parsed = textMessageCreatedEventSchema.safeParse(raw);
        if (!parsed.success) {
          protocolErrors++;
          return;
        }
        const message = parsed.data.message;
        const allowed =
          message.channelId === f.channelId &&
          (message.rootMessageId === null || message.rootMessageId === f.rootId);
        // Scope admission is checked even for an event with an unknown/stale lease.
        // Valid deliveries are credited only by the fenced protocol consumer.
        if (!allowed) deliveries.receive(message.clientMessageId, i, false);
      });
      socket.on('dm.message.created', (raw: unknown) => {
        const parsed = directMessageCreatedEventSchema.safeParse(raw);
        if (!parsed.success) {
          protocolErrors++;
          return;
        }
        const allowed =
          i < 2 &&
          parsed.data.message.conversationId === direct.id &&
          parsed.data.message.workspaceId === f.workspaceId;
        if (!allowed) deliveries.receive(parsed.data.message.clientMessageId, i, false);
      });
      const subscriptionCommand = textSubscriptionCommands(socket);
      for (const rootMessageId of [null, f.rootId]) {
        const consumer = textConsumer({
          origin,
          socket,
          scope: { channelId: f.channelId, conversationId: f.conversationId, rootMessageId },
          actor: actors[i]!,
          actorIndex: i,
          deliveries,
          integrity,
          signal,
          subscriptionCommand,
        });
        textConsumers.push(consumer);
        await consumer.reconcile();
        if (consumer.getSnapshot().phase !== 'live')
          throw new CapacityRequestError('TEXT_CONSUMER_NOT_READY');
      }
      if (i < 2) {
        const catchupStarted = performance.now();
        const consumer = directConsumer({
          origin,
          socket,
          scope: directScope,
          actor: actors[i]!,
          actorIndex: i,
          deliveries,
          integrity,
          signal,
        });
        directConsumers.push(consumer);
        await consumer.reconcile();
        if (consumer.getSnapshot().phase !== 'live')
          throw new CapacityRequestError('DM_CONSUMER_NOT_READY');
        if (consumer.getSnapshot().checkpoint !== seededDirect.commitSeq)
          throw new CapacityRequestError('DM_CATCHUP_NOT_CONFIRMED');
        probes.record('directCatchupProbe', performance.now() - catchupStarted, 'ok');
      }
    }
    if (sockets[2])
      await probe('directDeny', () => command(sockets[2]!, 'dm.subscribe', envelope(directScope)), [
        'FORBIDDEN',
        'NOT_FOUND',
      ]);
    const textPath = '/api/v1/channels/' + f.channelId + '/messages';
    // Acknowledgement deliberately ignored by the client; then retry the SAME key.
    const replayId = randomUUID(),
      replayPayload = {
        channelId: f.channelId,
        clientMessageId: replayId,
        text: 'Synthetic retry probe',
      };
    const replayDeadline = performance.now() + 5000;
    let replayObserved = false;
    const observeReplay = (raw: unknown) => {
      const parsed = textMessageCreatedEventSchema.safeParse(raw);
      if (parsed.success && parsed.data.message.clientMessageId === replayId) replayObserved = true;
    };
    const replayIntent = {
      ...replayPayload,
      senderId: actors[0]!.id,
      conversationId: f.conversationId,
      rootMessageId: null,
    };
    integrity.expect(replayId, replayIntent, {
      ...replayIntent,
      workspaceId: f.workspaceId,
      kind: 'CHANNEL',
    });
    sockets[1]!.on('message.created', observeReplay);
    sockets[0]!.emit('message.send', envelope(replayPayload), () => {});
    while (!replayObserved && performance.now() < replayDeadline) await delay(20);
    sockets[1]!.off('message.created', observeReplay);
    if (!replayObserved) throw new CapacityRequestError('REPLAY_PROBE_NOT_COMMITTED');
    const replay = textMessageSendAckSchema.parse(
      await command(sockets[0]!, 'message.send', envelope(replayPayload)),
    );
    if (ackData(replay).outcome !== 'existing') replayFailures++;
    integrity.acknowledge(replayId, ackData(replay).message);
    await probe(
      'replayConflict',
      () =>
        command(
          sockets[0]!,
          'message.send',
          envelope({ ...replayPayload, text: 'Changed retry must be denied' }),
        ),
      ['CONFLICT'],
    );
    if (
      (await f.database.connection
        .db!.collection('messages')
        .countDocuments({ clientMessageId: replayId }, { maxTimeMS: 5000 })) !== 1
    )
      replayFailures++;

    const threadProbeId = randomUUID();
    const threadProbe = {
      clientMessageId: threadProbeId,
      text: 'Synthetic TEXT thread catch-up probe',
      senderId: actors[0]!.id,
      channelId: f.channelId,
      conversationId: f.conversationId,
      rootMessageId: f.rootId,
    };
    integrity.expect(threadProbeId, threadProbe, {
      ...threadProbe,
      workspaceId: f.workspaceId,
      kind: 'CHANNEL',
    });
    const threadProbeMessage = textMessageSendResponseSchema.parse(
      (
        await httpRequest(origin, textPath, actors[0], {
          clientMessageId: threadProbeId,
          text: threadProbe.text,
          rootMessageId: f.rootId,
        })
      ).json,
    ).data.message;
    integrity.acknowledge(threadProbeId, threadProbeMessage);
    // Known new root (replay probe) + reply since the initial opaque checkpoint.
    // Warm-up probes are sequential, outside the timed offered-load schedule.
    // Concurrent recovery during the workload still competes for real budgets.
    for (const consumer of textConsumers) {
      const began = performance.now();
      await consumer.reconcile();
      if (consumer.getSnapshot().phase !== 'live' || consumer.stats.catchupRows === 0)
        throw new CapacityRequestError('TEXT_CATCHUP_NOT_CONFIRMED');
      probes.record('textCatchupProbe', performance.now() - began, 'ok');
    }

    phase = 'MEETING_JOIN';
    const meeting = await prepareMeeting(
      f,
      origin,
      sockets,
      metrics,
      deliveries,
      config.messageChars,
      integrity,
    );
    meetingInvalidEvents = meeting.invalidEvents;
    phase = 'HOST_POLL';
    await meeting.hostPollProbe(probes);
    phase = 'RUNNING';
    arrival = await runArrivals({
      count: config.seconds * config.rate,
      rate: config.rate,
      concurrency: config.concurrency,
      signal,
      drop: (_i, lag) => metrics.record('generator', lag, 'generator_drop', 'GENERATOR_SATURATED'),
      async work(index, scheduledAt) {
        const actorIndex = Math.floor(index / 9) % actors.length,
          actor = actors[actorIndex]!,
          socket = sockets[actorIndex]!;
        switch (index % 9) {
          case 0:
            await measured(
              metrics,
              'metadata',
              async () =>
                apiData(
                  (
                    await httpRequest(
                      origin,
                      '/api/v1/workspaces/' + f.workspaceId + '/channels',
                      actor,
                    )
                  ).json,
                ),
              scheduledAt,
            );
            break;
          case 1:
            await measured(
              metrics,
              'history',
              async () => {
                const result = textMessageHistoryResponseSchema.parse(
                  (await httpRequest(origin, textPath + '?limit=20', actor)).json,
                );
                for (const row of result.data.items)
                  if (!integrity.observe(row, 'history'))
                    throw new CapacityRequestError('MESSAGE_HISTORY_MISMATCH');
                return result;
              },
              scheduledAt,
            );
            break;
          case 2:
          case 3:
          case 5: {
            const thread = index % 9 === 5,
              http = index % 9 !== 3;
            const clientMessageId = randomUUID();
            const payload = {
              clientMessageId,
              text: 'c'.repeat(config.messageChars),
              ...(thread && { rootMessageId: f.rootId }),
            };
            const intended = {
              clientMessageId,
              text: payload.text,
              senderId: actor.id,
              conversationId: f.conversationId,
              channelId: f.channelId,
              rootMessageId: thread ? f.rootId : null,
            };
            integrity.expect(clientMessageId, intended, {
              ...intended,
              workspaceId: f.workspaceId,
              kind: 'CHANNEL',
            });
            const received = deliveries.expect(
              clientMessageId,
              thread ? 'threadDelivery' : 'textDelivery',
              actors.map((_, i) => i).filter((i) => i !== actorIndex),
              scheduledAt,
            );
            await measured(
              metrics,
              thread ? 'thread' : http ? 'textHttp' : 'textSocket',
              async () => {
                const message = http
                  ? textMessageSendResponseSchema.parse(
                      (await httpRequest(origin, textPath, actor, payload)).json,
                    ).data.message
                  : ackData(
                      textMessageSendAckSchema.parse(
                        await command(
                          socket,
                          'message.send',
                          envelope({ channelId: f.channelId, ...payload }),
                        ),
                      ),
                    ).message;
                integrity.acknowledge(clientMessageId, message);
              },
              scheduledAt,
            );
            await received;
            break;
          }
          case 4: {
            const sender = index % 2,
              clientMessageId = randomUUID();
            const intended = {
              ...directScope,
              clientMessageId,
              senderId: actors[sender]!.id,
              text: 'd'.repeat(config.messageChars),
            };
            integrity.expect(clientMessageId, intended, {
              ...intended,
              rootMessageId: null,
              kind: 'DIRECT',
            });
            const received = deliveries.expect(
              clientMessageId,
              'directDelivery',
              [1 - sender],
              scheduledAt,
            );
            await measured(
              metrics,
              'direct',
              async () => {
                const result = directMessageSendAckSchema.parse(
                  await command(
                    sockets[sender]!,
                    'dm.send',
                    envelope({
                      ...directScope,
                      clientMessageId,
                      text: 'd'.repeat(config.messageChars),
                    }),
                  ),
                );
                integrity.acknowledge(clientMessageId, ackData(result).message);
              },
              scheduledAt,
            );
            await received;
            break;
          }
          case 6:
            await measured(
              metrics,
              'threadHistory',
              async () => {
                const result = textMessageHistoryResponseSchema.parse(
                  (
                    await httpRequest(
                      origin,
                      textPath + '/' + f.rootId + '/replies?limit=20',
                      actor,
                    )
                  ).json,
                );
                for (const row of result.data.items)
                  if (!integrity.observe(row, 'history'))
                    throw new CapacityRequestError('MESSAGE_HISTORY_MISMATCH');
                return result;
              },
              scheduledAt,
            );
            break;
          case 7:
            await measured(
              metrics,
              'dmHistory',
              async () => {
                const result = directHistoryResponseSchema.parse(
                  (
                    await httpRequest(
                      origin,
                      '/api/v1/workspaces/' +
                        f.workspaceId +
                        '/direct-conversations/' +
                        direct.id +
                        '/messages?limit=20',
                      actors[0],
                    )
                  ).json,
                );
                for (const row of result.data.messages)
                  if (!integrity.observe(row, 'history'))
                    throw new CapacityRequestError('MESSAGE_HISTORY_MISMATCH');
                return result;
              },
              scheduledAt,
            );
            break;
          case 8:
            await meeting.everyone(index, scheduledAt);
            break;
        }
      },
    });
    phase = 'RECONCILE';
    const db = f.database.connection.db!;
    const rows = await db
      .collection('messages')
      .find({ clientMessageId: { $in: integrity.ids() } }, { maxTimeMS: 5000 })
      .toArray();
    const conversations = await db
      .collection('conversations')
      .find(
        {
          _id: {
            $in: [...new Set(rows.map((row) => String(row.conversationId)))].map(
              (id) => new Types.ObjectId(id),
            ),
          },
        },
        { maxTimeMS: 5000 },
      )
      .toArray();
    const scopes = new Map(conversations.map((row) => [String(row._id), row]));
    const checks = integrity.reconcile(
      rows.map((row) => {
        const conversation = scopes.get(String(row.conversationId));
        return {
          clientMessageId: String(row.clientMessageId),
          fields: {
            clientMessageId: row.clientMessageId,
            id: String(row._id),
            senderId: String(row.senderId),
            text: row.text,
            conversationId: String(row.conversationId),
            rootMessageId: row.rootMessageId === null ? null : String(row.rootMessageId),
            createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : null,
            commitSeq: row.commitSeq,
            attachmentCount: Array.isArray(row.attachmentIds) ? row.attachmentIds.length : -1,
            hasImage: Boolean(row.image),
            workspaceId: String(conversation?.workspaceId),
            kind: conversation?.kind,
            channelId: conversation?.scope?.channelId?.toString(),
            sessionId: conversation?.scope?.sessionId?.toString(),
            pairKey: conversation?.scope?.pairKey ?? null,
          },
        };
      }),
    );
    const root = await db.collection('messages').findOne({ _id: new Types.ObjectId(f.rootId) });
    const replyCount = await db
      .collection('messages')
      .countDocuments({ rootMessageId: new Types.ObjectId(f.rootId) });
    // A mutually consistent zero counter/zero rows is NOT enough when replies were ACKed.
    const expectedReplies = integrity.expectedReplies(f.rootId);
    durableChecks = {
      ...checks,
      replyCountMismatch: Number(root?.replyCount) !== replyCount || replyCount !== expectedReplies,
    };
    const explain = await f.database.connection
      .db!.collection('messages')
      .find({
        conversationId: new (await import('mongoose')).Types.ObjectId(f.conversationId),
        rootMessageId: null,
      })
      .sort({ createdAt: -1, _id: -1 })
      .limit(20)
      .explain('executionStats');
    databaseRead = {
      returned: explain.executionStats?.nReturned,
      docsExamined: explain.executionStats?.totalDocsExamined,
      keysExamined: explain.executionStats?.totalKeysExamined,
      executionMs: explain.executionStats?.executionTimeMillis,
    };
    phase = 'MEETING_LEAVE';
    const meetingCleanup = await meeting.leave();
    return {
      meetingCleanup,
      disconnects,
      textRecovery: textConsumers.map((consumer) => ({ ...consumer.stats })),
      directRecovery: directConsumers.map((consumer) => ({ ...consumer.stats })),
      accountProbes,
      workload: metrics.summary(),
      probes: probes.summary(),
      arrival,
      throughput: {
        offeredPerSecond: config.rate,
        dispatchedPerSecond: (arrival.scheduled - arrival.dropped) / (arrival.elapsedMs / 1000),
        successfulRequestsPerSecond:
          Object.entries(metrics.summary())
            .filter(([name]) => !name.endsWith('Delivery'))
            .reduce((n, [, metric]) => n + metric.outcomes.ok, 0) /
          (arrival.elapsedMs / 1000),
      },
      invariants: {
        ...invariants(),
        meetingEndUnconfirmed: !meetingCleanup.durableEnded,
      },
      databaseRead,
    };
  } catch (error) {
    deliveries.close();
    throw new CapacityWorkloadError(errorCode(error), {
      workload: metrics.summary(),
      probes: probes.summary(),
      phase,
      disconnects,
      ...(arrival && { arrival }),
      invariants: invariants(),
      ...(databaseRead && { databaseRead }),
      textRecovery: textConsumers.map((consumer) => ({ ...consumer.stats })),
      directRecovery: directConsumers.map((c) => ({ ...c.stats })),
    });
  } finally {
    tearingDown = true;
    for (const consumer of textConsumers) consumer.stop();
    for (const consumer of directConsumers) consumer.stop();
    deliveries.close();
    for (const socket of sockets) socket.disconnect();
  }
}
export async function runLoginBurst(f: CapacityFixture, origin: string, config: CapacityConfig) {
  const metrics = new Measurements();
  await Promise.all(
    f.actors.slice(0, config.users).map(async (actor) => {
      const start = performance.now();
      try {
        authenticatedResponseSchema.parse(
          (
            await httpRequest(origin, '/api/v1/auth/login', actor, {
              email: actor.email,
              password: actor.password,
            })
          ).json,
        );
        metrics.record('login', performance.now() - start, 'ok');
      } catch (error) {
        const code = errorCode(error);
        metrics.record(
          'login',
          performance.now() - start,
          ['RATE_LIMITED', 'SERVER_BUSY'].includes(code) ? 'expected_rejection' : 'error',
          code,
          error instanceof CapacityRequestError ? error.status : 0,
        );
      }
    }),
  );
  return {
    workload: metrics.summary(),
    scope:
      'Cold login burst on one loopback IP; rejects are reported, not a normal-user capacity pass',
  };
}
