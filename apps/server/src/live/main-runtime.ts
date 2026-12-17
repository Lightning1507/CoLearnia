import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'socket.io';
import type {
  AuthenticatedContext,
  SessionCleanupRequest,
  SessionCleanupResult,
  ResolveBoardIntent,
} from '@colearnia/contracts';
import {
  liveContextRequestSchema,
  mainBoardSourceSchema,
  requestIdSchema,
  sameSessionScope,
  sessionLeaveInputSchema,
  recordingCommandSchema,
} from '@colearnia/contracts';
import { CoordinationError } from '../lib/operation-coordinator.js';
import type { AppConfig } from '../config/env.js';
import type { Database } from '../lib/database.js';
import type { createHttpAuth } from '../auth/http-auth.js';
import type { createWorkspaceAccessService } from '../workspaces/access-service.js';
import type { createMainJoinRegistry } from './session-manager/main-join-registry.js';
import { createMainAuthority } from './session-manager/main-authority.js';
import { MainJoinError } from './session-manager/main-join-registry.js';
import { createSessionRepository } from './session-manager/session-repository.js';
import { createMainTicketRouter } from './session-manager/main-ticket-routes.js';
import { createMainArtifactCloser } from './session-manager/main-artifact-guard.js';
import { attachMainJoinSocket } from './session-manager/main-join-signaling.js';
import { attachMainReconnectSocket } from './session-manager/main-reconnect-signaling.js';
import { attachSessionEndSocket } from './session-manager/session-end-signaling.js';
import { attachScreenShareSocket } from './session-manager/screen-share-signaling.js';
import { attachDiscussionSocket } from './session-manager/discussion-signaling.js';
import { attachHostTransferSocket } from './session-manager/host-transfer-signaling.js';
import { attachActivityDraftSocket } from './session-manager/activity-draft-signaling.js';
import { attachActivitySocket } from './session-manager/activity-signaling.js';
import { attachHostControlsSocket } from './session-manager/host-controls-signaling.js';
import { createTransportSignaling } from './media/transport-signaling.js';
import { createPausedReadySignaling } from './media/paused-ready-signaling.js';
import { createMediaSourceSync } from './media/media-source-sync.js';
import { createMediaBootstrapComposition } from './media/media-bootstrap-composition.js';
import type { createMediaRuntime } from './media/runtime.js';
import type { AccessRevocationBarrier } from '../workspaces/access-revocation.js';
import { createMainSocketPort } from './main-socket-port.js';
import { createMainBoardRuntime } from './board/main-board-runtime.js';
import { createMainBoardSignaling, resolveBoardSource } from './board/main-board-signaling.js';
import { createFreezeIntentSignaling } from './board/freeze-intent-signaling.js';
import { createMeetingChatAdmission } from '../messaging/meeting-chat-admission.js';
import type { ResolveMeetingFile } from '../files/meeting-file-context.js';
import { UploadError } from '../files/upload-error.js';
import { createBoardFrameRouter } from '../files/board-frame-router.js';
import type { BoardFrameGate } from '../files/board-frame-router.js';
import type { createBoardFrameService } from '../files/board-frame-service.js';
import type { MeetingImageBinder } from '../messaging/meeting-send.js';
import { createMeetingSend } from '../messaging/meeting-send.js';
import { createMeetingHistory } from '../messaging/meeting-history.js';
import {
  createMainRecorder,
  RecorderError,
  RecorderSnapshotError,
} from '../recording/main-recorder.js';
import { createRecordingRuntime } from '../recording/recording-runtime.js';
import { preflightRecordingHelper } from '../recording/recording-helper.js';
import {
  recordingReadModel,
  recordingRuntimeConfigSchema,
} from '../recording/recording-admission.js';
import type { OperationCoordinator } from '../lib/operation-coordinator.js';
import { recoverAbandonedCaptures } from '../recording/recording-recovery.js';

type Registry = ReturnType<typeof createMainJoinRegistry>;
type RegistryOptions = Omit<
  Parameters<typeof createMainJoinRegistry>[0],
  'coordinator' | 'accessRevocations'
> & {
  revocationCleanup: NonNullable<Parameters<typeof createMainJoinRegistry>[0]['revocationCleanup']>;
};

