import { isDeepStrictEqual } from 'node:util';
import type { BoardFrameCommand } from '@colearnia/contracts';

type RetirementCommand = Extract<BoardFrameCommand, { kind: 'RELEASE' | 'INVALIDATE' }>;
type Identity = Pick<RetirementCommand, 'context' | 'owner' | 'intentId' | 'frameId'>;
type Reference = NonNullable<RetirementCommand['artifact']>;

// This is the state the consumer must read in the same transaction or gate
// that serializes with publication. It is not a database document shape.
export type BoardFrameRetirementState = Identity &
  (
    | { phase: 'UNPUBLISHED'; artifact: Reference | null }
    | { phase: 'PUBLISHED'; artifact: Reference; contextEnded: boolean }
  );

type Retirement =
  | { action: 'CANCEL_INTENT'; reference: Reference | null }
  | { action: 'RELEASE_REFERENCE'; reference: Reference }
  | { action: 'REJECT'; errorCode: 'CONFLICT' };

const conflict = { action: 'REJECT', errorCode: 'CONFLICT' } as const;

export function resolveBoardFrameRetirement(
  command: RetirementCommand,
  stored: BoardFrameRetirementState,
): Retirement {
  if (
    command.intentId !== stored.intentId ||
    command.frameId !== stored.frameId ||
    !isDeepStrictEqual(command.context, stored.context) ||
    !isDeepStrictEqual(command.owner, stored.owner) ||
    !isDeepStrictEqual(command.artifact, stored.artifact)
  ) {
    return conflict;
  }

  if (command.kind === 'INVALIDATE' && command.target === 'UNPUBLISHED_INTENT') {
    // The old command has no authority once this intent is published.
    return stored.phase === 'UNPUBLISHED'
      ? { action: 'CANCEL_INTENT', reference: stored.artifact }
      : conflict;
  }

  if (stored.phase !== 'PUBLISHED' || (command.kind === 'INVALIDATE' && !stored.contextEnded)) {
    return conflict;
  }

  // This only retires the named reference. The provider decides whether any
  // byte cleanup is possible using the current references in the transaction.
  return { action: 'RELEASE_REFERENCE', reference: stored.artifact };
}
