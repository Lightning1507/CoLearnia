import { useEffect, useState, useSyncExternalStore } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { DiscussionRuntime } from '../runtime/discussionRuntime';

// Display ticks only. The accepted projection runtime owns the one deadline;
// neither this component nor panel mounting starts/ends a round or grants MAIN.
type Props = {
  runtime: DiscussionRuntime;
  projection: SessionProjection | null;
  sourceLabel?: string | undefined;
};
export function ActivityRoundStatus(props: Props) {
  return <RoundStatus key={props.projection?.round?.roundId ?? 'idle'} {...props} />;
}
function RoundStatus({ runtime, projection, sourceLabel }: Props) {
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
        <span>Đang đồng bộ phòng và thời hạn…</span>
      ) : (
        <>
          <span>
            {scope?.type === 'GROUP'
              ? `${scope.mode === 'ACTIVITY' ? 'Hoạt động' : 'Thảo luận'}: ${current?.name ?? 'Nhóm hiện tại'}`
              : 'Phòng chung'}
          </span>
          {round && (
            <span role="timer" aria-label="Thời gian hoạt động còn lại" aria-live="off">
              {projection.phase === 'ACTIVITY_ENDING' || seconds === 0
                ? 'Hết giờ · đang chờ máy chủ hoàn tất đưa về MAIN'
                : projection.phase === 'ACTIVITY_STARTING'
                  ? 'Đang bắt đầu / hủy lượt…'
                  : seconds === null
                    ? 'Chưa đồng bộ thời gian'
                    : `Còn ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}
              {' · '}Hạn máy chủ: <time dateTime={round.deadline}>{round.deadline}</time>
            </span>
          )}
          {scope?.type === 'GROUP' &&
            scope.mode === 'ACTIVITY' &&
            projection.phase === 'ACTIVITY' && (
              <>
                <span>
                  {host
                    ? 'Bạn đang hỗ trợ nhóm này. Chủ động về MAIN giữ trạng thái mic và chuyển tiếng sang phòng chung/hướng dẫn.'
                    : 'Mic/camera/chat/nguồn hình chỉ trong nhóm này. Về MAIN sẽ pause mic; bạn tự bật lại khi muốn.'}
                </span>
                <span>Nguồn màn hình nhóm: {sourceLabel ?? 'Chưa có nguồn chia sẻ'}</span>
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
          {projection.hostControl?.announcement && (
            <span role="status">
              Host đang thông báo · dùng micro hiện tại, chỉ MAIN và DISCUSSION nhận.
            </span>
          )}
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
