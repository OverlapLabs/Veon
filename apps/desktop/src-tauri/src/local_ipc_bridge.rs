use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{RwLock, oneshot};
use tokio::time::timeout;
use veon_bridge::{
    BridgeError, DiscoveredSession, DiscoveryConfig, IpcCallOutcomeRequest, IpcCallStatusResponse,
    IpcFindPeopleRequest, IpcFindPeopleResponse, IpcPerson, IpcStageCallRequest,
    IpcStageCallResponse, LocalIpcHandler, LocalStateStore, discover_all_sessions,
    scrub_outbound_text,
};
use veon_protocol::{
    CallOutcomeResponse, DirectoryPeopleResponse, ErrorPayload, RoomInvitation, RoomInvitationId,
    RoomOutcomeResponse, UserId, ipc::IpcRoomTarget,
};

use crate::state::{ActiveWorkspace, PendingStagedCalls};

const STAGE_CONFIRM_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Serialize)]
pub struct StagedCallEventPayload {
    pub stage_id: String,
    pub request: IpcStageCallRequest,
    pub matched_session: Option<DiscoveredSession>,
}

pub struct DesktopIpcBridge {
    pub app: AppHandle,
    pub http: reqwest::Client,
    pub local_state: LocalStateStore,
    pub session: Arc<RwLock<Option<ActiveWorkspace>>>,
    pub pending_staged_calls: PendingStagedCalls,
}

struct ConnectedAccount {
    base: String,
    token: String,
    key: String,
    user_id: UserId,
}

impl DesktopIpcBridge {
    fn record_origin(
        &self,
        account: &ConnectedAccount,
        session: Option<&str>,
        mut receipt: IpcStageCallResponse,
    ) -> IpcStageCallResponse {
        if let (Some(id), Some(room_id)) = (session, receipt.room_id)
            && matches!(receipt.status.as_str(), "sent" | "joined")
            && self
                .local_state
                .remember_discussion(&account.key, id, room_id)
                .is_err()
        {
            receipt
                .message
                .push_str("。未能保存本机关联，请保留 room_id");
        }
        receipt
    }

    async fn connected(&self) -> Result<ConnectedAccount, BridgeError> {
        let guard = self.session.read().await;
        let active = guard
            .as_ref()
            .ok_or_else(|| BridgeError::Internal("请先登录 Veon".into()))?;
        let veon_bridge::BridgeConnectionStatus::Connected { ack, .. } =
            active.client.connection_status()
        else {
            return Err(BridgeError::Internal("请先连接 Veon".into()));
        };
        Ok(ConnectedAccount {
            base: active.server_http_url.clone(),
            token: active.token.clone(),
            key: active.account_key().map_err(BridgeError::Internal)?,
            user_id: ack.user_id,
        })
    }

    async fn get_server_json<T: serde::de::DeserializeOwned>(
        &self,
        account: &ConnectedAccount,
        path: &str,
    ) -> Result<T, BridgeError> {
        let base = &account.base;
        let token = &account.token;
        let resp = self
            .http
            .get(format!("{base}{path}"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| BridgeError::Internal(format!("request failed: {e}")))?;
        let status = resp.status();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| BridgeError::Internal(format!("read response failed: {e}")))?;
        if !status.is_success() {
            let msg = serde_json::from_slice::<ErrorPayload>(&bytes)
                .map_or_else(|_| format!("HTTP {status}"), |err| err.message);
            return Err(BridgeError::Internal(msg));
        }
        if self.connected().await?.key != account.key {
            return Err(BridgeError::Internal("Veon 账号已切换，请重新核对".into()));
        }
        serde_json::from_slice(&bytes)
            .map_err(|e| BridgeError::Internal(format!("decode server json failed: {e}")))
    }
}

#[async_trait]
impl LocalIpcHandler for DesktopIpcBridge {
    async fn find_people(
        &self,
        req: IpcFindPeopleRequest,
    ) -> Result<IpcFindPeopleResponse, BridgeError> {
        let account = self.connected().await?;
        let alias_map = self.local_state.list_contact_aliases(&account.key)?;
        let path = veon_bridge::local_ipc::directory_path(&req.query, &alias_map)?;
        let directory: DirectoryPeopleResponse = self.get_server_json(&account, &path).await?;
        let people: Vec<IpcPerson> = directory
            .people
            .into_iter()
            .map(|p| {
                let aliases = alias_map.get(&p.user_id).cloned().unwrap_or_default();
                IpcPerson {
                    user_id: p.user_id,
                    handle: p.handle,
                    display_name: p.display_name,
                    aliases,
                    online: p.online,
                }
            })
            .collect();
        Ok(IpcFindPeopleResponse { people })
    }

    async fn stage_call(
        &self,
        mut req: IpcStageCallRequest,
    ) -> Result<IpcStageCallResponse, BridgeError> {
        let account = self.connected().await?;
        let origin = req.session_id.clone();
        let matched_session = find_matching_sender_session(&req).await;
        for field in [&mut req.title, &mut req.question]
            .into_iter()
            .chain(req.evidence.iter_mut())
            .chain(req.ask.iter_mut())
        {
            *field = scrub_outbound_text(field).redacted_text;
        }

        let stage_id = RoomInvitationId::new().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending_staged_calls
            .lock()
            .await
            .insert(stage_id.clone(), tx);

        let payload = StagedCallEventPayload {
            stage_id: stage_id.clone(),
            request: req,
            matched_session,
        };
        let _ = self.app.emit("veon://call-staged", &payload);
        if let Some(window) = self.app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }

        if let Ok(Ok(res)) = timeout(STAGE_CONFIRM_TIMEOUT, rx).await {
            Ok(self.record_origin(&account, origin.as_deref(), res))
        } else {
            self.pending_staged_calls.lock().await.remove(&stage_id);
            Ok(IpcStageCallResponse {
                invitations: None,
                status: "timeout".to_owned(),
                call_id: None,
                room_id: None,
                state: None,
                message: "发车确认超时，未发送呼叫。".to_owned(),
            })
        }
    }

    async fn call_outcome(
        &self,
        req: IpcCallOutcomeRequest,
    ) -> Result<CallOutcomeResponse, BridgeError> {
        let account = self.connected().await?;
        let id = req
            .call_id
            .ok_or_else(|| BridgeError::Internal("请提供明确的 call_id".into()))?;
        self.get_server_json(&account, &format!("/api/v1/calls/{id}/outcome"))
            .await
    }

    async fn room_outcome(
        &self,
        target: IpcRoomTarget,
    ) -> Result<RoomOutcomeResponse, BridgeError> {
        let account = self.connected().await?;
        let id = self.local_state.resolve_discussion(&account.key, &target)?;
        self.get_server_json(&account, &format!("/api/v1/rooms/{id}/outcome"))
            .await
    }

    async fn call_status(&self) -> Result<IpcCallStatusResponse, BridgeError> {
        let account = self.connected().await?;
        let list: Vec<RoomInvitation> = self
            .get_server_json(&account, "/api/v1/invitations")
            .await?;
        let (outgoing, incoming) = list
            .into_iter()
            .partition(|inv| inv.sender_id == account.user_id);
        Ok(IpcCallStatusResponse { outgoing, incoming })
    }
}

async fn find_matching_sender_session(req: &IpcStageCallRequest) -> Option<DiscoveredSession> {
    let config = DiscoveryConfig::from_system().ok()?;
    let sessions = discover_all_sessions(&config).await.ok()?;
    veon_bridge::session_matcher::sender_session(
        &sessions,
        req.session_id.as_deref(),
        req.cwd.as_deref().map(Path::new),
    )
    .cloned()
}
