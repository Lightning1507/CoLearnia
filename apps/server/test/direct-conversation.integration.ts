import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { DatabaseDeadlineError } from '../src/lib/database.js';
import { createDirectAccess } from '../src/messaging/direct-access.js';
import { createDirectChat } from '../src/messaging/direct-chat.js';
import * as textMessages from '../src/messaging/text-message.js';
import { createTextSendLedger, textSendLedgerIndex } from '../src/messaging/text-send-ledger.js';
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

it('keeps no lease after a late watermark and preserves a live lease on failed replacement', async () => {
  const a = await fixture();
  const b = await fixture();
  const { Membership } = workspaceModels(database.connection);
  await Membership.create({
    workspaceId: a.workspace.id,
    userId: b.user.id,
    role: 'MEMBER',
    status: 'ACTIVE',
    incarnation: 1,
    revision: 0,
    joinedAt: new Date(),
    removedAt: null,
  });
  const config = { ...budget, handlers: { ...budget.handlers, text: budget.handlers.history! } };
  const current = () => true;
  const { open } = createDirectConversationService(database, coordinator, access, current, config);
  const { workspaceId, id: conversationId } = await open(a.identity, a.workspace.id, b.user.id);
  const scope = { workspaceId, conversationId };
  const { collection, name, key, unique } = textSendLedgerIndex;
  await database.connection.db!.collection(collection).createIndex(key, { name, unique });
  const ledger = createTextSendLedger(database, 16);
  await ledger.start(() => 5000);

  // Resolve the actual MongoDB watermark, then advance only the admission clock.
  const repository = textMessages.createTextMessageRepository(database, undefined, ledger);
  const highWater = repository.highWater.bind(repository);
  const watermarks = vi.spyOn(repository, 'highWater');
  const factory = vi
    .spyOn(textMessages, 'createTextMessageRepository')
    .mockReturnValueOnce(repository);
  const chat = createDirectChat({
    database,
    coordinator,
    ready: current,
    sendReady: current,
    ledger,
    resolve: createDirectAccess(database, access, current),
    budget: config,
    syncLimits: { subscriptions: 1, perUser: 1, leaseMs: 60_000, revocationRecords: 16 },
  });
  factory.mockRestore();

  async function lateSubscribe(owner: string, emit: () => boolean) {
    const subscription = config.handlers.subscription;
    if (!subscription) throw new Error('Expected a subscription budget for the DM fixture');
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now');
    watermarks.mockImplementationOnce(async (...args) => {
      const result = await highWater(...args);
      clock.mockImplementation(() => now() + subscription.executionMs + 1);
      return result;
    });
    try {
      await expect(chat.subscribe(b.identity, scope, owner, emit)).rejects.toBeInstanceOf(
        DatabaseDeadlineError,
      );
    } finally {
      clock.mockRestore();
    }
  }
  const failed = vi.fn(() => true);
  const live = vi.fn(() => true);
  try {
    await lateSubscribe('first socket', failed);
    const subscribed = await chat.subscribe(b.identity, scope, 'second socket', live);
    await lateSubscribe('second socket', failed);
    await chat.send(a.identity, scope, {
      text: 'After replacement failed',
      clientMessageId: randomUUID(),
    });
    await vi.waitFor(() =>
      expect(live).toHaveBeenCalledWith(
        'dm.message.created',
        expect.objectContaining({ subscriptionId: subscribed.subscriptionId }),
      ),
    );
    expect(failed).not.toHaveBeenCalled();

    chat.unsubscribe('second socket', subscribed.subscriptionId);
    const replaced = await chat.subscribe(b.identity, scope, 'third socket', live);
    chat.fence({ kind: 'WORKSPACE', workspaceId, userId: a.user.id });
    expect(live).toHaveBeenLastCalledWith('dm.invalidated', {
      subscriptionId: replaced.subscriptionId,
      reason: 'ACCESS_REVOKED',
    });
    await expect(chat.subscribe(b.identity, scope, 'fourth socket', live)).resolves.toMatchObject({
      through: 1,
    });
  } finally {
    chat.stop();
  }
});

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
