import type { BridgeConnectionStatus, ConnectionInfo } from '../types/protocol';

export interface WorkspaceIdentity {
  connection: ConnectionInfo | null;
  scope: string;
  activation: number;
  subscriber: string | undefined;
}

export const signedOut: WorkspaceIdentity = {
  connection: null, scope: 'signed-out', activation: 0, subscriber: undefined,
};

// A temporary loss of transport hides the workspace without changing whose drafts they are.
// The authenticated identity and the cache key must change in the very same render.
export function workspaceIdentity(
  previous: WorkspaceIdentity, connection: ConnectionInfo, newClient: boolean,
): WorkspaceIdentity {
  const { status } = connection;
  const user = connection.connected && status.state === 'connected' ? status.ack.user_id : undefined;
  const scope = user
    ? JSON.stringify([connection.server_url?.replace(/\/+$/, ''), connection.device_id, user])
    : previous.scope;
  // The native Bridge may publish catch-up snapshots before the UI receives its new status.
  const resuming = !newClient && (status.state === 'connecting' || status.state === 'reconnecting');
  const subscriber = resuming ? previous.subscriber : user;
  return { connection, scope, activation: previous.activation + Number(newClient), subscriber };
}

export function workspaceStatus(
  previous: WorkspaceIdentity, status: BridgeConnectionStatus, autoReconnect = false,
) {
  if (!previous.connection?.server_url) return previous;
  const next = workspaceIdentity(previous, {
    ...previous.connection, status, connected: status.state === 'connected',
  }, false);
  // run_once emits disconnected before the native reconnect loop starts its next attempt.
  if (autoReconnect && status.state === 'disconnected') next.subscriber = previous.subscriber;
  return next;
}
