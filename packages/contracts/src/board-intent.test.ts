import { describe, expect, it } from 'vitest';
import {
  boardIntentCommandSchema,
  boardIntentConfigSchema,
  groupBoardConfigSchema,
  boardIntentInvalidationSchema,
} from './board-intent.js';

describe('board intent admission contracts', () => {
  it.each([undefined, null, {}, { ttlMs: 0 }, { ttlMs: 120001 }, { ttlMs: 5000, enabled: true }])(
    'does not infer a production TTL from %j',
    (input) => {
      expect(boardIntentConfigSchema.safeParse(input).success).toBe(false);
    },
  );
  it('bounds explicit configuration and rejects a MAIN or client-authored freeze grant', () => {
    expect(boardIntentConfigSchema.safeParse({ ttlMs: 5000 }).success).toBe(true);
    expect(groupBoardConfigSchema.safeParse({ liveStrokeTtlMs: 2000 }).success).toBe(true);
    expect(groupBoardConfigSchema.safeParse({ liveStrokeTtlMs: Infinity }).success).toBe(false);
    expect(
      boardIntentCommandSchema.safeParse({
        kind: 'BEGIN',
        actorId: 'forged',
        payload: {
          board: { scope: { type: 'MAIN' } },
          baseVersion: 0,
        },
      }).success,
    ).toBe(false);
    expect(boardIntentInvalidationSchema.safeParse({ intentId: 'alone' }).success).toBe(false);
  });
});
