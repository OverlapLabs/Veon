use std::collections::HashMap;
use std::sync::Arc;

use serde::Serialize;
use tokio::sync::{Mutex, RwLock, oneshot};
use tokio_util::sync::CancellationToken;
use veon_bridge::{
    AdapterRegistry, BridgeClient, BridgeConnectionStatus, IpcStageCallResponse, LocalIpcGuard,
    LocalStateStore,
};
use veon_protocol::DeviceId;

pub struct ActiveWorkspace {
    pub server_http_url: String,
    pub token: String,
    pub client: BridgeClient,
    pub shutdown: CancellationToken,
    pub tasks: Vec<tauri::async_runtime::JoinHandle<()>>,
}

impl ActiveWorkspace {
    pub fn account_key(&self) -> Result<String, String> {
        match self.client.connection_status() {
            BridgeConnectionStatus::Connected { ack, .. } => Ok(format!(
                "{}#{}",
                self.server_http_url.trim_end_matches('/'),
                ack.user_id
            )),
            _ => Err("请先连接 Veon".into()),
        }
    }

    pub fn shutdown(self) {
        self.shutdown.cancel();
        for task in self.tasks {
            task.abort();
        }
    }
}

pub type PendingStagedCalls = Arc<Mutex<HashMap<String, oneshot::Sender<IpcStageCallResponse>>>>;

pub struct DesktopState {
    pub http: reqwest::Client,
    pub local_state: LocalStateStore,
    pub registry: AdapterRegistry,
    pub session: Arc<RwLock<Option<ActiveWorkspace>>>,
    pub pending_staged_calls: PendingStagedCalls,
    pub private_checks: Mutex<HashMap<veon_protocol::MessageId, CancellationToken>>,
    pub ipc_guard: Arc<Mutex<Option<LocalIpcGuard>>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConnectionInfo {
    pub connected: bool,
    pub server_url: Option<String>,
    pub device_id: DeviceId,
    pub status: BridgeConnectionStatus,
}

impl DesktopState {
    pub fn new() -> Result<Self, String> {
        let local_state = LocalStateStore::open_default().map_err(|e| e.to_string())?;
        let registry = AdapterRegistry::from_system().map_err(|e| e.to_string())?;
        registry.apply_persisted_cli_paths(&local_state);
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .map_err(|e| format!("failed to build http client: {e}"))?;
        Ok(Self {
            http,
            local_state,
            registry,
            session: Arc::new(RwLock::new(None)),
            pending_staged_calls: Arc::new(Mutex::new(HashMap::new())),
            private_checks: Mutex::new(HashMap::new()),
            ipc_guard: Arc::new(Mutex::new(None)),
        })
    }

    pub async fn active_credentials(&self) -> Result<(String, String), String> {
        let guard = self.session.read().await;
        let active = guard
            .as_ref()
            .ok_or_else(|| "not connected to a veon-server workspace".to_owned())?;
        Ok((active.server_http_url.clone(), active.token.clone()))
    }

    pub async fn account_key(&self) -> Result<String, String> {
        self.session
            .read()
            .await
            .as_ref()
            .ok_or_else(|| "请先登录 Veon".to_owned())?
            .account_key()
    }

    pub async fn active_client(&self) -> Result<BridgeClient, String> {
        let guard = self.session.read().await;
        let active = guard
            .as_ref()
            .ok_or_else(|| "not connected to a veon-server workspace".to_owned())?;
        Ok(active.client.clone())
    }

    pub async fn connection_info(&self) -> Result<ConnectionInfo, String> {
        let device_id = self
            .local_state
            .get_or_create_device_id()
            .map_err(|e| e.to_string())?;
        let guard = self.session.read().await;
        if let Some(active) = guard.as_ref() {
            let status = active.client.connection_status();
            let connected = matches!(status, BridgeConnectionStatus::Connected { .. });
            Ok(ConnectionInfo {
                connected,
                server_url: Some(active.server_http_url.clone()),
                device_id,
                status,
            })
        } else {
            Ok(ConnectionInfo {
                connected: false,
                server_url: None,
                device_id,
                status: BridgeConnectionStatus::Disconnected,
            })
        }
    }
}

pub fn normalize_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("server_url must start with http:// or https://".to_owned());
    }
    Ok(trimmed.to_owned())
}

pub fn derive_ws_url(http_url: &str) -> Result<String, String> {
    if let Some(rest) = http_url.strip_prefix("https://") {
        Ok(format!("wss://{rest}/ws"))
    } else if let Some(rest) = http_url.strip_prefix("http://") {
        Ok(format!("ws://{rest}/ws"))
    } else {
        Err("server_url must start with http:// or https://".to_owned())
    }
}
