import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { DiscussionRuntime, EligibilityState } from '../runtime/discussionRuntime';
import { DiscussionControls } from './DiscussionControls';
import { ParticipantRoster } from './ParticipantRoster';
import { ActivityControls } from './ActivityControls';

// Public projection + eligibility metadata only; selection never grants a role/scope.
export function RoomManagementPanel({
  runtime,
  projection,
  view = 'all',
}: {
  view?: 'all' | 'participants' | 'groups';
  runtime: DiscussionRuntime;
  projection: SessionProjection | null;
}) {
  const eligibility = useSyncExternalStore(
    runtime.subscribeEligibility,
    runtime.getEligibility,
    runtime.getEligibility,
  );
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot);
  const key = projection
    ? JSON.stringify([
        projection.sessionId,
        projection.epoch,
        projection.viewer.callGeneration,
        projection.viewer.audienceEpoch,
        projection.policyRevision,
        projection.hostParticipantId,
      ])
    : 'syncing';
  const [opened, setOpened] = useState(false);
  const [selection, setSelection] = useState({
    phase: projection?.phase,
    mode: (projection && projection.phase !== 'GUIDANCE' ? 'ACTIVITY' : 'DISCUSSION') as
      'DISCUSSION' | 'ACTIVITY',
  });
  const tabsId = useId();
  const showGroups = view !== 'participants' || opened;
  const ready = projection !== null && showGroups;
  const mode =
    selection.phase === projection?.phase
      ? selection.mode
      : projection && projection.phase !== 'GUIDANCE'
        ? 'ACTIVITY'
        : 'DISCUSSION';
  useEffect(() => {
    if (ready && eligibility.phase === 'idle') void runtime.ensureEligibility();
  }, [runtime, key, ready, eligibility.phase]);
  if (!showGroups)
    return (
      <div>
        <ParticipantRoster projection={projection} />
        <button
          className="meeting-icon group-entry w-full! mt-4!"
          type="button"
          onClick={() => setOpened(true)}
        >
          Mở nhóm học tập
        </button>
      </div>
    );
  const busy = ['sending', 'pending', 'unknown'].includes(state.phase);
  const stale =
    !!projection &&
    eligibility.phase === 'ready' &&
    eligibility.result?.policyRevision !== projection.policyRevision;
  return (
    <div className="room-management group-workspace [&_.group-primary]:bg-[var(--meeting-accent,#3466d6)]! [&_.group-primary]:text-[var(--meeting-accent-ink,white)]! [&_.group-primary]:border-[var(--meeting-accent,#3466d6)]! [&_.group-link]:bg-transparent! [&_.group-link]:text-[var(--meeting-accent,#3466d6)]! [&_.group-link]:border-transparent! [&_.group-close-action]:bg-transparent! [&_.group-close-action]:border-0! [&_.group-close-action]:text-[var(--meeting-muted,#556377)]! [&_.group-danger-outline]:text-[var(--meeting-danger,#a92d40)]! [&_.group-tabs_button]:bg-transparent! [&_.group-tabs_button[aria-selected=true]]:bg-[var(--meeting-surface,white)]! [&_.group-tabs_button[aria-selected=true]]:text-[var(--meeting-accent,#3466d6)]! [&_.group-mode-options_input]:size-px! [&_.group-mode-options_input]:min-h-0! [&_.group-mode-options_input]:m-0! [&_.group-mode-options_input]:p-0! grid! gap-[18px]! min-w-0! text-sm! leading-normal! text-[var(--meeting-ink,#202939)]! [&_[hidden]]:hidden! [&_h4]:text-base! [&_h5]:text-[15px]! [&_h4]:m-0! [&_h5]:m-0! [&_p]:m-0! [&_form]:grid! [&_form]:gap-4! [&_form]:m-0! [&_form]:p-0! [&_fieldset]:grid! [&_fieldset]:gap-3.5! [&_fieldset]:min-w-0! [&_fieldset]:m-0! [&_fieldset]:p-0! [&_fieldset]:border-0! [&_legend]:text-sm! [&_legend]:font-semibold! [&_legend]:mb-2.5! [&_legend]:p-0! [&_label]:grid! [&_label]:gap-2.5! [&_label]:text-sm! [&_label]:min-w-0! [&_label]:m-0! [&_button]:cursor-pointer! [&_button]:min-h-10! [&_button]:rounded-[9px]! [&_button]:border! [&_button]:border-[var(--meeting-line,#d9e0e8)]! [&_button]:bg-[var(--meeting-surface,white)]! [&_button]:text-inherit! [&_button]:px-3! [&_button]:py-[9px]! [&_button]:font-[inherit]! [&_button:disabled]:opacity-50! [&_button:disabled]:cursor-not-allowed! [&_input:not([type=checkbox]):not([type=radio])]:w-full! [&_input]:min-w-0! [&_input:not([type=checkbox]):not([type=radio])]:px-[11px]! [&_input:not([type=checkbox]):not([type=radio])]:py-2.5! [&_input:not([type=checkbox]):not([type=radio])]:border! [&_input]:border-[var(--meeting-line,#d9e0e8)]! [&_input]:rounded-[9px]! [&_input]:bg-[var(--meeting-surface,white)]! [&_input]:text-inherit! [&_input]:font-[inherit]! [&_textarea]:w-full! [&_textarea]:min-h-[74px]! [&_textarea]:resize-y! [&_textarea]:rounded-[9px]! [&_textarea]:border! [&_textarea]:border-[var(--meeting-line,#d9e0e8)]! [&_textarea]:bg-[var(--meeting-surface,white)]! [&_textarea]:px-[11px]! [&_textarea]:py-2.5! [&_textarea]:font-[inherit]! [&_input[type=checkbox]]:size-[19px]! [&_input[type=checkbox]]:shrink-0! [&_input[type=checkbox]]:accent-[var(--meeting-accent,#3466d6)]! [&_:is(button,input,textarea,select):focus-visible]:outline-2! [&_:is(button,input,textarea,select):focus-visible]:outline-offset-2! [&_:is(button,input,textarea,select):focus-visible]:outline-[var(--meeting-accent,#3466d6)]! [&_[aria-invalid=true]]:border-[var(--meeting-danger,#a92d40)]! [&_[aria-invalid=true]:focus-visible]:outline-[var(--meeting-danger,#a92d40)]!">
      {view === 'participants' && (
        <button
          type="button"
          className="group-link w-auto! border-transparent! text-[var(--meeting-accent,#3466d6)]! bg-transparent! px-0! text-start!"
          onClick={() => setOpened(false)}
        >
          ← Về danh sách thành viên
        </button>
      )}
      {view === 'all' && <ParticipantRoster projection={projection} />}
      {state.phase === 'sending' && (
        <p
          role="status"
          className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
        >
          Đang thực hiện yêu cầu…
        </p>
      )}
      {state.message && !(state.phase === 'idle' && state.event === 'activity.draft.save') && (
        <p
          role={state.phase === 'error' ? 'alert' : 'status'}
          className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
        >
          {state.message}
        </p>
      )}
      {(state.phase === 'pending' || state.phase === 'unknown') && (
        <button type="button" onClick={() => void runtime.retry()}>
          Kiểm tra kết quả
        </button>
      )}
      {!projection ? (
        <div
          className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
          role="status"
        >
          <p>Đang cập nhật thông tin nhóm…</p>
          <button type="button" onClick={runtime.resync}>
            Thử kết nối lại
          </button>
        </div>
      ) : (
        <>
          {view !== 'groups' && view !== 'participants' && (
            <SelectionForms
              key={key + ':' + (eligibility.phase === 'ready' ? 'ready' : 'unavailable')}
              runtime={runtime}
              projection={projection}
              view={view}
              eligibility={eligibility}
              busy={busy}
            />
          )}
          {eligibility.phase === 'loading' && (
            <p
              role="status"
              className="group-hint text-[13px]! text-[var(--meeting-muted,#556377)]!"
            >
              Đang cập nhật danh sách người tham gia…
            </p>
          )}
          {(eligibility.phase === 'error' || eligibility.phase === 'idle' || stale) && (
            <div
              className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
              role={eligibility.phase === 'error' || stale ? 'alert' : 'status'}
            >
              <p>
                {stale
                  ? 'Danh sách người tham gia đã thay đổi. Cập nhật trước khi phân nhóm.'
                  : eligibility.phase === 'error'
                    ? 'Chưa tải được danh sách người tham gia. Các nhóm hiện tại vẫn được giữ.'
                    : 'Đang chuẩn bị danh sách người tham gia…'}
              </p>
              {(eligibility.phase === 'error' || stale) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runtime.refreshEligibility()}
                >
                  Cập nhật danh sách
                </button>
              )}
            </div>
          )}
          {state.phase === 'error' && (
            <button
              type="button"
              className="group-link w-auto! border-transparent! text-[var(--meeting-accent,#3466d6)]! bg-transparent! px-0! text-start!"
              onClick={runtime.resync}
            >
              Cập nhật thông tin phòng
            </button>
          )}
          <div
            role="tablist"
            aria-label="Loại nhóm"
            className="group-tabs grid! grid-cols-2! p-1! gap-1! rounded-xl! bg-[var(--meeting-hover,#edf1f7)]! [&_button]:border-0! [&_button]:bg-transparent! [&_button]:px-1.5! [&_button]:py-2.5! [&_button]:min-w-0! [&_button]:text-[var(--meeting-muted,#556377)]! [&_button[aria-selected=true]]:bg-[var(--meeting-surface,white)]! [&_button[aria-selected=true]]:text-[var(--meeting-accent,#3466d6)]! [&_button[aria-selected=true]]:shadow-sm! [&_button[aria-selected=true]]:font-semibold!"
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const next =
                event.key === 'Home'
                  ? 'DISCUSSION'
                  : event.key === 'End'
                    ? 'ACTIVITY'
                    : mode === 'DISCUSSION'
                      ? 'ACTIVITY'
                      : 'DISCUSSION';
              setSelection({ phase: projection.phase, mode: next });
              event.currentTarget
                .querySelector<HTMLButtonElement>('[data-mode="' + next + '"]')
                ?.focus();
            }}
          >
            {(['DISCUSSION', 'ACTIVITY'] as const).map((value) => (
              <button
                key={value}
                type="button"
                id={tabsId + value}
                role="tab"
                data-mode={value}
                aria-selected={mode === value}
                tabIndex={mode === value ? 0 : -1}
                aria-controls={tabsId + value + '-panel'}
                onClick={() => setSelection({ phase: projection.phase, mode: value })}
              >
                {value === 'DISCUSSION' ? 'Nhóm thảo luận' : 'Hoạt động nhóm'}
              </button>
            ))}
          </div>
          <div
            role="tabpanel"
            id={tabsId + 'DISCUSSION-panel'}
            aria-labelledby={tabsId + 'DISCUSSION'}
            hidden={mode !== 'DISCUSSION'}
          >
            <DiscussionControls
              key={
                projection.sessionId +
                projection.epoch +
                projection.viewer.participantId +
                projection.viewer.audienceEpoch +
                projection.viewer.role
              }
              runtime={runtime}
              projection={projection}
              eligibility={eligibility}
            />
          </div>
          <div
            role="tabpanel"
            id={tabsId + 'ACTIVITY-panel'}
            aria-labelledby={tabsId + 'ACTIVITY'}
            hidden={mode !== 'ACTIVITY'}
          >
            <ActivityControls runtime={runtime} projection={projection} eligibility={eligibility} />
          </div>
        </>
      )}
    </div>
  );
}

