import { useSyncExternalStore } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { CallControllerOwner, CallIdentity } from '../runtime/callController';
import type { DiscussionRuntime } from '../runtime/discussionRuntime';
import { defaultLevel } from '../../audio/runtime/audioPreferences';

export function RoomAudioControls({
  owner,
  identity,
  projection,
  commands,
}: {
  owner: CallControllerOwner;
  identity: CallIdentity;
  projection: SessionProjection | null;
  commands: DiscussionRuntime;
}) {
  const audio = useSyncExternalStore(
    owner.subscribe,
    owner.getAudioSettings,
    owner.getAudioSettings,
  );
  const operation = useSyncExternalStore(
    commands.subscribe,
    commands.getSnapshot,
    commands.getSnapshot,
  );
  const scope = projection?.viewer.scope;
  const discussion = scope?.type === 'GROUP' && scope.mode === 'DISCUSSION';
  const host =
    projection?.viewer.role === 'HOST' && projection.hostParticipantId === identity.participantId;
  const announcement = projection?.hostControl?.announcement;
  const canStart =
    host && scope?.type === 'MAIN' && !projection?.hostControl?.helpingGroupId && !announcement;
  const busy =
    operation.phase === 'sending' || operation.phase === 'unknown' || operation.phase === 'pending';
  const ownOperation = operation.event?.startsWith('announcement.');
  const level = (key: string, label: string) => {
    const selected = audio.levels[key] ?? defaultLevel;
    return (
      <div className="room-audio-level" key={key}>
        <label>
          {label}
          <input
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={selected.volume}
            aria-label={`Âm lượng ${label}`}
            onChange={(e) => owner.setAudioLevel(identity, key, { volume: Number(e.target.value) })}
          />
        </label>
        <output>{Math.round(selected.volume * 100)}%</output>
        <button
          type="button"
          aria-label={`Tắt tiếng ${label}`}
          aria-pressed={selected.muted}
          onClick={() => owner.setAudioLevel(identity, key, { muted: !selected.muted })}
        >
          {selected.muted ? 'Đang tắt tiếng' : 'Tắt tiếng'}
        </button>
      </div>
    );
  };
  return (
    <details className="room-audio-controls">
      <summary>Âm thanh {audio.announcement ? '· Đang thông báo' : ''}</summary>
      <p>Chỉ điều chỉnh âm thanh bạn nghe. Không đổi micro của người khác.</p>
      {level('master', 'Tổng')}
      {discussion && level('priority', 'Tiếng giảng')}
      {level('discussion', discussion ? 'Trao đổi nhóm' : 'Trao đổi')}
      {level('screen', 'Âm thanh chia sẻ')}
      {audio.speakers.map((speaker) =>
        level(
          `speaker:${speaker.participantId}`,
          projection?.participants.find((p) => p.participantId === speaker.participantId)
            ?.displayName ??
            (projection?.hostParticipantId === speaker.participantId ? 'Host' : 'Thành viên'),
        ),
      )}
      {audio.announcement && (
        <p role="status">
          Đang ưu tiên thông báo của host; lựa chọn âm lượng và tắt tiếng của bạn được giữ.
        </p>
      )}
      {canStart && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void commands.run('announcement.start', {})}
        >
          Bắt đầu thông báo
        </button>
      )}
      {host && scope?.type === 'MAIN' && announcement && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void commands.run('announcement.stop', { announcementId: announcement.announcementId })
          }
        >
          Dừng thông báo
        </button>
      )}
      {host && scope?.type === 'MAIN' && (
        <p>Thông báo dùng micro hiện tại, không tự bật micro đang tắt.</p>
      )}
      {ownOperation && (operation.phase !== 'idle' || operation.message) && (
        <p role="status">{operation.message ?? 'Đang gửi yêu cầu thông báo…'}</p>
      )}
      {ownOperation && (operation.phase === 'unknown' || operation.phase === 'pending') && (
        <button type="button" onClick={() => void commands.retry()}>
          Kiểm tra lại yêu cầu
        </button>
      )}
    </details>
  );
}
