import { useId, useState, useSyncExternalStore } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { DiscussionRuntime, EligibilityState } from '../runtime/discussionRuntime';
import { GroupPeopleList } from './GroupPeopleList';
import { GroupFieldError } from './GroupFieldError';
import { workspaceInitials } from '../../workspaces/workspace-appearance';

export function DiscussionControls({
  runtime,
  projection,
  eligibility,
}: {
  runtime: DiscussionRuntime;
  projection: SessionProjection | null;
  eligibility: EligibilityState;
}) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot);
  const [creating, setCreating] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('');
  const [roster, setRoster] = useState<string[]>([]);
  const [attempted, setAttempted] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);
  const id = useId();
  const busy = ['sending', 'pending', 'unknown'].includes(state.phase);
  if (!projection) return <p role="status">Đang tải nhóm thảo luận…</p>;
  const scope = projection.viewer.scope;
  const host =
    projection.viewer.role === 'HOST' &&
    projection.hostParticipantId === projection.viewer.participantId;
  const groups = projection.groups.filter((group) => group.mode === 'DISCUSSION');
  const candidates =
    eligibility.result?.participants.filter(
      (person) => person.role !== 'HOST' && person.connected,
    ) ?? [];
  const fresh =
    eligibility.phase === 'ready' &&
    eligibility.result?.policyRevision === projection.policyRevision;
  const validIds = new Set(candidates.map((person) => person.participantId));
  const invalidSelection = roster.some((person) => !validIds.has(person));
  const errors = {
    name: !name.trim() || [...name.trim()].length > 80 ? 'Nhập tên nhóm từ 1 đến 80 ký tự.' : '',
    purpose:
      !purpose.trim() || [...purpose.trim()].length > 500
        ? 'Nhập nội dung thảo luận từ 1 đến 500 ký tự.'
        : '',
    roster: !roster.length
      ? 'Chọn ít nhất một người cho nhóm.'
      : invalidSelection
        ? 'Có người đã rời cuộc họp hoặc đổi quyền. Bỏ người không còn phù hợp trước khi tạo.'
        : '',
  };
  const created = submitted && state.phase === 'idle' && state.event === 'discussion.create';
  if (created && creating) {
    setCreating(false);
    setSubmitted(false);
  }
  const formOpen = creating && !created;
  const canCreate = projection.phase === 'GUIDANCE' && scope.type === 'MAIN';
  const closingGroup = groups.find((group) => group.groupId === closing);
  return (
    <section
      className="discussion-controls grid! gap-4! min-w-0! p-0! border-0!"
      aria-label="Nhóm thảo luận"
    >
      <div className="group-heading flex! flex-wrap! items-center! justify-between! gap-2.5! [&>h5]:flex-1!">
        <div>
          <h4>Nhóm thảo luận</h4>
        </div>
        <span className="group-badge inline-flex! w-fit! items-center! px-[9px]! py-[3px]! rounded-full! text-xs! font-semibold! bg-[var(--meeting-hover,#edf1f7)]! text-[var(--meeting-muted,#556377)]!">
          {groups.length} nhóm
        </span>
      </div>
      {scope.type === 'GROUP' && scope.mode === 'DISCUSSION' && (
        <div className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!">
          <strong>
            Bạn đang ở{' '}
            {groups.find((group) => group.groupId === scope.groupId)?.name ?? 'nhóm thảo luận'}
          </strong>
          <p className="group-hint text-[13px]! text-[var(--meeting-muted,#556377)]!">
            Mic sẽ tắt khi về phòng chung.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void runtime.run('discussion.leave', { groupId: scope.groupId })}
          >
            Về phòng chung
          </button>
        </div>
      )}
      {!groups.length && (
        <p className="group-empty px-3.5! py-[22px]! text-center! border! border-dashed! border-[var(--meeting-line,#d9e0e8)]! rounded-xl! text-[var(--meeting-muted,#556377)]!">
          Chưa có nhóm thảo luận.
        </p>
      )}
      {groups.map((group) => (
        <article
          className="group-card grid! gap-2.5! min-w-0! rounded-xl! border! border-[var(--meeting-line,#d9e0e8)]! p-3.5! [&_h5]:wrap-anywhere! data-[current=true]:border-[var(--meeting-accent,#3466d6)]! [&>.group-actions]:justify-end!"
          key={group.groupId}
          data-current={scope.type === 'GROUP' && scope.groupId === group.groupId}
        >
          <div className="group-heading flex! flex-wrap! items-center! justify-between! gap-2.5! [&>h5]:flex-1!">
            <h5>{group.name}</h5>
            <span
              className="group-badge inline-flex! w-fit! items-center! px-[9px]! py-[3px]! rounded-full! text-xs! font-semibold! bg-[var(--meeting-hover,#edf1f7)]! text-[var(--meeting-muted,#556377)]!"
              aria-label={group.memberCount + ' người trong nhóm'}
            >
              {group.memberCount} người
            </span>
          </div>
          {(group.canJoin || group.memberCount === 0) && (
            <div className="group-meta flex! gap-x-[18px]! gap-y-2! flex-wrap! text-[13px]! text-[var(--meeting-muted,#556377)]!">
              {group.canJoin && <span>Được chọn tham gia</span>}
              {group.memberCount === 0 && (
                <span className="group-waiting inline-flex! items-center! gap-[7px]! [&>span]:size-1.5! [&>span]:rounded-full! [&>span]:bg-current!">
                  <span aria-hidden="true" />
                  Chờ thành viên
                </span>
              )}
            </div>
          )}
          {fresh && group.memberCount > 0 && (
            <ul
              className="group-preview-people list-none! p-0! m-0! grid! gap-2.5! wrap-anywhere!"
              aria-label={'Thành viên đang ở ' + group.name}
            >
              {candidates
                .filter(
                  (person) =>
                    person.scope.type === 'GROUP' && person.scope.groupId === group.groupId,
                )
                .map((person) => (
                  <li
                    key={person.participantId}
                    className="group-preview-member flex! items-center! gap-2.5! min-w-0! [&>span:last-child]:min-w-0! [&>span:last-child]:wrap-anywhere!"
                  >
                    <span
                      className="group-person-avatar grid! place-items-center! size-[34px]! shrink-0! basis-[34px]! rounded-full! bg-[var(--meeting-hover,#edf1f7)]! text-[var(--meeting-accent,#3466d6)]! text-xs! font-bold!"
                      aria-hidden="true"
                    >
                      {workspaceInitials(person.displayName)}
                    </span>
                    <span>{person.displayName}</span>
                  </li>
                ))}
            </ul>
          )}
          <div className="group-actions flex! flex-wrap! items-center! justify-between! gap-2.5!">
            {group.canJoin && projection.phase === 'GUIDANCE' && scope.type === 'MAIN' && !host && (
              <button
                className="group-primary bg-[var(--meeting-accent,#3466d6)]! border-[var(--meeting-accent,#3466d6)]! text-[var(--meeting-accent-ink,white)]! font-semibold!"
                type="button"
                disabled={busy}
                onClick={() => void runtime.run('discussion.join', { groupId: group.groupId })}
              >
                Vào nhóm {group.name}
              </button>
            )}
            {host && projection.phase === 'GUIDANCE' && (
              <button
                className="group-close-action w-auto! min-h-8! py-1! px-0! border-0! bg-transparent! text-[var(--meeting-muted,#556377)]! text-[13px]! hover:text-[var(--meeting-danger,#a92d40)]!"
                type="button"
                aria-label={'Đóng nhóm ' + group.name}
                disabled={busy}
                onClick={() => setClosing(group.groupId)}
              >
                Đóng nhóm
              </button>
            )}
          </div>
        </article>
      ))}
      {host && projection.phase === 'GUIDANCE' && (closing === 'all' || closingGroup) && (
        <div
          className="group-notice grid! gap-2! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-[10px]! bg-[var(--meeting-hover,#edf1f7)]! [&[role=alert]]:text-[var(--meeting-danger,#a92d40)]!"
          role="group"
          aria-label="Xác nhận đóng nhóm"
        >
          <p>
            Đóng {closing === 'all' ? 'tất cả nhóm thảo luận' : closingGroup?.name}? Thành viên sẽ
            về phòng chung.
          </p>
          <div className="group-actions flex! flex-wrap! items-center! justify-between! gap-2.5!">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void runtime.run(
                  closing === 'all' ? 'discussion.closeAll' : 'discussion.close',
                  closing === 'all' ? {} : { groupId: closing },
                );
                setClosing(null);
              }}
            >
              Xác nhận đóng nhóm
            </button>
            <button type="button" disabled={busy} onClick={() => setClosing(null)}>
              Giữ nhóm
            </button>
          </div>
        </div>
      )}
      {!formOpen &&
        (canCreate || (host && groups.length > 0 && projection.phase === 'GUIDANCE')) && (
          <div
            className="group-form-actions grid! grid-cols-2! gap-3! pt-2! data-[single=true]:grid-cols-1! [&>button]:w-auto! [&>button]:min-w-0! [&>button]:min-h-11! [&>button]:px-3! [&>button]:py-2.5! [&>button]:text-center!"
            data-single={!(canCreate && host && groups.length > 0)}
          >
            {host && groups.length > 0 && projection.phase === 'GUIDANCE' && (
              <button
                type="button"
                className="group-danger-outline text-[var(--meeting-danger,#a92d40)]!"
                disabled={busy}
                onClick={() => setClosing('all')}
                aria-label="Đóng tất cả nhóm thảo luận"
              >
                Đóng tất cả
              </button>
            )}
            {canCreate && (
              <button
                className="group-primary bg-[var(--meeting-accent,#3466d6)]! border-[var(--meeting-accent,#3466d6)]! text-[var(--meeting-accent-ink,white)]! font-semibold!"
                type="button"
                disabled={busy || !fresh}
                onClick={() => {
                  setCreating(true);
                  setSubmitted(false);
                  setAttempted(false);
                  setName('');
                  setPurpose('');
                  setRoster(
                    host
                      ? []
                      : candidates
                          .filter(
                            (person) => person.participantId === projection.viewer.participantId,
                          )
                          .map((person) => person.participantId),
                  );
                }}
              >
                Tạo nhóm
              </button>
            )}
          </div>
        )}
      {canCreate && formOpen && (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            setAttempted(true);
            if (busy || !fresh || Object.values(errors).some(Boolean)) return;
            setSubmitted(true);
            void runtime.run(
              'discussion.create',
              { name: name.trim(), purpose: purpose.trim(), rosterParticipantIds: roster },
              eligibility.result?.policyRevision,
            );
          }}
        >
          <h5>Tạo nhóm thảo luận</h5>
          <fieldset disabled={busy || !fresh}>
            <label htmlFor={id + '-name'}>
              Tên nhóm
              <input
                autoFocus
                id={id + '-name'}
                value={name}
                placeholder="Ví dụ: Ôn tập chương 2"
                maxLength={160}
                aria-invalid={attempted && !!errors.name}
                aria-describedby={attempted && errors.name ? id + '-name-error' : undefined}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            {attempted && errors.name && (
              <GroupFieldError id={id + '-name-error'}>{errors.name}</GroupFieldError>
            )}
            <label htmlFor={id + '-purpose'}>
              Nội dung thảo luận
              <textarea
                id={id + '-purpose'}
                value={purpose}
                placeholder="Nhóm sẽ trao đổi điều gì?"
                maxLength={1000}
                aria-invalid={attempted && !!errors.purpose}
                aria-describedby={attempted && errors.purpose ? id + '-purpose-error' : undefined}
                onChange={(event) => setPurpose(event.target.value)}
              />
            </label>
            {attempted && errors.purpose && (
              <GroupFieldError id={id + '-purpose-error'}>{errors.purpose}</GroupFieldError>
            )}
            <fieldset
              aria-invalid={attempted && !!errors.roster}
              aria-describedby={attempted && errors.roster ? id + '-roster-error' : undefined}
            >
              <legend>Chọn thành viên · {roster.length} đã chọn</legend>
              <GroupPeopleList people={candidates} label="Chọn thành viên thảo luận">
                {(person) => (
                  <input
                    type="checkbox"
                    aria-label={'Chọn ' + person.displayName}
                    checked={roster.includes(person.participantId)}
                    onChange={(event) =>
                      setRoster((current) =>
                        event.target.checked
                          ? [...current, person.participantId]
                          : current.filter((value) => value !== person.participantId),
                      )
                    }
                  />
                )}
              </GroupPeopleList>
              {attempted && errors.roster && (
                <GroupFieldError id={id + '-roster-error'}>{errors.roster}</GroupFieldError>
              )}
              {invalidSelection && (
                <button
                  type="button"
                  className="group-link w-auto! border-transparent! text-[var(--meeting-accent,#3466d6)]! bg-transparent! px-0! text-start!"
                  onClick={() =>
                    setRoster((current) => current.filter((value) => validIds.has(value)))
                  }
                >
                  Bỏ người không còn phù hợp
                </button>
              )}
            </fieldset>
          </fieldset>
          <div className="group-form-actions grid! grid-cols-2! gap-3! pt-2! data-[single=true]:grid-cols-1! [&>button]:w-auto! [&>button]:min-w-0! [&>button]:min-h-11! [&>button]:px-3! [&>button]:py-2.5! [&>button]:text-center!">
            <button type="button" disabled={busy} onClick={() => setCreating(false)}>
              Hủy
            </button>
            <button
              className="group-primary bg-[var(--meeting-accent,#3466d6)]! border-[var(--meeting-accent,#3466d6)]! text-[var(--meeting-accent-ink,white)]! font-semibold!"
              type="submit"
              disabled={busy || !fresh}
            >
              {state.phase === 'unknown' || state.phase === 'pending'
                ? 'Chờ xác nhận tạo nhóm'
                : busy
                  ? 'Đang tạo nhóm…'
                  : 'Tạo nhóm'}
            </button>
          </div>
        </form>
      )}
      {projection.phase !== 'GUIDANCE' && (
        <p className="group-hint text-[13px]! text-[var(--meeting-muted,#556377)]!">
          Đang diễn ra hoạt động nhóm.
        </p>
      )}
    </section>
  );
}
