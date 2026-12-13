import { createContext } from 'react';
export const MeetingLayoutContext = createContext<{
  pinnedId: string | undefined;
  setPinned: (id: string | undefined) => void;
} | null>(null);
