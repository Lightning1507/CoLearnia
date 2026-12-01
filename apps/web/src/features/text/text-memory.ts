import { createContext, useContext } from 'react';
import { createStore } from 'zustand/vanilla';
import type { OutgoingText } from './text-intent';
import type { StagedAttachment } from '@colearnia/contracts';

export type UploadDraft = {
  id: string;
  name: string;
  file?: File | undefined;
  state: 'uploading' | 'pending' | 'failed' | 'expired' | 'staged';
  progress: number;
  staged?: StagedAttachment;
  message?: string;
};

type ConversationDraft = { draft: string; outbox: OutgoingText[]; attachments?: UploadDraft[] };
export const emptyConversation: ConversationDraft = { draft: '', outbox: [] };

export function createTextMemory() {
  const store = createStore(() => new Map<string, ConversationDraft>());
  return {
    store,
    update(key: string, apply: (current: ConversationDraft) => ConversationDraft) {
      store.setState((current) => {
        const previous = current.get(key) ?? emptyConversation;
        const next = apply(previous);
        if (previous === next) return current;
        const records = new Map(current);
        if (next.draft || next.outbox.length || next.attachments?.length) records.set(key, next);
        else records.delete(key);
        return records;
      }, true);
    },
    forgetMissingChannels(workspaceId: string, readableIds: ReadonlySet<string>) {
      const prefix = workspaceId + ':';
      store.setState((current) => {
        const records = new Map(current);
        for (const key of current.keys()) {
          if (key.startsWith(prefix) && !readableIds.has(key.slice(prefix.length))) {
            records.delete(key);
          }
        }
        return records.size === current.size ? current : records;
      }, true);
    },
    forget(workspaceId: string, channelId?: string) {
      store.setState((current) => {
        const records = new Map(current);
        for (const key of current.keys()) {
          if (channelId ? key === workspaceId + ':' + channelId : key.startsWith(workspaceId + ':'))
            records.delete(key);
        }
        return records.size === current.size ? current : records;
      }, true);
    },
  };
}

export const TextMemoryContext = createContext<ReturnType<typeof createTextMemory> | undefined>(
  undefined,
);
export const useTextMemory = () => useContext(TextMemoryContext);
