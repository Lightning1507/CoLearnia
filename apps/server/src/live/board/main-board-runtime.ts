import { createHash, randomUUID } from 'node:crypto';
import type {
  LiveContext,
  SessionCleanupRequest,
  SessionCleanupResult,
  BoardIntentCommand,
  BoardIntentConfig,
  BoardIntentResolve,
  BoardIntentAck,
  BoardFrozenFrame,
  BoardFrameRequest,
  BoardFrameCommit,
  BoardFrameResume,
  BoardIntent,
} from '@colearnia/contracts';
import {
  mainBoardLimits,
  mainBoardContextSchema,
  sameSessionScope,
  groupBoardConfigSchema,
  boardFrameContextSchema,
} from '@colearnia/contracts';
import { createFreezeIntents } from './freeze-intents.js';
import type {
  MainBoardAck,
  MainBoardCommand,
  MainBoardContext,
  MainBoardEvent,
  MainBoardPreview,
  MainBoardSource,
  MainBoardStroke,
} from '@colearnia/contracts';

type Receipt = { fingerprint: string; sequence: number; version: number };
type Board = {
  frame?: BoardFrozenFrame;
  framePublishedAt?: string;
  frameRetiring?: boolean;
  context: MainBoardContext;
  sequence: number;
  version: number;
  bytes: number;
  previewAt: number;
  strokes: Map<string, { stroke: MainBoardStroke; bytes: number }>;
  receipts: Map<string, Receipt>;
};
type ResolvedBoard = {
  context: LiveContext;
  phase: 'GUIDANCE' | 'ACTIVITY_STARTING' | 'ACTIVITY' | 'ACTIVITY_ENDING';
  source: MainBoardSource | undefined;
  sourceOwnerId?: string;
};
type Result = { ack: MainBoardAck; event?: MainBoardEvent; preview?: MainBoardPreview };

function sameSource(a: MainBoardSource | undefined, b: MainBoardSource | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.sourceId === b.sourceId &&
    a.sourceGeneration === b.sourceGeneration &&
    a.sourceRevision === b.sourceRevision &&
    sameSessionScope(a.scope, b.scope)
  );
}

function sameBoard(a: MainBoardContext, b: MainBoardContext): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.epoch === b.epoch &&
    a.boardId === b.boardId &&
    a.contextVersion === b.contextVersion &&
    sameSessionScope(a.scope, b.scope) &&
    sameSource(a.source, b.source)
  );
}

export function boardError(requestId: string, code: string): MainBoardAck {
  return { requestId, error: { code, message: 'Không thể thực hiện thao tác bảng vẽ.' } };
}

