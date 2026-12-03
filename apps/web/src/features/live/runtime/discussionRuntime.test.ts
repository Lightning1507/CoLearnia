import { expect, it, vi } from 'vitest';
import { DiscussionRuntime } from './discussionRuntime';
import type { SessionProjectionState } from './sessionProjectionRuntime';
import { context } from '../../../../test/browser/camera-tiles/fixtures';

function fixture() {
  const projection = {
    getSnapshot: () =>
      ({ status: 'ready', cursor: context, projection: null }) as SessionProjectionState,
    resync: vi.fn(),
  };
  const abort = new AbortController();
  const command = vi.fn<ConstructorParameters<typeof DiscussionRuntime>[1]>();
  const runtime = new DiscussionRuntime(projection, command, abort.signal);
  const completed = (requestId: string, pending = false, cleanupPending = false) => ({
    requestId,
    data: {
      status: pending ? 'pending' : 'completed',
      result: {
        groupId: crypto.randomUUID(),
        policyRevision: 2,
        cleanupPending,
      },
    },
  });
  return { runtime, projection, abort, command, completed };
}

it('keeps the original command identity across uncertain delivery and pending cleanup', async () => {
  const f = fixture();
  f.command
    .mockRejectedValueOnce(new Error('ACK lost'))
    .mockImplementationOnce(async (_, input) => f.completed(input.requestId, true))
    .mockImplementationOnce(async (_, input) => f.completed(input.requestId, false, true));
  await f.runtime.run('discussion.join', { groupId: crypto.randomUUID() });
  expect(f.runtime.getSnapshot().phase).toBe('unknown');
  await f.runtime.run('discussion.leave', { groupId: crypto.randomUUID() });
  expect(f.command).toHaveBeenCalledTimes(1);
  await f.runtime.retry();
  expect(f.runtime.getSnapshot().phase).toBe('pending');
  await f.runtime.retry();
  expect(f.runtime.getSnapshot().phase).toBe('idle');
  expect(f.runtime.getSnapshot().message).toContain('dọn dẹp');
  expect(f.command.mock.calls[0]).toEqual(f.command.mock.calls[1]);
  expect(f.command.mock.calls[1]).toEqual(f.command.mock.calls[2]);
  expect(f.projection.resync).toHaveBeenCalledTimes(3);
});

it('does not publish a late command outcome or resync a replaced call', async () => {
  const f = fixture();
  let resolve!: (value: unknown) => void;
  f.command.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const job = f.runtime.run('discussion.join', { groupId: crypto.randomUUID() });
  f.abort.abort();
  resolve(f.completed(f.command.mock.calls[0]![1].requestId));
  await job;
  expect(f.projection.resync).not.toHaveBeenCalled();
});

it('resyncs after a denied command without treating an ACK as a membership grant', async () => {
  const f = fixture();
  f.command.mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    error: { code: 'FORBIDDEN', message: 'Denied' },
  }));
  await f.runtime.run('discussion.join', { groupId: crypto.randomUUID() });
  expect(f.runtime.getSnapshot().phase).toBe('error');
  expect(f.projection.resync).toHaveBeenCalledOnce();
});

it('does not send an invalid roster or create another intent while sending', async () => {
  const f = fixture();
  await f.runtime.run('discussion.create', { name: 'A', purpose: '', rosterParticipantIds: [] });
  expect(f.command).not.toHaveBeenCalled();
  expect(f.runtime.getSnapshot().phase).toBe('error');
  f.command.mockImplementation(() => new Promise(() => {}));
  void f.runtime.run('discussion.join', { groupId: crypto.randomUUID() });
  await f.runtime.retry();
  expect(f.command).toHaveBeenCalledOnce();
  f.abort.abort();
});
