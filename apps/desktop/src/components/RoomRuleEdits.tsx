import { createContext, useContext, useState, type ReactNode } from 'react';
import type { RuleDraft } from '../utils/governance';

interface Edit {
  draft: RuleDraft;
  busy?: 'saving' | 'refreshing';
  error?: string;
}

const Edits = createContext<{
  edits: Record<string, Edit | undefined>;
  set: (roomId: string, edit?: Edit) => void;
} | null>(null);

// Keep local changes across drawer, tab and room switches for this connection only.
export function RoomRuleEdits({ children }: { children: ReactNode }) {
  const [edits, setEdits] = useState<Record<string, Edit | undefined>>({});
  function set(roomId: string, edit?: Edit) {
    setEdits((prev) => ({ ...prev, [roomId]: edit }));
  }
  return <Edits.Provider value={{ edits, set }}>{children}</Edits.Provider>;
}

export function useRoomRuleEdit(roomId: string) {
  const { edits, set } = useContext(Edits)!;
  return [edits[roomId], (edit?: Edit) => set(roomId, edit)] as const;
}
