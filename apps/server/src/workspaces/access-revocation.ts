import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import {
  accessCleanupResultSchema,
  accessRevisionSchema,
  membershipIncarnationSchema,
  accessRevocationSchema,
  workspaceDocumentIdSchema,
} from '@colearnia/contracts';
import type {
  AccessCleanupResult,
  AccessRevocation,
  AuthenticatedContext,
} from '@colearnia/contracts';
import type { CoordinationContext, OperationCoordinator } from '../lib/operation-coordinator.js';
import type { MessagingRevocationPort, MessagingRevocationTarget } from '../messaging/ports.js';

export class AccessRevocationError extends Error {
  constructor(public readonly code: 'CONFLICT' | 'SERVER_BUSY' | 'DEPENDENCY_UNAVAILABLE') {
    super(code);
    this.name = 'AccessRevocationError';
  }
}
const normalizedIdSchema = workspaceDocumentIdSchema.transform((value) => value.toLowerCase());
const revocationPrincipalSchema = z.object({
  userId: normalizedIdSchema,
  authSessionId: normalizedIdSchema,
});
const workspaceAccessSchema = z.object({
  workspaceId: normalizedIdSchema,
  membershipId: normalizedIdSchema,
  membershipIncarnation: membershipIncarnationSchema,
  membershipRevision: accessRevisionSchema,
});
// Workspace-only checks have neither channel field. A channel check always needs
// BOTH its ID and revision; never silently downgrade malformed channel input.
const revocationAccessSchema = z.union([
  workspaceAccessSchema.extend({
    channelId: z.never().optional(),
    channelRevision: z.never().optional(),
  }),
  workspaceAccessSchema.extend({
    channelId: normalizedIdSchema,
    channelRevision: accessRevisionSchema,
  }),
]);
export type RevocationAccess = z.infer<typeof revocationAccessSchema>;
export interface AccessRevocationBarrier {
  // Final deny snapshot for rows already checked under each Workspace gate.
  workspaceDeletionDenies(userId: string, held: CoordinationContext): ReadonlySet<string>;
  isWorkspaceMemberCurrent(
    userId: string,
    access: z.infer<typeof workspaceAccessSchema>,
    held: CoordinationContext,
  ): boolean;
  // Freshness only, not an ACL grant. Called under the same shared gate as the consumer.
  isCurrent(
    auth: AuthenticatedContext,
    access: RevocationAccess | undefined,
    held: CoordinationContext,
  ): boolean;
}
export type RevocationPersistence = {
  // Only single-session revocation has a durable denial and an absolute expiry.
  authSessionExpiresAt?: number;
  // Opt in only when the business intent durably retains/reconciles residual
  // cleanup after commit. Existing auth/logout ordering remains conservative.
  commitAfterMandatoryRevocation?: true;
  // Trusted business service: authorize actor, verify current target/revision and capture
  // the exact ACTIVE auth-session cohort. No external cleanup or transaction kept open.
  prepareHeld(held: CoordinationContext): Promise<{ authSessionIds: readonly string[] }>;
  // Recheck operation/revision/incarnation, then write a CAS/transaction using the captured
  // cohort. Must NOT select all current sessions on retry. Unknown commit is explicit.
  commitHeld(
    held: CoordinationContext,
    authSessionIds: readonly string[],
  ): Promise<'committed' | 'unknown'>;
  // Read back the durable outcome before ANY repeat write (also after a thrown commit).
  reconcileHeld(held: CoordinationContext): Promise<'committed' | 'not_committed' | 'unknown'>;
};

