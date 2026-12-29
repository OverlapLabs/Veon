import type { DiscoveredSession } from '../types/protocol';
import { groupSessionsByAgentAndWorkspace, sessionDisplayTitle, sessionKey } from '../utils/sessionTree';

export function CallSessionPicker({ sessions, value, suggested, onChange, label, empty }: {
  sessions: DiscoveredSession[];
  value: string;
  suggested?: DiscoveredSession | null;
  onChange: (value: string) => void;
  label: string;
  empty: string;
}) {
  const recommended = suggested && sessionKey(suggested);
  return (
    <select className="select" aria-label={label} value={value} onChange={e => onChange(e.target.value)}>
      <option value="">{empty}</option>
      {groupSessionsByAgentAndWorkspace(sessions).flatMap(group => group.workspaces.map(workspace => (
        <optgroup key={group.adapterKind + workspace.key} label={group.label + ' · ' + workspace.name}>
          {workspace.sessions.map(s => (
            <option value={sessionKey(s)} key={sessionKey(s)}>
              {sessionKey(s) === recommended ? '推荐 · ' : ''}{sessionDisplayTitle(s)}
            </option>
          ))}
        </optgroup>
      )))}
    </select>
  );
}
