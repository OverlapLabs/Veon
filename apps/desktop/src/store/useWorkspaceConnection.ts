import { useCallback, useEffect, useRef, useState } from 'react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import { signedOut, workspaceIdentity, workspaceStatus } from '../utils/workspaceIdentity';

export function useWorkspaceConnection() {
  const [workspace, setWorkspace] = useState(signedOut);
  const request = useRef(0);
  const switching = useRef(false);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const initialRequest = request.current;
    void veonClient.listenStatus((status) => {
      // A handshake can emit its status before connectWorkspace returns the new server URL.
      if (!disposed && !switching.current) {
        setWorkspace((prev) => workspaceStatus(prev, status, isTauriRuntime()));
      }
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});

    void veonClient.getConnectionInfo().then((info) => {
      if (!disposed && initialRequest === request.current) {
        setWorkspace((prev) => workspaceIdentity(prev, info, true));
      }
    }).catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const connect = useCallback(async (serverUrl: string, token: string) => {
    const attempt = ++request.current;
    switching.current = true;
    try {
      const info = await veonClient.connectWorkspace(serverUrl, token);
      if (attempt !== request.current) return;
      setWorkspace((prev) => workspaceIdentity(prev, info, true));
      if (!info.connected) {
        throw new Error(info.status.state === 'reconnecting'
          ? info.status.error : '连接超时，请确认 veon-server 已启动');
      }
    } finally {
      if (attempt === request.current) switching.current = false;
    }
  }, []);

  const disconnect = useCallback(async () => {
    const attempt = ++request.current;
    switching.current = true;
    try {
      await veonClient.disconnectWorkspace();
      if (attempt === request.current) setWorkspace(signedOut);
    } finally {
      if (attempt === request.current) switching.current = false;
    }
  }, []);

  return { ...workspace, connect, disconnect };
}

export type WorkspaceConnection = ReturnType<typeof useWorkspaceConnection>;
