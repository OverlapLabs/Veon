import { createContext, useContext, useState, type ReactNode } from 'react';
import type { WorkItem } from '../types/protocol';
import { hasEdits, type WorkEdit } from '../utils/workItemReview';
import type { WorkEvidenceDraft } from '../utils/workItemVerification';

interface LocalEdits {
  edit?: WorkEdit;
  evidence?: WorkEvidenceDraft;
}

const Edits = createContext<{
  edits: Record<string, LocalEdits>;
  set: (key: string, patch: LocalEdits) => void;
} | null>(null);

// The parent is keyed by server and user. Nothing is stored on disk.
export function WorkItemEdits({ children }: { children: ReactNode }) {
  const [edits, setEdits] = useState<Record<string, LocalEdits>>({});
  function set(key: string, patch: LocalEdits) {
    setEdits((prev) => {
      const next = { ...prev, [key]: { ...prev[key], ...patch } };
      if (!next[key].edit && !next[key].evidence) delete next[key];
      return next;
    });
  }
  return <Edits.Provider value={{ edits, set }}>{children}</Edits.Provider>;
}

export function useWorkItemEdit(item: WorkItem) {
  const { edits, set } = useContext(Edits)!;
  const key = item.project_id + '/' + item.id;
  return [edits[key]?.edit, (edit?: WorkEdit) =>
    set(key, { edit: edit && (edit.saving || hasEdits(edit)) ? edit : undefined })] as const;
}

export function useWorkEvidenceDraft(item: WorkItem) {
  const { edits, set } = useContext(Edits)!;
  const key = item.project_id + '/' + item.id;
  return [edits[key]?.evidence, (evidence?: WorkEvidenceDraft) => set(key, { evidence })] as const;
}
