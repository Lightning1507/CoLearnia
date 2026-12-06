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
    <details className="discussion-controls">
      <summary>Nhóm thảo luận</summary>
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
          <ul>
            {projection.groups
              .filter((group) => group.mode === 'DISCUSSION')
              .map((group) => (
                <li key={group.groupId}>
                  {group.name} · {group.memberCount} người trong nhóm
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
                  Tên nhóm
                  <input
                    maxLength={80}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <label>
                  Mục đích
                  <textarea
                    maxLength={500}
                    value={purpose}
                    onChange={(event) => setPurpose(event.target.value)}
                  />
                </label>
                <fieldset>
                  <legend>Thành viên dự kiến (chưa cấp quyền vào nhóm)</legend>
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
          )}
        </>
      )}
    </details>
  );
}
