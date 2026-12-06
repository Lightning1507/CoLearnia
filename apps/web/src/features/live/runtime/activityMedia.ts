import { sameSessionScope } from '@colearnia/contracts';
import type { SessionScopeRef } from '@colearnia/contracts';
import type { SessionProjectionRuntime } from './sessionProjectionRuntime';
import { sameDeviceBinding } from './deviceMedia';
import type { DeviceMedia, DeviceMediaContext } from './deviceMedia';
import type { DiscussionRuntime, RoomMediaTransitionPort } from './discussionRuntime';

// A bounded capture continuation, not a second call/media owner. Only an
// explicit help command + matching server ACK + accepted projection may resume.
export function bindActivityMediaTransitions(
  projection: Pick<
    SessionProjectionRuntime,
    'getMediaBinding' | 'getSnapshot' | 'subscribe' | 'getActivityDeadline'
  >,
  devices: DeviceMedia,
  signal: AbortSignal,
) {
  type Hold = {
    token: object;
    before: DeviceMediaContext;
    target: SessionScopeRef;
    roundId: string;
    confirmed?: DeviceMediaContext;
    resuming: boolean;
  };
  let active: Hold | undefined;
  const cancel = (hold = active) => {
    if (!hold || active !== hold) return;
    active = undefined;
    devices.discardMicrophone(hold.token);
  };
  const changed = () => {
    const hold = active;
    if (!hold) return;
    const binding = projection.getMediaBinding();
    const deadline = projection.getActivityDeadline();
    if (
      signal.aborted ||
      projection.getSnapshot().status === 'closed' ||
      deadline === null ||
      deadline <= performance.now()
    ) {
      cancel(hold);
      return;
    }
    if (!binding) return;
    const { cursor, projection: view } = binding;
    if (
      view.viewer.role !== 'HOST' ||
      view.hostParticipantId !== view.viewer.participantId ||
      view.phase !== 'ACTIVITY' ||
      view.round?.roundId !== hold.roundId ||
      cursor.sessionId !== hold.before.sessionId ||
      cursor.epoch !== hold.before.epoch ||
      cursor.callGeneration !== hold.before.callGeneration
    ) {
      cancel(hold);
      return;
    }
    if (sameDeviceBinding(cursor, hold.before)) return;
    if (
      !sameSessionScope(cursor.scope, hold.target) ||
      (cursor.scope.type === 'GROUP' &&
        (view.viewer.scope.type !== 'GROUP' ||
          view.viewer.scope.mode !== 'ACTIVITY' ||
          view.hostControl?.helpingGroupId !== cursor.scope.groupId))
    ) {
      cancel(hold);
      return;
    }
    if (!hold.confirmed || !sameDeviceBinding(cursor, hold.confirmed) || hold.resuming) return;
    hold.resuming = true;
    void devices.resumeMicrophone(hold.token, cursor).finally(() => {
      if (active === hold) active = undefined;
    });
  };
  const prepare: RoomMediaTransitionPort = (event, input) => {
    if (event !== 'host.help.enter' && event !== 'host.help.leave') return;
    const binding = projection.getMediaBinding();
    const deadline = projection.getActivityDeadline();
    if (signal.aborted || !binding || deadline === null || deadline <= performance.now()) return;
    const { cursor, projection: view } = binding;
    if (
      view.viewer.role !== 'HOST' ||
      view.hostParticipantId !== view.viewer.participantId ||
      view.phase !== 'ACTIVITY' ||
      !view.round
    )
      return;
    let target: SessionScopeRef;
    if (event === 'host.help.enter') {
      const groupId = 'groupId' in input.payload ? String(input.payload.groupId) : undefined;
      if (!groupId || !view.groups.some((g) => g.groupId === groupId && g.mode === 'ACTIVITY'))
        return;
      target = { type: 'GROUP', groupId };
    } else {
      if (
        view.viewer.scope.type !== 'GROUP' ||
        view.viewer.scope.mode !== 'ACTIVITY' ||
        view.hostControl?.helpingGroupId !== view.viewer.scope.groupId
      )
        return;
      target = { type: 'MAIN' };
    }
    // Selecting the current scope cannot revoke a valid publication, even if
    // the server rejects the duplicate command. Leave any pending resume intact.
    if (sameSessionScope(cursor.scope, target)) return;
    cancel();
    const hold: Hold = {
      token: {},
      before: cursor,
      target,
      roundId: view.round.roundId,
      resuming: false,
    };
    // Reserve before DeviceMedia publishes its synchronous "starting" state.
    // Media/camera subscribers can immediately re-enter updateContext and must
    // see this continuation's token, rather than cancel it as an unknown hold.
    active = hold;
    const token = devices.holdMicrophone(cursor, target, deadline, hold.token);
    if (!token) {
      if (active === hold) active = undefined;
      return;
    }
    if (active !== hold) return;
    return {
      cancel: () => cancel(hold),
      complete(ack) {
        if (active !== hold) return;
        const result = ack.result;
        if (
          ack.status !== 'completed' ||
          result.microphone !== 'preserve' ||
          result.callGeneration !== cursor.callGeneration ||
          result.audienceEpoch <= cursor.audienceEpoch ||
          !result.scope ||
          !sameSessionScope(result.scope, target)
        ) {
          cancel(hold);
          return;
        }
        hold.confirmed = {
          ...cursor,
          audienceEpoch: result.audienceEpoch,
          scope: result.scope,
          policyRevision: result.policyRevision,
        };
        changed();
      },
    };
  };
  const unsubscribe = projection.subscribe(changed);
  const dispose = () => {
    unsubscribe();
    cancel();
  };
  signal.addEventListener('abort', dispose, { once: true });
  return { prepare, getMicrophoneToken: () => active?.token };
}

// RoomShell SCRUM-121 uses this facade. Every command shares the existing
// request gate/retry state with DISCUSSION and host.transfer.
export function activityMediaControls(commands: DiscussionRuntime) {
  return {
    getSnapshot: commands.getSnapshot,
    subscribe: commands.subscribe,
    retry: commands.retry,
    start: (draftId: string, draftRevision: number) =>
      commands.run('activity.start', { draftId, draftRevision }),
    cancel: (roundId: string) => commands.run('activity.cancel', { roundId }),
    join: (roundId: string, groupId: string) => commands.run('activity.join', { roundId, groupId }),
    leave: (roundId: string, groupId: string) =>
      commands.run('activity.leave', { roundId, groupId }),
    enterHelp: (groupId: string) => commands.run('host.help.enter', { groupId }),
    leaveHelp: () => commands.run('host.help.leave', {}),
  };
}
