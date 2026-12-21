import { CapacityRequestError } from './client.js';

type Fields = Record<string, string | number | null>;
type Observation = {
  clientMessageId?: string | undefined;
  id: string;
  senderId: string;
  text: string;
  createdAt: string;
  commitSeq?: number | undefined;
  attachments?: unknown[] | undefined;
  image?: unknown;
};
type Intent = {
  wire: Fields;
  database: Fields;
  sequenced: boolean;
  confirmed: boolean;
  identity?: Fields;
};
// Only synthetic data in RAM. Reports contain counters, never payloads or IDs.
// Register intent BEFORE transport; agreement between corrupted ACK/event/DB is insufficient.
export class MessageIntegrity {
  private readonly intents = new Map<string, Intent>();
  private committed = new Set<string>();
  mismatches = 0;
  expect(id: string, wire: Fields, database: Fields, sequenced = true) {
    if (this.intents.size >= 6000 || this.intents.has(id))
      throw new CapacityRequestError('INTEGRITY_BOUND');
    this.intents.set(id, {
      wire: { ...wire },
      database: { ...database },
      sequenced,
      confirmed: false,
    });
  }
  ids() {
    return [...this.intents.keys()];
  }
  observe(message: Observation, source: 'ack' | 'event' | 'history', scope: Fields = {}) {
    const intent = this.intents.get(message.clientMessageId ?? '');
    if (!intent) return true; // Seed history/probes not tracked by this ledger.
    const fields = { ...message, ...scope } as Record<string, unknown>;
    const identity: Fields = { id: message.id, createdAt: message.createdAt };
    if (intent.sequenced) identity.commitSeq = message.commitSeq ?? null;
    const valid =
      Object.entries(intent.wire).every(([key, value]) => fields[key] === value) &&
      !message.attachments?.length &&
      !message.image &&
      (!intent.sequenced || (Number.isSafeInteger(message.commitSeq) && message.commitSeq! > 0)) &&
      (!intent.identity ||
        Object.entries(intent.identity).every(([key, value]) => identity[key] === value));
    if (source === 'ack') intent.confirmed = true;
    if (!valid) this.mismatches++;
    else intent.identity ??= identity;
    return valid;
  }
  acknowledge(id: string, message: Observation, scope: Fields = {}) {
    if (!this.intents.has(id)) throw new CapacityRequestError('MESSAGE_INTENT_MISSING');
    if (message.clientMessageId !== id) {
      this.mismatches++;
      throw new CapacityRequestError('MESSAGE_RECEIPT_MISMATCH');
    }
    if (!this.observe(message, 'ack', scope))
      throw new CapacityRequestError('MESSAGE_RECEIPT_MISMATCH');
  }
  // Rows include flattened, independently loaded conversation scope. Do not infer
  // expected conversation/thread from whichever row the server happened to save.
  reconcile(rows: { clientMessageId: string; fields: Record<string, unknown> }[]) {
    const counts = new Map<string, number>();
    let databasePayloadMismatches = 0;
    for (const row of rows) {
      const intent = this.intents.get(row.clientMessageId);
      if (!intent) continue;
      counts.set(row.clientMessageId, (counts.get(row.clientMessageId) ?? 0) + 1);
      if (
        !Object.entries(intent.database).every(([key, value]) => row.fields[key] === value) ||
        (intent.identity &&
          !Object.entries(intent.identity).every(([key, value]) => row.fields[key] === value)) ||
        (intent.sequenced &&
          !(Number.isSafeInteger(row.fields.commitSeq) && Number(row.fields.commitSeq) > 0)) ||
        Number(row.fields.attachmentCount) !== 0 ||
        row.fields.hasImage !== false
      )
        databasePayloadMismatches++;
    }
    this.committed = new Set(counts.keys());
    return {
      messagePayloadMismatches: this.mismatches,
      databasePayloadMismatches,
      confirmedMissing: [...this.intents].filter(
        ([id, entry]) => entry.confirmed && !counts.has(id),
      ).length,
      duplicateCommitted: [...counts.values()].filter((n) => n > 1).length,
      unconfirmedCommitted: [...this.intents].filter(
        ([id, entry]) => !entry.confirmed && counts.has(id),
      ).length,
    };
  }
  expectedReplies(rootId: string) {
    // An ACK timeout does not prove rollback. Count persisted client IDs against
    // their ORIGINAL intended root, while retaining the request error separately.
    return [...this.intents].filter(
      ([id, entry]) =>
        (entry.confirmed || this.committed.has(id)) && entry.database.rootMessageId === rootId,
    ).length;
  }
}
