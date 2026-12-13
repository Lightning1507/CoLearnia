import { useContext, useState } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import { useParticipantMedia } from '../runtime/callControllerContext';
import { participantMediaState, microphoneLabel } from '../runtime/participantMedia';
import { WorkspaceIcon } from '../../workspaces/WorkspaceIcon';
import { workspaceInitials } from '../../workspaces/workspace-appearance';
import { MeetingLayoutContext } from './meetingLayoutContext';

export function ParticipantRoster({
  projection,
}: {
  projection: SessionProjection | null | undefined;
}) {
  const snapshot = useParticipantMedia();
  const layout = useContext(MeetingLayoutContext);
  const [query, setQuery] = useState('');
  const people =
    projection?.participants.filter((person) =>
      person.displayName.toLocaleLowerCase('vi').includes(query.trim().toLocaleLowerCase('vi')),
    ) ?? [];
  const sections = [
    {
      label: 'Người điều hành',
      people: people.filter((p) => p.participantId === projection?.hostParticipantId),
    },
    {
      label: 'Thành viên',
      people: people.filter((p) => p.participantId !== projection?.hostParticipantId),
    },
  ];
  return (
    <div className="meeting-roster">
      <label className="meeting-roster-search">
        <WorkspaceIcon name="search" />
        <input
          type="search"
          aria-label="Tìm người tham gia"
          placeholder="Tìm người tham gia…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      {sections.map(
        (section) =>
          section.people.length > 0 && (
            <section key={section.label}>
              <h4>
                {section.label}
                <span>{section.people.length}</span>
              </h4>
              <ul className="main-call-roster">
                {section.people.map((person) => {
                  const state = participantMediaState(
                    snapshot,
                    person.participantId,
                    projection ?? undefined,
                  );
                  const pinned = layout?.pinnedId === person.participantId;
                  const local = person.participantId === projection?.viewer.participantId;
                  return (
                    <li
                      key={person.participantId}
                      data-speaking={state.speaking === 'speaking'}
                      aria-label={
                        state.speaking === 'speaking'
                          ? person.displayName + ' · Đang nói'
                          : undefined
                      }
                    >
                      <span className="meeting-roster-avatar" aria-hidden="true">
                        {workspaceInitials(person.displayName)}
                      </span>
                      <div className="meeting-roster-copy">
                        <strong>
                          {person.displayName}
                          {local ? ' (Bạn)' : ''}
                        </strong>
                        <small>
                          {person.participantId === projection?.hostParticipantId
                            ? 'Người điều hành'
                            : 'Người tham gia'}
                        </small>
                      </div>
                      <span
                        className="meeting-roster-mic"
                        title={microphoneLabel(state.microphone)}
                        aria-label={microphoneLabel(state.microphone)}
                        data-microphone={state.microphone}
                      >
                        <WorkspaceIcon
                          name={
                            state.microphone === 'unknown'
                              ? 'refresh'
                              : ['off', 'paused'].includes(state.microphone)
                                ? 'microphoneOff'
                                : 'microphone'
                          }
                        />
                      </span>
                      {layout && (
                        <button
                          type="button"
                          className="meeting-roster-pin"
                          aria-label={
                            (pinned ? 'Bỏ tập trung vào ' : 'Tập trung vào ') + person.displayName
                          }
                          aria-pressed={pinned}
                          onClick={() =>
                            layout.setPinned(pinned ? undefined : person.participantId)
                          }
                        >
                          <WorkspaceIcon name="pin" />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ),
      )}
      {!people.length && (
        <div className="meeting-chat-empty">
          <WorkspaceIcon name="search" />
          <strong>Không tìm thấy người tham gia</strong>
          <p>Thử tìm với tên khác.</p>
        </div>
      )}
    </div>
  );
}
