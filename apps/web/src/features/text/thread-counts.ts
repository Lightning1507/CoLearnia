export function createThreadCounts(limit: number, retain?: (id: string) => boolean) {
  const counts = new Map<string, { replyCount: number; revision: number }>();
  return {
    accept(value: { rootMessageId: string; replyCount: number; revision: number }) {
      const previous = counts.get(value.rootMessageId);
      if (previous && previous.revision >= value.revision) return;
      if (!previous && counts.size >= limit) {
        const disposable = retain && [...counts.keys()].find((id) => !retain(id));
        if (!disposable) throw new Error('Reply count capacity exceeded');
        counts.delete(disposable);
      }
      counts.set(value.rootMessageId, value);
    },
    get(id: string) {
      return counts.get(id)?.replyCount;
    },
  };
}
