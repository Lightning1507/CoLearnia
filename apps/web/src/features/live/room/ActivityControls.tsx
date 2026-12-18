import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type {
  ActivityDraft,
  ActivityDraftSaveInput,
  SessionProjection,
} from '@colearnia/contracts';
import { activityDraftSaveInputSchema } from '@colearnia/contracts';
import type { DiscussionRuntime, EligibilityState } from '../runtime/discussionRuntime';
import { GroupPeopleList } from './GroupPeopleList';
import { GroupFieldError } from './GroupFieldError';
import { GroupAssignmentMenu } from './GroupAssignmentMenu';
import { workspaceInitials } from '../../workspaces/workspace-appearance';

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
  const [preparing, setPreparing] = useState(true);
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
    <section className="activity-controls grid! gap-4! min-w-0!" aria-label="Hoạt động nhóm">
      <div className="group-heading flex! flex-wrap! items-center! justify-between! gap-2.5! [&>h5]:flex-1!">
        <div>
          <h4>Hoạt động nhóm</h4>
        </div>
      </div>
      {canPrepare && (
        <>
          {draft.phase === 'loading' && (
            <p
              role="status"
              className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
            >
              Đang tải bản phân nhóm…
            </p>
          )}
          {draft.phase === 'error' && (
            <div
              role="alert"
              className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
            >
              <p>Chưa tải được phân nhóm.</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runtime.refreshActivityDraft()}
              >
                Thử lại
              </button>
            </div>
          )}
          {draft.phase === 'ready' &&
          eligibility.phase === 'ready' &&
          eligibility.result?.policyRevision === projection.policyRevision ? (
            draft.draft || preparing ? (
              <ActivityDraftEditor
                key={[
                  draft.draft?.draftId ?? 'new',
                  draft.draft?.draftRevision ?? 0,
                  projection.policyRevision,
                ].join(':')}
                runtime={runtime}
                projection={projection}
                draft={draft.draft ?? null}
                eligibility={eligibility}
                busy={busy}
                onCancel={() => setPreparing(false)}
              />
            ) : (
              <button
                type="button"
                className="group-primary bg-[var(--meeting-accent,#3466d6)]! border-[var(--meeting-accent,#3466d6)]! text-[var(--meeting-accent-ink,white)]! font-semibold!"
                disabled={busy}
                onClick={() => setPreparing(true)}
              >
                Chuẩn bị hoạt động
              </button>
            )
          ) : (
            draft.phase !== 'error' &&
            draft.phase !== 'loading' && (
              <p
                role="status"
                className="group-hint text-[13px]! text-[var(--meeting-muted,#556377)]!"
              >
                Đang cập nhật danh sách trước khi phân nhóm…
              </p>
            )
          )}
        </>
      )}
      {!host && projection.phase === 'GUIDANCE' && (
        <p className="group-empty px-3.5! py-[22px]! text-center! border! border-dashed! border-[var(--meeting-line,#d9e0e8)]! rounded-xl! text-[var(--meeting-muted,#556377)]!">
          Chờ người điều hành bắt đầu.
        </p>
      )}
      {projection.phase === 'ACTIVITY_STARTING' && (
        <p
          role="status"
          className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
        >
          Đang bắt đầu hoạt động…
        </p>
      )}
      {projection.phase === 'ACTIVITY_ENDING' && (
        <p
          role="status"
          className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
        >
          Đang về phòng chung…
        </p>
      )}
      {operation.outcome === 'CANCELLING' && (
        <p
          role="status"
          className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
        >
          Đang hủy lượt bắt đầu…
        </p>
      )}
      {operation.outcome === 'CANCELLED' && (
        <p
          role="status"
          className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
        >
          Đã hủy lượt bắt đầu. Cập nhật phân nhóm để thử lại.
        </p>
      )}
      {projection.groups
        .filter((group) => group.mode === 'ACTIVITY')
        .map((group) => {
          const current =
            projection.viewer.scope.type === 'GROUP' &&
            projection.viewer.scope.groupId === group.groupId;
          const helping = projection.hostControl?.helpingGroupId === group.groupId;
          return (
            <article
              className="group-card grid! gap-2.5! min-w-0! rounded-xl! border! border-[var(--meeting-line,#d9e0e8)]! p-3.5! [&_h5]:wrap-anywhere! data-[current=true]:border-[var(--meeting-accent,#3466d6)]! [&>.group-actions]:justify-end!"
              key={group.groupId}
              data-current={current}
            >
              <div className="group-heading flex! flex-wrap! items-center! justify-between! gap-2.5! [&>h5]:flex-1!">
                <h5>{group.name}</h5>
                {current && (
                  <span className="group-badge inline-flex! w-fit! items-center! px-[9px]! py-[3px]! rounded-full! text-xs! font-semibold! bg-[var(--meeting-hover,#edf1f7)]! text-[var(--meeting-muted,#556377)]!">
                    Nhóm hiện tại
                  </span>
                )}
              </div>
              <p className="group-meta flex! gap-x-[18px]! gap-y-2! flex-wrap! text-[13px]! text-[var(--meeting-muted,#556377)]!">
                Đang ở nhóm: {group.memberCount} người
              </p>
              {helping && (
                <span className="group-badge inline-flex! w-fit! items-center! px-[9px]! py-[3px]! rounded-full! text-xs! font-semibold! bg-[var(--meeting-hover,#edf1f7)]! text-[var(--meeting-muted,#556377)]!">
                  {host ? 'Bạn đang hỗ trợ' : 'Người điều hành đang hỗ trợ'}
                </span>
              )}
              {host && projection.phase === 'ACTIVITY' && !helping && (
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
            </article>
          );
        })}
    </section>
  );
}

