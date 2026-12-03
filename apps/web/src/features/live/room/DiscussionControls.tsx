import { useState, useSyncExternalStore } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { DiscussionRuntime } from '../runtime/discussionRuntime';

export function DiscussionControls({
  runtime,
  projection,
}: {
  runtime: DiscussionRuntime;
  projection: SessionProjection | null;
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
      {state.message && <p role="status">{state.message}</p>}
      {(state.phase === 'pending' || state.phase === 'unknown') && (
        <button type="button" onClick={() => void runtime.retry()}>
          Kiểm tra lại yêu cầu
        </button>
      )}
      {!projection ? (
        <p>Đang đồng bộ nhóm…</p>
      ) : (
        <>
          {scope?.type === 'GROUP' && scope.mode === 'DISCUSSION' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void runtime.run('discussion.leave', { groupId: scope.groupId })}
            >
              Về phòng chung
            </button>
          )}
          <ul>
            {projection.groups
              .filter((group) => group.mode === 'DISCUSSION')
              .map((group) => (
                <li key={group.groupId}>
                  {group.name} · {group.memberCount} người trong nhóm
                  {group.canJoin && (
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
          {projection.phase === 'GUIDANCE' && scope?.type === 'MAIN' && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void runtime.run('discussion.create', {
                  name,
                  purpose,
                  rosterParticipantIds: roster,
                });
              }}
            >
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
              <fieldset disabled={busy}>
                <legend>Thành viên dự kiến (chưa cấp quyền vào nhóm)</legend>
                {projection.participants
                  .filter((person) => person.role !== 'HOST')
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
                    </label>
                  ))}
              </fieldset>
              <button
                type="submit"
                disabled={busy || roster.length === 0 || !name.trim() || !purpose.trim()}
              >
                Tạo nhóm thảo luận
              </button>
            </form>
          )}
        </>
      )}
    </details>
  );
}
