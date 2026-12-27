import { createContext, useContext, useState, type ReactNode } from 'react';
import type { WorkItem } from '../types/protocol';
import { hasEdits, type WorkEdit } from '../utils/workItemReview';

const Edits = createContext<{
  edits: Record<string, WorkEdit | undefined>;
  set: (key: string, edit?: WorkEdit) => void;
} | null>(null);

// The parent is keyed by server and user. Nothing is stored on disk.
export function WorkItemEdits({ children }: { children: ReactNode }) {
  const [edits, setEdits] = useState<Record<string, WorkEdit | undefined>>({});
  function set(key: string, edit?: WorkEdit) {
    setEdits((prev) => ({ ...prev, [key]: edit && (edit.saving || hasEdits(edit)) ? edit : undefined }));
  }
  return <Edits.Provider value={{ edits, set }}>{children}</Edits.Provider>;
}

export function useWorkItemEdit(item: WorkItem) {
  const { edits, set } = useContext(Edits)!;
  const key = item.project_id + '/' + item.id;
  return [edits[key], (edit?: WorkEdit) => set(key, edit)] as const;
}
