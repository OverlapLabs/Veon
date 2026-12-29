import { createContext } from 'react';
import type { DiscoveredSession } from '../types/protocol';

// The adapter can be available through the SDK alone. A terminal session still needs the CLI.
export const GrokCliAvailable = createContext(false);

export function requiresGrokCli(session: DiscoveredSession) {
  return session.adapter_kind === 'grok_build' && session.surface !== 'gui';
}
