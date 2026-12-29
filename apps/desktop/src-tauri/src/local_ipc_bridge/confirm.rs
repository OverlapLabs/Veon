use std::time::Duration;

use tauri::{Emitter, Manager};
use tokio::sync::oneshot;
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;
use veon_bridge::{BridgeError, IpcStageCallResponse};
use veon_protocol::{
    RoomInvitationId,
    ipc::{DesktopReview, StagedCallEventPayload},
};

use super::{ConnectedAccount, DesktopIpcBridge};

const CONFIRM: Duration = Duration::from_secs(120);
const DELIVERY: Duration = Duration::from_secs(25);

pub(crate) struct PendingApproval {
    account: String,
    path: String,
    shutdown: CancellationToken,
    deadline: Instant,
    started: bool,
    tx: oneshot::Sender<IpcStageCallResponse>,
}

impl PendingApproval {
    pub(crate) fn authorize(&mut self, account: &str, path: &str) -> Result<(), String> {
        if self.account != account
            || self.path != path
            || self.shutdown.is_cancelled()
            || self.tx.is_closed()
            || Instant::now() >= self.deadline
        {
            return Err("确认已失效，请回原会话重新发起".to_owned());
        }
        self.started = true;
        Ok(())
    }

    pub(crate) fn finish(self, receipt: IpcStageCallResponse) {
        let _ = self.tx.send(receipt);
    }
}

fn receipt(status: &str, message: &str) -> IpcStageCallResponse {
    IpcStageCallResponse {
        status: status.into(),
        message: message.into(),
        ..Default::default()
    }
}

impl DesktopIpcBridge {
    pub(super) async fn confirm(
        &self,
        account: &ConnectedAccount,
        origin: Option<&str>,
        review: DesktopReview,
    ) -> Result<IpcStageCallResponse, BridgeError> {
        let stage_id = RoomInvitationId::new().to_string();
        let deadline = Instant::now() + CONFIRM;
        let (tx, mut rx) = oneshot::channel();
        let path = match &review {
            DesktopReview::Reply { invitation, .. } => {
                format!("/api/v1/invitations/{}/reply", invitation.id)
            }
            DesktopReview::Invite { room, .. } => format!("/api/v1/rooms/{}/invitations", room.id),
            DesktopReview::Continue { room, .. } => {
                format!("/api/v1/rooms/{}/reviewed-replies/{stage_id}", room.id)
            }
            DesktopReview::New { .. } => "/api/v1/calls".to_owned(),
        };
        {
            let mut pending = self.pending_staged_calls.lock().await;
            if account.shutdown.is_cancelled() {
                return Ok(receipt("cancelled", "账号已断开"));
            }
            if !pending.is_empty() {
                return Ok(receipt("busy", "已有待确认的草稿，请先在 Veon 里处理"));
            }
            pending.insert(
                stage_id.clone(),
                PendingApproval {
                    account: account.key.clone(),
                    path,
                    shutdown: account.shutdown.clone(),
                    deadline,
                    started: false,
                    tx,
                },
            );
        }
        let payload = StagedCallEventPayload {
            stage_id: stage_id.clone(),
            server_url: account.base.clone(),
            user_id: account.user_id,
            expires_at: chrono::Utc::now() + CONFIRM,
            review,
        };
        if let Err(err) = self.app.emit_to("main", "veon://call-staged", &payload) {
            self.pending_staged_calls.lock().await.remove(&stage_id);
            return Err(BridgeError::Internal(format!("无法打开确认卡（{err}）")));
        }
        if let Some(window) = self.app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        let completed = tokio::select! {
            () = account.shutdown.cancelled() => None,
            res = timeout_at(deadline, &mut rx) => res.ok().and_then(Result::ok),
        };
        if let Some(response) = completed {
            return Ok(self.record_origin(account, origin, response));
        }
        let started = self
            .pending_staged_calls
            .lock()
            .await
            .get(&stage_id)
            .is_some_and(|p| p.started);
        if started
            && !account.shutdown.is_cancelled()
            && let Ok(Ok(response)) = timeout_at(deadline + DELIVERY, &mut rx).await
        {
            return Ok(self.record_origin(account, origin, response));
        }
        self.pending_staged_calls.lock().await.remove(&stage_id);
        let _ = self.app.emit_to("main", "veon://stage-ended", &stage_id);
        if started {
            Ok(receipt(
                "unconfirmed",
                "未能确认送达，请核对群记录后再决定是否重试",
            ))
        } else if account.shutdown.is_cancelled() {
            Ok(receipt("cancelled", "账号已断开，确认已取消"))
        } else {
            Ok(receipt("timeout", "确认超时，未发送"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staged_send_requires_the_original_account_route_connection_and_deadline() {
        let (tx, _rx) = oneshot::channel();
        let mut pending = PendingApproval {
            account: "a#one".into(),
            path: "/api/v1/calls".into(),
            shutdown: CancellationToken::new(),
            deadline: Instant::now() + CONFIRM,
            started: false,
            tx,
        };
        assert!(pending.authorize("a#two", "/api/v1/calls").is_err());
        assert!(pending.authorize("a#one", "/api/v1/other").is_err());
        assert!(!pending.started);
        assert!(pending.authorize("a#one", "/api/v1/calls").is_ok());
        pending.deadline = Instant::now();
        assert!(pending.authorize("a#one", "/api/v1/calls").is_err());
        pending.deadline = Instant::now() + CONFIRM;
        pending.shutdown.cancel();
        assert!(pending.authorize("a#one", "/api/v1/calls").is_err());
    }
}