export function createMainBoardRuntime({
  enabled: initiallyEnabled,
  now = () => performance.now(),
  intentConfig,
  wallClock = Date.now,
  groupConfig,
}: {
  enabled: boolean;
  now?(): number;
  intentConfig?: BoardIntentConfig | undefined;
  wallClock?(): number;
  groupConfig?: { liveStrokeTtlMs: number } | undefined;
}) {
  const boards = new Map<string, Board>();
  if (groupConfig) groupBoardConfigSchema.parse(groupConfig);
  const intents = createFreezeIntents(intentConfig, wallClock);
  let enabled = initiallyEnabled;
  const captureChecks = { accepted: 0, rejected: 0 };
  const keyOf = (sessionId: string, epoch: string, scope: LiveContext['scope']) =>
    `${sessionId}:${epoch}:${scope.type === 'MAIN' ? 'MAIN' : scope.groupId}`;

  const frameBoard = (input: BoardFrameRequest, resolved: ResolvedBoard) => {
    const { context, phase } = resolved;
    if (!enabled || !groupConfig) throw new Error('DEPENDENCY_UNAVAILABLE');
    if (context.scope.type !== 'GROUP') throw new Error('FORBIDDEN');
    if (
      (context.scope.mode === 'DISCUSSION' && phase !== 'GUIDANCE') ||
      (context.scope.mode === 'ACTIVITY' &&
        (phase !== 'ACTIVITY' || Date.parse(context.scope.deadline) <= wallClock())) ||
      input.sessionId !== context.sessionId ||
      input.epoch !== context.epoch ||
      input.callGeneration !== context.callGeneration ||
      input.audienceEpoch !== context.audienceEpoch ||
      input.expectedPolicyRevision !== context.policyRevision ||
      !sameSessionScope(input.payload.board.scope, context.scope)
    )
      throw new Error('CONFLICT');
    const board = boards.get(keyOf(context.sessionId, context.epoch, context.scope));
    if (!board || !sameBoard(board.context, input.payload.board)) throw new Error('CONFLICT');
    return board;
  };
  const frameEvent = (board: Board): MainBoardEvent => ({
    kind: 'FRAME',
    context: boardFrameContextSchema.parse(board.context),
    version: board.version,
    sequence: board.sequence,
    serverTime: board.framePublishedAt ?? new Date(wallClock()).toISOString(),
    frame: board.frame ?? null,
  });

  return {
    inspectCaptures: () => ({ ...captureChecks }),
    validateCapture(
      capture: { board: MainBoardContext; frameId: string | null },
      resolved: ResolvedBoard,
    ) {
      let accepted = false;
      try {
        const input = capture.board;
        const { context, phase, source } = resolved;
        if (!enabled) throw new Error('DEPENDENCY_UNAVAILABLE');
        if (!sameSessionScope(input.scope, context.scope)) throw new Error('FORBIDDEN');
        const board = boards.get(keyOf(context.sessionId, context.epoch, context.scope));
        if (
          !board ||
          board.frameRetiring ||
          !sameBoard(board.context, input) ||
          (board.frame?.frameId ?? null) !== capture.frameId
        )
          throw new Error('CONFLICT');
        if (!board.frame && !sameSource(board.context.source, source))
          throw new Error('SOURCE_CHANGED');
        if (
          context.scope.type === 'GROUP' &&
          (!groupConfig ||
            (context.scope.mode === 'DISCUSSION' && phase !== 'GUIDANCE') ||
            (context.scope.mode === 'ACTIVITY' &&
              (phase !== 'ACTIVITY' || Date.parse(context.scope.deadline) <= wallClock())))
        )
          throw new Error('CONFLICT');
        accepted = true;
      } finally {
        const key = accepted ? 'accepted' : 'rejected';
        captureChecks[key] = Math.min(Number.MAX_SAFE_INTEGER, captureChecks[key] + 1);
      }
    },
    // Composition must call this synchronously inside registry.withContext.
    // The supplied source comes from the media runtime, never from the command.
    execute(command: MainBoardCommand, resolved: ResolvedBoard): Result {
      const { requestId, kind, payload } = command;
      const { context, source, phase } = resolved;
      const fail = (code: string): Result => ({ ack: boardError(requestId, code) });
      if (!enabled) return fail('DEPENDENCY_UNAVAILABLE');
      const expectedScope =
        'board' in payload ? payload.board.scope : (payload.scope ?? { type: 'MAIN' as const });
      if (!sameSessionScope(expectedScope, context.scope)) return fail('FORBIDDEN');
      if (
        command.sessionId !== context.sessionId ||
        command.epoch !== context.epoch ||
        command.callGeneration !== context.callGeneration ||
        command.expectedPolicyRevision !== context.policyRevision ||
        command.audienceEpoch !== context.audienceEpoch
      )
        return fail('CONFLICT');
      if (
        context.scope.type === 'MAIN' &&
        kind !== 'SNAPSHOT' &&
        (phase !== 'GUIDANCE' ||
          context.role !== 'HOST' ||
          context.host?.participantId !== context.participantId)
      )
        return fail('FORBIDDEN');
      if (context.scope.type === 'GROUP') {
        if (!groupConfig) return fail('DEPENDENCY_UNAVAILABLE');
        if (
          (context.scope.mode === 'DISCUSSION' && phase !== 'GUIDANCE') ||
          (context.scope.mode === 'ACTIVITY' &&
            (phase !== 'ACTIVITY' || Date.parse(context.scope.deadline) <= wallClock()))
        )
          return fail('CONFLICT');
        if (
          kind === 'CLEAR' &&
          context.role !== 'HOST' &&
          (boards.get(keyOf(context.sessionId, context.epoch, context.scope))?.frame
            ?.ownerParticipantId ?? resolved.sourceOwnerId) !== context.participantId
        )
          return fail('FORBIDDEN');
      }
      if (
        source &&
        (context.scope.type === 'MAIN' || context.scope.mode === 'DISCUSSION'
          ? source.scope.type !== 'MAIN'
          : !sameSessionScope(source.scope, context.scope))
      )
        return fail('SOURCE_CHANGED');

      const key = keyOf(context.sessionId, context.epoch, context.scope);
      let board = boards.get(key);
      if (board && !board.frame && (!source || !sameSource(board.context.source, source))) {
        intents.retire(board.context, source ? 'SOURCE_CHANGED' : 'SOURCE_ENDED');
        boards.delete(key);
        board = undefined;
      }
      if (
        !board?.frame &&
        (!source || !sameSource(source, 'board' in payload ? payload.board.source : payload.source))
      )
        return fail('SOURCE_CHANGED');

      if (kind === 'SNAPSHOT') {
        if (!board) {
          if (boards.size >= mainBoardLimits.boards) return fail('SERVER_BUSY');
          board = {
            context: mainBoardContextSchema.parse({
              sessionId: context.sessionId,
              epoch: context.epoch,
              scope:
                context.scope.type === 'MAIN'
                  ? { type: 'MAIN' }
                  : { type: 'GROUP', groupId: context.scope.groupId, mode: context.scope.mode },
              boardId: randomUUID(),
              contextVersion: source!.sourceRevision,
              source: source!,
            }),
            version: 0,
            sequence: 0,
            bytes: 0,
            previewAt: -Infinity,
            strokes: new Map(),
            receipts: new Map(),
          };
          boards.set(key, board);
        }
        return {
          ack: {
            requestId,
            data: {
              kind: 'SNAPSHOT',
              serverTime: new Date(wallClock()).toISOString(),
              context: board.context,
              sequence: board.sequence,
              version: board.version,
              strokes: [...board.strokes.values()].map(({ stroke }) => stroke),
              ...(context.scope.type === 'GROUP' && {
                intent: intents.current(board.context.boardId),
                frame: board.frame ?? null,
              }),
            },
          },
        };
      }
      if (!board || !sameBoard(board.context, command.payload.board)) return fail('CONFLICT');
      if (board.frameRetiring) return fail('CONFLICT');

      if (kind === 'PREVIEW') {
        const time = now();
        if (time - board.previewAt < mainBoardLimits.previewIntervalMs) return fail('RATE_LIMITED');
        board.previewAt = time;
        const { color, width, points } = command.payload;
        return {
          ack: { requestId, data: { kind: 'PREVIEW' } },
          preview: {
            context: board.context,
            authorId: context.participantId,
            policyRevision: context.policyRevision,
            color,
            width,
            points,
          },
        };
      }

      const fingerprint = createHash('sha256').update(JSON.stringify(command)).digest('hex');
      const receiptKey = `${context.participantId}:${requestId}`;
      const existing = board.receipts.get(receiptKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) return fail('CONFLICT');
        return {
          ack: {
            requestId,
            data: {
              kind: 'MUTATION',
              duplicate: true,
              context: board.context,
              sequence: existing.sequence,
              version: existing.version,
            },
          },
        };
      }
      if (command.payload.baseVersion !== board.version) return fail('CONFLICT');
      if (board.version === Number.MAX_SAFE_INTEGER) return fail('SERVER_BUSY');

      const stamp = {
        serverTime: new Date(wallClock()).toISOString(),
        context: board.context,
        sequence: board.sequence + 1,
        version: board.version + 1,
      };
      let event: MainBoardEvent;
      switch (kind) {
        case 'COMMIT': {
          if (command.payload.temporary && context.scope.type !== 'MAIN') return fail('FORBIDDEN');
          const ttl =
            context.scope.type === 'MAIN'
              ? command.payload.temporary
                ? mainBoardLimits.mainTemporaryStrokeMs
                : undefined
              : !board.frame
                ? groupConfig?.liveStrokeTtlMs
                : undefined;
          const stroke: MainBoardStroke = {
            ...command.payload.stroke,
            id: randomUUID(),
            authorId: context.participantId,
            ...(board.frame && { frameId: board.frame.frameId }),
            ...(ttl !== undefined && { expiresAt: new Date(wallClock() + ttl).toISOString() }),
          };
          const bytes = Buffer.byteLength(JSON.stringify(stroke));
          if (
            bytes > mainBoardLimits.strokeBytes ||
            board.bytes + bytes > mainBoardLimits.boardBytes ||
            board.strokes.size >= mainBoardLimits.strokes
          )
            return fail('SERVER_BUSY');
          board.strokes.set(stroke.id, { stroke, bytes });
          board.bytes += bytes;
          event = { kind, ...stamp, stroke };
          break;
        }
        case 'ERASE':
        case 'UNDO': {
          const previous =
            command.kind === 'ERASE'
              ? board.strokes.get(command.payload.strokeId)
              : [...board.strokes.values()]
                  .reverse()
                  .find(({ stroke }) => stroke.authorId === context.participantId);
          if (!previous) return fail('CONFLICT');
          if (previous.stroke.authorId !== context.participantId) return fail('FORBIDDEN');
          board.strokes.delete(previous.stroke.id);
          board.bytes -= previous.bytes;
          event = { kind: 'UNDO', ...stamp, strokeId: previous.stroke.id };
          break;
        }
        case 'CLEAR':
          board.strokes.clear();
          board.bytes = 0;
          event = { kind, ...stamp };
          break;
      }
      board.sequence = stamp.sequence;
      board.version = stamp.version;
      board.receipts.set(receiptKey, {
        fingerprint,
        sequence: stamp.sequence,
        version: stamp.version,
      });
      if (board.receipts.size > mainBoardLimits.receipts)
        board.receipts.delete(board.receipts.keys().next().value!);
      return {
        ack: { requestId, data: { kind: 'MUTATION', duplicate: false, event, ...stamp } },
        event,
      };
    },
    // A late callback for an old publication cannot delete its replacement.
    sourceChanged(sessionId: string, epoch: string, source: MainBoardSource): void {
      for (const [key, board] of boards) {
        if (board.frame) continue;
        if (
          board.context.sessionId !== sessionId ||
          board.context.epoch !== epoch ||
          !sameSessionScope(board.context.source.scope, source.scope) ||
          sameSource(board.context.source, source)
        )
          continue;
        intents.retire(board.context, 'SOURCE_CHANGED');
        boards.delete(key);
      }
    },
    endSource(sessionId: string, epoch: string, source: MainBoardSource): void {
      for (const [key, board] of boards) {
        if (board.frame) continue;
        if (
          board.context.sessionId !== sessionId ||
          board.context.epoch !== epoch ||
          !sameSource(board.context.source, source)
        )
          continue;
        intents.retire(board.context, 'SOURCE_ENDED');
        boards.delete(key);
      }
    },
    // The signaling adapter has already resolved actor + source under the M4 gate.
    executeIntent(
      command: BoardIntentCommand,
      resolved: ResolvedBoard,
    ): { ack: BoardIntentAck; event?: MainBoardEvent } {
      // Validate authority without admitting preview traffic or mutating the preview budget.
      const { context, source } = resolved;
      const fail = (code: string): { ack: BoardIntentAck } => ({
        ack: {
          requestId: command.requestId,
          error: { code, message: 'Không thể giữ chỗ tạm dừng hình của nhóm.' },
        },
      });
      if (!enabled) return fail('DEPENDENCY_UNAVAILABLE');
      if (context.scope.type !== 'GROUP') return fail('FORBIDDEN');
      if (!groupConfig) return fail('DEPENDENCY_UNAVAILABLE');
      if (
        command.sessionId !== context.sessionId ||
        command.epoch !== context.epoch ||
        command.callGeneration !== context.callGeneration ||
        command.audienceEpoch !== context.audienceEpoch ||
        command.expectedPolicyRevision !== context.policyRevision
      )
        return fail('CONFLICT');
      if (!sameSessionScope(command.payload.board.scope, context.scope)) return fail('FORBIDDEN');
      const board = boards.get(keyOf(context.sessionId, context.epoch, context.scope));
      if (
        !source ||
        !board ||
        !sameSource(board.context.source, source) ||
        !sameBoard(board.context, command.payload.board)
      )
        return fail('SOURCE_CHANGED');
      if (
        (context.scope.mode === 'DISCUSSION' && resolved.phase !== 'GUIDANCE') ||
        (context.scope.mode === 'ACTIVITY' &&
          (resolved.phase !== 'ACTIVITY' || Date.parse(context.scope.deadline) <= wallClock()))
      )
        return fail('CONFLICT');
      const previous = intents.current(board.context.boardId);
      if (board.frame) return fail('CONFLICT');
      const ack = intents.execute(command, context, board.version);
      const current = intents.current(board.context.boardId);
      if ('data' in ack && previous?.intentId !== current?.intentId) {
        board.version++;
        board.sequence++;
        return {
          ack,
          event: {
            kind: 'INTENT',
            serverTime: new Date(wallClock()).toISOString(),
            context: board.context,
            sequence: board.sequence,
            version: board.version,
            intent: current,
          },
        };
      }
      return { ack };
    },
    resolveIntent(
      input: BoardIntentResolve,
      context: LiveContext,
      source: MainBoardSource | undefined,
    ) {
      if (!enabled) return { ok: false as const, errorCode: 'DEPENDENCY_UNAVAILABLE' as const };
      const board = boards.get(keyOf(context.sessionId, context.epoch, context.scope));
      if (context.scope.type !== 'GROUP' || !sameSessionScope(input.context.scope, context.scope))
        return { ok: false as const, errorCode: 'FORBIDDEN' as const };
      if (
        !source ||
        !board ||
        !sameSource(board.context.source, source) ||
        !sameBoard(board.context, input.context)
      )
        return { ok: false as const, errorCode: 'CONFLICT' as const };
      return intents.resolve(input, context);
    },
    validateFrame(input: BoardFrameRequest, resolved: ResolvedBoard) {
      const board = frameBoard(input, resolved);
      return { frame: board.frame, version: board.version };
    },
    validateFrameCommit(input: BoardFrameCommit, resolved: ResolvedBoard): BoardIntent | undefined {
      const board = frameBoard(input, resolved);
      if (board.frame) {
        if (board.frame.fileId === input.fileId && board.frame.intentId === input.intentId) return;
        throw new Error('CONFLICT');
      }
      if (!sameSource(board.context.source, resolved.source)) throw new Error('SOURCE_CHANGED');
      const intent = intents.current(board.context.boardId);
      if (!intent || intent.intentId !== input.intentId || input.baseVersion !== board.version)
        throw new Error('CONFLICT');
      if (
        intent.owner.participantId !== resolved.context.participantId ||
        intent.owner.callGeneration !== resolved.context.callGeneration ||
        intent.owner.audienceEpoch !== resolved.context.audienceEpoch
      )
        throw new Error('FORBIDDEN');
      return intent;
    },
    publishFrame(input: BoardFrameCommit, resolved: ResolvedBoard, frame: BoardFrozenFrame) {
      const intent = this.validateFrameCommit(input, resolved);
      const board = frameBoard(input, resolved);
      if (intent) {
        if (board.version >= Number.MAX_SAFE_INTEGER - 1) throw new Error('SERVER_BUSY');
        intents.retire(board.context, 'CANCELLED');
        board.frame = frame;
        board.framePublishedAt = new Date(wallClock()).toISOString();
        board.strokes.clear();
        board.bytes = 0;
        board.receipts.clear();
        board.version++;
        board.sequence++;
      }
      return frameEvent(board);
    },
    resumeFrame(input: BoardFrameResume, resolved: ResolvedBoard) {
      const board = frameBoard(input, resolved);
      // Exact frame identity prevents a delayed retry from resuming a replacement.
      if (
        !board.frame ||
        board.frame.frameId !== input.frameId ||
        input.baseVersion !== board.version
      )
        throw new Error('CONFLICT');
      const frame = board.frame;
      delete board.frame;
      delete board.framePublishedAt;
      intents.retire(board.context, 'CANCELLED');
      board.strokes.clear();
      board.bytes = 0;
      board.receipts.clear();
      board.version++;
      board.sequence++;
      const event = frameEvent(board);
      // Next snapshot creates a context for the current source (or shows no source).
      boards.delete(
        keyOf(resolved.context.sessionId, resolved.context.epoch, resolved.context.scope),
      );
      return { frame, event };
    },
    beginFrameResume(input: BoardFrameResume, resolved: ResolvedBoard) {
      const board = frameBoard(input, resolved);
      if (board.frame?.frameId !== input.frameId || input.baseVersion !== board.version)
        throw new Error('CONFLICT');
      board.frameRetiring = true;
    },
    sweep() {
      intents.sweep();
      for (const board of boards.values()) {
        for (const [id, { stroke, bytes }] of board.strokes) {
          if (stroke.expiresAt && Date.parse(stroke.expiresAt) <= wallClock()) {
            board.strokes.delete(id);
            board.bytes -= bytes;
          }
        }
      }
    },
    revoke(request: SessionCleanupRequest): SessionCleanupResult {
      const { reason: _reason, ...identity } = request;
      void _reason;
      intents.revoke(request);
      if (request.target.type === 'SCOPE') {
        for (const [key, board] of boards) {
          if (
            board.context.sessionId !== request.sessionId ||
            board.context.epoch !== request.epoch ||
            !(
              request.reason === 'SESSION_ENDED' ||
              sameSessionScope(board.context.scope, request.target.scope)
            )
          )
            continue;
          intents.retire(
            board.context,
            request.reason === 'SESSION_ENDED' ? 'SESSION_ENDED' : 'SCOPE_CLOSED',
          );
          boards.delete(key);
        }
      }
      return {
        ...identity,
        outcome: { permissionRevoked: true, pendingInvalidated: true, cleanupPending: false },
      };
    },
    isEnabled(): boolean {
      return enabled;
    },
    setEnabled(next: boolean): void {
      enabled = next;
      if (!enabled) {
        boards.clear();
        intents.clear();
      }
    },
    clear(): void {
      boards.clear();
      intents.clear();
    },
  };
}
