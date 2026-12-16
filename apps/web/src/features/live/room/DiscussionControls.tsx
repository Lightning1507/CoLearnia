import { GroupEditorDialog } from './GroupEditorDialog';
import { WorkspaceIcon } from '../../workspaces/WorkspaceIcon';
import { useState, useSyncExternalStore } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { DiscussionRuntime, EligibilityState } from '../runtime/discussionRuntime';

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
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('');
  const [roster, setRoster] = useState<string[]>([]);
  const busy = state.phase === 'sending' || state.phase === 'pending' || state.phase === 'unknown';
  const scope = projection?.viewer.scope;
  const host = projection?.viewer.role === 'HOST';
  return (
    <details className="discussion-controls" open>
      <summary>Nhóm trao đổi</summary>
      <p className="group-section-description">
        Trao đổi riêng với nhóm nhỏ và tiếp tục theo dõi bài giảng chung.
      </p>
      {!projection ? (
        <p>Đang đồng bộ nhóm…</p>
      ) : (
        <>
          {scope?.type === 'GROUP' && scope.mode === 'DISCUSSION' && (
            <>
              <p>Mic sẽ tắt khi về phòng chung. Camera đang bật sẽ hiển thị ở phòng chung.</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runtime.run('discussion.leave', { groupId: scope.groupId })}
              >
                Về phòng chung
              </button>
            </>
          )}
          {!projection.groups.some((group) => group.mode === 'DISCUSSION') && (
            <p className="group-empty">
              Chưa có nhóm trao đổi. Tạo nhóm hoặc chờ được chọn tham gia.
            </p>
          )}
          <ul className="discussion-group-list">
            {projection.groups
              .filter((group) => group.mode === 'DISCUSSION')
              .map((group) => (
                <li key={group.groupId}>
                  <div className="discussion-card-heading">
                    <span className="discussion-card-icon" aria-hidden="true">
                      <WorkspaceIcon name="people" />
                    </span>
                    <div>
                      <strong>{group.name}</strong>
                      <small>{group.memberCount} người trong nhóm</small>
                    </div>
                  </div>
                  <p className="discussion-card-status">
                    {scope?.type === 'GROUP' && scope.groupId === group.groupId
                      ? 'Bạn đang ở nhóm này'
                      : group.memberCount
                        ? 'Đang trao đổi'
                        : 'Đang chờ thành viên vào'}
                  </p>
                  {group.canJoin &&
                    projection.phase === 'GUIDANCE' &&
                    scope?.type === 'MAIN' &&
                    !host && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void runtime.run('discussion.join', { groupId: group.groupId })
                        }
                      >
                        Vào nhóm {group.name}
                      </button>
                    )}
                  {host && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runtime.run('discussion.close', { groupId: group.groupId })
                      }
                    >
                      Đóng nhóm {group.name}
                    </button>
                  )}
                </li>
              ))}
          </ul>
          {host && projection.groups.some((group) => group.mode === 'DISCUSSION') && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void runtime.run('discussion.closeAll', {})}
            >
              Đóng tất cả nhóm thảo luận
            </button>
          )}
          {projection.phase === 'GUIDANCE' && scope?.type === 'MAIN' && (
            <GroupEditorDialog
              title="Tạo nhóm trao đổi"
              completed={state.phase === 'idle' && state.event === 'discussion.create'}
              disabled={busy || eligibility.phase !== 'ready'}
            >
              <p>
                Nhóm được tạo ngay sau khi kiểm tra hợp lệ. Những người được chọn có thể tự vào
                nhóm.
              </p>
              {state.message && <p role="status">{state.message}</p>}
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void runtime.run(
                    'discussion.create',
                    {
                      name,
                      purpose,
                      rosterParticipantIds: roster,
                    },
                    eligibility.result?.policyRevision,
                  );
                }}
              >
                <fieldset disabled={busy || eligibility.phase !== 'ready'}>
                  <label>
                    <span>
                      Tên nhóm <small>{name.length}/80</small>
                    </span>
                    <input
                      maxLength={80}
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                    />
                  </label>
                  <label>
                    <span>
                      Mục đích <small>{purpose.length}/500</small>
                    </span>
                    <textarea
                      maxLength={500}
                      value={purpose}
                      onChange={(event) => setPurpose(event.target.value)}
                    />
                  </label>
                  <fieldset>
                    <legend>Chọn người tham gia</legend>
                    {eligibility.result?.participants
                      .filter((person) => person.role !== 'HOST' && person.connected)
                      .map((person) => (
                        <label key={person.participantId}>
                          <input
                            type="checkbox"
                            checked={roster.includes(person.participantId)}
                            onChange={(event) =>
                              setRoster((current) =>
                                event.target.checked
                                  ? [...current, person.participantId]
                                  : current.filter((id) => id !== person.participantId),
                              )
                            }
                          />
                          {person.displayName}
                          {person.scope.type === 'GROUP' ? ' · Đang ở nhóm' : ' · Phòng chung'}
                        </label>
                      ))}
                  </fieldset>
                  <button
                    type="submit"
                    disabled={
                      busy ||
                      eligibility.phase !== 'ready' ||
                      roster.length === 0 ||
                      !name.trim() ||
                      !purpose.trim()
                    }
                  >
                    Tạo nhóm thảo luận
                  </button>
                </fieldset>
              </form>
            </GroupEditorDialog>
          )}
        </>
      )}
    </details>
  );
}
