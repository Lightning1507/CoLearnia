import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RecordingCommand } from '@colearnia/contracts';
import { recordingCommandAckSchema } from '@colearnia/contracts';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
  database,
} from './main-auth-media-harness.js';
import { recordingCollections } from '../src/recording/recording-model.js';
import { inspectRecordingMedia } from '../src/recording/recording-media.js';
import { CoordinationError } from '../src/lib/operation-coordinator.js';
function completed(ack: ReturnType<typeof recordingCommandAckSchema.parse>) {
  if ('error' in ack) throw new Error(ack.error.code);
  if (
    ack.data.status !== 'completed' ||
    !ack.data.result ||
    ack.data.result.state === 'START_RESOLVED'
  )
    throw new Error('Recording not confirmed');
  return ack.data.result;
}

// Explicit Linux/GStreamer profile. Default CI must not silently claim this proof.
describe.runIf(process.env.COLEARNIA_RECORDING_NATIVE_TEST === '1')(
  'mounted MAIN recorder: real auth/Mongo/native helper/writer; finalizer admission port only',
  () => {
    const roots: string[] = [];
    beforeAll(initializeDatabase);
    afterEach(async () => {
      await disposeFixtures();
      for (const root of roots.splice(0)) await rm(root, { recursive: true });
      const { recordings, files } = recordingCollections(database);
      await recordings.deleteMany({});
      await files.deleteMany({ purpose: 'RECORDING' });
    });
    afterAll(closeDatabase);
    async function fixture() {
      const root = await mkdtemp(join(tmpdir(), 'scrum123-app-'));
      roots.push(root);
      const f = await setup({ productionRuntime: true, recordingRoot: root });
      const a = await f.connect(f.host);
      const host = await f.join(f.host, a);
      const account = await f.signUp();
      await f.member(account);
      const b = await f.connect(account);
      const member = await f.join(account, b);
      const scope = { sessionId: host.ticket.sessionId, epoch: host.ticket.epoch };
      async function command(
        socket = a,
        joined = host,
        action: RecordingCommand['action'] = 'STATUS',
        identity = {},
      ) {
        const eligibility = await socket.timeout(5000).emitWithAck('session.eligibility', {
          ...scope,
          requestId: randomUUID(),
          callGeneration: joined.result.callGeneration,
          payload: {},
        });
        const request: RecordingCommand = {
          ...scope,
          action,
          requestId: randomUUID(),
          callGeneration: joined.result.callGeneration,
          expectedPolicyRevision: eligibility.data.result.policyRevision,
          ...identity,
        };
        const result = recordingCommandAckSchema.parse(
          await socket.timeout(10_000).emitWithAck('recording.command', request),
        );
        if ('data' in result) expect(result.data.serverTime).toEqual(expect.any(String));
        return { result, request };
      }
      return { f, a, b, host, member, scope, command, root };
    }

    it('denies a member, replays Start, and hands actual MP4 to PROCESSING without inventing READY', async () => {
      const t = await fixture();
      expect((await t.command(t.b, t.member, 'START')).result).toMatchObject({
        error: { code: 'FORBIDDEN' },
      });
      const start = await t.command(t.a, t.host, 'START');
      expect(start.result).toHaveProperty('data');
      const identity = completed(start.result);
      const repeated = recordingCommandAckSchema.parse(
        await t.a.timeout(5000).emitWithAck('recording.command', start.request),
      );
      expect(repeated).toMatchObject({
        data: { result: { recordingId: identity.recordingId, attemptId: identity.attemptId } },
      });
      await expect
        .poll(async () => (await t.command()).result, { timeout: 10_000 })
        .toMatchObject({ data: { result: { state: 'RECORDING' } } });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await t.command(t.a, t.host, 'STOP', {
        recordingId: identity.recordingId,
        attemptId: identity.attemptId,
        generation: identity.generation,
      });
      await expect
        .poll(async () => (await t.command()).result, { timeout: 10_000 })
        .toMatchObject({ data: { result: { state: 'PROCESSING', cleanupPending: true } } });
      const { recordings, files } = recordingCollections(database);
      expect(
        await recordings.countDocuments({
          sessionId: new (await import('mongoose')).Types.ObjectId(t.scope.sessionId),
        }),
      ).toBe(1);
      const file = await files.findOne({ purpose: 'RECORDING' });
      expect(file?.state).toBe('STAGED');
      expect(file?.recordingArtifact.temporary.closedAt).toBeInstanceOf(Date);
      expect(
        await inspectRecordingMedia(
          '/usr/bin/ffprobe',
          join(t.root, file!.recordingArtifact.temporary.key),
          AbortSignal.timeout(5000),
        ),
      ).toMatchObject({
        container: 'MP4',
        videoCodec: 'H264',
        audioCodec: 'AAC',
        width: 1280,
        height: 720,
      });
    });

    it('resolves an absent or committed Start after host transfer/restore through real authority and Mongo', async () => {
      const t = await fixture();
      const original = {
        ...(await t.command()).request,
        action: 'START' as const,
        requestId: randomUUID(),
      };
      async function transfer(
        socket: typeof t.a,
        joined: typeof t.host,
        targetParticipantId: string,
      ) {
        const revision = (await t.command(socket, joined)).request.expectedPolicyRevision;
        expect(
          await socket.timeout(5000).emitWithAck('host.transfer', {
            ...t.scope,
            requestId: randomUUID(),
            callGeneration: joined.result.callGeneration,
            expectedPolicyRevision: revision,
            payload: { targetParticipantId },
          }),
        ).toHaveProperty('data');
      }
      await transfer(t.a, t.host, t.member.result.participantId);
      expect(
        (await t.command(t.a, t.host, 'RESOLVE_START', { startRequestId: original.requestId }))
          .result,
      ).toMatchObject({ error: { code: 'FORBIDDEN' } });
      await transfer(t.b, t.member, t.host.result.participantId);
      expect(
        (await t.command(t.a, t.host, 'RESOLVE_START', { startRequestId: original.requestId }))
          .result,
      ).toMatchObject({
        data: {
          result: {
            state: 'START_RESOLVED',
            outcome: 'FENCED',
            startRequestId: original.requestId,
            recording: null,
          },
        },
      });
      const revision = (await t.command()).request.expectedPolicyRevision;
      expect(
        await t.a
          .timeout(5000)
          .emitWithAck('recording.command', { ...original, expectedPolicyRevision: revision }),
      ).toMatchObject({ error: { code: 'CONFLICT' } });
      const started = await t.command(t.a, t.host, 'START');
      const identity = completed(started.result); // Simulates the committed outcome whose ACK the UI lost.
      await expect
        .poll(async () => (await t.command()).result, { timeout: 10_000 })
        .toMatchObject({ data: { result: { state: 'RECORDING' } } });
      await transfer(t.a, t.host, t.member.result.participantId);
      await transfer(t.b, t.member, t.host.result.participantId);
      expect(
        (
          await t.command(t.a, t.host, 'RESOLVE_START', {
            startRequestId: started.request.requestId,
          })
        ).result,
      ).toMatchObject({
        data: {
          result: {
            outcome: 'FOUND',
            startRequestId: started.request.requestId,
            recording: {
              recordingId: identity.recordingId,
              attemptId: identity.attemptId,
              generation: identity.generation,
            },
          },
        },
      });
      expect(
        await recordingCollections(database).recordings.countDocuments({
          sessionId: new (await import('mongoose')).Types.ObjectId(t.scope.sessionId),
        }),
      ).toBe(1);
      await t.command(t.a, t.host, 'CANCEL', {
        recordingId: identity.recordingId,
        attemptId: identity.attemptId,
        generation: identity.generation,
      });
    });

    it('keeps the attempt when the starter transfers host then leaves; the current host can stop it', async () => {
      const t = await fixture();
      const start = await t.command(t.a, t.host, 'START');
      const identity = completed(start.result);
      await expect
        .poll(async () => (await t.command()).result, { timeout: 10_000 })
        .toMatchObject({ data: { result: { state: 'RECORDING' } } });
      const revision = (
        await t.a.timeout(5000).emitWithAck('session.eligibility', {
          ...t.scope,
          requestId: randomUUID(),
          callGeneration: t.host.result.callGeneration,
          payload: {},
        })
      ).data.result.policyRevision;
      expect(
        await t.a.timeout(5000).emitWithAck('host.transfer', {
          ...t.scope,
          requestId: randomUUID(),
          callGeneration: t.host.result.callGeneration,
          expectedPolicyRevision: revision,
          payload: { targetParticipantId: t.member.result.participantId },
        }),
      ).toHaveProperty('data');
      const oldStop = await t.command(t.a, t.host, 'STOP', {
        recordingId: identity.recordingId,
        attemptId: identity.attemptId,
        generation: identity.generation,
      });
      expect(oldStop.result).toMatchObject({ error: { code: 'FORBIDDEN' } });
      const leaveRevision = (
        await t.a.timeout(5000).emitWithAck('session.eligibility', {
          ...t.scope,
          requestId: randomUUID(),
          callGeneration: t.host.result.callGeneration,
          payload: {},
        })
      ).data.result.policyRevision;
      expect(
        await t.a.timeout(5000).emitWithAck('session.leave', {
          ...t.scope,
          requestId: randomUUID(),
          callGeneration: t.host.result.callGeneration,
          expectedPolicyRevision: leaveRevision,
        }),
      ).toMatchObject({ data: { result: { left: true } } });
      t.a.disconnect();
      expect((await t.command(t.b, t.member)).result).toMatchObject({
        data: { result: { recordingId: identity.recordingId, state: 'RECORDING' } },
      });
      await t.command(t.b, t.member, 'CANCEL', {
        recordingId: identity.recordingId,
        attemptId: identity.attemptId,
        generation: identity.generation,
      });
      await expect
        .poll(async () => (await t.command(t.b, t.member)).result, { timeout: 10_000 })
        .toMatchObject({ data: { result: { state: 'FAILED', cleanupPending: false } } });
    });
    it('cuts input before end ACK and lets writer finish after the call is ENDED', async () => {
      const t = await fixture();
      const started = await t.command(t.a, t.host, 'START');
      const identity = completed(started.result);
      await expect
        .poll(async () => (await t.command()).result, { timeout: 10_000 })
        .toMatchObject({ data: { result: { state: 'RECORDING' } } });
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const revision = (
        await t.a.timeout(5000).emitWithAck('session.eligibility', {
          ...t.scope,
          requestId: randomUUID(),
          callGeneration: t.host.result.callGeneration,
          payload: {},
        })
      ).data.result.policyRevision;
      const endRequest = {
        ...t.scope,
        requestId: randomUUID(),
        callGeneration: t.host.result.callGeneration,
        expectedPolicyRevision: revision,
        action: 'END',
      };
      let ended = await t.a.timeout(10_000).emitWithAck('session.end', endRequest);
      if (ended.data?.status === 'pending') {
        await expect
          .poll(
            async () => {
              ended = await t.a.timeout(5000).emitWithAck('session.end', endRequest);
              return ended;
            },
            { timeout: 10_000 },
          )
          .toMatchObject({ data: { status: 'completed', result: { state: 'ENDED' } } });
      }
      const acknowledgedAt = Date.now();
      expect(ended).toMatchObject({ data: { status: 'completed', result: { state: 'ENDED' } } });
      const { recordings } = recordingCollections(database);
      const selector = { attemptId: identity.attemptId };
      await expect
        .poll(() => recordings.findOne(selector), { timeout: 10_000 })
        .toMatchObject({ state: 'PROCESSING' });
      const stored = await recordings.findOne(selector);
      expect(stored!.inputStoppedAt!.getTime()).toBeLessThanOrEqual(acknowledgedAt);
    });
    it('keeps recording through one real registry gate failure and finalizes after a healthy poll', async () => {
      const t = await fixture();
      const identity = completed((await t.command(t.a, t.host, 'START')).result);
      await expect
        .poll(async () => (await t.command()).result, { timeout: 10_000 })
        .toMatchObject({ data: { result: { state: 'RECORDING' } } });
      const snapshot = vi
        .spyOn(t.f.registry, 'withRecordingSession')
        .mockRejectedValueOnce(new CoordinationError('BUSY'));
      try {
        await expect
          .poll(() => snapshot.mock.calls.length, { timeout: 5000 })
          .toBeGreaterThanOrEqual(2);
        expect((await t.command()).result).toMatchObject({
          data: { result: { recordingId: identity.recordingId, state: 'RECORDING' } },
        });
        await t.command(t.a, t.host, 'STOP', {
          recordingId: identity.recordingId,
          attemptId: identity.attemptId,
          generation: identity.generation,
        });
        await expect
          .poll(async () => (await t.command()).result, { timeout: 10_000 })
          .toMatchObject({ data: { result: { state: 'PROCESSING' } } });
      } finally {
        snapshot.mockRestore();
      }
    });
    it('exports a MAIN producer but never allocates an export transport for DISCUSSION media', async () => {
      const t = await fixture();
      const initialRoster = await t.f.registry.withRecordingSession(
        t.scope.sessionId,
        t.scope.epoch,
        (_router, participants) => participants,
      );
      expect(initialRoster.map((person) => person.participantId).sort()).toEqual(
        [t.host.result.participantId, t.member.result.participantId].sort(),
      );
      expect(
        initialRoster.every(
          (person) =>
            Object.keys(person).sort().join(',') === 'callGeneration,displayName,participantId',
        ),
      ).toBe(true);
      const revision = async () => (await t.command()).request.expectedPolicyRevision;
      const group = await t.b.timeout(5000).emitWithAck('discussion.create', {
        ...t.scope,
        requestId: randomUUID(),
        callGeneration: t.member.result.callGeneration,
        expectedPolicyRevision: await revision(),
        payload: {
          name: 'Private native proof',
          purpose: 'Scope isolation',
          rosterParticipantIds: [t.member.result.participantId],
        },
      });
      expect(group).toHaveProperty('data');
      expect(
        await t.b.timeout(5000).emitWithAck('discussion.join', {
          ...t.scope,
          requestId: randomUUID(),
          callGeneration: t.member.result.callGeneration,
          expectedPolicyRevision: await revision(),
          payload: { groupId: group.data.result.groupId },
        }),
      ).toHaveProperty('data');
      const router = await t.f.registry.withRecordingSession(
        t.scope.sessionId,
        t.scope.epoch,
        (value, participants) => {
          expect(participants.map((person) => person.participantId)).toEqual([
            t.host.result.participantId,
          ]);
          return value;
        },
      );
      const exports = vi.spyOn(router, 'createPlainTransport');
      async function publish(socket: typeof t.a, generation: number, ssrc: number) {
        const transport = await socket.timeout(5000).emitWithAck('media.transport.create', {
          ...t.scope,
          requestId: randomUUID(),
          callGeneration: generation,
          expectedPolicyRevision: await revision(),
          payload: { direction: 'SEND' },
        });
        expect(transport).toHaveProperty('data');
        const producer = await socket.timeout(5000).emitWithAck('media.producer.create', {
          ...t.scope,
          requestId: randomUUID(),
          callGeneration: generation,
          expectedPolicyRevision: await revision(),
          payload: {
            transportId: transport.data.result.transportId,
            sourceKind: 'MIC',
            rtpParameters: {
              codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
              encodings: [{ ssrc }],
            },
          },
        });
        expect(producer).toHaveProperty('data');
      }
      await publish(t.b, t.member.result.callGeneration, 1000001);
      const started = await t.command(t.a, t.host, 'START');
      const identity = completed(started.result);
      await expect
        .poll(async () => (await t.command()).result, { timeout: 10_000 })
        .toMatchObject({ data: { result: { state: 'RECORDING' } } });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(exports).not.toHaveBeenCalled();
      await publish(t.a, t.host.result.callGeneration, 1000002);
      await expect.poll(() => exports.mock.calls.length, { timeout: 5000 }).toBe(1);
      await t.command(t.a, t.host, 'CANCEL', {
        recordingId: identity.recordingId,
        attemptId: identity.attemptId,
        generation: identity.generation,
      });
    });
  },
);
