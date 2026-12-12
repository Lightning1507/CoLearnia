import { expect, it } from 'vitest';
import { createThreadCounts } from './thread-counts';

it('uses absolute counts and revision to reject duplicate or late snapshot/event updates', () => {
  const counts = createThreadCounts(2);
  counts.accept({ rootMessageId: 'root', replyCount: 3, revision: 8 });
  counts.accept({ rootMessageId: 'root', replyCount: 3, revision: 8 });
  counts.accept({ rootMessageId: 'root', replyCount: 1, revision: 2 });
  expect(counts.get('root')).toBe(3);
  counts.accept({ rootMessageId: 'root', replyCount: 4, revision: 9 });
  expect(counts.get('root')).toBe(4);
  counts.accept({ rootMessageId: 'other', replyCount: 0, revision: 0 });
  expect(() => counts.accept({ rootMessageId: 'overflow', replyCount: 0, revision: 0 })).toThrow();
});