function ActivityDraftEditor({
  runtime,
  projection,
  eligibility,
  draft,
  busy,
  onCancel,
}: {
  runtime: DiscussionRuntime;
  projection: SessionProjection;
  eligibility: EligibilityState;
  draft: ActivityDraft | null;
  busy: boolean;
  onCancel(): void;
}) {
  const candidates =
    eligibility.result?.participants.filter(
      (p) => p.connected && p.role !== 'HOST' && p.participantId !== projection.hostParticipantId,
    ) ?? [];
  const [editing, setEditing] = useState(!draft);
  const [countInput, setCountInput] = useState(String(draft?.groups.length ?? 1));
  const [attempted, setAttempted] = useState(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const touch = (field: string) => setTouched((fields) => ({ ...fields, [field]: true }));
  const id = useId();
  const durationInput = useRef<HTMLInputElement>(null);
  const focusEditor = useRef(false);
  useEffect(() => {
    if (editing && focusEditor.current) {
      durationInput.current?.focus();
      focusEditor.current = false;
    }
  }, [editing]);
  const [duration, setDuration] = useState(draft?.durationMinutes ?? 15);
  const [mode, setMode] = useState<'MANUAL' | 'RANDOM'>('MANUAL');
  const [names, setNames] = useState(draft?.groups.map((g) => g.name) ?? ['Nhóm 1']);
  const [assignment, setAssignment] = useState<Record<string, number>>(() =>
    Object.fromEntries(
      draft?.groups.flatMap((g, index) => g.participantIds.map((id) => [id, index])) ??
        candidates.map((p) => [p.participantId, 0]),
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
    setCountInput(Number.isNaN(count) ? '' : String(count));
    if (!Number.isInteger(count) || count < 1 || count > candidates.length) return;
    setNames((previous) => Array.from({ length: count }, (_, i) => previous[i] ?? `Nhóm ${i + 1}`));
    setAssignment((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([, index]) => index < count)),
    );
  };
  const revision = eligibility.result?.policyRevision;
  const stale =
    !!draft && (draft.stale || draft.preparedPolicyRevision !== projection.policyRevision);
  const invalidPreview = !!draft?.groups.some((group) =>
    group.participantIds.some((id) => !candidates.some((person) => person.participantId === id)),
  );
  const canStart =
    !busy &&
    !editing &&
    !dirty &&
    draft &&
    !stale &&
    !invalidPreview &&
    revision === projection.policyRevision;
  const maxGroups = Math.max(1, mode === 'RANDOM' ? chosen.length : candidates.length);
  const countError =
    !Number.isInteger(Number(countInput)) || Number(countInput) < 1
      ? 'Nhập số nguyên từ 1.'
      : Number(countInput) > maxGroups
        ? `Tối đa ${maxGroups} nhóm.`
        : '';
  const durationError =
    !Number.isInteger(duration) || duration < 1 || duration > 120
      ? 'Nhập thời lượng nguyên từ 1 đến 120 phút.'
      : '';
  const nameErrors = names.map((name) =>
    !name.trim() || [...name.trim()].length > 80 ? 'Tên nhóm cần từ 1 đến 80 ký tự.' : '',
  );
  const missingGroups = names.filter(
    (_, index) =>
      !Object.entries(assignment).some(
        ([personId, group]) =>
          group === index && candidates.some((person) => person.participantId === personId),
      ),
  );
  const selectionError =
    mode === 'RANDOM'
      ? !chosen.length
        ? 'Chọn ít nhất một thành viên.'
        : ''
      : missingGroups.length
        ? 'Chọn thành viên cho ' +
          missingGroups.map((name) => name.trim() || 'nhóm chưa đặt tên').join(', ') +
          '.'
        : '';
  const invalid = Object.keys(assignment).filter(
    (id) => !candidates.some((p) => p.participantId === id),
  );
  const save = () => {
    setAttempted(true);
    const firstInvalid = durationError
      ? '-duration'
      : countError
        ? '-count'
        : mode === 'MANUAL' && nameErrors.some(Boolean)
          ? '-name-' + nameErrors.findIndex(Boolean)
          : selectionError
            ? '-members'
            : null;
    if (firstInvalid) document.getElementById(id + firstInvalid)?.focus();
    if (
      busy ||
      !editing ||
      !candidates.length ||
      revision === undefined ||
      countError ||
      durationError ||
      selectionError ||
      (mode === 'MANUAL' && nameErrors.some(Boolean))
    )
      return;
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
      setError('Kiểm tra tên nhóm và thành viên được chọn.');
      return;
    }
    void runtime.saveActivityDraft(parsed.data.payload, revision);
  };
  const reset = () => {
    if (!draft) return;
    setDuration(draft.durationMinutes);
    setNames(draft.groups.map((group) => group.name));
    setAssignment(
      Object.fromEntries(
        draft.groups.flatMap((group, index) => group.participantIds.map((id) => [id, index])),
      ),
    );
    setChosen(draft.groups.flatMap((group) => group.participantIds));
    setCountInput(String(draft.groups.length));
    setMode('MANUAL');
    setDirty(false);
    setConfirm(false);
    setError('');
    setAttempted(false);
    setTouched({});
    setEditing(false);
  };
  return (
    <div className="activity-draft grid! gap-4! min-w-0!">
      {stale && (
        <p
          role="alert"
          className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
        >
          Bản chuẩn bị đã cũ. Cập nhật để tiếp tục.
        </p>
      )}
      {!editing && !stale && invalidPreview && (
        <p
          role="alert"
          className="grid! gap-2! rounded-[10px]! border! border-[var(--meeting-line,#d9e0e8)]! bg-[var(--meeting-hover,#edf1f7)]! p-3! text-[var(--meeting-danger,#a92d40)]!"
        >
          Có thành viên không còn hợp lệ. Chỉnh lại phân nhóm để tiếp tục.
        </p>
      )}
      <form
        hidden={!editing}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <fieldset disabled={busy || !editing}>
          <legend>Chuẩn bị hoạt động</legend>
          <div className="group-form-grid grid! grid-cols-2! items-start! gap-3! data-[single=true]:grid-cols-1! max-[440px]:grid-cols-1!">
            <div className="group-field grid! content-start! gap-2.5! min-w-0!">
              <label htmlFor={id + '-duration'}>
                Thời lượng (phút)
                <input
                  ref={durationInput}
                  id={id + '-duration'}
                  type="number"
                  min="1"
                  max="120"
                  step="1"
                  value={Number.isNaN(duration) ? '' : duration}
                  onBlur={() => touch('duration')}
                  aria-invalid={((attempted || touched.duration) && !!durationError) || false}
                  aria-describedby={
                    (attempted || touched.duration) && durationError
                      ? id + '-duration-error'
                      : undefined
                  }
                  onChange={(event) => {
                    change();
                    setDuration(event.currentTarget.valueAsNumber);
                  }}
                />
              </label>
              {(attempted || touched.duration) && durationError && (
                <GroupFieldError id={id + '-duration-error'}>{durationError}</GroupFieldError>
              )}
            </div>
            <div className="group-field grid! content-start! gap-2.5! min-w-0!">
              <label htmlFor={id + '-count'}>
                Số nhóm
                <input
                  id={id + '-count'}
                  type="number"
                  min="1"
                  max={Math.max(1, candidates.length)}
                  value={countInput}
                  onBlur={() => touch('count')}
                  aria-invalid={((attempted || touched.count) && !!countError) || false}
                  aria-describedby={
                    (attempted || touched.count) && countError ? id + '-count-error' : undefined
                  }
                  onChange={(event) => updateCount(event.currentTarget.valueAsNumber)}
                />
              </label>
              {(attempted || touched.count) && countError && (
                <GroupFieldError id={id + '-count-error'}>{countError}</GroupFieldError>
              )}
            </div>
          </div>
          <fieldset className="group-assignment-mode">
            <legend>Cách phân nhóm</legend>
            <div className="group-mode-options grid! grid-cols-2! gap-1! p-1! rounded-xl! bg-[var(--meeting-hover,#edf1f7)]! [&_label]:relative! [&_label]:cursor-pointer! [&_input]:absolute! [&_input]:size-px! [&_input]:min-h-0! [&_input]:p-0! [&_input]:m-0! [&_input]:opacity-0! [&_span]:grid! [&_span]:place-items-center! [&_span]:min-h-11! [&_span]:p-2! [&_span]:rounded-[9px]! [&_span]:text-center! [&_span]:text-[var(--meeting-muted,#556377)]! [&_input:checked+span]:bg-[var(--meeting-surface,white)]! [&_input:checked+span]:text-[var(--meeting-accent,#3466d6)]! [&_input:checked+span]:shadow-sm! [&_input:checked+span]:font-semibold! [&_input:focus-visible+span]:outline-2! [&_input:focus-visible+span]:outline-offset-2! [&_input:focus-visible+span]:outline-[var(--meeting-accent,#3466d6)]! [&_input:disabled+span]:opacity-50! [&_input:disabled+span]:cursor-not-allowed!">
              {(['MANUAL', 'RANDOM'] as const).map((value) => (
                <label key={value}>
                  <input
                    type="radio"
                    name={id + '-assignment-mode'}
                    value={value}
                    checked={mode === value}
                    onChange={() => {
                      change();
                      setMode(value);
                    }}
                  />
                  <span>{value === 'MANUAL' ? 'Tự phân nhóm' : 'Chia ngẫu nhiên'}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {mode === 'RANDOM' ? (
            <>
              <fieldset
                id={id + '-members'}
                tabIndex={-1}
                aria-invalid={attempted && !!selectionError}
                aria-describedby={attempted && selectionError ? id + '-members-error' : undefined}
              >
                <legend>Thành viên</legend>
                {attempted && selectionError && (
                  <GroupFieldError id={id + '-members-error'}>{selectionError}</GroupFieldError>
                )}
                <GroupPeopleList people={candidates} label="Chọn người tham gia hoạt động">
                  {(person) => (
                    <input
                      type="checkbox"
                      aria-label={'Chọn ' + person.displayName}
                      checked={chosen.includes(person.participantId)}
                      onChange={(event) => {
                        change();
                        setChosen((ids) =>
                          event.target.checked
                            ? [...ids, person.participantId]
                            : ids.filter((id) => id !== person.participantId),
                        );
                      }}
                    />
                  )}
                </GroupPeopleList>
                <span className="group-badge inline-flex! w-fit! items-center! px-[9px]! py-[3px]! rounded-full! text-xs! font-semibold! bg-[var(--meeting-hover,#edf1f7)]! text-[var(--meeting-muted,#556377)]!">
                  {chosen.length} người đã chọn
                </span>
              </fieldset>
              {chosen.some((id) => !candidates.some((person) => person.participantId === id)) && (
                <div
                  className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
                  role="alert"
                >
                  <p>Có người được chọn không còn tham gia cuộc họp.</p>
                  <button
                    type="button"
                    onClick={() => {
                      change();
                      setChosen((ids) =>
                        ids.filter((id) =>
                          candidates.some((person) => person.participantId === id),
                        ),
                      );
                    }}
                  >
                    Bỏ người không còn hợp lệ
                  </button>
                </div>
              )}
            </>
          ) : (
            <>
              <div
                className="group-form-grid grid! grid-cols-2! items-start! gap-3! data-[single=true]:grid-cols-1! max-[440px]:grid-cols-1!"
                data-single={names.length === 1}
              >
                {names.map((name, index) => (
                  <div key={index} className="group-field grid! content-start! gap-2.5! min-w-0!">
                    <label htmlFor={id + '-name-' + index}>
                      Tên nhóm {index + 1}
                      <input
                        id={id + '-name-' + index}
                        value={name}
                        maxLength={160}
                        onBlur={() => touch('name-' + index)}
                        aria-invalid={
                          ((attempted || touched['name-' + index]) && !!nameErrors[index]) || false
                        }
                        aria-describedby={
                          (attempted || touched['name-' + index]) && nameErrors[index]
                            ? id + '-name-error-' + index
                            : undefined
                        }
                        onChange={(event) => {
                          change();
                          setNames((values) =>
                            values.map((value, i) => (i === index ? event.target.value : value)),
                          );
                        }}
                      />
                    </label>
                    {(attempted || touched['name-' + index]) && nameErrors[index] && (
                      <GroupFieldError id={id + '-name-error-' + index}>
                        {nameErrors[index]}
                      </GroupFieldError>
                    )}
                  </div>
                ))}
              </div>
              <fieldset
                id={id + '-members'}
                tabIndex={-1}
                aria-invalid={attempted && !!selectionError}
                aria-describedby={attempted && selectionError ? id + '-members-error' : undefined}
              >
                <legend>Phân công thành viên</legend>
                {attempted && selectionError && (
                  <GroupFieldError id={id + '-members-error'}>{selectionError}</GroupFieldError>
                )}
                <GroupPeopleList people={candidates} label="Phân công thành viên">
                  {(person) => (
                    <GroupAssignmentMenu
                      label={'Phân nhóm cho ' + person.displayName}
                      names={names}
                      value={assignment[person.participantId]}
                      disabled={busy || !editing}
                      onChange={(value) => {
                        change();
                        setAssignment((current) => {
                          const next = { ...current };
                          if (value === undefined) delete next[person.participantId];
                          else next[person.participantId] = value;
                          return next;
                        });
                      }}
                    />
                  )}
                </GroupPeopleList>
              </fieldset>
              {invalid.length > 0 && (
                <div
                  role="alert"
                  className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
                >
                  <p>Có người trong bản cũ không còn hợp lệ.</p>
                  <button
                    type="button"
                    onClick={() => {
                      change();
                      setAssignment((values) =>
                        Object.fromEntries(
                          Object.entries(values).filter(([id]) =>
                            candidates.some((person) => person.participantId === id),
                          ),
                        ),
                      );
                    }}
                  >
                    Bỏ người không còn hợp lệ
                  </button>
                </div>
              )}
            </>
          )}
          {error && (
            <p
              role="alert"
              className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
            >
              {error}
            </p>
          )}
          <div className="group-form-actions grid! grid-cols-2! gap-3! pt-2! data-[single=true]:grid-cols-1! [&>button]:w-auto! [&>button]:min-w-0! [&>button]:min-h-11! [&>button]:px-3! [&>button]:py-2.5! [&>button]:text-center!">
            <button type="button" onClick={draft ? reset : onCancel}>
              Hủy
            </button>
            <button
              type="submit"
              className="group-primary bg-[var(--meeting-accent,#3466d6)]! border-[var(--meeting-accent,#3466d6)]! text-[var(--meeting-accent-ink,white)]! font-semibold!"
              disabled={!candidates.length}
            >
              Xem trước
            </button>
          </div>
        </fieldset>
      </form>
      {draft && !editing && (
        <section aria-label="Bản xem trước đã lưu" className="group-preview grid! gap-3!">
          <dl
            className="group-preview-summary grid! grid-cols-3! m-0! px-3! py-3.5! rounded-xl! bg-[var(--meeting-hover,#edf1f7)]! gap-2.5! [&_dt]:text-xs! [&_dt]:text-[var(--meeting-muted,#556377)]! [&_dd]:mt-[5px]! [&_dd]:mx-0! [&_dd]:mb-0! [&_dd]:text-lg! [&_dd]:font-semibold! [&_dd_span]:text-xs! [&_dd_span]:font-normal!"
            aria-label="Thông tin phân nhóm"
          >
            <div>
              <dt>Thời lượng</dt>
              <dd>
                {draft.durationMinutes} <span>phút</span>
              </dd>
            </div>
            <div>
              <dt>Số nhóm</dt>
              <dd>{draft.groups.length}</dd>
            </div>
            <div>
              <dt>Được phân</dt>
              <dd>
                {draft.groups.reduce((total, group) => total + group.participantIds.length, 0)}{' '}
                <span>người</span>
              </dd>
            </div>
          </dl>
          {draft.groups.map((group, index) => (
            <article
              key={index}
              className="group-card grid! gap-2.5! min-w-0! rounded-xl! border! border-[var(--meeting-line,#d9e0e8)]! p-3.5! [&_h5]:wrap-anywhere! data-[current=true]:border-[var(--meeting-accent,#3466d6)]! [&>.group-actions]:justify-end!"
            >
              <div className="group-heading flex! flex-wrap! items-center! justify-between! gap-2.5! [&>h5]:flex-1!">
                <h5>{group.name}</h5>
                <span className="group-badge inline-flex! w-fit! items-center! px-[9px]! py-[3px]! rounded-full! text-xs! font-semibold! bg-[var(--meeting-hover,#edf1f7)]! text-[var(--meeting-muted,#556377)]!">
                  {group.participantIds.length} người
                </span>
              </div>
              <ul className="group-preview-people list-none! p-0! m-0! grid! gap-2.5! wrap-anywhere!">
                {group.participantIds.map((id) => (
                  <li
                    key={id}
                    className="group-preview-member flex! items-center! gap-2.5! min-w-0! [&>span:last-child]:min-w-0! [&>span:last-child]:wrap-anywhere!"
                  >
                    <span
                      className="group-person-avatar grid! place-items-center! size-[34px]! shrink-0! basis-[34px]! rounded-full! bg-[var(--meeting-hover,#edf1f7)]! text-[var(--meeting-accent,#3466d6)]! text-xs! font-bold!"
                      aria-hidden="true"
                    >
                      {workspaceInitials(
                        candidates.find((person) => person.participantId === id)?.displayName ??
                          '?',
                      )}
                    </span>
                    <span>
                      {candidates.find((person) => person.participantId === id)?.displayName ??
                        'Không còn hợp lệ'}
                    </span>
                  </li>
                ))}
              </ul>
            </article>
          ))}
          {dirty && (
            <p className="group-hint text-[13px]! text-[var(--meeting-muted,#556377)]!">
              Lưu các chỉnh sửa trước khi bắt đầu.
            </p>
          )}
          {confirm ? (
            <div
              className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
              role="group"
              aria-label="Xác nhận bắt đầu hoạt động"
            >
              <strong>Bắt đầu hoạt động {draft.durationMinutes} phút?</strong>
              <p>Các nhóm thảo luận sẽ đóng.</p>
              <div className="group-form-actions grid! grid-cols-2! gap-3! pt-2! [&>button]:w-full! [&>button]:min-w-0! [&>button]:min-h-11! [&>button]:px-3! [&>button]:py-2.5! [&>button]:text-center!">
                <button type="button" disabled={busy} onClick={() => setConfirm(false)}>
                  Quay lại
                </button>
                <button
                  className="group-primary bg-[var(--meeting-accent,#3466d6)]! border-[var(--meeting-accent,#3466d6)]! text-[var(--meeting-accent-ink,white)]! font-semibold!"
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
                  Bắt đầu
                </button>
              </div>
            </div>
          ) : (
            <div className="group-form-actions grid! grid-cols-2! gap-3! pt-2! data-[single=true]:grid-cols-1! [&>button]:w-auto! [&>button]:min-w-0! [&>button]:min-h-11! [&>button]:px-3! [&>button]:py-2.5! [&>button]:text-center!">
              <button
                type="button"
                disabled={busy}
                aria-label="Chỉnh phân nhóm"
                onClick={() => {
                  focusEditor.current = true;
                  setEditing(true);
                  setMode('MANUAL');
                  setConfirm(false);
                }}
              >
                Chỉnh sửa
              </button>
              <button
                type="button"
                className="group-primary bg-[var(--meeting-accent,#3466d6)]! border-[var(--meeting-accent,#3466d6)]! text-[var(--meeting-accent-ink,white)]! font-semibold!"
                aria-label="Bắt đầu hoạt động"
                disabled={!canStart}
                onClick={() => setConfirm(true)}
              >
                Bắt đầu
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
