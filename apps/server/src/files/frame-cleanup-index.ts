// Both the FRAME service and the meeting sweeper use the same non-unique index.
export const frameCleanupIndex = {
  collection: 'files',
  name: 'ix_board_frame_cleanup',
  key: { purpose: 1, storageBucket: 1, cleanupAfter: 1, _id: 1 },
} as const;

export const legacyFrameCleanupIndex = {
  ...frameCleanupIndex,
  name: 'ix_frame_pending_cleanup',
} as const;
