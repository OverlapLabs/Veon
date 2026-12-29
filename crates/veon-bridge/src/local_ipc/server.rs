use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio::time::timeout;
use veon_protocol::CallOutcomeResponse;

use super::{
    DesktopIpcDescriptor, IpcCallOutcomeRequest, IpcCallStatusResponse, IpcFindPeopleRequest,
    IpcFindPeopleResponse, IpcStageCallRequest, IpcStageCallResponse, generate_ipc_token,
    write_ipc_descriptor,
};
use crate::error::BridgeError;

const MAX_BODY_BYTES: usize = 256 * 1024;
const MAX_HEADER_LINES: usize = 64;
const READ_TIMEOUT: Duration = Duration::from_secs(10);

#[async_trait]
pub trait LocalIpcHandler: Send + Sync + 'static {
    async fn find_people(
        &self,
        req: IpcFindPeopleRequest,
    ) -> Result<IpcFindPeopleResponse, BridgeError>;
    async fn stage_call(
        &self,
        req: IpcStageCallRequest,
    ) -> Result<IpcStageCallResponse, BridgeError>;
    async fn call_outcome(
        &self,
        req: IpcCallOutcomeRequest,
    ) -> Result<CallOutcomeResponse, BridgeError>;
    async fn room_outcome(
        &self,
        _target: veon_protocol::ipc::IpcRoomTarget,
    ) -> Result<veon_protocol::RoomOutcomeResponse, BridgeError> {
        Err(BridgeError::Internal("当前桌面端不支持群聊回流".into()))
    }
    async fn message_source(
        &self,
        _position: veon_protocol::MessagePosition,
    ) -> Result<veon_protocol::MessageSource, BridgeError> {
        Err(BridgeError::Internal("请升级桌面端后再查看原文".into()))
    }
    async fn review(
        &self,
        _req: veon_protocol::ipc::IpcReviewRequest,
    ) -> Result<IpcStageCallResponse, BridgeError> {
        Err(BridgeError::Internal("请升级桌面端后重试".into()))
    }
    async fn invitation_audience(
        &self,
        _id: veon_protocol::RoomInvitationId,
    ) -> Result<veon_protocol::CallAudience, BridgeError> {
        Err(BridgeError::Internal("请在桌面端核对群成员".into()))
    }
    async fn call_status(&self) -> Result<IpcCallStatusResponse, BridgeError>;
}

pub type IpcRouter = Arc<dyn LocalIpcHandler>;

pub struct LocalIpcGuard {
    descriptor_path: PathBuf,
    descriptor: DesktopIpcDescriptor,
    task: JoinHandle<()>,
}

impl LocalIpcGuard {
    pub const fn descriptor(&self) -> &DesktopIpcDescriptor {
        &self.descriptor
    }
}

impl Drop for LocalIpcGuard {
    fn drop(&mut self) {
        self.task.abort();
        let _ = fs::remove_file(&self.descriptor_path);
    }
}

/// Starts a cross-platform `127.0.0.1:0` authenticated HTTP/1.1 IPC server and writes its
/// `{ port, token, pid }` descriptor file for local MCP callers.
pub async fn start_local_ipc_server(
    handler: IpcRouter,
    descriptor_path: PathBuf,
) -> Result<LocalIpcGuard, BridgeError> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| BridgeError::Internal(format!("bind local ipc socket failed: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| BridgeError::Internal(format!("read local ipc addr failed: {e}")))?
        .port();
    let descriptor = DesktopIpcDescriptor {
        port,
        token: generate_ipc_token(),
        pid: std::process::id(),
    };
    write_ipc_descriptor(&descriptor_path, &descriptor)?;
    let expected_auth = format!("Bearer {}", descriptor.token);

    let task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let h = Arc::clone(&handler);
            let auth = expected_auth.clone();
            tokio::spawn(async move {
                let _ = handle_connection(stream, &auth, &h).await;
            });
        }
    });

    Ok(LocalIpcGuard {
        descriptor_path,
        descriptor,
        task,
    })
}

