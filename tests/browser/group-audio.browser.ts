import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { beforeAll, afterAll, afterEach, it, expect, vi } from 'vitest';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
} from '../../apps/server/test/main-auth-media-harness.js';
import { chromium } from './chromium.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

it('hears isolated native RTP in separate browsers and applies speaker/bus/announcement choices to decoded PCM', async () => {
  let offset = 0;
  const origin = 'http://127.0.0.1:5299';
  const f = await setup({
    productionRuntime: true,
    localDirectMedia: true,
    origin,
    now: () => Date.now() + offset,
  });
  const accounts = [f.host];
  for (let i = 0; i < 2; i++) {
    const user = await f.signUp();
    await f.member(user);
    accounts.push(user);
  }
  const require = createRequire(resolve('apps/web/package.json'));
  const vite = spawn(
    process.execPath,
    [
      join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      '5299',
    ],
    {
      cwd: resolve('apps/web'),
      env: { ...process.env, PORT: new URL(f.baseUrl).port },
      windowsHide: true,
      stdio: 'ignore',
    },
  );
  const browsers: Awaited<ReturnType<typeof chromium>>[] = [];
  const pages: Awaited<ReturnType<Awaited<ReturnType<typeof chromium>>['page']>>[] = [];
  const evaluate = <T>(index: number, expression: string) => pages[index]!.evaluate<T>(expression);
  const invoke = <T>(index: number, method: string, ...args: unknown[]) =>
    evaluate<T>(index, `window.audioProbe.${method}(...${JSON.stringify(args)})`);
  type State = {
    audio: {
      speakers: { participantId: string }[];
      levels: Record<string, { volume: number; muted: boolean }>;
      announcement: boolean;
    };
    projection: {
      phase: string;
      viewer: { scope: { type: string; groupId: string } };
      hostControl: { announcement: unknown };
    };
    devices: { microphone: { phase: string } };
    diagnostics: { remoteAudioTracks: number; blocked: boolean; contextState: string };
  };
  const state = (index: number) => invoke<State>(index, 'state');
  let stage = 'DISCUSSION';
  const spectrum = (frequency: number) => invoke<number>(1, 'spectrum', frequency);
  const heard = (frequency: number) =>
    vi.waitFor(
      async () => {
        expect(
          await spectrum(frequency),
          `${stage}: ${frequency}Hz ${JSON.stringify(await state(1))} host=${JSON.stringify(await state(0))}`,
        ).toBeGreaterThan(-75);
      },
      { timeout: 10_000, interval: 100 },
    );
  const silent = (frequency: number) =>
    vi.waitFor(
      async () => {
        // FFT sidelobes of another authorized tone are nonzero. This floor is
        // >30 dB below the minimum accepted audible test tone, not digital zero.
        expect(
          await spectrum(frequency),
          `unexpected decoded tone at ${frequency} Hz`,
        ).toBeLessThan(-105);
      },
      { timeout: 10_000, interval: 100 },
    );
  try {
    await vi.waitFor(async () => expect((await fetch(origin)).status).toBe(200), {
      timeout: 15_000,
    });
    browsers.push(await chromium());
    browsers.push(await chromium());
    for (let i = 0; i < 3; i++) {
      const page = await browsers[i === 1 ? 1 : 0]!.page(
        `${origin}/test/browser/group-audio/`,
        accounts[i]!.cookie,
      );
      pages.push(page);
      await vi.waitFor(
        async () => expect(await page.evaluate('Boolean(window.audioProbe)')).toBe(true),
        { timeout: 15_000 },
      );
      await invoke(i, 'start', f.target, [431, 660, 1139][i]);
    }
    const b = await state(1),
      c = await state(2);
    const bId = await evaluate<string>(
      1,
      'window.audioProbe.state().projection.viewer.participantId',
    );
    const cId = await evaluate<string>(
      2,
      'window.audioProbe.state().projection.viewer.participantId',
    );
    expect(b.projection.viewer.scope.type).toBe('MAIN');
    expect(c.projection.viewer.scope.type).toBe('MAIN');
    await invoke(0, 'mic');
    const created = await invoke<{ groupId: string }>(1, 'command', 'discussion.create', {
      name: 'Audio test',
      purpose: 'PCM isolation',
      rosterParticipantIds: [bId, cId],
    });
    for (const index of [1, 2]) {
      await invoke(index, 'control', 'discussion.join', { groupId: created.groupId });
      await vi.waitFor(
        async () =>
          expect((await state(index)).projection?.viewer.scope.groupId).toBe(created.groupId),
        { timeout: 10_000 },
      );
    }
    await invoke(2, 'mic');
    await invoke(1, 'enable');
    await heard(431);
    await heard(1139);
    // Forced suspension tests the real recovery button and graph; it does not
    // claim denial by every browser's native autoplay permission policy.
    await invoke(1, 'suspendAudio');
    expect((await state(1)).diagnostics.blocked).toBe(true);
    await evaluate(
      1,
      "[...document.querySelectorAll('button')].find(b => b.textContent === 'Bật tiếng').click()",
    );
    await vi.waitFor(async () => expect((await state(1)).diagnostics.contextState).toBe('running'));
    await heard(431);
    await heard(1139);
    await vi.waitFor(async () => expect((await state(1)).diagnostics.remoteAudioTracks).toBe(2));
    const hostId = await evaluate<string>(
      0,
      'window.audioProbe.state().projection.viewer.participantId',
    );
    // Isolate the peer tone while measuring attenuation; the host codec's
    // spectral floor must not be mistaken for the attenuated peer signal.
    await invoke(1, 'level', `speaker:${hostId}`, 1, true);
    await invoke(1, 'level', 'discussion', 0.5);
    // Let the production gain ramp and FFT window settle before comparing PCM.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const peerBefore = await spectrum(1139);
    await invoke(0, 'control', 'announcement.start', {});
    await vi.waitFor(async () => expect((await state(1)).audio.announcement).toBe(true));
    const announcement = (await state(0)).projection.hostControl.announcement as {
      announcementId: string;
    };
    await vi.waitFor(
      async () =>
        expect(await spectrum(1139), JSON.stringify(await state(1))).toBeLessThan(peerBefore - 9),
      {
        timeout: 5000,
      },
    );
    await invoke(1, 'level', `speaker:${hostId}`, 1, false);
    await heard(431);
    await invoke(1, 'level', `speaker:${cId}`, 0.35, true);
    await silent(1139);
    await invoke(0, 'control', 'announcement.stop', {
      announcementId: announcement.announcementId,
    });
    await vi.waitFor(async () => expect((await state(1)).audio.announcement).toBe(false));
    await silent(1139);
    expect((await state(1)).audio.levels[`speaker:${cId}`]).toEqual({ volume: 0.35, muted: true });
    await invoke(1, 'level', `speaker:${cId}`, 0.35, false);
    stage = 'unmute';
    await heard(1139);
    await invoke(2, 'stopMic');
    await silent(1139);
    await invoke(2, 'mic');
    stage = 'Producer replacement';
    await heard(1139);
    expect((await state(1)).audio.levels[`speaker:${cId}`]?.volume).toBe(0.35);
    expect((await state(1)).diagnostics.remoteAudioTracks).toBe(2);
    const saved = await invoke<{ draft: { draftId: string; draftRevision: number } }>(
      0,
      'command',
      'activity.draft.save',
      {
        draftId: null,
        expectedDraftRevision: null,
        durationMinutes: 1,
        assignment: {
          mode: 'MANUAL',
          groups: [
            { name: 'B', participantIds: [bId] },
            { name: 'C', participantIds: [cId] },
          ],
        },
      },
    );
    await invoke(0, 'control', 'activity.start', {
      draftId: saved.draft.draftId,
      draftRevision: saved.draft.draftRevision,
    });
    await vi.waitFor(async () => expect((await state(1)).projection.phase).toBe('ACTIVITY'));
    await silent(431);
    await silent(1139);
    await invoke(2, 'mic');
    await silent(1139);
    const groupB = (await state(1)).projection.viewer.scope.groupId;
    stage = 'ACTIVITY help';
    await invoke(0, 'mic');
    await invoke(0, 'control', 'host.help.enter', { groupId: groupB });
    await heard(431);
    await silent(1139);
    offset += 60_001;
    await f.registry.sweepExpired();
    await vi.waitFor(async () => expect((await state(1)).projection.phase).toBe('GUIDANCE'), {
      timeout: 10_000,
    });
    await silent(431);
    expect((await state(0)).devices.microphone.phase).toBe('off');
    expect((await state(1)).audio.announcement).toBe(false);
    // All comparisons above read decoded WebAudio PCM, not GainNode numbers.
  } finally {
    await Promise.allSettled(pages.map((page) => page.evaluate('window.audioProbe?.dispose()')));
    await Promise.allSettled(browsers.map((browser) => browser.close()));
    vite.kill();
  }
});
