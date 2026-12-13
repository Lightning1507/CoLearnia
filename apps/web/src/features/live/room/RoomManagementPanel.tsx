import { useEffect, useState, useSyncExternalStore } from 'react';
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
  const ready = projection !== null && view !== 'participants';
  useEffect(() => {
    if (ready && eligibility.phase === 'idle') void runtime.ensureEligibility();
    // Invalidation can be observed even if syncing -> ready was coalesced into
    // the same projection render. Loading/ready/error do not start another read.
  }, [runtime, key, ready, eligibility.phase]);
  if (view === 'participants') return <ParticipantRoster projection={projection} />;
  return (
    <div className="room-management">
      {view !== 'groups' && <ParticipantRoster projection={projection} />}
      {state.phase === 'sending' && <p role="status">Đang gửi yêu cầu…</p>}
      {state.message && <p role="status">{state.message}</p>}
      {(state.phase === 'pending' || state.phase === 'unknown') && (
        <button type="button" onClick={() => void runtime.retry()}>
          Kiểm tra lại yêu cầu
        </button>
      )}
      {!projection ? (
        <p role="status">Đang đồng bộ quyền và nhóm…</p>
      ) : (
        <>
          <h4>{view === 'groups' ? 'Nhóm học tập' : 'Người tham gia LIVE'}</h4>
          <CurrentHost projection={projection} />
          <p>Quyền host được máy chủ cập nhật khi chuyển quyền hoặc kết nối lại.</p>
          <p>
            Danh sách chọn người gồm cả người ở nhóm. Đây không phải danh sách thành viên Workspace.
          </p>
          {eligibility.phase === 'loading' && <p role="status">Đang tải danh sách…</p>}
          {eligibility.phase === 'idle' && (
            <p role="status">Tải lại danh sách trước khi chọn người.</p>
          )}
          {eligibility.message && <p role="status">{eligibility.message}</p>}
          <button
            type="button"
            disabled={eligibility.phase === 'loading'}
            onClick={() => void runtime.refreshEligibility()}
          >
            Tải lại danh sách
          </button>
          <button type="button" onClick={runtime.resync}>
            Đồng bộ lại phòng
          </button>
          <SelectionForms
            key={key + ':' + (eligibility.phase === 'ready' ? 'ready' : 'unavailable')}
            runtime={runtime}
            projection={projection}
            view={view}
            eligibility={eligibility}
            busy={
              state.phase === 'sending' || state.phase === 'pending' || state.phase === 'unknown'
            }
          />
          <ActivityControls runtime={runtime} projection={projection} eligibility={eligibility} />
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
      {view !== 'participants' && (
        <DiscussionControls runtime={runtime} projection={projection} eligibility={eligibility} />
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
