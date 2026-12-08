import { createHash, randomUUID } from 'node:crypto';
import { boardIntentConfigSchema, mainBoardLimits } from '@colearnia/contracts';
import type {
  BoardIntent,
  BoardIntentAck,
  BoardIntentCommand,
  BoardIntentConfig,
  BoardIntentInvalidation,
  BoardIntentResolve,
  BoardIntentResolution,
  LiveContext,
  MainBoardContext,
  SessionCleanupRequest,
} from '@colearnia/contracts';

type Receipt = { fingerprint: string; ack: BoardIntentAck };
type Slot = { intent?: BoardIntent; receipts: Map<string, Receipt> };
type Reason = BoardIntentInvalidation['reason'];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const stamp = ({ participantId, callGeneration, audienceEpoch, policyRevision }: LiveContext) => ({
  participantId,
  callGeneration,
  audienceEpoch,
  policyRevision,
});
const sameOwner = (intent: BoardIntent, context: LiveContext) =>
  intent.owner.participantId === context.participantId &&
  intent.owner.callGeneration === context.callGeneration &&
  intent.owner.audienceEpoch === context.audienceEpoch;

// All mutations are synchronous within the existing M4 authority gate. No I/O or per-intent timers.
export function createFreezeIntents(config: BoardIntentConfig | undefined, now = Date.now) {
  const limits = config && boardIntentConfigSchema.parse(config);
  const slots = new Map<string, Slot>();
  const forget = (slot: Slot, reason: Reason): BoardIntentInvalidation | undefined => {
    if (!slot.intent) return;
    const record = { intent: slot.intent, reason };
    delete slot.intent;
    return record;
  };
  function expire(slot: Slot) {
    if (slot.intent && Date.parse(slot.intent.expiresAt) <= now()) forget(slot, 'INTENT_EXPIRED');
  }
  return {
    current(boardId: string): BoardIntent | null {
      const slot = slots.get(boardId);
      if (!slot) return null;
      expire(slot);
      return slot.intent ? structuredClone(slot.intent) : null;
    },
    execute(command: BoardIntentCommand, context: LiveContext, version: number): BoardIntentAck {
      const { requestId, payload } = command;
      const fail = (code: string): BoardIntentAck => ({
        requestId,
        error: { code, message: 'Không thể giữ chỗ tạm dừng hình của nhóm.' },
      });
      if (!limits) return fail('DEPENDENCY_UNAVAILABLE');
      let slot = slots.get(payload.board.boardId);
      if (!slot) {
        if (slots.size >= mainBoardLimits.boards) return fail('SERVER_BUSY');
        slot = { receipts: new Map() };
        slots.set(payload.board.boardId, slot);
      }
      expire(slot);
      const key = `${context.participantId}:${requestId}`;
      const fingerprint = createHash('sha256').update(JSON.stringify(command)).digest('hex');
      const receipt = slot.receipts.get(key);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) return fail('CONFLICT');
        if (
          'data' in receipt.ack &&
          receipt.ack.data.kind === 'BEGIN' &&
          slot.intent?.intentId !== receipt.ack.data.intent.intentId
        )
          return fail('CONFLICT');
        return structuredClone(receipt.ack);
      }
      let ack: BoardIntentAck;
      if (command.kind === 'BEGIN') {
        if (command.payload.baseVersion !== version || version === Number.MAX_SAFE_INTEGER)
          return fail('CONFLICT');
        if (slot.intent) return fail('CONFLICT');
        const createdAt = now();
        const intent: BoardIntent = {
          intentId: randomUUID(),
          operationId: requestId,
          context: command.payload.board,
          owner: stamp(context),
          createdAt: new Date(createdAt).toISOString(),
          expiresAt: new Date(createdAt + limits.ttlMs).toISOString(),
          state: 'RESERVED',
        };
        slot.intent = intent;
        ack = { requestId, data: { kind: 'BEGIN', intent } };
      } else {
        const intent = slot.intent;
        if (!intent || intent.intentId !== command.payload.intentId) return fail('CONFLICT');
        if (!sameOwner(intent, context)) return fail('FORBIDDEN');
        forget(slot, 'CANCELLED');
        ack = {
          requestId,
          data: { kind: 'CANCEL', intentId: intent.intentId, state: 'CANCELLED' },
        };
      }
      slot.receipts.set(key, { fingerprint, ack });
      if (slot.receipts.size > mainBoardLimits.receipts)
        slot.receipts.delete(slot.receipts.keys().next().value!);
      return structuredClone(ack);
    },
    resolve(input: BoardIntentResolve, context: LiveContext): BoardIntentResolution {
      if (!limits) return { ok: false, errorCode: 'DEPENDENCY_UNAVAILABLE' };
      const slot = slots.get(input.context.boardId);
      if (slot) expire(slot);
      const intent = slot?.intent;
      if (!intent || intent.intentId !== input.intentId || !same(intent.context, input.context))
        return { ok: false, errorCode: 'CONFLICT' };
      if (!same(intent.owner, input.owner) || !sameOwner(intent, context))
        return { ok: false, errorCode: 'FORBIDDEN' };
      return { ok: true, intent: structuredClone(intent) };
    },
    retire(context: MainBoardContext, reason: Reason): BoardIntentInvalidation | undefined {
      const slot = slots.get(context.boardId);
      if (!slot) return;
      const record = forget(slot, reason);
      slots.delete(context.boardId);
      return record;
    },
    revoke(request: SessionCleanupRequest): void {
      for (const slot of slots.values()) {
        const intent = slot.intent;
        if (
          !intent ||
          intent.context.sessionId !== request.sessionId ||
          intent.context.epoch !== request.epoch
        )
          continue;
        const target = request.target;
        if (target.type === 'SCOPE') continue; // Runtime retires the matching board scope.
        if (
          !('callGeneration' in request) ||
          intent.owner.participantId !== target.participantId ||
          intent.owner.callGeneration !== request.callGeneration
        )
          continue;
        if (target.type === 'HOST_ROLE' && intent.owner.policyRevision > target.policyRevision)
          continue;
        if (
          target.type === 'PARTICIPANT_SCOPE' &&
          (target.scope.type !== 'GROUP' ||
            intent.context.scope.groupId !== target.scope.groupId ||
            intent.owner.audienceEpoch !== target.audienceEpoch)
        )
          continue;
        forget(slot, request.reason === 'ACCESS_REVOKED' ? 'ACCESS_REVOKED' : 'LEFT');
      }
    },
    sweep() {
      for (const slot of slots.values()) expire(slot);
    },
    clear() {
      slots.clear();
    },
  };
}
