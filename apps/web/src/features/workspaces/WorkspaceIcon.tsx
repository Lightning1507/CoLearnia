const shapes = {
  volumeOff: 'M11 5 6 9H3v6h3l5 4V5Zm5 4 6 6m0-6-6 6',
  volume: 'M11 5 6 9H3v6h3l5 4V5Zm4 3a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14',
  groups: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  fullscreen: 'M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5',
  microphone: 'M9 3h6v10a3 3 0 0 1-6 0V3ZM5 11v2a7 7 0 0 0 14 0v-2M12 20v2M9 22h6',
  microphoneOff:
    'M3 3l18 18M9 9v4a3 3 0 0 0 5 2M9 5V3h6v8M5 11v2a7 7 0 0 0 12 5M19 13v-2M12 20v2M9 22h6',
  paperclip:
    'm21.44 11.05-8.49 8.49a5 5 0 0 1-7.07-7.07l9.19-9.19a3.33 3.33 0 0 1 4.71 4.71l-9.2 9.19a1.67 1.67 0 0 1-2.35-2.36l8.49-8.48',
  send: 'm22 2-7 20-4-9-9-4 20-7ZM22 2 11 13',

  arrow: 'M4 12h15m-6-6 6 6-6 6',
  link: 'M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2M14 11a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2',
  crown: 'm3 7 5 4 4-6 4 6 5-4-2 12H5L3 7Z',
  shield: 'M12 3 4 6v5c0 5 3.5 8 8 10 4.5-2 8-5 8-10V6l-8-3Zm-3 9 2 2 4-4',
  user: 'M20 21v-2a5 5 0 0 0-5-5H9a5 5 0 0 0-5 5v2M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  spark: 'M12 2l2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5L12 2Z',
  sort: 'M8 6h13M8 12h10M8 18h6M3 5v14m-2-2 2 2 2-2',

  hash: 'M5 9h14M4 15h14M10 3 8 21M16 3l-2 18',
  lock: 'M5 10h14v10H5zM8 10V7a4 4 0 0 1 8 0v3',
  videoOff: 'M3 3l18 18M3 6h13v7M16 10l5-3v10l-5-3M3 6v12h13v-2',
  video: 'M3 6h13v12H3zM16 10l5-3v10l-5-3',
  plus: 'M12 5v14M5 12h14',
  chevron: 'm6 9 6 6 6-6',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  search: 'M21 21l-4.4-4.4M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
  people:
    'M16 18v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1m14-5a4 4 0 0 1 4 4v1M13 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm4-3a3 3 0 0 1 0 6',
  close: 'm6 6 12 12M18 6 6 18',
  menu: 'M4 6h16M4 12h16M4 18h16',
  moon: 'M21 13a9 9 0 1 1-10-10 7 7 0 0 0 10 10Z',
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2m0-14-2 2M7 17l-2 2m11-5a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  chat: 'M20 5H4v12h4v4l4-4h8z',
  check: 'm5 12 4 4L19 6',
  minimize: 'M5 12h14',
  refresh: 'M20 7v5h-5M19.8 12a8 8 0 1 0-2.2 5.5',
  settings: 'M4 6h16M4 12h16M4 18h16M8 4v4M16 10v4M10 16v4',
  pin: 'm9 4 11 11-2 2-5-1-4 2-1-1 2-4-1-5zM9 17l-5 4',
  phoneOff: 'M3 16v-4c4-5 14-5 18 0v4h-5v-3a12 12 0 0 0-8 0v3z',
};

export function WorkspaceIcon({ name }: { name: keyof typeof shapes }) {
  return (
    <svg
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === 'more' ? 3 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-channel-icon={name === 'video' ? 'phone' : name}
    >
      <path d={shapes[name]} />
    </svg>
  );
}
