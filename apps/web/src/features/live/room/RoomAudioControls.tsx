// Lucian UX/UI Prompt #192 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#192
import { useSyncExternalStore } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { CallControllerOwner, CallIdentity } from '../runtime/callController';
import type { DiscussionRuntime } from '../runtime/discussionRuntime';
import { WorkspaceIcon } from '../../workspaces/WorkspaceIcon';
import { defaultLevel } from '../../audio/runtime/audioPreferences';

export function RoomAudioControls({
  owner,
  identity,
  projection,
  commands,
  expanded = false,
}: {
  expanded?: boolean;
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
  const people = new Map(
    projection?.participants
      .filter((person) => person.participantId !== identity.participantId)
      .map((person) => [person.participantId, person.displayName]) ?? [],
  );
  for (const speaker of audio.speakers) {
    if (speaker.participantId !== identity.participantId && !people.has(speaker.participantId))
      people.set(
        speaker.participantId,
        projection?.hostParticipantId === speaker.participantId ? 'Host' : 'Thành viên',
      );
  }
  const level = (key: string, label: string) => {
    const selected = audio.levels[key] ?? defaultLevel;
    return (
      <div className="room-audio-level" key={key}>
        <label>
          <span title={label}>{label}</span>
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
          {expanded ? (
            <WorkspaceIcon name={selected.muted ? 'volumeOff' : 'volume'} />
          ) : selected.muted ? (
            'Đang tắt tiếng'
          ) : (
            'Tắt tiếng'
          )}
        </button>
      </div>
    );
  };
  return (
    <details
      className={`room-audio-controls${expanded ? ' ux u192 meeting-audio-mixer' : ''}`}
      open={expanded || undefined}
    >
      <summary>Âm thanh {audio.announcement ? '· Đang thông báo' : ''}</summary>
      <p>
        {expanded
          ? 'Điều chỉnh âm thanh bạn nghe.'
          : 'Chỉ điều chỉnh âm thanh bạn nghe. Không đổi micro của người khác.'}
      </p>
      {expanded && <h4>Âm lượng chung</h4>}
      {level('master', 'Tổng')}
      {discussion && level('priority', 'Tiếng giảng')}
      {level('discussion', discussion ? 'Trao đổi nhóm' : 'Trao đổi')}
      {level('screen', 'Tiếng từ màn hình')}
      {expanded ? (
        <section className="meeting-audio-people" aria-label="Âm lượng từng người">
          <h4>
            Từng người <span>{people.size}</span>
          </h4>
          <div className="meeting-audio-people-list">
            {[...people].map(([participantId, name]) => level(`speaker:${participantId}`, name))}
          </div>
          {!people.size && <p>Chưa có người tham gia khác.</p>}
        </section>
      ) : (
        audio.speakers.map((speaker) =>
          level(
            `speaker:${speaker.participantId}`,
            people.get(speaker.participantId) ?? 'Thành viên',
          ),
        )
      )}
      {audio.announcement && (
        <p role="status">
          Host đang nói với tất cả nhóm; mức âm lượng và lựa chọn tắt tiếng của bạn vẫn được giữ.
        </p>
      )}
      {host && scope?.type === 'MAIN' && (
        <h4 className="room-announcement-heading">Nói toàn phòng</h4>
      )}
      {canStart && (
        <button
          type="button"
          disabled={busy}
          className="room-announcement-button"
          onClick={() => void commands.run('announcement.start', {})}
        >
          Nói với tất cả nhóm
        </button>
      )}
      {host && scope?.type === 'MAIN' && announcement && (
        <button
          type="button"
          disabled={busy}
          className="room-announcement-button"
          onClick={() =>
            void commands.run('announcement.stop', { announcementId: announcement.announcementId })
          }
        >
          Kết thúc nói toàn phòng
        </button>
      )}
      {host && scope?.type === 'MAIN' && (
        <p>Các nhóm cùng nghe host, tiếng thảo luận được hạ nhỏ. Cần bật micro trước khi nói.</p>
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
