import { GroupEditorDialog } from './GroupEditorDialog';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type {
  ActivityDraft,
  ActivityDraftSaveInput,
  SessionProjection,
} from '@colearnia/contracts';
import { activityDraftSaveInputSchema } from '@colearnia/contracts';
import type { DiscussionRuntime, EligibilityState } from '../runtime/discussionRuntime';

export function ActivityControls({
  runtime,
  projection,
  eligibility,
}: {
  runtime: DiscussionRuntime;
  projection: SessionProjection;
  eligibility: EligibilityState;
}) {
  const operation = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const draft = useSyncExternalStore(runtime.subscribeActivityDraft, runtime.getActivityDraft);
  const host =
    projection.viewer.role === 'HOST' &&
    projection.hostParticipantId === projection.viewer.participantId;
  const canPrepare =
    host && projection.viewer.scope.type === 'MAIN' && projection.phase === 'GUIDANCE';
  const busy = ['sending', 'pending', 'unknown'].includes(operation.phase);
  useEffect(() => {
    if (canPrepare && !busy && draft.phase === 'idle') void runtime.ensureActivityDraft();
  }, [runtime, canPrepare, busy, draft.phase, projection.policyRevision]);
  return (
    <section className="activity-controls" aria-label="Hoạt động nhóm">
      <h4>Hoạt động nhóm</h4>
      {canPrepare && (
        <>
          <p>
            Chuẩn bị danh sách trước khi bắt đầu. Người chưa được phân vẫn ở phòng chung. Bắt đầu sẽ
            đóng các nhóm thảo luận.
          </p>
          <button
            type="button"
            disabled={busy || draft.phase === 'loading'}
            onClick={() => void runtime.refreshActivityDraft()}
          >
            Tải lại bản chuẩn bị
          </button>
          {draft.phase === 'loading' && <p role="status">Đang đọc bản chuẩn bị…</p>}
          {draft.message && <p role="status">{draft.message}</p>}
          {draft.phase === 'ready' &&
          eligibility.phase === 'ready' &&
          eligibility.result?.policyRevision === projection.policyRevision ? (
            <GroupEditorDialog title="Tổ chức hoạt động nhóm" disabled={busy} wide>
              {operation.message && <p role="status">{operation.message}</p>}
              <ActivityDraftEditor
                key={`${draft.draft?.draftId ?? 'new'}:${draft.draft?.draftRevision ?? 0}:${projection.policyRevision}`}
                runtime={runtime}
                projection={projection}
                draft={draft.draft ?? null}
                eligibility={eligibility}
                busy={busy}
              />
            </GroupEditorDialog>
          ) : (
            <p>Chờ bản chuẩn bị và danh sách LIVE hiện hành trước khi sửa hoặc bắt đầu.</p>
          )}
        </>
      )}
      {projection.phase === 'ACTIVITY_STARTING' && (
        <p role="status">
          Đang chuẩn bị lượt hoạt động và thu tài nguyên cũ. Chưa coi là đã bắt đầu.
        </p>
      )}
      {projection.phase === 'ACTIVITY_ENDING' && (
        <p role="status">
          Đang thu quyền nhóm và đưa người tham gia về phòng chung. Không mở lại nhóm cũ.
        </p>
      )}
      {operation.outcome === 'CANCELLING' && (
        <p role="status">Lượt bắt đầu đang được hủy; chờ xác nhận dọn tài nguyên.</p>
      )}
      {operation.outcome === 'CANCELLED' && (
        <p role="status">
          Lượt bắt đầu đã bị hủy. Kiểm tra và lưu lại bản chuẩn bị trước khi chủ động bắt đầu lượt
          khác.
        </p>
      )}
      {host && projection.phase === 'ACTIVITY' && (
        <>
          <p>
            Chỉ nhóm đang hỗ trợ nhận tiếng của bạn. Chuyển sang nhóm khác sẽ thu quyền nhóm cũ
            trước.
          </p>
          {projection.groups
            .filter((g) => g.mode === 'ACTIVITY')
            .map((group) => (
              <div key={group.groupId}>
                <span>
                  {group.name} · {group.memberCount} người hiện diện
                </span>
                {projection.hostControl?.helpingGroupId === group.groupId ? (
                  <strong> · Đang hỗ trợ</strong>
                ) : (
                  <button
                    type="button"
                    disabled={busy || !!projection.hostControl?.announcement}
                    onClick={() =>
                      void runtime.run(
                        'host.help.enter',
                        { groupId: group.groupId },
                        projection.policyRevision,
                      )
                    }
                  >
                    Hỗ trợ {group.name}
                  </button>
                )}
              </div>
            ))}
        </>
      )}
      <p>Thời lượng do máy chủ chốt khi bắt đầu; lượt tự kết thúc khi hết giờ.</p>
    </section>
  );
}

