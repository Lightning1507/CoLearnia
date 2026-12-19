export function recordingPageUrl(workspaceId: string, channelId: string, recordingId?: string) {
  return `/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/recordings${recordingId ? '/' + encodeURIComponent(recordingId) : ''}`;
}
