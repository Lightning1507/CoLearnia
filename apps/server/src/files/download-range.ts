export function downloadRange(header: string | undefined, size: number) {
  if (header === undefined) return { start: 0, end: size - 1, size, partial: false };
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  if (!match[1]) {
    if (last === 0) return null;
    return { start: Math.max(0, size - last), end: size - 1, size, partial: true };
  }
  if (first >= size || (match[2] && first > last)) return null;
  return { start: first, end: match[2] ? Math.min(last, size - 1) : size - 1, size, partial: true };
}