function ActivityDraftEditor({
  runtime,
  projection,
  eligibility,
  draft,
  busy,
}: {
  runtime: DiscussionRuntime;
  projection: SessionProjection;
  eligibility: EligibilityState;
  draft: ActivityDraft | null;
  busy: boolean;
}) {
  const candidates =
    eligibility.result?.participants.filter(
      (p) => p.connected && p.role !== 'HOST' && p.participantId !== projection.hostParticipantId,
    ) ?? [];
  const [duration, setDuration] = useState(draft?.durationMinutes ?? 15);
  const [mode, setMode] = useState<'MANUAL' | 'RANDOM'>('MANUAL');
  const [names, setNames] = useState(draft?.groups.map((g) => g.name) ?? ['Nhóm 1']);
  const [assignment, setAssignment] = useState<Record<string, number>>(() =>
    Object.fromEntries(
      draft?.groups.flatMap((g, index) => g.participantIds.map((id) => [id, index])) ?? [],
    ),
  );
  const [chosen, setChosen] = useState<string[]>(
    draft?.groups.flatMap((g) => g.participantIds) ?? candidates.map((p) => p.participantId),
  );
  const [dirty, setDirty] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const change = () => {
    setDirty(true);
    setConfirm(false);
    setError('');
  };
  const updateCount = (count: number) => {
    change();
    if (!Number.isInteger(count) || count < 1 || count > candidates.length) return;
    setNames((previous) => Array.from({ length: count }, (_, i) => previous[i] ?? `Nhóm ${i + 1}`));
    setAssignment((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([, index]) => index < count)),
    );
  };
  const revision = eligibility.result?.policyRevision;
  const stale =
    !!draft && (draft.stale || draft.preparedPolicyRevision !== projection.policyRevision);
  const canStart = !busy && !dirty && draft && !stale && revision === projection.policyRevision;
  const save = () => {
    if (busy || revision === undefined) return;
    const payload: ActivityDraftSaveInput['payload'] = {
      draftId: draft?.draftId ?? null,
      expectedDraftRevision: draft?.draftRevision ?? null,
      durationMinutes: duration,
      assignment:
        mode === 'RANDOM'
          ? { mode, participantIds: chosen, groupCount: names.length }
          : {
              mode,
              groups: names.map((name, index) => ({
                name,
                participantIds: Object.entries(assignment)
                  .filter(([, group]) => group === index)
                  .map(([id]) => id),
              })),
            },
    };
    const parsed = activityDraftSaveInputSchema.safeParse({
      requestId: crypto.randomUUID(),
      sessionId: projection.sessionId,
      epoch: projection.epoch,
      callGeneration: projection.viewer.callGeneration,
      expectedPolicyRevision: revision,
      payload,
    });
    const selected = parsed.success ? parsed.data.payload.assignment : null;
    const ids =
      selected?.mode === 'RANDOM'
        ? selected.participantIds
        : (selected?.groups.flatMap((g) => g.participantIds) ?? []);
    if (!parsed.success || ids.some((id) => !candidates.some((p) => p.participantId === id))) {
      setError(
        'Chọn thời lượng nguyên 1–120 phút, tên nhóm 1–80 ký tự và ít nhất một người hợp lệ mỗi nhóm. Người đã rời cần được bỏ khỏi bản chuẩn bị.',
      );
      return;
    }
    void runtime.saveActivityDraft(parsed.data.payload, revision);
  };
  return (
    <div className="activity-draft">
      {stale && (
        <p role="alert">Bản chuẩn bị đã cũ. Kiểm tra danh sách mới và lưu lại trước khi bắt đầu.</p>
      )}
      <fieldset disabled={busy}>
        <legend>Phân nhóm trước khi bắt đầu</legend>
        <label>
          Thời lượng chung (phút)
          <input
            type="number"
            min="1"
            max="120"
            step="1"
            value={duration}
            onChange={(e) => {
              change();
              setDuration(e.currentTarget.valueAsNumber);
            }}
          />
        </label>
        <label>
          Cách phân nhóm
          <select
            value={mode}
            onChange={(e) => {
              change();
              setMode(e.target.value as 'MANUAL' | 'RANDOM');
            }}
          >
            <option value="MANUAL">Tự phân / chỉnh bản xem trước</option>
            <option value="RANDOM">Ngẫu nhiên có xem trước</option>
          </select>
        </label>
        <label>
          Số nhóm
          <input
            type="number"
            min="1"
            max={Math.max(1, candidates.length)}
            value={names.length}
            onChange={(e) => updateCount(e.currentTarget.valueAsNumber)}
          />
        </label>
        {mode === 'RANDOM' ? (
          <>
            <p>
              Máy chủ chia cân bằng sau khi lưu; xem và chỉnh trước khi bắt đầu. Chưa ai được chuyển
              nhóm.
            </p>
            {candidates.map((p) => (
              <label key={p.participantId}>
                <input
                  type="checkbox"
                  checked={chosen.includes(p.participantId)}
                  onChange={(e) => {
                    change();
                    setChosen((ids) =>
                      e.target.checked
                        ? [...ids, p.participantId]
                        : ids.filter((id) => id !== p.participantId),
                    );
                  }}
                />
                {p.displayName}
                {p.scope.type === 'GROUP' ? ' · Đang ở nhóm' : ' · Phòng chung'}
              </label>
            ))}
          </>
        ) : (
          <>
            <div className="activity-group-grid">
              {names.map((name, index) => (
                <section className="activity-group-card" key={index}>
                  <label>
                    Tên nhóm {index + 1}
                    <input
                      maxLength={80}
                      value={name}
                      onChange={(e) => {
                        change();
                        setNames((values) =>
                          values.map((value, i) => (i === index ? e.target.value : value)),
                        );
                      }}
                    />
                  </label>
                  <small>
                    {Object.values(assignment).filter((group) => group === index).length} thành viên
                    được phân
                  </small>
                  <ul>
                    {candidates
                      .filter((person) => assignment[person.participantId] === index)
                      .map((person) => (
                        <li key={person.participantId}>{person.displayName}</li>
                      ))}
                  </ul>
                  {!candidates.some((person) => assignment[person.participantId] === index) && (
                    <p className="group-empty">Chưa có thành viên</p>
                  )}
                  <button
                    type="button"
                    disabled={names.length <= 1}
                    aria-label={'Xóa nhóm ' + (index + 1)}
                    onClick={() => {
                      change();
                      setNames((values) => values.filter((_, i) => i !== index));
                      setAssignment((values) =>
                        Object.fromEntries(
                          Object.entries(values)
                            .filter(([, group]) => group !== index)
                            .map(([id, group]) => [id, group > index ? group - 1 : group]),
                        ),
                      );
                    }}
                  >
                    Xóa nhóm
                  </button>
                </section>
              ))}
              <button
                type="button"
                className="activity-add-group"
                disabled={names.length >= candidates.length}
                onClick={() => updateCount(names.length + 1)}
              >
                + Thêm nhóm
              </button>
            </div>
            <p>Danh sách phân công không phải số người hiện diện trong nhóm.</p>
            {candidates.map((p) => (
              <label key={p.participantId}>
                Phân nhóm cho {p.displayName}
                {p.scope.type === 'GROUP' ? ' · Đang ở nhóm' : ' · Phòng chung'}
                <select
                  value={assignment[p.participantId] ?? ''}
                  onChange={(e) => {
                    change();
                    const value = e.target.value;
                    setAssignment((current) => {
                      const next = { ...current };
                      if (value === '') delete next[p.participantId];
                      else next[p.participantId] = Number(value);
                      return next;
                    });
                  }}
                >
                  <option value="">Không phân · ở phòng chung</option>
                  {names.map((name, i) => (
                    <option key={i} value={i}>
                      {name || `Nhóm ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            {Object.keys(assignment).some(
              (id) => !candidates.some((p) => p.participantId === id),
            ) && (
              <p role="alert">
                Có người trong bản cũ không còn hợp lệ.{' '}
                <button
                  type="button"
                  onClick={() => {
                    change();
                    setAssignment((values) =>
                      Object.fromEntries(
                        Object.entries(values).filter(([id]) =>
                          candidates.some((p) => p.participantId === id),
                        ),
                      ),
                    );
                  }}
                >
                  Bỏ người không còn hợp lệ
                </button>
              </p>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <button type="button" onClick={save}>
          {mode === 'RANDOM' ? 'Tạo bản xem trước ngẫu nhiên' : 'Lưu bản chuẩn bị'}
        </button>
      </fieldset>
      {draft && (
        <section aria-label="Bản xem trước đã lưu">
          <h5>Bản xem trước đã lưu · {draft.durationMinutes} phút</h5>
          <p>Phân công dự kiến; chưa cấp quyền nhóm hoặc bắt đầu đồng hồ.</p>
          <div className="activity-group-grid">
            {draft.groups.map((group, index) => (
              <div className="activity-group-card" key={index}>
                <strong>{group.name}</strong>
                <ul>
                  {group.participantIds.map((id) => (
                    <li key={id}>
                      {candidates.find((p) => p.participantId === id)?.displayName ??
                        'Người không còn trong danh sách hợp lệ'}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          {dirty && <p>Lưu các chỉnh sửa trước khi bắt đầu.</p>}
          {confirm ? (
            <div role="group" aria-label="Xác nhận bắt đầu hoạt động">
              <p>
                Bắt đầu lượt {draft.durationMinutes} phút? Các nhóm thảo luận sẽ đóng; người được
                phân chuyển vào nhóm hoạt động.
              </p>
              <button
                type="button"
                disabled={!canStart}
                onClick={() => {
                  setConfirm(false);
                  if (canStart)
                    void runtime.run(
                      'activity.start',
                      { draftId: draft.draftId, draftRevision: draft.draftRevision },
                      draft.preparedPolicyRevision,
                    );
                }}
              >
                Xác nhận bắt đầu hoạt động
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirm(false)}>
                Quay lại chỉnh
              </button>
            </div>
          ) : (
            <button type="button" disabled={!canStart} onClick={() => setConfirm(true)}>
              Bắt đầu hoạt động
            </button>
          )}
        </section>
      )}
    </div>
  );
}
