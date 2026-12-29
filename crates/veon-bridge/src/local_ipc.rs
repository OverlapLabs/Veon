mod directory;
mod server;
pub use directory::directory_path;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use veon_protocol::CallOutcomeResponse;
pub use veon_protocol::ipc::*;

use crate::error::BridgeError;
pub use server::{IpcRouter, LocalIpcGuard, LocalIpcHandler, start_local_ipc_server};

const IPC_FILE_ENV: &str = "VEON_DESKTOP_IPC_FILE";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopIpcDescriptor {
    pub port: u16,
    pub token: String,
    pub pid: u32,
}

pub fn default_ipc_descriptor_path() -> Result<PathBuf, BridgeError> {
    if let Ok(custom) = std::env::var(IPC_FILE_ENV)
        && !custom.trim().is_empty()
    {
        return Ok(PathBuf::from(custom));
    }
    let home = dirs::home_dir()
        .ok_or_else(|| BridgeError::Internal("unable to resolve home directory".to_owned()))?;
    Ok(home.join(".veon").join("desktop-ipc.json"))
}

pub fn generate_ipc_token() -> String {
    let mut hasher = Sha256::new();
    hasher.update(Uuid::now_v7().as_bytes());
    hasher.update(Uuid::now_v7().as_bytes());
    hasher.update(std::process::id().to_le_bytes());
    format!("{:x}", hasher.finalize())
}

pub fn write_ipc_descriptor(
    path: &Path,
    descriptor: &DesktopIpcDescriptor,
) -> Result<(), BridgeError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(descriptor)
        .map_err(|e| BridgeError::Internal(format!("encode ipc descriptor failed: {e}")))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn read_ipc_descriptor(path: &Path) -> Result<DesktopIpcDescriptor, BridgeError> {
    let raw = fs::read_to_string(path).map_err(|_| {
        BridgeError::Internal("Veon 桌面端未运行或未登录，请先打开 Veon 桌面端。".to_owned())
    })?;
    serde_json::from_str(&raw)
        .map_err(|e| BridgeError::Internal(format!("invalid desktop IPC descriptor: {e}")))
}

/// Cross-platform loopback HTTP client connecting `veon-daemon mcp` to Veon Desktop.
/// Uses `.no_proxy()` so system/corporate HTTP proxies never intercept `127.0.0.1`.
#[derive(Clone)]
pub struct LocalIpcClient {
    descriptor_path: PathBuf,
    http: Client,
}

impl LocalIpcClient {
    pub fn from_default_path() -> Result<Self, BridgeError> {
        Self::from_path(default_ipc_descriptor_path()?)
    }

    pub fn from_path(descriptor_path: PathBuf) -> Result<Self, BridgeError> {
        let http = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(180))
            .build()
            .map_err(|e| BridgeError::Internal(format!("build ipc client failed: {e}")))?;
        Ok(Self {
            descriptor_path,
            http,
        })
    }

    pub async fn find_people(
        &self,
        req: &IpcFindPeopleRequest,
    ) -> Result<IpcFindPeopleResponse, BridgeError> {
        self.post("/ipc/find-people", req).await
    }

    pub async fn stage_call(
        &self,
        req: &IpcStageCallRequest,
    ) -> Result<IpcStageCallResponse, BridgeError> {
        self.post("/ipc/stage-call", req).await
    }

    pub async fn call_outcome(
        &self,
        req: &IpcCallOutcomeRequest,
    ) -> Result<CallOutcomeResponse, BridgeError> {
        self.post("/ipc/outcome", req).await
    }

    pub async fn room_outcome(
        &self,
        target: &IpcRoomTarget,
    ) -> Result<veon_protocol::RoomOutcomeResponse, BridgeError> {
        self.post("/ipc/room-outcome", target).await
    }

    pub async fn message_source(
        &self,
        position: &veon_protocol::MessagePosition,
    ) -> Result<veon_protocol::MessageSource, BridgeError> {
        self.post("/ipc/message-source", position).await
    }

    pub async fn review(
        &self,
        req: &IpcReviewRequest,
    ) -> Result<IpcStageCallResponse, BridgeError> {
        self.post("/ipc/review", req).await
    }
    pub async fn invitation_audience(
        &self,
        id: veon_protocol::RoomInvitationId,
    ) -> Result<veon_protocol::CallAudience, BridgeError> {
        self.post("/ipc/invitation-audience", &id).await
    }

    pub async fn call_status(&self) -> Result<IpcCallStatusResponse, BridgeError> {
        self.post("/ipc/status", &serde_json::json!({})).await
    }

    async fn post<Req: Serialize, Res: for<'de> Deserialize<'de>>(
        &self,
        route: &str,
        body: &Req,
    ) -> Result<Res, BridgeError> {
        let desc = read_ipc_descriptor(&self.descriptor_path)?;
        let url = format!("http://127.0.0.1:{}{route}", desc.port);
        let resp = self
            .http
            .post(&url)
            .bearer_auth(&desc.token)
            .json(body)
            .send()
            .await
            .map_err(|_| {
                BridgeError::Internal("无法连接本地 Veon 桌面端，请确认桌面端正在运行。".to_owned())
            })?;
        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| BridgeError::Internal(format!("read ipc response failed: {e}")))?;
        if !status.is_success() {
            let msg = serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|v| v["error"].as_str().map(str::to_owned))
                .unwrap_or_else(|| format!("IPC error ({status}): {text}"));
            return Err(BridgeError::Internal(msg));
        }
        serde_json::from_str(&text)
            .map_err(|e| BridgeError::Internal(format!("decode ipc response failed: {e}")))
    }
}
