import { useEffect, useState, useSyncExternalStore } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { DiscussionRuntime } from '../runtime/discussionRuntime';

// Display ticks only. The accepted projection runtime owns the one deadline;
// neither this component nor panel mounting starts/ends a round or grants MAIN.
type Props = {
  runtime: DiscussionRuntime;
  projection: SessionProjection | null;
};
export function ActivityRoundStatus(props: Props) {
  return <RoundStatus key={props.projection?.round?.roundId ?? 'idle'} {...props} />;
}
function RoundStatus({ runtime, projection }: Props) {
  const [now, tick] = useState(() => performance.now());
  const operation = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const round = projection?.round;
  const roundId = round?.roundId;
  useEffect(() => {
    if (!roundId) return;
    const timer = setInterval(() => tick(performance.now()), 1000);
    const visible = () => {
      if (document.visibilityState === 'visible') {
        tick(performance.now());
        runtime.resync();
      }
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [runtime, roundId]);
  const until = runtime.getActivityDeadline();
  const seconds = until === null ? null : Math.max(0, Math.ceil((until - now) / 1000));
  const busy = ['sending', 'pending', 'unknown'].includes(operation.phase);
  const scope = projection?.viewer.scope;
  const host =
    projection?.viewer.role === 'HOST' &&
    projection.hostParticipantId === projection.viewer.participantId;
  const current =
    scope?.type === 'GROUP'
      ? projection?.groups.find((g) => g.groupId === scope.groupId)
      : undefined;
  return (
    <div className="activity-round-status" aria-label="Trạng thái hoạt động">
      {!projection ? (
        <span className="sr-only">Đang tải thông tin phòng</span>
      ) : (
        <>
          <span>
            {scope?.type === 'GROUP'
              ? `${scope.mode === 'ACTIVITY' ? 'Hoạt động' : 'Thảo luận'}: ${current?.name ?? 'Nhóm hiện tại'}`
              : 'Phòng chung'}
          </span>
          {scope?.type === 'GROUP' && scope.mode === 'DISCUSSION' && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runtime.run(
                  'discussion.leave',
                  { groupId: scope.groupId },
                  projection.policyRevision,
                )
              }
            >
              Về phòng chung
            </button>
          )}
          {round && (
            <span role="timer" aria-label="Thời gian hoạt động còn lại" aria-live="off">
              {projection.phase === 'ACTIVITY_ENDING' || seconds === 0
                ? 'Hết giờ · Đang về phòng chung…'
                : projection.phase === 'ACTIVITY_STARTING'
                  ? 'Đang chuẩn bị hoạt động…'
                  : seconds === null
                    ? '—:—'
                    : `Còn ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}
            </span>
          )}
          {scope?.type === 'GROUP' &&
            scope.mode === 'ACTIVITY' &&
            projection.phase === 'ACTIVITY' && (
              <>
                <span className="activity-scope-hint">
                  {host
                    ? 'Bạn đang hỗ trợ nhóm này.'
                    : 'Mic, camera và chat chỉ trong nhóm. Về phòng chung sẽ tạm tắt mic.'}
                </span>
                <button
                  type="button"
                  disabled={busy || seconds === null || seconds === 0}
                  onClick={() =>
                    void runtime.run(
                      host ? 'host.help.leave' : 'activity.leave',
                      host ? {} : { roundId: scope.roundId, groupId: scope.groupId },
                      projection.policyRevision,
                    )
                  }
                >
                  {host ? 'Rời hỗ trợ về phòng chung' : 'Về phòng chung'}
                </button>
              </>
            )}
          {!host &&
            scope?.type === 'MAIN' &&
            projection.phase === 'ACTIVITY' &&
            round &&
            projection.groups
              .filter((g) => g.mode === 'ACTIVITY' && g.canJoin)
              .map((g) => (
                <button
                  key={g.groupId}
                  type="button"
                  disabled={busy || seconds === null || seconds === 0}
                  onClick={() =>
                    void runtime.run(
                      'activity.join',
                      { roundId: round.roundId, groupId: g.groupId },
                      projection.policyRevision,
                    )
                  }
                >
                  Vào lại {g.name}
                </button>
              ))}
          {projection.hostControl?.announcement && <span role="status">Host đang thông báo</span>}
          {projection.hostControl?.helpingGroupId && (
            <span>
              {host ? 'Bạn đang hỗ trợ' : 'Host đang hỗ trợ'}{' '}
              {projection.groups.find((g) => g.groupId === projection.hostControl?.helpingGroupId)
                ?.name ?? 'nhóm hoạt động'}
            </span>
          )}
        </>
      )}
    </div>
  );
}
