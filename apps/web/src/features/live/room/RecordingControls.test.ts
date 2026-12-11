// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { RecordingControls } from './RecordingControls';
import { RecordingRuntime } from '../runtime/recordingRuntime';
import {
  roomCursor,
  roomProjection,
  memberId,
} from '../../../../test/browser/room-management/fixtures';
import type { RecordingCommand, RecordingStatus, SessionProjection } from '@colearnia/contracts';
import type { SessionProjectionState } from '../runtime/sessionProjectionRuntime';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('renders host controls, status for group members, server deadline warning and an explicit playback action', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  let view = roomProjection;
  let snapshot: SessionProjectionState = {
    status: 'ready',
    projection: view,
    cursor: roomCursor(view),
  };
  const listeners = new Set<() => void>();
  const abort = new AbortController();
  let recording: RecordingStatus = {
    recordingId: 'a'.repeat(24),
    attemptId: '10000000-0000-4000-8000-000000000004',
    generation: 1,
    revision: 1,
    state: 'RECORDING',
    captureStartedAt: new Date(Date.now() - 10_500_000).toISOString(),
    captureDeadlineAt: new Date(Date.now() + 300_000).toISOString(),
    inputStoppedAt: null,
    cleanupPending: true,
  };
  const command = vi.fn(async (input: RecordingCommand) => ({
    requestId: input.requestId,
    data: { status: 'completed', serverTime: new Date().toISOString(), result: recording },
  }));
  const runtime = new RecordingRuntime(
    {
      getSnapshot: () => snapshot,
      subscribe: (l) => {
        listeners.add(l);
        return () => {
          listeners.delete(l);
        };
      },
    },
    command,
    abort.signal,
  );
  await runtime.refresh();
  const container = document.createElement('div');
  const root = createRoot(container);
  const open = vi.fn();
  await act(async () =>
    root.render(createElement(RecordingControls, { runtime, onOpenPlayback: open })),
  );
  const button = (text: string) =>
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent === text)!;
  try {
    expect(container.textContent).toContain('Đang ghi phòng chung');
    expect(container.textContent).toContain('sắp đủ 3 giờ');
    expect(button('Dừng và lưu bản ghi').disabled).toBe(false);
    act(() => button('Xem bản ghi').click());
    expect(open).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    expect(container.textContent).toContain('chờ máy chủ xác nhận dừng');
    expect(command.mock.calls.every(([i]) => i.action === 'STATUS')).toBe(true);
    await act(async () => {
      view = {
        ...view,
        policyRevision: 2,
        hostParticipantId: memberId,
        viewer: { ...view.viewer, role: 'MEMBER' },
      } as SessionProjection;
      snapshot = { status: 'ready', projection: view, cursor: roomCursor(view) };
      for (const l of listeners) l();
      await runtime.refresh();
    });
    expect(container.textContent).toContain('Đang ghi phòng chung');
    expect(container.textContent).not.toContain('Dừng và lưu bản ghi');
    await act(async () => {
      recording = { ...recording, state: 'PROCESSING', revision: 3 };
      await runtime.refresh();
    });
    expect(container.textContent).toContain('Đang xử lý và lưu bản ghi');
    expect(container.textContent).not.toContain('Bản ghi đã sẵn sàng');
  } finally {
    act(() => root.unmount());
    abort.abort();
  }
});
