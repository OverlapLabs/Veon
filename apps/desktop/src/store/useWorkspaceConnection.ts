import { useCallback, useEffect, useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { BridgeConnectionStatus, ConnectionInfo } from '../types/protocol';

export function useWorkspaceConnection() {
  const [connection, setConnection] = useState<ConnectionInfo | null>(null);
  const [activation, setActivation] = useState(0);
  const request = useRef(0);

  useEffect(() => {
    let disposed = false;
    let unlistenStatus: (() => void) | null = null;
    void veonClient
      .listenStatus((status: BridgeConnectionStatus) => {
        if (disposed) return;
        setConnection((prev) =>
          prev
            ? { ...prev, connected: status.state === 'connected', status }
            : prev,
        );
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenStatus = fn;
        }
      });

    const initialRequest = request.current;
    void veonClient
      .getConnectionInfo()
      .then((info) => {
        if (disposed || initialRequest !== request.current) return;
        setConnection(info);
        if (info.connected) setActivation((n) => n + 1);
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlistenStatus?.();
    };
  }, []);

  const connect = useCallback(
    async (serverUrl: string, token: string) => {
      const info = await veonClient.connectWorkspace(serverUrl, token);
      setConnection(info);
      if (!info.connected) {
        const errText =
          info.status.state === 'reconnecting'
            ? info.status.error
            : '连接超时，请确认 veon-server 已启动';
        throw new Error(errText);
      }
      request.current++;
      setActivation((n) => n + 1);
    },
    [],
  );

  const disconnect = useCallback(async () => {
    await veonClient.disconnectWorkspace();
    setConnection((prev) =>
      prev
        ? { ...prev, connected: false, server_url: null, status: { state: 'disconnected' } }
        : null,
    );
    request.current++;
  }, []);

  return { connection, connect, disconnect, activation };
}