function SelectionForms({
  runtime,
  projection,
  eligibility,
  busy,
  view,
}: {
  view: 'all' | 'participants' | 'groups';
  runtime: DiscussionRuntime;
  projection: SessionProjection;
  eligibility: EligibilityState;
  busy: boolean;
}) {
  const [target, setTarget] = useState('');
  const [confirm, setConfirm] = useState(false);
  const candidates =
    eligibility.result?.participants.filter(
      (p) => p.connected && p.participantId !== projection.viewer.participantId,
    ) ?? [];
  const selected = candidates.find((p) => p.participantId === target);
  return (
    <>
      {view !== 'groups' && projection.viewer.role === 'HOST' && (
        <section aria-label="Chuyển host">
          <h4>Chuyển host</h4>
          <p>Người được chọn nhận quyền trực tiếp; bạn trở thành thành viên.</p>
          <label>
            Người nhận quyền host
            <select
              disabled={busy || eligibility.phase !== 'ready'}
              value={target}
              onChange={(event) => {
                setTarget(event.target.value);
                setConfirm(false);
              }}
            >
              <option value="">Chọn người đang tham gia</option>
              {candidates.map((person) => (
                <option key={person.participantId} value={person.participantId}>
                  {person.displayName}
                  {person.scope.type === 'GROUP' ? ' · Đang ở nhóm' : ' · Phòng chung'}
                </option>
              ))}
            </select>
          </label>
          {confirm && selected ? (
            <div role="group" aria-label="Xác nhận chuyển host">
              <p>
                Chuyển quyền host cho {selected.displayName}? Nếu đang ở nhóm, người này sẽ về phòng
                chung.
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setConfirm(false);
                  void runtime.run(
                    'host.transfer',
                    { targetParticipantId: selected.participantId },
                    eligibility.result?.policyRevision,
                  );
                }}
              >
                Xác nhận chuyển host
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirm(false)}>
                Hủy chuyển host
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy || !selected || eligibility.phase !== 'ready'}
              onClick={() => setConfirm(true)}
            >
              Chuyển quyền host
            </button>
          )}
        </section>
      )}
    </>
  );
}

export function CurrentHost({ projection }: { projection: SessionProjection | null }) {
  if (!projection) return <span role="status">Đang đồng bộ host…</span>;
  const id = projection.hostParticipantId;
  const person = projection.participants.find((p) => p.participantId === id);
  return (
    <span role="status">
      {id
        ? `Host: ${id === projection.viewer.participantId ? 'Bạn' : (person?.displayName ?? 'Host hiện hành')}`
        : 'Đang xác nhận quyền host…'}
    </span>
  );
}