async fn handle_connection(
    stream: TcpStream,
    expected_auth: &str,
    handler: &IpcRouter,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    let read_res = timeout(READ_TIMEOUT, reader.read_line(&mut request_line)).await;
    if read_res.is_err() || request_line.trim().is_empty() {
        return Ok(());
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    let mut auth_header = None;
    let mut content_length: usize = 0;
    for _ in 0..MAX_HEADER_LINES {
        let mut line = String::new();
        let Ok(Ok(n)) = timeout(READ_TIMEOUT, reader.read_line(&mut line)).await else {
            return Ok(());
        };
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "authorization" {
                auth_header = Some(val.to_owned());
            } else if key == "content-length" {
                content_length = val.parse::<usize>().unwrap_or(0);
            }
        }
    }

    if auth_header.as_deref() != Some(expected_auth) {
        let mut stream = reader.into_inner();
        return write_json(
            &mut stream,
            401,
            "Unauthorized",
            &json!({"error": "unauthorized"}),
        )
        .await;
    }
    if method != "POST" {
        let mut stream = reader.into_inner();
        return write_json(
            &mut stream,
            405,
            "Method Not Allowed",
            &json!({"error": "POST only"}),
        )
        .await;
    }
    if content_length > MAX_BODY_BYTES {
        let mut stream = reader.into_inner();
        return write_json(
            &mut stream,
            413,
            "Payload Too Large",
            &json!({"error": "body too large"}),
        )
        .await;
    }

    let mut body = vec![0_u8; content_length];
    if content_length > 0
        && timeout(READ_TIMEOUT, reader.read_exact(&mut body))
            .await
            .is_err()
    {
        return Ok(());
    }
    let mut stream = reader.into_inner();

    let result = dispatch(path, &body, handler).await;
    match result {
        Ok(val) => write_json(&mut stream, 200, "OK", &val).await,
        Err((code, reason, msg)) => {
            write_json(&mut stream, code, reason, &json!({"error": msg})).await
        }
    }
}

async fn dispatch(
    path: &str,
    body: &[u8],
    handler: &IpcRouter,
) -> Result<serde_json::Value, (u16, &'static str, String)> {
    match path {
        "/ipc/find-people" => {
            let req: IpcFindPeopleRequest = parse_body(body)?;
            let res = handler.find_people(req).await.map_err(|e| err_500(&e))?;
            to_val(res)
        }
        "/ipc/stage-call" => {
            let req: IpcStageCallRequest = parse_body(body)?;
            let res = handler.stage_call(req).await.map_err(|e| err_500(&e))?;
            to_val(res)
        }
        "/ipc/outcome" => {
            let req: IpcCallOutcomeRequest = parse_body(body)?;
            let res = handler.call_outcome(req).await.map_err(|e| err_500(&e))?;
            to_val(res)
        }
        "/ipc/room-outcome" => {
            let res = handler
                .room_outcome(parse_body(body)?)
                .await
                .map_err(|e| err_500(&e))?;
            to_val(res)
        }
        "/ipc/message-source" => {
            let source = handler
                .message_source(parse_body(body)?)
                .await
                .map_err(|e| err_500(&e))?;
            to_val(source)
        }
        "/ipc/review" => {
            let result = handler
                .review(parse_body(body)?)
                .await
                .map_err(|e| err_500(&e))?;
            to_val(result)
        }
        "/ipc/invitation-audience" => {
            let audience = handler
                .invitation_audience(parse_body(body)?)
                .await
                .map_err(|e| err_500(&e))?;
            to_val(audience)
        }
        "/ipc/status" => {
            let res = handler.call_status().await.map_err(|e| err_500(&e))?;
            to_val(res)
        }
        _ => Err((404, "Not Found", format!("unknown ipc route: {path}"))),
    }
}

