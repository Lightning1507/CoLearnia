export function createMeetingChatAdmission(poolSize: number) {
  const slots = Math.min(4, Math.max(0, poolSize - 2));
  const pending = new Set<string>();
  let sends = 0;

  return (socketId: string, sending = false) => {
    if (pending.has(socketId) || pending.size >= slots || (sending && sends >= 2)) return;
    pending.add(socketId);
    if (sending) sends++;
    return () => {
      pending.delete(socketId);
      if (sending) sends--;
    };
  };
}
