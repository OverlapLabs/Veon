use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{RwLock, oneshot};
use tokio::time::timeout;
use veon_bridge::{
    BridgeError, ContextPacketDraft, DiscoveredSession, DiscoveryConfig, IpcCallOutcomeRequest,
    IpcCallStatusResponse, IpcFindPeopleRequest, IpcFindPeopleResponse, IpcPerson,
    IpcStageCallRequest, IpcStageCallResponse, LocalIpcHandler, LocalStateStore,
    discover_all_sessions, draft_from_discovered_session, scrub_context_packet_draft,
};
use veon_protocol::{
    CallOutcomeResponse, DirectoryPeopleResponse, ErrorPayload, RoomInvitation, RoomInvitationId,
};

use crate::state::{ActiveWorkspace, PendingStagedCalls};

const STAGE_CONFIRM_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Serialize)]
pub struct StagedCallEventPayload {
    pub stage_id: String,
    pub request: IpcStageCallRequest,
    pub matched_session: Option<DiscoveredSession>,
    pub l0_preview: Option<ContextPacketDraft>,
}

pub struct DesktopIpcBridge {
    pub app: AppHandle,
    pub http: reqwest::Client,
    pub local_state: LocalStateStore,
    pub session: Arc<RwLock<Option<ActiveWorkspace>>>,
    pub pending_staged_calls: PendingStagedCalls,
}

impl DesktopIpcBridge {
    async fn credentials(&self) -> Result<(String, String), BridgeError> {
        let guard = self.session.read().await;
        let active = guard.as_ref().ok_or_else(|| {
            BridgeError::Internal("Veon 桌面端尚未登录服务端，请先登录。".to_owned())
        })?;
        Ok((active.server_http_url.clone(), active.token.clone()))
    }

    async fn get_server_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
    ) -> Result<T, BridgeError> {
        let (base, token) = self.credentials().await?;
        let resp = self
            .http
            .get(format!("{base}{path}"))
            .bearer_auth(&token)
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
        let (base, _) = self.credentials().await?;
        let directory: DirectoryPeopleResponse = self.get_server_json("/api/v1/people").await?;
        let alias_map = self
            .local_state
            .list_contact_aliases(&base)
            .unwrap_or_default();
        let needle = req.query.trim().to_lowercase();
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
            .filter(|p| {
                needle.is_empty()
                    || p.handle.to_lowercase().contains(&needle)
                    || p.display_name.to_lowercase().contains(&needle)
                    || p.aliases.iter().any(|a| a.to_lowercase().contains(&needle))
            })
            .collect();
        Ok(IpcFindPeopleResponse { people })
    }

    async fn stage_call(
        &self,
        req: IpcStageCallRequest,
    ) -> Result<IpcStageCallResponse, BridgeError> {
        let _ = self.credentials().await?;
        let matched_session = find_matching_sender_session(&req).await;
        let l0_preview = matched_session.as_ref().map(|session| {
            let mut draft = draft_from_discovered_session(session);
            draft.files.clear();
            draft.dirty_files.clear();
            let _ = scrub_context_packet_draft(&mut draft, session.workspace_path.as_deref());
            draft
        });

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
            l0_preview,
        };
        let _ = self.app.emit("veon://call-staged", &payload);
        if let Some(window) = self.app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }

        if let Ok(Ok(res)) = timeout(STAGE_CONFIRM_TIMEOUT, rx).await {
            Ok(res)
        } else {
            self.pending_staged_calls.lock().await.remove(&stage_id);
            Ok(IpcStageCallResponse {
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
        let path = match req.call_id {
            Some(id) => format!("/api/v1/calls/{id}/outcome"),
            None => "/api/v1/calls/latest/outcome".to_owned(),
        };
        self.get_server_json(&path).await
    }

    async fn call_status(&self) -> Result<IpcCallStatusResponse, BridgeError> {
        let list: Vec<RoomInvitation> = self.get_server_json("/api/v1/invitations").await?;
        let my_user_id = {
            let guard = self.session.read().await;
            guard
                .as_ref()
                .and_then(|active| match active.client.connection_status() {
                    veon_bridge::BridgeConnectionStatus::Connected { ack, .. } => Some(ack.user_id),
                    _ => None,
                })
        };
        let (outgoing, incoming) = list
            .into_iter()
            .partition(|inv| my_user_id.is_some_and(|me| inv.sender_id == me));
        Ok(IpcCallStatusResponse { outgoing, incoming })
    }
}

async fn find_matching_sender_session(req: &IpcStageCallRequest) -> Option<DiscoveredSession> {
    let config = DiscoveryConfig::from_system().ok()?;
    let sessions = discover_all_sessions(&config).await.ok()?;
    if let Some(ref sid) = req.session_id
        && let Some(found) = sessions.iter().find(|s| s.session_id == *sid)
    {
        return Some(found.clone());
    }
    if let Some(ref cwd) = req.cwd {
        let target = Path::new(cwd);
        if let Some(found) = sessions.iter().find(|s| {
            s.workspace_path
                .as_deref()
                .is_some_and(|ws| target.starts_with(ws) || ws.starts_with(target))
        }) {
            return Some(found.clone());
        }
    }
    sessions.into_iter().next()
}