fn parse_body<T: for<'de> serde::Deserialize<'de>>(
    body: &[u8],
) -> Result<T, (u16, &'static str, String)> {
    serde_json::from_slice(body).map_err(|e| (400, "Bad Request", format!("invalid json: {e}")))
}

fn to_val<T: serde::Serialize>(val: T) -> Result<serde_json::Value, (u16, &'static str, String)> {
    serde_json::to_value(val).map_err(|e| (500, "Internal Server Error", e.to_string()))
}

fn err_500(err: &BridgeError) -> (u16, &'static str, String) {
    (500, "Internal Server Error", err.to_string())
}

async fn write_json(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    payload: &serde_json::Value,
) -> std::io::Result<()> {
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(&body).await?;
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_ipc::LocalIpcClient;
    use chrono::Utc;
    use tempfile::tempdir;
    use veon_protocol::{CallState, RoomId, RoomInvitationId, UserId};

    struct MockHandler;

    #[async_trait]
    impl LocalIpcHandler for MockHandler {
        async fn find_people(
            &self,
            req: IpcFindPeopleRequest,
        ) -> Result<IpcFindPeopleResponse, BridgeError> {
            Ok(IpcFindPeopleResponse {
                people: vec![super::super::IpcPerson {
                    user_id: UserId::new(),
                    handle: "zhouming".to_owned(),
                    display_name: format!("周明 ({})", req.query),
                    aliases: vec!["小周".to_owned()],
                    online: true,
                }],
            })
        }

        async fn stage_call(
            &self,
            req: IpcStageCallRequest,
        ) -> Result<IpcStageCallResponse, BridgeError> {
            Ok(IpcStageCallResponse {
                invitations: None,
                message_seq: None,
                status: "sent".to_owned(),
                call_id: Some(RoomInvitationId::new()),
                room_id: Some(RoomId::new()),
                state: Some(CallState::Ringing),
                message: format!("已呼叫 {}", req.to),
            })
        }

        async fn call_outcome(
            &self,
            _req: IpcCallOutcomeRequest,
        ) -> Result<CallOutcomeResponse, BridgeError> {
            Ok(CallOutcomeResponse {
                call_id: RoomInvitationId::new(),
                room_id: RoomId::new(),
                room_title: "分页末页".to_owned(),
                state: CallState::Joined,
                decline_note: None,
                opening_question: "返空串还是 null？".to_owned(),
                latest_decision: None,
                replies: vec![],
                recent_facts: vec!["ListPager 仅判断 null".to_owned()],
                updated_at: Utc::now(),
            })
        }

        async fn call_status(&self) -> Result<IpcCallStatusResponse, BridgeError> {
            Ok(IpcCallStatusResponse::default())
        }
    }

    #[tokio::test]
    async fn loopback_ipc_roundtrips_with_bearer_token_and_cleans_up_on_drop()
    -> Result<(), BridgeError> {
        let dir = tempdir()?;
        let desc_path = dir.path().join("desktop-ipc.json");
        let guard = start_local_ipc_server(Arc::new(MockHandler), desc_path.clone()).await?;
        assert!(desc_path.exists());

        let client = LocalIpcClient::from_path(desc_path.clone())?;
        let people = client
            .find_people(&IpcFindPeopleRequest {
                query: "小周".to_owned(),
            })
            .await?;
        assert_eq!(people.people.len(), 1);
        assert!(people.people[0].online);

        let staged = client
            .stage_call(&IpcStageCallRequest {
                to: "周明".to_owned(),
                also: vec![],
                recipient_id: None,
                title: "末页返回值".to_owned(),
                question: "客户端只在 null 停止吗？".to_owned(),
                evidence: Vec::new(),
                ask: Vec::new(),
                cwd: None,
                session_id: None,
            })
            .await?;
        assert_eq!(staged.status, "sent");

        let outcome = client
            .call_outcome(&IpcCallOutcomeRequest::default())
            .await?;
        assert_eq!(outcome.recent_facts.len(), 1);

        drop(guard);
        assert!(!desc_path.exists());
        Ok(())
    }
}
