import { useLayoutEffect, useRef, useState } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import {
  useCallCameras,
  useParticipantMedia,
  useCameraPlaybackReporter,
} from '../runtime/callControllerContext';
import { participantMediaState } from '../runtime/participantMedia';
import { MeetingTiles } from './CameraTiles';

// The call owns this borrowed stream. DOM cleanup only detaches it; it never stops tracks.
function SharedScreenPreview({ stream }: { stream: MediaStream }) {
  const video = useRef<HTMLVideoElement>(null);
  const [blocked, setBlocked] = useState(false);
  useLayoutEffect(() => {
    const element = video.current;
    if (!element) return;
    let current = true;
    element.srcObject = stream;
    void element.play().catch(() => {
      if (current) setBlocked(true);
    });
    return () => {
      current = false;
      element.srcObject = null;
    };
  }, [stream]);
  return (
    <div className="mini-call-stage">
      <video
        ref={video}
        autoPlay
        playsInline
        muted
        aria-label="Trình chiếu trong cuộc họp thu nhỏ"
      />
      {blocked && (
        <button
          type="button"
          onClick={() => {
            const element = video.current;
            void element
              ?.play()
              .then(() => {
                if (video.current === element) setBlocked(false);
              })
              .catch(() => {});
          }}
        >
          Hiển thị trình chiếu
        </button>
      )}
    </div>
  );
}

// The compact bar still identifies speech when its camera grid is intentionally hidden.
export function MiniCallSpeakingStatus({ projection }: { projection: SessionProjection }) {
  const media = useParticipantMedia();
  const people = new Map(
    projection.participants.map((person) => [person.participantId, person.displayName]),
  );
  const host = projection.hostParticipantId;
  if (host && !people.has(host)) people.set(host, 'Host');
  const names = [...people]
    .filter(([id]) => participantMediaState(media, id, projection).speaking === 'speaking')
    .map(([, name]) => name);
  if (!names.length) return null;
  return (
    <small
      className="mini-compact-speaker"
      title={names.join(', ')}
      aria-label={'Đang nói: ' + names.join(', ')}
    >
      <i className="meeting-speaking-bars" aria-hidden="true">
        <i />
        <i />
        <i />
      </i>
      <span>{names.join(', ')}</span>
    </small>
  );
}

// Bind only accepted call tracks and speaking metadata. Never capture or request a source.
export function MiniCallPreview({
  projection,
  localParticipantId,
  stream,
  sharing = false,
}: {
  projection: SessionProjection;
  localParticipantId: string;
  stream?: MediaStream | undefined;
  sharing?: boolean;
}) {
  const cameras = useCallCameras();
  const participantMedia = useParticipantMedia();
  const reportPlayback = useCameraPlaybackReporter();
  const candidates = new Map(
    projection.participants.map((person) => [person.participantId, person.displayName]),
  );
  const hostId = projection.hostParticipantId;
  if (
    hostId &&
    projection.viewer.scope.type === 'GROUP' &&
    projection.viewer.scope.mode === 'DISCUSSION' &&
    participantMediaState(participantMedia, hostId, projection).microphone !== 'unknown'
  )
    candidates.set(hostId, candidates.get(hostId) ?? 'Host');
  const active = [...candidates].filter(
    ([id]) => participantMediaState(participantMedia, id, projection).speaking === 'speaking',
  );
  const preferred = [...new Set([...active.map(([id]) => id), hostId, localParticipantId])]
    .filter((id): id is string => !!id && candidates.has(id))
    .slice(0, 2);
  const names = Object.fromEntries(preferred.map((id) => [id, candidates.get(id)!]));
  return (
    <div className="mini-call-preview" data-has-share={sharing || !!stream}>
      {sharing || stream ? (
        <>
          {stream ? (
            <SharedScreenPreview key={stream.id} stream={stream} />
          ) : (
            <div
              className="mini-call-stage mini-call-stage-pending"
              role="status"
              aria-label="Đang tải trình chiếu"
            />
          )}
          {active.length > 0 && (
            <div className="mini-call-speakers" aria-label="Người đang nói">
              {active.slice(0, 3).map(([id, name]) => (
                <span key={id} className="mini-speaking-person">
                  <i className="meeting-speaking-bars" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </i>
                  <span>{name}</span>
                </span>
              ))}
            </div>
          )}
        </>
      ) : (
        <MeetingTiles
          snapshot={cameras}
          participantMedia={participantMedia}
          projection={projection}
          participantNames={names}
          localParticipantId={localParticipantId}
          shared={false}
          onPlayback={reportPlayback}
          compact
        />
      )}
    </div>
  );
}
