import { expect, it } from 'vitest';
import { MessageIntegrity } from './message-integrity.js';
import { Measurements } from './measure.js';
import { evaluateRun } from './report.js';

const id = 'synthetic-client-id';
const intent = {
  clientMessageId: id,
  senderId: 'sender',
  text: 'intended payload',
  channelId: 'channel',
  conversationId: 'conversation',
  rootMessageId: 'root',
};
const message = {
  ...intent,
  id: 'durable-id',
  commitSeq: 1,
  createdAt: '2026-12-21T00:00:00.000Z',
};
const fields = { ...message, attachmentCount: 0, hasImage: false };
function fixture() {
  const ledger = new MessageIntegrity();
  ledger.expect(id, { ...intent }, { ...intent });
  return ledger;
}
function result(ledger: MessageIntegrity, row: Record<string, unknown> = fields) {
  const metrics = new Measurements();
  for (let i = 0; i < 20; i++) metrics.record('textHttp', 20, 'ok');
  return evaluateRun({
    workload: metrics.summary(),
    invariants: ledger.reconcile([{ clientMessageId: id, fields: row }]),
    cleanup: { database: true, server: true },
    aborted: false,
    profile: 'control',
  });
}
it('accepts an event before ACK, then reconciles immutable identity and intended DB fields', () => {
  const ledger = fixture();
  expect(ledger.observe(message, 'event')).toBe(true);
  ledger.acknowledge(id, message);
  expect(ledger.observe(message, 'history')).toBe(true);
  expect(ledger.expectedReplies('root')).toBe(1);
  expect(result(ledger).status).toBe('PASS_CONTROL_ONLY');
});
it.each([
  { text: 'corrupted at transport' },
  { senderId: 'wrong sender' },
  { conversationId: 'wrong conversation' },
  { rootMessageId: null },
  { channelId: 'wrong channel' },
])('fails when ACK, event, history and DB all agree on a corrupted payload: %j', (change) => {
  const ledger = fixture(),
    corrupted = { ...message, ...change };
  expect(ledger.observe(corrupted, 'event')).toBe(false);
  expect(() => ledger.acknowledge(id, corrupted)).toThrow('MESSAGE_RECEIPT_MISMATCH');
  expect(ledger.observe(corrupted, 'history')).toBe(false);
  const outcome = result(ledger, { ...fields, ...change });
  expect(outcome.status).toBe('FAIL');
  expect(outcome.invariantFailures).toEqual(
    expect.arrayContaining(['messagePayloadMismatches', 'databasePayloadMismatches']),
  );
  // Derive intended reply count from the requested root, never from the corrupt DB row.
  expect(ledger.expectedReplies('root')).toBe(1);
});
it.each([{ id: 'different id' }, { commitSeq: 2 }, { createdAt: '2026-12-22T00:00:00.000Z' }])(
  'detects ACK/event/history/DB identity disagreement: %j',
  (change) => {
    const ledger = fixture();
    ledger.acknowledge(id, message);
    expect(ledger.observe({ ...message, ...change }, 'event')).toBe(false);
    expect(ledger.observe({ ...message, ...change }, 'history')).toBe(false);
    expect(result(ledger, { ...fields, ...change }).status).toBe('FAIL');
  },
);
it('checks wrong ACK client ID, absent sequence and unexpected attachments', () => {
  const ledger = fixture();
  expect(() => ledger.acknowledge(id, { ...message, clientMessageId: 'untracked' })).toThrow();
  expect(ledger.observe({ ...message, commitSeq: undefined }, 'event')).toBe(false);
  expect(ledger.observe({ ...message, attachments: [{}] }, 'event')).toBe(false);
  expect(result(ledger).status).toBe('FAIL');
});
it('counts missing/duplicate durable commits, and checks unconfirmed writes against intent too', () => {
  const ledger = fixture();
  expect(
    ledger.reconcile([{ clientMessageId: id, fields: { ...fields, text: 'wrong' } }]),
  ).toMatchObject({ unconfirmedCommitted: 1, databasePayloadMismatches: 1 });
  ledger.acknowledge(id, message);
  expect(ledger.reconcile([]).confirmedMissing).toBe(1);
  expect(
    ledger.reconcile([1, 2].map(() => ({ clientMessageId: id, fields }))).duplicateCommitted,
  ).toBe(1);
});
it('validates meeting payload, destination and session without inventing a sequence absent from contract', () => {
  const ledger = new MessageIntegrity();
  const scope = { sessionId: 'session', destination: 'EVERYONE' };
  const body = { clientMessageId: id, senderId: 'sender', text: 'meeting text' };
  const row = { ...body, id: 'meeting-id', createdAt: message.createdAt };
  ledger.expect(
    id,
    { ...body, ...scope },
    { ...body, sessionId: 'session', kind: 'SESSION' },
    false,
  );
  ledger.acknowledge(id, row, scope);
  expect(ledger.observe(row, 'event', { ...scope, destination: 'HOST' })).toBe(false);
  expect(ledger.observe(row, 'event', { ...scope, sessionId: 'other' })).toBe(false);
  expect(
    ledger.reconcile([
      {
        clientMessageId: id,
        fields: {
          ...row,
          sessionId: 'other',
          kind: 'HOST_PRIVATE',
          attachmentCount: 0,
          hasImage: false,
        },
      },
    ]).databasePayloadMismatches,
  ).toBe(1);
});

it('fails on DB-only corruption even after a correct ACK and correct fanout', () => {
  const ledger = fixture();
  ledger.acknowledge(id, message);
  expect(ledger.observe(message, 'event')).toBe(true);
  const evaluation = result(ledger, { ...fields, text: 'DB-only corruption' });
  expect(evaluation.status).toBe('FAIL');
  expect(evaluation.invariantFailures).toEqual(['databasePayloadMismatches']);
});
it('fails on history-only payload corruption and never mutates the registered expectation', () => {
  const ledger = fixture();
  ledger.acknowledge(id, message);
  expect(ledger.observe({ ...message, text: 'history-only corruption' }, 'history')).toBe(false);
  expect(ledger.observe(message, 'history')).toBe(true);
  expect(result(ledger).invariantFailures).toEqual(['messagePayloadMismatches']);
});

it('counts an uncertain but committed reply by original intent without mistaking a timeout for rollback', () => {
  const ledger = fixture();
  expect(ledger.expectedReplies('root')).toBe(0);
  expect(ledger.reconcile([{ clientMessageId: id, fields }])).toMatchObject({
    unconfirmedCommitted: 1,
    databasePayloadMismatches: 0,
  });
  expect(ledger.expectedReplies('root')).toBe(1);
  const missingRoot = fixture();
  expect(
    missingRoot.reconcile([{ clientMessageId: id, fields: { ...fields, rootMessageId: null } }])
      .databasePayloadMismatches,
  ).toBe(1);
  expect(missingRoot.expectedReplies('root')).toBe(1);
});
it('requires registered intent for ACK and snapshots expectations before transport can mutate its input', () => {
  const ledger = new MessageIntegrity();
  expect(() => ledger.acknowledge(id, message)).toThrow('MESSAGE_INTENT_MISSING');
  const body = { ...intent };
  ledger.expect(id, body, body);
  body.text = 'mutated by transport';
  expect(() => ledger.acknowledge(id, { ...message, text: body.text })).toThrow(
    'MESSAGE_RECEIPT_MISMATCH',
  );
});
