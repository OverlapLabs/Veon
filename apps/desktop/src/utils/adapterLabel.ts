import type { AdapterKind } from '../types/protocol';

export function adapterLabel(kind: AdapterKind | null | undefined): string {
  switch (kind) {
    case 'antigravity':
      return 'Antigravity';
    case 'claude_code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'grok_build':
      return 'Grok Build';
    case 'cursor':
      return 'Cursor';
    case 'open_code':
      return 'OpenCode';
    case 'custom':
      return 'Custom';
    default:
      return 'Agent';
  }
}
