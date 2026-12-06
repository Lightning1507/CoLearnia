import { createHash, randomUUID } from 'node:crypto';
import type {
  LiveContext,
  SessionCleanupRequest,
  SessionCleanupResult,
} from '@colearnia/contracts';
import { mainBoardLimits } from '@colearnia/contracts';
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
};
type Result = { ack: MainBoardAck; event?: MainBoardEvent; preview?: MainBoardPreview };

function sameSource(a: MainBoardSource, b: MainBoardSource): boolean {
  return (
    a.sourceId === b.sourceId &&
    a.sourceGeneration === b.sourceGeneration &&
    a.sourceRevision === b.sourceRevision
  );
}

function sameBoard(a: MainBoardContext, b: MainBoardContext): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.epoch === b.epoch &&
    a.boardId === b.boardId &&
    a.contextVersion === b.contextVersion &&
    sameSource(a.source, b.source)
  );
}

export function boardError(requestId: string, code: string): MainBoardAck {
  return { requestId, error: { code, message: 'Không thể thực hiện thao tác bảng vẽ.' } };
}

export function createMainBoardRuntime({
  enabled: initiallyEnabled,
  now = () => performance.now(),
}: {
  enabled: boolean;
  now?(): number;
}) {
  const boards = new Map<string, Board>();
  let enabled = initiallyEnabled;
  const keyOf = (sessionId: string, epoch: string) => `${sessionId}:${epoch}`;

  return {
    // Composition must call this synchronously inside registry.withContext.
    // The supplied source comes from the media runtime, never from the command.
    execute(command: MainBoardCommand, resolved: ResolvedBoard): Result {
      const { requestId, kind, payload } = command;
      const { context, source, phase } = resolved;
      const fail = (code: string): Result => ({ ack: boardError(requestId, code) });
      if (!enabled) return fail('DEPENDENCY_UNAVAILABLE');
      if (context.scope.type !== 'MAIN') return fail('FORBIDDEN');
      if (
        command.sessionId !== context.sessionId ||
        command.epoch !== context.epoch ||
        command.callGeneration !== context.callGeneration ||
        command.expectedPolicyRevision !== context.policyRevision ||
        command.audienceEpoch !== context.audienceEpoch
      )
        return fail('CONFLICT');
      if (
        kind !== 'SNAPSHOT' &&
        (phase !== 'GUIDANCE' ||
          context.role !== 'HOST' ||
          context.host?.participantId !== context.participantId)
      )
        return fail('FORBIDDEN');

      const key = keyOf(context.sessionId, context.epoch);
      let board = boards.get(key);
      if (board && (!source || !sameSource(board.context.source, source))) {
        boards.delete(key);
        board = undefined;
      }
      if (
        !source ||
        !sameSource(source, 'board' in payload ? payload.board.source : payload.source)
      )
        return fail('SOURCE_CHANGED');

      if (kind === 'SNAPSHOT') {
        if (!board) {
          if (boards.size >= mainBoardLimits.boards) return fail('SERVER_BUSY');
          board = {
            context: {
              sessionId: context.sessionId,
              epoch: context.epoch,
              scope: { type: 'MAIN' },
              boardId: randomUUID(),
              contextVersion: source.sourceRevision,
              source,
            },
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
              context: board.context,
              sequence: board.sequence,
              version: board.version,
              strokes: [...board.strokes.values()].map(({ stroke }) => stroke),
            },
          },
        };
      }
      if (!board || !sameBoard(board.context, command.payload.board)) return fail('CONFLICT');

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
        context: board.context,
        sequence: board.sequence + 1,
        version: board.version + 1,
      };
      let event: MainBoardEvent;
      switch (kind) {
        case 'COMMIT': {
          const stroke: MainBoardStroke = {
            ...command.payload.stroke,
            id: randomUUID(),
            authorId: context.participantId,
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
        case 'UNDO': {
          const previous = [...board.strokes.values()]
            .reverse()
            .find(({ stroke }) => stroke.authorId === context.participantId);
          if (!previous) return fail('CONFLICT');
          board.strokes.delete(previous.stroke.id);
          board.bytes -= previous.bytes;
          event = { kind, ...stamp, strokeId: previous.stroke.id };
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
    endSource(sessionId: string, epoch: string, source: MainBoardSource): void {
      const key = keyOf(sessionId, epoch);
      const board = boards.get(key);
      if (board && sameSource(board.context.source, source)) boards.delete(key);
    },
    revoke(request: SessionCleanupRequest): SessionCleanupResult {
      const { reason: _reason, ...identity } = request;
      void _reason;
      if (request.target.type === 'SCOPE' && request.target.scope.type === 'MAIN')
        boards.delete(keyOf(request.sessionId, request.epoch));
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
      if (!enabled) boards.clear();
    },
    clear(): void {
      boards.clear();
    },
  };
}
