// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { RecordingIndicator } from './RecordingControls';
import type { RecordingRuntime, RecordingView } from '../runtime/recordingRuntime';

const initial: RecordingView = {
  phase: 'ready',
  synchronized: true,
  pending: null,
  canControl: true,
  deadline: null,
  recording: {
    recordingId: 'a'.repeat(24),
    attemptId: '10000000-0000-4000-8000-000000000004',
    generation: 1,
    revision: 1,
    state: 'RECORDING',
    captureStartedAt: null,
    captureDeadlineAt: null,
    inputStoppedAt: null,
    cleanupPending: true,
  },
};
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('uses the call runtime to stop immediately and removes control when host changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let state = initial;
  const listeners = new Set<() => void>();
  const run = vi.fn();
  const retry = vi.fn();
  const runtime = {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    run,
    retry,
  } as unknown as RecordingRuntime;
  const container = document.createElement('div');
  const root = createRoot(container);
  const update = async (next: RecordingView) => {
    await act(async () => {
      state = next;
      for (const listener of listeners) listener();
    });
  };
  try {
    await act(async () =>
      root.render(createElement(RecordingIndicator, { runtime, compact: true })),
    );
    expect(container.textContent).toContain('Đang ghi');
    await act(async () => container.querySelector('button')!.click());
    expect(run).toHaveBeenCalledWith('STOP');
    await update({ ...state, phase: 'unknown', action: 'STOP' });
    expect(container.querySelector('button')!.disabled).toBe(true);
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Kiểm tra yêu cầu')!
        .click(),
    );
    expect(retry).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(1);
    await update({ ...state, canControl: false });
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toContain('Đang ghi');
  } finally {
    await act(async () => root.unmount());
  }
});
it('cancels STARTING, disables unsynchronized control, and never offers STOP during processing', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let state: RecordingView = {
    ...initial,
    recording: { ...initial.recording!, state: 'STARTING' },
  };
  const run = vi.fn();
  const listeners = new Set<() => void>();
  const runtime = {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    run,
  } as unknown as RecordingRuntime;
  const container = document.createElement('div');
  const root = createRoot(container);
  const update = async (next: RecordingView) => {
    await act(async () => {
      state = next;
      for (const listener of listeners) listener();
    });
  };
  try {
    await act(async () => root.render(createElement(RecordingIndicator, { runtime })));
    await act(async () => container.querySelector('button')!.click());
    expect(run).toHaveBeenCalledWith('CANCEL');
    await update({ ...state, synchronized: false });
    expect(container.querySelector('button')!.disabled).toBe(true);
    await update({
      ...state,
      synchronized: true,
      recording: { ...initial.recording!, state: 'PROCESSING' },
    });
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toContain('Đang xử lý');
  } finally {
    await act(async () => root.unmount());
  }
});
it('hides saved feedback after three seconds without resetting on polls or hiding a new recording', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  let state: RecordingView = { ...initial, recording: { ...initial.recording!, state: 'READY' } };
  const listeners = new Set<() => void>();
  const runtime = {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as RecordingRuntime;
  const container = document.createElement('div');
  const root = createRoot(container);
  const update = async (next: RecordingView) => {
    await act(async () => {
      state = next;
      for (const listener of listeners) listener();
    });
  };
  try {
    await act(async () =>
      root.render(createElement(RecordingIndicator, { runtime, compact: true })),
    );
    expect(container.textContent).toContain('Đã lưu bản ghi');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await update({ ...state, recording: { ...state.recording!, revision: 2 } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe('');
    await update({ ...state, recording: { ...state.recording!, revision: 3 } });
    expect(container.textContent).toBe('');
    await update({
      ...state,
      recording: {
        ...initial.recording!,
        recordingId: 'b'.repeat(24),
        generation: 2,
        state: 'READY',
      },
    });
    expect(container.textContent).toContain('Đã lưu bản ghi');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await update({
      ...initial,
      recording: { ...initial.recording!, recordingId: 'c'.repeat(24), generation: 3 },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(container.textContent).toContain('Đang ghi');
    await update({ ...state, recording: { ...state.recording!, state: 'FAILED' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(container.textContent).toContain('Ghi thất bại');
  } finally {
    await act(async () => root.unmount());
  }
});