type Leg = {
  revocationId: string;
  target: MessagingRevocationTarget;
  generation?: number;
  done: boolean;
  pending?: Promise<boolean>;
  uploadDrain?: Promise<void>;
  uploadFailed?: boolean;
};
type RecordEntry = {
  event: AccessRevocation;
  userId: string;
  command: string;
  persistence: RevocationPersistence;
  cohort: readonly string[];
  prepared: boolean;
  installed: boolean;
  legs: Leg[];
  liveDone: boolean;
  livePending?: Promise<boolean>;
  cleanupPending: boolean;
  writeAttempted: boolean;
  committed: boolean;
  replacementWrite?: 'running' | 'unknown' | 'committed' | 'reconciled' | 'not_committed';
  active?: Promise<AccessCleanupResult>;
};
const objectId = (value: string) => workspaceDocumentIdSchema.parse(value).toLowerCase();
const fail = (code: ConstructorParameters<typeof AccessRevocationError>[0]): never => {
  throw new AccessRevocationError(code);
};

export type AccessCleanupAdapters = {
  messaging: MessagingRevocationPort;
  live: { revoke(event: AccessRevocation): Promise<AccessCleanupResult> };
};

// One process, shared with ALL ACL/mutation/runtime consumers. No timer evicts an
// unresolved deny. Capacity exhaustion fails closed; restart recovery is not provided.
export function createAccessRevocationCoordinator(options: {
  coordinator: OperationCoordinator;
  messaging?: MessagingRevocationPort;
  live?: AccessCleanupAdapters['live'];
  maxOperations?: number;
  maxAuthSessions?: number;
  maxConcurrentOperations?: number;
  maxInFlightAdapterTasks?: number;
  cleanupTimeoutMs?: number;
}) {
  let fenceUploads: ((target: MessagingRevocationTarget) => Promise<void>) | undefined;
  if (Boolean(options.messaging) !== Boolean(options.live))
    throw new TypeError('Messaging and LIVE cleanup must be supplied together');
  let cleanupAdapters: AccessCleanupAdapters | undefined =
    options.messaging && options.live
      ? { messaging: options.messaging, live: options.live }
      : undefined;
  const maxOperations = options.maxOperations ?? 1024;
  const maxConcurrentOperations = options.maxConcurrentOperations ?? 16;
  let activeOperations = 0;
  let adapterTasks = 0;
  const maxInFlightAdapterTasks = options.maxInFlightAdapterTasks ?? 256;
  const maxAuthSessions = options.maxAuthSessions ?? 128;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 2000;
  for (const value of [
    maxOperations,
    maxAuthSessions,
    cleanupTimeoutMs,
    maxConcurrentOperations,
    maxInFlightAdapterTasks,
  ]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid revocation limit');
  }
  const records = new Map<string, RecordEntry>();
  const lastCleanup: Partial<Record<'WORKSPACE_MEMBERSHIP' | 'PRIVATE_CHANNEL_ACCESS', string>> =
    {};
  const scope = (record: RecordEntry) => ({
    userId: record.userId,
    ...('workspaceId' in record.event ? { workspaceId: record.event.workspaceId } : {}),
  });
  function matches(record: RecordEntry, auth: AuthenticatedContext, access?: RevocationAccess) {
    if (!record.installed) return false;
    const event = record.event;
    switch (event.kind) {
      case 'AUTH_SESSION':
        return auth.authSessionId.toLowerCase() === event.authSessionId;
      case 'USER_AUTH_SESSIONS':
        return (
          auth.userId.toLowerCase() === event.userId &&
          record.cohort.includes(auth.authSessionId.toLowerCase())
        );
      case 'WORKSPACE_DELETED':
        return access?.workspaceId === event.workspaceId;
      case 'CHANNEL_DELETED':
        return (
          access?.workspaceId === event.workspaceId &&
          access.channelId === event.channelId &&
          (!record.committed ||
            (access.channelRevision !== undefined && access.channelRevision <= event.revision))
        );
      case 'WORKSPACE_MEMBERSHIP':
      case 'PRIVATE_CHANNEL_ACCESS':
        return (
          auth.userId.toLowerCase() === event.userId &&
          access?.workspaceId === event.workspaceId &&
          access.membershipId === event.membershipId &&
          access.membershipIncarnation === event.membershipIncarnation &&
          (event.kind === 'WORKSPACE_MEMBERSHIP'
            ? !record.committed || access.membershipRevision <= event.revision
            : access.channelId === event.channelId &&
              (!record.committed ||
                (access.channelRevision !== undefined && access.channelRevision <= event.revision)))
        );
    }
  }
  const barrier: AccessRevocationBarrier = {
    workspaceDeletionDenies(userId, held) {
      held.assertHeld({ userId: objectId(userId) });
      const denied = new Set<string>();
      for (const record of records.values()) {
        if (record.installed && record.event.kind === 'WORKSPACE_DELETED')
          denied.add(record.event.workspaceId);
      }
      return denied;
    },
    isWorkspaceMemberCurrent(userId, access, held) {
      held.assertHeld({ workspaceId: access.workspaceId });
      return ![...records.values()].some(
        ({ installed, event, committed }) =>
          installed &&
          ((event.kind === 'WORKSPACE_DELETED' && event.workspaceId === access.workspaceId) ||
            (event.kind === 'WORKSPACE_MEMBERSHIP' &&
              event.workspaceId === access.workspaceId &&
              event.userId === userId &&
              event.membershipId === access.membershipId &&
              event.membershipIncarnation === access.membershipIncarnation &&
              (!committed || access.membershipRevision <= event.revision))),
      );
    },
    isCurrent(auth, access, held) {
      const principal = revocationPrincipalSchema.safeParse(auth);
      const parsedAccess =
        access === undefined ? undefined : revocationAccessSchema.safeParse(access);
      if (!principal.success || (parsedAccess && !parsedAccess.success)) return false;
      const normalizedAccess = parsedAccess?.data;
      held.assertHeld(
        normalizedAccess
          ? { workspaceId: normalizedAccess.workspaceId }
          : { userId: principal.data.userId },
      );
      return ![...records.values()].some((record) =>
        matches(record, { ...auth, ...principal.data }, normalizedAccess),
      );
    },
  };
  function targets(record: RecordEntry): MessagingRevocationTarget[] {
    const event = record.event;
    switch (event.kind) {
      case 'AUTH_SESSION':
        return [
          { kind: 'AUTH_SESSION', userId: record.userId, authSessionId: event.authSessionId },
        ];
      case 'USER_AUTH_SESSIONS':
        return record.cohort.map((authSessionId) => ({
          kind: 'AUTH_SESSION',
          userId: event.userId,
          authSessionId,
        }));
      case 'WORKSPACE_MEMBERSHIP':
        return [{ kind: 'WORKSPACE', workspaceId: event.workspaceId, userId: event.userId }];
      case 'PRIVATE_CHANNEL_ACCESS':
        return [
          {
            kind: 'CHANNEL',
            workspaceId: event.workspaceId,
            channelId: event.channelId,
            userId: event.userId,
          },
        ];
      case 'CHANNEL_DELETED':
        return [
          {
            kind: 'CHANNEL',
            workspaceId: event.workspaceId,
            channelId: event.channelId,
            userId: null,
          },
        ];
      case 'WORKSPACE_DELETED':
        return [{ kind: 'WORKSPACE', workspaceId: event.workspaceId, userId: null }];
    }
  }
  function result(record: RecordEntry): AccessCleanupResult {
    const complete = record.committed && record.liveDone && record.legs.every((leg) => leg.done);
    return {
      operationId: record.event.operationId,
      permissionRevoked: complete,
      pendingInvalidated: complete,
      cleanupPending: !complete || record.cleanupPending || Boolean(record.livePending),
    };
  }
  async function bounded<T>(
    task: Promise<T>,
    timeout: number,
    abort: () => void,
  ): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(
            () => {
              abort();
              resolve(undefined);
            },
            Math.max(1, timeout),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  function launch(work: () => Promise<boolean>): Promise<boolean> | undefined {
    if (adapterTasks >= maxInFlightAdapterTasks) return undefined;
    adapterTasks++;
    return Promise.resolve()
      .then(work)
      .catch(() => false)
      .finally(() => {
        adapterTasks--;
      });
  }
  async function execute(record: RecordEntry, prepareOnly = false) {
    // Capture one adapter pair per attempt. Late binding takes effect on a retry,
    // without replacing the barrier, ledger, captured cohort or watermarks.
    const adapters = cleanupAdapters;
    await options.coordinator.run(scope(record), async (held) => {
      if (!record.prepared) {
        const captured = await record.persistence.prepareHeld(held);
        if (
          !Array.isArray(captured.authSessionIds) ||
          captured.authSessionIds.length > maxAuthSessions
        )
          fail('SERVER_BUSY');
        record.cohort = Object.freeze([...new Set(captured.authSessionIds.map(objectId))]);
        if (record.event.kind !== 'USER_AUTH_SESSIONS' && record.cohort.length !== 0)
          throw new TypeError('Only logout-all captures a cohort');
        record.prepared = true;
        // TEXT binds each fence ID to a single target. The captured cohort keeps
        // this order for every retry, while LIVE and persistence keep the operation ID.
        record.legs = targets(record).map((target, index) => ({
          revocationId:
            record.event.kind === 'USER_AUTH_SESSIONS'
              ? `${record.event.operationId}:${index}`
              : record.event.operationId,
          target,
          done: false,
        }));
        // Install BEFORE fence, including when a synchronous adapter fence throws.
        record.installed = true;
      }
      // Stop active file writers as soon as the deny is installed, even if LIVE is offline.
      for (const leg of record.legs) {
        if (fenceUploads && (!leg.uploadDrain || leg.uploadFailed)) {
          leg.uploadFailed = false;
          const drain = fenceUploads(leg.target);
          // Some bootstrap paths install a deny before cleanup adapters are bound.
          void drain.catch(() => {
            leg.uploadFailed = true;
          });
          leg.uploadDrain = drain;
        }
      }
      if (!adapters) return;
      for (const leg of record.legs) {
        if (leg.generation !== undefined) continue;
        const fence = adapters.messaging.fence({
          revocationId: leg.revocationId,
          target: structuredClone(leg.target),
        });
        if (
          !Number.isSafeInteger(fence.throughResourceGeneration) ||
          fence.throughResourceGeneration < 0
        )
          fail('DEPENDENCY_UNAVAILABLE');
        leg.generation = fence.throughResourceGeneration;
      }
    });
    // No cleanup provider: keep deny installed and never call persistence.commitHeld.
    if (!adapters) return result(record);
    // M4 acquires Workspace gates internally; never await these adapters while holding one.
    const controller = new AbortController();
    const deadlineMs = performance.now() + cleanupTimeoutMs;
    const tasks = record.legs.map(async (leg) => {
      if (leg.done) return;
      if (!leg.pending) {
        const pending = launch(async () => {
          await leg.uploadDrain;
          const reply = await adapters.messaging.revoke({
            revocationId: leg.revocationId,
            target: structuredClone(leg.target),
            throughResourceGeneration: leg.generation!,
            deadlineMs,
            signal: controller.signal,
          });
          return reply.revocationId === leg.revocationId && reply.status === 'completed';
        });
        if (!pending) return;
        leg.pending = pending;
      }
      const task = leg.pending;
      const done = await bounded(task, deadlineMs - performance.now(), () => controller.abort());
      if (done !== undefined) {
        leg.done = done;
        delete leg.pending;
      }
    });
    if (!record.liveDone || record.cleanupPending || record.livePending) {
      if (!record.livePending) {
        const pending = launch(async () => {
          const reply = accessCleanupResultSchema.parse(
            await adapters.live.revoke(structuredClone(record.event)),
          );
          if (reply.operationId !== record.event.operationId) return false;
          const revoked = reply.permissionRevoked && reply.pendingInvalidated;
          record.cleanupPending = !revoked || reply.cleanupPending;
          return revoked;
        });
        if (pending) record.livePending = pending;
      }
      if (record.livePending)
        tasks.push(
          (async () => {
            const done = await bounded(record.livePending!, deadlineMs - performance.now(), () =>
              controller.abort(),
            );
            if (done !== undefined) {
              // Mandatory revocation is monotonic. A failed residual cleanup
              // retry cannot turn a committed revocation back into pending.
              record.liveDone ||= done;
              delete record.livePending;
            }
          })(),
        );
    }
    await Promise.all(tasks);
    if (!record.liveDone || record.legs.some((leg) => !leg.done)) return result(record);
    if (record.cleanupPending && !record.persistence.commitAfterMandatoryRevocation)
      return result(record);
    if (prepareOnly) return result(record);
    await options.coordinator.run(scope(record), async (held) => {
      if (record.committed) return;
      if (record.writeAttempted) {
        const outcome = await record.persistence.reconcileHeld(held);
        if (outcome === 'committed') {
          record.committed = true;
          return;
        }
        if (outcome !== 'not_committed') return;
      }
      record.writeAttempted = true;
      const outcome = await record.persistence.commitHeld(held, [...record.cohort]);
      if (outcome === 'committed') record.committed = true;
      else if (outcome !== 'unknown') throw new TypeError('Invalid persistence outcome');
    });
    return result(record);
  }
  async function runRevocation(
    input: {
      event: AccessRevocation;
      // For auth-session this MUST be its server-verified owner; otherwise the affected
      // user (when present) or the actor. prepareHeld verifies actor/target from DB.
      userId: string;
      persistence: RevocationPersistence;
    },
    prepareOnly = false,
  ): Promise<AccessCleanupResult> {
    const parsed = accessRevocationSchema.parse(input.event);
    const event = accessRevocationSchema.parse(
      Object.fromEntries(
        Object.entries(parsed).map(([key, value]) => [
          key,
          typeof value === 'string' && (key.endsWith('Id') || key === 'operationId')
            ? value.toLowerCase()
            : value,
        ]),
      ),
    );
    const userId = objectId(input.userId);
    if ('userId' in event && event.userId !== userId)
      throw new TypeError('Affected User gate required');
    const command = JSON.stringify({ event, userId });
    let occupied = 0;
    const now = Date.now();
    for (const [id, existing] of records) {
      const expiresAt = existing.persistence.authSessionExpiresAt;
      const pendingWrite =
        existing.replacementWrite === 'running' || existing.replacementWrite === 'unknown';
      // A definitely aborted replacement can retire after absolute auth expiry,
      // but only when every cleanup leg is complete and no durable write was tried.
      // Keep all unresolved cleanup, persistence and replacement work fail-closed.
      const abortedAndClean =
        existing.replacementWrite === 'not_committed' &&
        !existing.writeAttempted &&
        existing.liveDone &&
        !existing.livePending &&
        !existing.cleanupPending &&
        existing.legs.every((leg) => leg.done && !leg.pending);
      if (
        existing.event.kind === 'AUTH_SESSION' &&
        expiresAt !== undefined &&
        expiresAt <= now &&
        !existing.active &&
        !pendingWrite &&
        !existing.cleanupPending &&
        !existing.livePending &&
        (existing.committed || abortedAndClean)
      ) {
        records.delete(id);
        continue;
      }
      if (
        existing.event.kind !== 'AUTH_SESSION' ||
        !existing.committed ||
        existing.cleanupPending ||
        Boolean(existing.livePending) ||
        pendingWrite ||
        expiresAt === undefined
      )
        occupied++;
    }
    let record = records.get(event.operationId);
    if (record && record.command !== command) return fail('CONFLICT');
    if (!record && activeOperations >= maxConcurrentOperations) return fail('SERVER_BUSY');
    if (!record) {
      if (occupied >= maxOperations) return fail('SERVER_BUSY');
      record = {
        event,
        userId,
        command,
        persistence: { ...input.persistence },
        cohort: [],
        prepared: false,
        installed: false,
        legs: [],
        liveDone: false,
        cleanupPending: false,
        writeAttempted: false,
        committed: false,
      };
      records.set(event.operationId, record);
    }
    if (record.committed && !record.cleanupPending && !record.livePending) {
      if (record.replacementWrite === 'unknown') record.replacementWrite = 'reconciled';
      return result(record);
    }
    if (!record.active) {
      if (activeOperations >= maxConcurrentOperations) return fail('SERVER_BUSY');
      activeOperations++;
      const current = record;
      current.active = execute(current, prepareOnly)
        .catch((error: unknown) => {
          if (!current.installed) {
            records.delete(current.event.operationId);
            throw error;
          }
          return result(current);
        })
        .finally(() => {
          delete current.active;
          activeOperations--;
        });
    }
    const outcome = await record.active!;
    if (record.committed && record.replacementWrite === 'unknown')
      record.replacementWrite = 'reconciled';
    return structuredClone(outcome);
  }
  async function retireAccess(
    operationId: string,
    kind: 'WORKSPACE_MEMBERSHIP' | 'PRIVATE_CHANNEL_ACCESS',
  ) {
    const record = records.get(operationId.toLowerCase());
    if (!record) return true;
    if (record.event.kind !== kind || !record.persistence.commitAfterMandatoryRevocation)
      return false;
    return options.coordinator
      .run(scope(record), () => {
        if (
          record.event.kind !== kind ||
          !record.persistence.commitAfterMandatoryRevocation ||
          !record.committed ||
          record.active ||
          !record.liveDone ||
          record.livePending ||
          record.cleanupPending ||
          record.legs.some((leg) => !leg.done || leg.pending) ||
          !cleanupAdapters?.messaging.release
        )
          return false;
        for (const leg of record.legs) {
          if (
            !cleanupAdapters.messaging.release({
              revocationId: leg.revocationId,
              target: structuredClone(leg.target),
              throughResourceGeneration: leg.generation!,
            })
          )
            return false;
        }
        records.delete(record.event.operationId);
        return true;
      })
      .catch(() => false); // Retain the captured operation for bounded background retry.
  }
  async function retryNextAccessCleanup(kind: 'WORKSPACE_MEMBERSHIP' | 'PRIVATE_CHANNEL_ACCESS') {
    // A new receipt may replace the membership's completed operation. Retain
    // its captured cleanup here, independently of the last-receipt DB window.
    // Every committed opt-in remains queued until durable settlement is confirmed
    // by its owner, even if cleanup finished and the SETTLED write lost its ACK.
    const pending = [...records.values()].filter(
      (record) =>
        record.event.kind === kind &&
        record.committed &&
        (record.cleanupPending ||
          record.livePending ||
          record.persistence.commitAfterMandatoryRevocation),
    );
    if (!pending.length) return;
    const previous = pending.findIndex((record) => record.event.operationId === lastCleanup[kind]);
    const record = pending[(previous + 1) % pending.length]!;
    lastCleanup[kind] = record.event.operationId;
    const result = await runRevocation({
      event: record.event,
      userId: record.userId,
      persistence: record.persistence,
    });
    return {
      operationId: record.event.operationId,
      event: structuredClone(record.event),
      result,
    };
  }
  return {
    isCleanupReady() {
      return Boolean(cleanupAdapters);
    },
    // The business owner has durably retained the completed outcome. Never retire
    // an unresolved deny, late task, auth replacement or legacy provider fence.
    retireMembership: (operationId: string) => retireAccess(operationId, 'WORKSPACE_MEMBERSHIP'),
    retirePrivateAccess: (operationId: string) =>
      retireAccess(operationId, 'PRIVATE_CHANNEL_ACCESS'),
    isMessagingCleanupBound(port: MessagingRevocationPort) {
      return cleanupAdapters?.messaging === port;
    },
    coordinator: options.coordinator,
    barrier,
    isSessionDenied(auth: AuthenticatedContext) {
      return [...records.values()].some((record) => matches(record, auth));
    },
    bindUploadFence(fence: NonNullable<typeof fenceUploads>) {
      if (fenceUploads) throw new Error('Upload fence already bound');
      fenceUploads = fence;
    },
    bindCleanupAdapters(adapters: AccessCleanupAdapters) {
      if (cleanupAdapters) throw new Error('Cleanup adapters are already bound');
      if (
        typeof adapters.messaging?.fence !== 'function' ||
        typeof adapters.messaging.revoke !== 'function' ||
        typeof adapters.live?.revoke !== 'function'
      )
        throw new TypeError('Both real cleanup adapters are required');
      cleanupAdapters = { messaging: adapters.messaging, live: adapters.live };
    },
    // M4's revokedAuthSessions callback: exact immutable cohort, never a fresh DB query.
    revokedAuthSessions(raw: AccessRevocation): readonly string[] {
      const event = accessRevocationSchema.parse(raw);
      const record = records.get(event.operationId);
      if (!record?.installed || JSON.stringify(event) !== JSON.stringify(record.event))
        return fail('DEPENDENCY_UNAVAILABLE');
      return [...record.cohort];
    },
    // Login may clean the old scope before atomically replacing its DB session.
    // This phase never marks persistence committed and never removes the deny.
    async prepareAuthSession(input: {
      event: Extract<AccessRevocation, { kind: 'AUTH_SESSION' }>;
      userId: string;
      persistence: RevocationPersistence;
    }) {
      await runRevocation(input, true);
      const record = records.get(input.event.operationId.toLowerCase());
      return Boolean(
        record?.installed &&
        record.liveDone &&
        !record.cleanupPending &&
        !record.livePending &&
        record.legs.every((leg) => leg.done),
      );
    },
    // A prepared session can own only one replacement transaction. Unknown commit
    // retains admission even when the driver has returned its pool slot/gate.
    claimAuthSessionReplacement(operationId: string) {
      const record = records.get(operationId);
      if (
        !record ||
        record.event.kind !== 'AUTH_SESSION' ||
        record.committed ||
        (record.replacementWrite && record.replacementWrite !== 'not_committed') ||
        !record.liveDone ||
        record.cleanupPending ||
        Boolean(record.livePending) ||
        record.legs.some((leg) => !leg.done)
      )
        return false;
      record.replacementWrite = 'running';
      return true;
    },
    isAuthSessionReplacementRunning(operationId: string) {
      return records.get(operationId)?.replacementWrite === 'running';
    },
    isAuthSessionReplacementUncertain(operationId: string) {
      return records.get(operationId)?.replacementWrite === 'unknown';
    },
    finishAuthSessionReplacement(
      operationId: string,
      outcome: 'committed' | 'unknown' | 'not_committed',
    ) {
      const record = records.get(operationId);
      if (!record || record.replacementWrite !== 'running')
        throw new Error('Replacement was not claimed');
      record.replacementWrite = outcome;
    },
    revoke(input: Parameters<typeof runRevocation>[0]) {
      return runRevocation(input);
    },
    // Residual work may outlive membership rejoin. Retry only a previously
    // captured operation: never create a new fence over the new incarnation.
    retryCleanup(operationId: string) {
      const record = records.get(operationId.toLowerCase());
      if (!record?.committed) return Promise.resolve(undefined);
      return runRevocation({
        event: record.event,
        userId: record.userId,
        persistence: record.persistence,
      });
    },
    retryNextMembershipCleanup: () => retryNextAccessCleanup('WORKSPACE_MEMBERSHIP'),
    retryNextPrivateAccessCleanup: () => retryNextAccessCleanup('PRIVATE_CHANNEL_ACCESS'),
    metrics() {
      return {
        operations: records.size,
        adapterTasks,
        pending: [...records.values()].filter((record) => !record.committed).length,
      };
    },
  };
}
