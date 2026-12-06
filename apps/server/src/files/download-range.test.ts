import { expect, it } from 'vitest';
import { downloadRange } from './download-range.js';

it('normalizes full, open-ended, closed and suffix downloads', () => {
  expect(downloadRange(undefined, 10)).toEqual({ start: 0, end: 9, size: 10, partial: false });
  expect(downloadRange('bytes=2-4', 10)).toMatchObject({ start: 2, end: 4, partial: true });
  expect(downloadRange('bytes=8-', 10)).toMatchObject({ start: 8, end: 9 });
  expect(downloadRange('bytes=8-20', 10)).toMatchObject({ start: 8, end: 9 });
  expect(downloadRange('bytes=-2', 10)).toMatchObject({ start: 8, end: 9 });
});

it.each([
  'items=2-3',
  'bytes=4-2',
  'bytes=10-',
  'bytes=-0',
  'bytes=-',
  'bytes=0-1,3-4',
  'bytes=9007199254740992-',
  'bytes=1.1-4',
])('refuses invalid or unsupported range %s', (value) => {
  expect(downloadRange(value, 10)).toBeNull();
});
