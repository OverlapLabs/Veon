use std::path::Path;
use std::sync::Arc;
mod confirm;
pub(crate) use confirm::PendingApproval;

use async_trait::async_trait;
use tauri::AppHandle;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use veon_bridge::{
    BridgeError, DiscoveredSession, DiscoveryConfig, IpcCallOutcomeRequest, IpcCallStatusResponse,
    IpcFindPeopleRequest, IpcFindPeopleResponse, IpcPerson, IpcStageCallRequest,
    IpcStageCallResponse, LocalIpcHandler, LocalStateStore, discover_all_sessions,
    scrub_outbound_text,
};
use veon_protocol::{
    CallOutcomeResponse, DirectoryPeopleResponse, ErrorPayload, RoomInvitation,
    RoomOutcomeResponse, UserId,
    ipc::{DesktopReview, IpcRoomTarget},
};

use crate::state::{ActiveWorkspace, PendingStagedCalls};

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
    shutdown: CancellationToken,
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
            shutdown: active.shutdown.clone(),
        })
    }

    async fn discussion_source(
        &self,
        account: &ConnectedAccount,
        target: &IpcRoomTarget,
        source_seq: Option<i64>,
    ) -> Result<
        (
            Box<veon_protocol::RoomSummary>,
            Option<Box<veon_protocol::RoomMessage>>,
        ),
        BridgeError,
    > {
        let id = self.local_state.resolve_discussion(&account.key, target)?;
        let query = source_seq.map_or_else(
            || "limit=0".to_owned(),
            |seq| format!("limit=1&after_seq={}", seq.saturating_sub(1)),
        );
        let snapshot: veon_protocol::RoomSnapshotPayload = self
            .get_server_json(
                account,
                &format!("/api/v1/rooms/{id}?omit_attachment_data=true&{query}"),
            )
            .await?;
        if snapshot.room.id != id
            || snapshot.room.state == veon_protocol::RoomState::Archived
            || !snapshot.participants.iter().any(|p| {
                p.owner_user_id == account.user_id
                    && p.kind == veon_protocol::ParticipantKind::Human
                    && p.status != veon_protocol::ParticipantStatus::Detached
            })
        {
            return Err(BridgeError::Internal(
                "请先核对是否仍在该群聊，或群聊是否已归档".into(),
            ));
        }
        let source = if let Some(seq) = source_seq {
            let message = snapshot
                .messages
                .into_iter()
                .find(|m| {
                    m.seq == seq
                        && m.room_id == id
                        && !m.is_interrupted
                        && matches!(
                            m.kind,
                            veon_protocol::MessageKind::Chat
                                | veon_protocol::MessageKind::OpeningCard
                        )
                })
                .ok_or_else(|| {
                    BridgeError::Internal("无法引用这条消息，请核对群和消息序号".into())
                })?;
            Some(Box::new(message))
        } else {
            None
        };
        Ok((Box::new(snapshot.room), source))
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

        let review = DesktopReview::New {
            request: Box::new(req),
            recommended_session_id: matched_session.map(|s| s.session_id),
        };
        self.confirm(&account, origin.as_deref(), review).await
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

    async fn message_source(
        &self,
        position: veon_protocol::MessagePosition,
    ) -> Result<veon_protocol::MessageSource, BridgeError> {
        let account = self.connected().await?;
        let veon_protocol::MessagePosition { room_id, seq } = position;
        let path = format!("/api/v1/rooms/{room_id}/messages/{seq}/source");
        self.get_server_json(&account, &path).await
    }

    async fn review(
        &self,
        req: veon_protocol::ipc::IpcReviewRequest,
    ) -> Result<IpcStageCallResponse, BridgeError> {
        let account = self.connected().await?;
        match req {
            veon_protocol::ipc::IpcReviewRequest::Invite {
                target,
                to,
                question,
                source_seq,
            } => {
                let (room, source) = self
                    .discussion_source(&account, &target, source_seq)
                    .await?;
                let review = DesktopReview::Invite {
                    room,
                    source,
                    to,
                    question: question.map(|text| scrub_outbound_text(&text).redacted_text),
                };
                self.confirm(&account, target.session_id.as_deref(), review)
                    .await
            }
            veon_protocol::ipc::IpcReviewRequest::Continue {
                target,
                content,
                source_seq,
            } => {
                let (room, source) = self
                    .discussion_source(&account, &target, source_seq)
                    .await?;
                let review = DesktopReview::Continue {
                    room,
                    source,
                    content: scrub_outbound_text(&content).redacted_text,
                };
                self.confirm(&account, target.session_id.as_deref(), review)
                    .await
            }
            veon_protocol::ipc::IpcReviewRequest::Reply {
                call_id,
                content,
                session_id,
            } => {
                let pending: Vec<RoomInvitation> = self
                    .get_server_json(&account, "/api/v1/invitations")
                    .await?;
                let invitation = pending
                    .into_iter()
                    .find(|i| i.id == call_id && i.recipient_id == account.user_id)
                    .ok_or_else(|| {
                        BridgeError::Internal("未找到该待回复邀请，请刷新收件箱".into())
                    })?;
                let review = DesktopReview::Reply {
                    invitation: Box::new(invitation),
                    content: scrub_outbound_text(&content).redacted_text,
                };
                self.confirm(&account, session_id.as_deref(), review).await
            }
        }
    }

    async fn invitation_audience(
        &self,
        id: veon_protocol::RoomInvitationId,
    ) -> Result<veon_protocol::CallAudience, BridgeError> {
        let account = self.connected().await?;
        self.get_server_json(&account, &format!("/api/v1/invitations/{id}/audience"))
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
