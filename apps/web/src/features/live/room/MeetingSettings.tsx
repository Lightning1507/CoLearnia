import { useId, useEffect, useState, useSyncExternalStore, useContext } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { DeviceMedia } from '../runtime/deviceMedia';
import { WorkspaceIcon } from '../../workspaces/WorkspaceIcon';
import { workspaceInitials } from '../../workspaces/workspace-appearance';
import { DeviceMediaControls } from './DeviceMediaControls';
import { MeetingLayoutContext } from './meetingLayoutContext';

export function MeetingDeviceSettings({ devices }: { devices: DeviceMedia }) {
  const id = useId();
  const snapshot = useSyncExternalStore(
    devices.subscribe,
    devices.getSnapshot,
    devices.getSnapshot,
  );
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const items = await navigator.mediaDevices.enumerateDevices();
        if (active) {
          setInputs(items);
          setNotice('');
        }
      } catch {
        if (active)
          setNotice('Chưa đọc được danh sách thiết bị. Bạn có thể tiếp tục với thiết bị mặc định.');
      }
    };
    void refresh();
    navigator.mediaDevices?.addEventListener('devicechange', refresh);
    return () => {
      active = false;
      navigator.mediaDevices?.removeEventListener('devicechange', refresh);
    };
  }, []);
  return (
    <div className="meeting-device-settings">
      <div className="meeting-settings-intro">
        <span>
          <WorkspaceIcon name="settings" />
        </span>
        <p>Chọn micro và camera bạn muốn sử dụng trong cuộc họp.</p>
      </div>
      {(['camera', 'microphone'] as const).map((kind) => {
        const state = snapshot[kind],
          selected = devices.getDeviceId(kind),
          options = inputs.filter(
            (item) =>
              item.kind === (kind === 'camera' ? 'videoinput' : 'audioinput') &&
              item.deviceId &&
              item.deviceId !== 'default',
          );
        return (
          <div className="meeting-settings-field" key={kind}>
            <label htmlFor={`${id}-${kind}`}>{kind === 'camera' ? 'Camera' : 'Micro'}</label>
            <select
              id={`${id}-${kind}`}
              value={selected}
              disabled={!snapshot.available || state.phase !== 'off' || !!state.cleanupUnconfirmed}
              onChange={(event) => {
                if (!devices.setDeviceId(kind, event.target.value))
                  setNotice('Tắt thiết bị và chờ xác nhận đóng trước khi đổi lựa chọn.');
                else setNotice('');
              }}
            >
              <option value="">Mặc định của trình duyệt</option>
              {selected && !options.some((o) => o.deviceId === selected) && (
                <option value={selected}>Thiết bị đã chọn</option>
              )}
              {options.map((option, i) => (
                <option key={option.deviceId} value={option.deviceId}>
                  {option.label || (kind === 'camera' ? 'Camera ' : 'Micro ') + (i + 1)}
                </option>
              ))}
            </select>
            {state.phase !== 'off' && <small>Tắt thiết bị để đổi lựa chọn.</small>}
          </div>
        );
      })}
      <div className="meeting-settings-toggles">
        <DeviceMediaControls devices={devices} />
      </div>
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}

export function MeetingLayoutSettings({
  projection,
  onDone,
}: {
  projection: SessionProjection | null;
  onDone: () => void;
}) {
  const layout = useContext(MeetingLayoutContext);
  const choose = (id: string | undefined) => {
    layout?.setPinned(id);
    onDone();
  };
  const focus =
    layout?.pinnedId ??
    projection?.participants.find((person) => person.participantId === projection.hostParticipantId)
      ?.participantId ??
    projection?.participants[0]?.participantId;
  return (
    <div className="meeting-layout-settings">
      <div className="meeting-layout-choices">
        <button type="button" aria-pressed={!layout?.pinnedId} onClick={() => choose(undefined)}>
          <span className="meeting-layout-grid-preview" aria-hidden="true">
            {Array.from({ length: 6 }, (_, i) => (
              <i key={i} />
            ))}
          </span>
          <strong>Dạng lưới</strong>
          <small>Xem mọi người trong phòng</small>
        </button>
        <button
          type="button"
          aria-pressed={!!layout?.pinnedId}
          disabled={!focus}
          onClick={() => choose(focus)}
        >
          <span className="meeting-layout-focus-preview" aria-hidden="true">
            <i />
            {Array.from({ length: 3 }, (_, i) => (
              <i key={i} />
            ))}
          </span>
          <strong>Tập trung</strong>
          <small>Phóng lớn một người tham gia</small>
        </button>
      </div>
      <p>Chọn người để tập trung</p>
      <div className="meeting-focus-list">
        {projection?.participants.map((person) => (
          <button
            type="button"
            key={person.participantId}
            aria-label={'Tập trung vào ' + person.displayName}
            onClick={() => choose(person.participantId)}
          >
            <span className="meeting-roster-avatar" aria-hidden="true">
              {workspaceInitials(person.displayName)}
            </span>
            <span>
              <strong>{person.displayName}</strong>
              <small>
                {person.participantId === projection.hostParticipantId
                  ? 'Người điều hành'
                  : 'Thành viên'}
              </small>
            </span>
            <WorkspaceIcon name={layout?.pinnedId === person.participantId ? 'check' : 'pin'} />
          </button>
        ))}
      </div>
    </div>
  );
}