// One application-owned composition: the entry supplies the shared M1 registry
// factory and real M2 revocation binding. This module never invents a second ledger.
export function createMainRuntime(options: {
  config: AppConfig;
  database: Database;
  httpAuth: ReturnType<typeof createHttpAuth>;
  access: ReturnType<typeof createWorkspaceAccessService>;
  barrier: AccessRevocationBarrier;
  media: Awaited<ReturnType<typeof createMediaRuntime>>;
  bindMeetingImage?: MeetingImageBinder;
  closeRuntimeDownloads?(request: SessionCleanupRequest): Promise<void>;
  frames?: ReturnType<typeof createBoardFrameService> | undefined;
  createRegistry(input: RegistryOptions): Registry;
  isReady(): boolean;
  isAuthCurrent(auth: AuthenticatedContext): boolean;
  report(code: string): void;
}) {
  const { media } = options;
  const board = createMainBoardRuntime({
    enabled: options.config.MAIN_BOARD_ENABLED,
    intentConfig: options.config.BOARD_INTENT_CONFIG_JSON,
    groupConfig: options.config.GROUP_BOARD_CONFIG_JSON,
  });
  let closed = false;
  let recorder: ReturnType<typeof createMainRecorder> | undefined;
  let recorderReady = () => false;
  let recorderRequests = 0;
  const sockets = new Map<string, Socket>();
  const rawSockets = new Map<string, Socket>();
  const projections = new Map<
    string,
    ReturnType<ReturnType<typeof createMediaSourceSync>['attach']>
  >();
  const withContext: Registry['withContext'] = (...args) => {
    if (!ready()) return Promise.reject(new MainJoinError('DEPENDENCY_UNAVAILABLE'));
    return registry.withContext(...args);
  };
  const transports = createTransportSignaling({
    withContext,
    createTransport: media.createTransport,
    onTransportClosed(socketId, context, transportId, reason) {
      const binding = projections.get(socketId);
      if (binding)
        void binding
          .publish('media.transport.closed', { transportId, reason }, context)
          .catch(() => options.report('DEPENDENCY_UNAVAILABLE'));
    },
  });
  const sources = createPausedReadySignaling({
    ...transports,
    onScreenSource(change) {
      if (change.type === 'published' && change.source.sourceKind === 'SCREEN') {
        const { sourceId, sourceGeneration, sourceRevision, scope } = change.source;
        board.sourceChanged(
          change.owner.sessionId,
          change.owner.epoch,
          mainBoardSourceSchema.parse({ sourceId, sourceGeneration, sourceRevision, scope }),
        );
      }
      if (change.type === 'ended' && change.source.sourceKind === 'SCREEN') {
        const { sourceId, sourceGeneration, sourceRevision, scope } = change.source;
        board.endSource(
          change.owner.sessionId,
          change.owner.epoch,
          mainBoardSourceSchema.parse({
            sourceId,
            sourceGeneration,
            // Media increments the revision on its terminal notice.
            sourceRevision: sourceRevision - 1,
            scope,
          }),
        );
      }
      for (const binding of projections.values()) {
        const task = (async () => {
          if (change.type === 'published') {
            await binding.publish('media.source.changed', { source: change.source });
            return;
          }
          const { sourceId, sourceGeneration, sourceRevision, producerId } = change.source;
          const version = {
            sourceId,
            sourceGeneration,
            sourceRevision,
            reason: 'SOURCE_ENDED' as const,
          };
          await binding.publish('media.source.ended', version);
          await binding.publish('media.producer.stateChanged', {
            ...version,
            producerId,
            state: 'CLOSED',
          });
        })();
        void task.catch(() => options.report('DEPENDENCY_UNAVAILABLE'));
      }
    },
  });
  const sync = createMediaSourceSync({ withContext, transports, media: sources });
  const closeBoardArtifacts = createMainArtifactCloser(options.database, 'board');
  const cleanup = {
    media: {
      revoke(request: SessionCleanupRequest): SessionCleanupResult {
        const recordingStopped = recorder?.revoke(request) ?? true;
        const result = transports.cleanup(request);
        const rolePending = sources.cleanupHostRole(request);
        if (!result.outcome.permissionRevoked) return result;
        if (!recordingStopped)
          return {
            ...result,
            outcome: {
              permissionRevoked: false,
              pendingInvalidated: false,
              cleanupPending: true,
              errorCode: 'DEPENDENCY_UNAVAILABLE',
              retryable: true,
            },
          };
        return {
          ...result,
          outcome: {
            permissionRevoked: true,
            pendingInvalidated: true,
            cleanupPending: result.outcome.cleanupPending || rolePending,
          },
        };
      },
    },
    messaging: createMainArtifactCloser(options.database, 'messaging'),
    async board(request: SessionCleanupRequest) {
      board.revoke(request);
      const [verified] = await Promise.all([
        closeBoardArtifacts(request),
        options.closeRuntimeDownloads?.(request),
      ]);
      if (options.frames && verified.outcome.permissionRevoked) {
        return {
          ...verified,
          outcome: {
            ...verified.outcome,
            cleanupPending:
              verified.outcome.cleanupPending || (await options.frames.cleanupPending(request)),
          },
        };
      }
      return verified;
    },
  };
  const ready = () => !closed && media.isReady() && options.isReady();
  const repository = createSessionRepository(options.database);
  const registry = options.createRegistry({
    projectionVersion: (socketId) =>
      rawSockets.get(socketId)?.handshake.auth.sessionProjectionVersion === 2 ? 2 : 1,
    reportMaintenanceFailure: options.report,
    repository,
    leaveParticipant: repository.leave,
    publishProjection(socketId, event) {
      sockets.get(socketId)?.emit(event.event, event);
    },
    publishHelpNotice(socketId, notice) {
      // Already checked under the Workspace gate. Emit synchronously before the
      // host grant, without delayed queue replay into another audience.
      rawSockets.get(socketId)?.emit('host.help.changed', notice);
    },
    projectionFailed(socketId) {
      options.report('DEPENDENCY_UNAVAILABLE');
      sockets.get(socketId)?.disconnect(true);
    },
    publishEnded: (socketId, notice) => {
      const socket = sockets.get(socketId);
      if (socket?.connected) socket.emit('session.ended', notice);
    },
    publishTransferred: (socketId, notice) => {
      const socket = rawSockets.get(socketId);
      if (!socket?.connected) return;
      // No grant/projection: notify only the old authenticated connection, then close it.
      socket.emit('session.transferred', notice);
      socket.disconnect(true);
    },
    ...createMainAuthority(options.database, options.access, options.barrier),
    createRouter: media.createSessionRouter,
    revocationCleanup: cleanup,
    reconnectCleanup: cleanup,
    endCleanup: cleanup,
  });
  const publishBoard: Parameters<typeof createMainBoardSignaling>[0]['publish'] = (
    socketId,
    auth,
    packet,
  ) => {
    const socket = rawSockets.get(socketId);
    if (
      socket?.connected &&
      options.isAuthCurrent(auth) &&
      socket.data.auth.userId === auth.userId &&
      socket.data.auth.authSessionId === auth.authSessionId &&
      Date.parse(auth.expiresAt) > Date.now()
    )
      socket.volatile.emit('board.main.changed', packet);
  };
  const boardSignaling = createMainBoardSignaling({
    registry,
    media: sources,
    board,
    report: options.report,
    publish: publishBoard,
  });
  const bootstrap = createMediaBootstrapComposition(options.config, options.httpAuth, registry);
  const freezeSignaling = createFreezeIntentSignaling({
    registry,
    media: sources,
    board,
    publish: publishBoard,
  });
  const resolveBoardIntent: ResolveBoardIntent = (input) =>
    ready()
      ? freezeSignaling.resolve(input)
      : Promise.resolve({ ok: false, errorCode: 'DEPENDENCY_UNAVAILABLE' });
  const admitMeetingChat = createMeetingChatAdmission(options.config.MONGO_MAX_POOL_SIZE);
  const attachMeetingHistory = createMeetingHistory(
    options.database,
    withContext,
    admitMeetingChat,
  );
  const attachMeetingSend = createMeetingSend({
    ...(options.bindMeetingImage && { bindImage: options.bindMeetingImage }),
    database: options.database,
    withContext,
    admit: admitMeetingChat,
    validateCapture(context, input, policy, share) {
      if (!input.boardCapture) return;
      try {
        board.validateCapture(input.boardCapture, {
          context,
          phase: policy.session.phase,
          ...resolveBoardSource(sources, context, policy, share),
        });
      } catch {
        throw new UploadError('CONFLICT');
      }
    },
    recipients: registry.meetingChatRecipients,
    publish: (socketId, event) => {
      const { clientMessageId: _receipt, ...legacyMessage } = event.message;
      void _receipt;
      sockets.get(socketId)?.emit('meeting.chat.message', {
        ...event,
        message:
          rawSockets.get(socketId)?.handshake.auth.meetingChatReceipts === 2
            ? event.message
            : legacyMessage,
      });
    },
  });
  const meetingFileGate: ResolveMeetingFile = (input, actor) => ({
    destination: input.destination,
    ...(input.boardCapture && { boardCapture: input.boardCapture }),
    async run(work) {
      return await withContext(
        input.socketId,
        input,
        async (result, _, policy, share) => {
          if (!result.ok) throw new UploadError('CONFLICT');
          const { context } = result;
          if (
            context.auth.userId !== actor.userId ||
            context.auth.authSessionId !== actor.authSessionId ||
            !options.isAuthCurrent(actor)
          )
            throw new UploadError('FORBIDDEN');
          if (
            context.audienceEpoch !== input.audienceEpoch ||
            context.policyRevision !== input.expectedPolicyRevision ||
            !sameSessionScope(context.scope, input.scope)
          )
            throw new UploadError('CONFLICT');
          if (input.boardCapture) {
            if (!policy || !share) throw new UploadError('CONFLICT');
            try {
              board.validateCapture(input.boardCapture, {
                context,
                phase: policy.session.phase,
                ...resolveBoardSource(sources, context, policy, share),
              });
            } catch {
              throw new UploadError('CONFLICT');
            }
          }
          return work(context);
        },
        'BOUNDED_MEETING_WRITE',
      );
    },
  });
  const channelRouter = createMainTicketRouter(options.httpAuth, options.database, registry, ready);
  const mediaRouter = Router();
  const frameGate: BoardFrameGate = async (input, actor, work) =>
    await withContext(
      input.socketId,
      input,
      async (result, _, policy, share, peers) => {
        if (!result.ok || !policy || !share || !peers) throw new UploadError('CONFLICT');
        const context = result.context;
        const socket = rawSockets.get(input.socketId);
        if (
          !socket?.connected ||
          !options.isAuthCurrent(actor) ||
          context.auth.userId !== actor.userId ||
          context.auth.authSessionId !== actor.authSessionId ||
          Date.parse(actor.expiresAt) <= Date.now()
        )
          throw new UploadError('FORBIDDEN');
        const refresh = () => ({
          context,
          phase: policy.session.phase,
          ...resolveBoardSource(sources, context, policy, share),
        });
        return work({
          context,
          board,
          resolved: refresh(),
          refresh,
          publish(event) {
            for (const peer of peers())
              publishBoard(peer.socketId, peer.context.auth, {
                callGeneration: peer.context.callGeneration,
                audienceEpoch: peer.context.audienceEpoch,
                policyRevision: peer.context.policyRevision,
                board: event,
              });
          },
        });
      },
      'BOUNDED_MEETING_WRITE',
    );
  if (options.frames)
    mediaRouter.use(
      '/board',
      createBoardFrameRouter({
        auth: options.httpAuth,
        service: options.frames,
        gate: frameGate,
      }),
    );
  mediaRouter.use((_req, res, next) => {
    if (!ready()) {
      res.status(503).json({
        requestId: res.locals.requestId,
        error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Cuộc gọi chưa sẵn sàng.' },
      });
      return;
    }
    next();
  }, bootstrap.router);
  const attached = new Set<string>();
  let sweeping = false;
  const timer = setInterval(() => {
    if (closed || sweeping) return;
    board.sweep();
    sweeping = true;
    void registry
      .sweepExpired()
      .catch(() => options.report('DEPENDENCY_UNAVAILABLE'))
      .finally(() => {
        sweeping = false;
      });
  }, 1000).unref();
  return {
    recordingReady: () => !!recorder && recorderReady() && ready(),
    async configureRecorder(input: {
      env: NodeJS.ProcessEnv;
      coordinator: OperationCoordinator;
      finalizerReady(): boolean;
    }) {
      if (!input.env.RECORDING_RUNTIME_CONFIG_JSON) return;
      try {
        if (process.platform !== 'linux' || !input.finalizerReady())
          throw new Error('Recorder unavailable');
        const config = recordingRuntimeConfigSchema.parse(
          JSON.parse(input.env.RECORDING_RUNTIME_CONFIG_JSON),
        );
        const root = input.env.RECORDING_SCRATCH_ROOT;
        if (!root) throw new Error('Recorder scratch missing');
        await preflightRecordingHelper(config.pythonPath, config.helperPath);
        const store = await createRecordingRuntime({
          database: options.database,
          coordinator: input.coordinator,
          root,
          processBytes: config.processBytes,
          maxRecordingBytes: config.reservedBytes,
          maxChunkBytes: config.maxChunkBytes,
          leaseMs: config.leaseMs,
          queryMs: config.queryMs,
          verifyStart: (start, held) => {
            if (!recorder) throw new RecorderError('DEPENDENCY_UNAVAILABLE');
            return recorder.verifyStart(start, held, (socketId, request, gate) =>
              registry.verifyRecordingHost(socketId, request, gate),
            );
          },
        });
        await recoverAbandonedCaptures(options.database, input.coordinator, config.queryMs);
        recorder = createMainRecorder({
          store,
          python: config.pythonPath,
          script: config.helperPath,
          reservedBytes: config.reservedBytes,
          sourceLimit: config.sourceLimit,
          ...recordingReadModel(options.database, config.queryMs),
          ready: () => ready() && input.finalizerReady(),
          report: () => options.report('DEPENDENCY_UNAVAILABLE'),
          authorize: (socketId, request, host, use) =>
            withContext(socketId, request, (resolved) => {
              if (!resolved.ok) throw new RecorderError('CONFLICT');
              const context = resolved.context;
              if (!options.isAuthCurrent(context.auth)) throw new RecorderError('FORBIDDEN');
              if (host && context.role !== 'HOST') throw new RecorderError('FORBIDDEN');
              if (host && context.policyRevision !== request.expectedPolicyRevision)
                throw new RecorderError('CONFLICT');
              use?.();
              return context;
            }),
          snapshot: async (sessionId, epoch) => {
            try {
              return await registry.withRecordingSession(
                sessionId,
                epoch,
                (router, participants) => ({
                  router,
                  participants,
                  sources: sources.recordingSources(sessionId, epoch),
                }),
              );
            } catch (error) {
              const denied =
                error instanceof MainJoinError &&
                ['CONFLICT', 'FORBIDDEN', 'AUTH_REQUIRED'].includes(error.code);
              throw new RecorderSnapshotError(!denied);
            }
          },
        });
        recorderReady = input.finalizerReady;
      } catch {
        options.report('DEPENDENCY_UNAVAILABLE');
      }
    },
    resolveBoardIntent,
    inspectBoardCaptures: board.inspectCaptures,
    meetingFileGate,
    registry,
    channelRouter,
    mediaRouter,
    attach(socket: Socket & { data: { auth: AuthenticatedContext } }) {
      if (closed || attached.has(socket.id) || !socket.connected) return;
      const rawSocket = socket;
      let recordingBusy = false;
      rawSocket.on('recording.command', (raw: unknown, ack?: (value: unknown) => void) => {
        if (typeof ack !== 'function') return;
        const parsed = recordingCommandSchema.safeParse(raw);
        const requestId = parsed.success ? parsed.data.requestId : randomUUID();
        const fail = (code: string) =>
          ack({ requestId, error: { code, message: 'Không thể xử lý bản ghi.' } });
        if (!parsed.success) {
          fail('VALIDATION_ERROR');
          return;
        }
        if (!recorder || !ready()) {
          fail('DEPENDENCY_UNAVAILABLE');
          return;
        }
        if (recordingBusy || recorderRequests >= 4) {
          fail('SERVER_BUSY');
          return;
        }
        recordingBusy = true;
        recorderRequests++;
        void recorder
          .command(rawSocket.id, parsed.data)
          .then(async (result) => {
            // Do not deliver a delayed read/ACK after access or call ownership was revoked.
            await withContext(rawSocket.id, parsed.data, (resolved) => {
              if (
                !resolved.ok ||
                !rawSocket.connected ||
                !options.isAuthCurrent(resolved.context.auth)
              )
                return;
              ack({
                requestId,
                data: {
                  status: result?.state === 'START_UNCERTAIN' ? 'pending' : 'completed',
                  serverTime: new Date().toISOString(),
                  result,
                },
              });
            });
          })
          .catch((error: unknown) =>
            fail(error instanceof RecorderError ? error.code : 'DEPENDENCY_UNAVAILABLE'),
          )
          .finally(() => {
            recordingBusy = false;
            recorderRequests--;
          });
      });
      rawSockets.set(socket.id, rawSocket);
      rawSocket.once('disconnect', () => rawSockets.delete(rawSocket.id));
      socket = createMainSocketPort(rawSocket, async (event, input, send) => {
        if (
          !ready() ||
          !options.isAuthCurrent(rawSocket.data.auth) ||
          Date.parse(rawSocket.data.auth.expiresAt) <= Date.now()
        )
          return false;
        // Terminal ACK/notices carry no usable grant and must survive ownership removal.
        const envelope =
          input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
        const response = envelope.response;
        if (
          event === 'session.ended' ||
          event === 'session.end.ack' ||
          event === 'session.leave.ack' ||
          event === 'host.transfer.ack' ||
          [
            'activity.start.ack',
            'activity.cancel.ack',
            'activity.join.ack',
            'activity.leave.ack',
            'host.help.enter.ack',
            'host.help.leave.ack',
            'announcement.start.ack',
            'announcement.stop.ack',
          ].includes(event) ||
          event === 'screen.release.ack' ||
          event === 'media.producer.close.ack' ||
          event === 'media.consumer.close.ack' ||
          // Lifecycle ACKs carry only operation metadata, never a usable grant.
          (event.startsWith('discussion.') && event.endsWith('.ack')) ||
          (response && typeof response === 'object' && 'error' in response)
        ) {
          send();
          return true;
        }
        if (event.endsWith('.ack')) input = envelope.request;
        if (event === 'activity.draft.save.ack' || event === 'activity.draft.get.ack') {
          const context =
            input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
          const parsed = liveContextRequestSchema.safeParse({
            auth: rawSocket.data.auth,
            sessionId: context.sessionId,
            epoch: context.epoch,
            callGeneration: context.callGeneration,
          });
          if (!parsed.success) return 'discard';
          try {
            const delivered = await registry.deliverActivityDraft(
              {
                auth: rawSocket.data.auth,
                socketId: rawSocket.id,
                isConnected: () => rawSocket.connected,
              },
              parsed.data,
              response,
              send,
            );
            return delivered ? true : 'discard';
          } catch {
            return 'discard';
          }
        }
        const candidate =
          input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
        const isMeetingPacket = event.startsWith('meeting.chat.');
        const parsed = liveContextRequestSchema.safeParse({
          auth: rawSocket.data.auth,
          sessionId: candidate.sessionId,
          epoch: candidate.epoch,
          callGeneration: candidate.callGeneration,
        });
        if (!parsed.success) return isMeetingPacket ? 'discard' : false;
        const { auth: _auth, ...context } = parsed.data;
        void _auth;
        if (registry.isContextRetired(rawSocket.id, context)) return 'discard';
        try {
          return await registry.withContext(
            rawSocket.id,
            context,
            (resolved) => {
              if (registry.isContextRetired(rawSocket.id, context)) return 'discard';
              if (!resolved.ok) {
                // Host/scope handoff can temporarily withhold context. Drop a
                // queued old media packet; do not disconnect another valid group.
                if (
                  isMeetingPacket ||
                  (resolved.errorCode === 'CONFLICT' && event.startsWith('media.'))
                )
                  return 'discard';
                return false;
              }
              if (
                ((candidate.policyRevision ?? candidate.expectedPolicyRevision) !== undefined &&
                  (candidate.policyRevision ?? candidate.expectedPolicyRevision) !==
                    resolved.context.policyRevision) ||
                (event === 'meeting.chat.message' &&
                  candidate.recipientUserId !== undefined &&
                  candidate.recipientUserId !== resolved.context.auth.userId) ||
                (candidate.audienceEpoch !== undefined &&
                  candidate.audienceEpoch !== resolved.context.audienceEpoch) ||
                (candidate.scope !== undefined &&
                  !sameSessionScope(
                    candidate.scope as typeof resolved.context.scope,
                    resolved.context.scope,
                  ))
              )
                // A queued policy projection can be superseded by another group
                // transition before delivery. Drop it without disconnecting a peer.
                return isMeetingPacket ||
                  event === 'session.changed' ||
                  event === 'host.changed' ||
                  event === 'session.snapshot' ||
                  event.startsWith('media.')
                  ? 'discard'
                  : false;
              send();
              return true;
            },
            'RECIPIENT_DELIVERY',
          );
        } catch (error) {
          if (error instanceof MainJoinError && error.code === 'SERVER_BUSY') return 'retry';
          // End/leave can retire this generation while authority awaits its gate.
          // Drop its queued grant, preserving the socket for the terminal ACK.
          if (isMeetingPacket || registry.isContextRetired(rawSocket.id, context)) return 'discard';
          if (
            event.startsWith('media.') &&
            error instanceof MainJoinError &&
            error.code === 'CONFLICT'
          )
            return 'discard';
          throw error;
        }
      });
      attached.add(socket.id);
      sockets.set(socket.id, socket);
      socket.once('disconnect', () => {
        attached.delete(socket.id);
        sockets.delete(socket.id);
        projections.delete(socket.id);
      });
      const readAuth = () =>
        options.isAuthCurrent(socket.data.auth) &&
        Date.parse(socket.data.auth.expiresAt) > Date.now()
          ? socket.data.auth
          : null;
      attachMainJoinSocket(registry, socket, readAuth);
      attachMainReconnectSocket(registry, socket, readAuth, options.report);
      attachSessionEndSocket(registry, socket, readAuth);
      attachScreenShareSocket(registry, socket, readAuth);
      attachDiscussionSocket(registry, socket, readAuth, ready);
      attachHostTransferSocket(registry, socket, readAuth, ready);
      attachActivityDraftSocket(registry, socket, readAuth, ready);
      attachActivitySocket(registry, socket, readAuth, ready);
      attachHostControlsSocket(registry, socket, readAuth, ready);
      boardSignaling.attach(
        rawSocket,
        () => (ready() ? readAuth() : null),
        () => rawSocket.connected && rawSocket.conn.transport.writable,
      );
      freezeSignaling.attach(
        rawSocket,
        () => (ready() ? readAuth() : null),
        () => rawSocket.connected && rawSocket.conn.transport.writable,
      );
      attachMeetingHistory(socket, readAuth);
      attachMeetingSend(socket, readAuth);
      transports.attach(socket);
      sources.attach(socket);
      projections.set(socket.id, sync.attach(socket));
      bootstrap.attachSocket(socket, readAuth);
      socket.on('session.leave', (raw: unknown, ack?: (value: unknown) => void) => {
        if (typeof ack !== 'function') return;
        const candidate =
          raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined;
        const requestId = requestIdSchema.safeParse(candidate).data ?? randomUUID();
        const fail = (code: string) =>
          ack({ requestId, error: { code, message: 'Không thể rời cuộc gọi.' } });
        const input = sessionLeaveInputSchema.safeParse(raw);
        const auth = readAuth();
        if (!input.success || !auth) {
          fail(input.success ? 'AUTH_REQUIRED' : 'VALIDATION_ERROR');
          return;
        }
        if (!ready()) {
          fail('DEPENDENCY_UNAVAILABLE');
          return;
        }
        void registry
          .leave({ auth, socketId: socket.id, isConnected: () => socket.connected }, input.data)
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
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      board.clear();
      const recordingClose = recorder
        ?.close()
        .catch(() => options.report('DEPENDENCY_UNAVAILABLE'));
      registry.close();
      attached.clear();
      sockets.clear();
      rawSockets.clear();
      projections.clear();
      return recordingClose;
    },
  };
}
