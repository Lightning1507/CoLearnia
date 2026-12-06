import { expect, it } from 'vitest';
import { createDirectConversationService } from '../src/messaging/direct-conversation.js';
import { workspaceModels } from '../src/workspaces/workspace-models.js';
import {
  access,
  budget,
  Conversation,
  coordinator,
  database,
  fixture,
} from './text-sync.fixture.js';

it('opens one DIRECT pair per workspace and denies a removed member on reopen', async () => {
  const a = await fixture();
  const b = await fixture();
  const { Membership } = workspaceModels(database.connection);
  const member = (workspaceId: string, userId: string) =>
    Membership.create({
      workspaceId,
      userId,
      role: 'MEMBER',
      status: 'ACTIVE',
      incarnation: 1,
      revision: 0,
      joinedAt: new Date(),
      removedAt: null,
    });
  const outsider = await fixture();
  const peer = await member(a.workspace.id, b.user.id);
  const admin = await member(a.workspace.id, outsider.user.id);
  await Membership.updateOne({ _id: admin._id }, { $set: { role: 'ADMIN' } });
  await member(b.workspace.id, a.user.id);
  const { open, list } = createDirectConversationService(
    database,
    coordinator,
    access,
    () => true,
    {
      ...budget,
      handlers: { ...budget.handlers, text: budget.handlers.history! },
    },
  );
  const [first, second] = await Promise.all([
    open(a.identity, a.workspace.id, b.user.id),
    open(b.identity, a.workspace.id, a.user.id),
  ]);
  expect(first.id).toBe(second.id);
  expect(first).toMatchObject({ workspaceId: a.workspace.id, recipientId: b.user.id });
  expect(await Conversation.countDocuments({ workspaceId: a.workspace.id, kind: 'DIRECT' })).toBe(
    1,
  );
  expect((await open(a.identity, b.workspace.id, b.user.id)).id).not.toBe(first.id);
  await expect(open(a.identity, a.workspace.id, a.user.id)).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
  });
  expect(await list(outsider.identity, a.workspace.id, { limit: 2 })).toEqual({
    conversations: [],
    nextBefore: null,
  });
  const third = await open(a.identity, a.workspace.id, outsider.user.id);
  const page = await list(a.identity, a.workspace.id, { limit: 1 });
  expect(page).toEqual({ conversations: [third], nextBefore: third.id });
  expect(await list(a.identity, a.workspace.id, { limit: 1, before: page.nextBefore! })).toEqual({
    conversations: [first],
    nextBefore: null,
  });
  await Membership.updateOne(
    { _id: peer._id },
    { $set: { status: 'REMOVED', removedAt: new Date() } },
  );
  expect(await list(a.identity, a.workspace.id, { limit: 10 })).toEqual({
    conversations: [third],
    nextBefore: null,
  });
  await expect(list(b.identity, a.workspace.id, { limit: 10 })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(open(a.identity, a.workspace.id, b.user.id)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(open(b.identity, a.workspace.id, a.user.id)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await Membership.updateOne(
    { _id: peer._id },
    { $set: { status: 'ACTIVE', removedAt: null }, $inc: { incarnation: 1 } },
  );
  await expect(open(a.identity, a.workspace.id, b.user.id)).resolves.toEqual(first);
});
