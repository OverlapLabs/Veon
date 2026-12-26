use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use veon_protocol::DecisionSyncPayload;

use crate::error::BridgeError;
use crate::runners::antigravity::AntigravityAdapter;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GuiConversationSummary {
    pub id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub run_state: Option<String>,
}

/// Official Connect HTTP+JSON client for Antigravity's local `ConversationService`.
///
/// Strictly reads the documented environment variables injected by Antigravity
/// (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and optional `ANTIGRAVITY_PROJECT_ID`).
#[derive(Debug, Clone)]
pub struct ConversationServiceClient {
    base_url: String,
    csrf_token: String,
    default_project_id: Option<String>,
    http: reqwest::Client,
}

impl ConversationServiceClient {
    pub fn from_env() -> Result<Self, BridgeError> {
        let address = std::env::var("ANTIGRAVITY_LS_ADDRESS")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| BridgeError::AdapterUnavailable {
                adapter: "antigravity_gui".to_owned(),
                detail: "ANTIGRAVITY_LS_ADDRESS is not set in environment".to_owned(),
            })?;
        let csrf_token = std::env::var("ANTIGRAVITY_CSRF_TOKEN")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| BridgeError::AdapterUnavailable {
                adapter: "antigravity_gui".to_owned(),
                detail: "ANTIGRAVITY_CSRF_TOKEN is not set in environment".to_owned(),
            })?;
        let default_project_id = std::env::var("ANTIGRAVITY_PROJECT_ID")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        Self::new(&address, csrf_token, default_project_id)
    }

    pub fn new(
        address: &str,
        csrf_token: String,
        default_project_id: Option<String>,
    ) -> Result<Self, BridgeError> {
        let trimmed = address.trim().trim_end_matches('/');
        let base_url = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            trimmed.to_owned()
        } else {
            format!("http://{trimmed}")
        };
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|err| BridgeError::Internal(format!("build http client failed: {err}")))?;
        Ok(Self {
            base_url,
            csrf_token,
            default_project_id,
            http,
        })
    }

    pub async fn list_conversations(
        &self,
        page_size: u32,
    ) -> Result<Vec<GuiConversationSummary>, BridgeError> {
        let body = json!({
            "pageSize": page_size.clamp(1, 100),
            "includeArchived": false,
        });
        let resp = self.post_method("ListConversations", &body).await?;
        let items = resp
            .get("conversations")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(items
            .iter()
            .filter_map(parse_conversation_summary)
            .collect())
    }

    pub async fn create_decision_followup(
        &self,
        payload: &DecisionSyncPayload,
        decision_file: &Path,
        model: Option<&str>,
        project_id_override: Option<&str>,
    ) -> Result<GuiConversationSummary, BridgeError> {
        let project_id = project_id_override.or(self.default_project_id.as_deref());
        let mut body =
            AntigravityAdapter::build_gui_followup_request(project_id, payload, decision_file);
        if let Some(m) = model.filter(|s| !s.trim().is_empty())
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("model".to_owned(), json!(m));
        }
        let resp = self.post_method("CreateConversation", &body).await?;
        let conv = resp.get("conversation").ok_or_else(|| {
            BridgeError::Internal("CreateConversation response missing 'conversation'".to_owned())
        })?;
        parse_conversation_summary(conv).ok_or_else(|| {
            BridgeError::Internal("CreateConversation response missing conversation id".to_owned())
        })
    }

    pub async fn delete_conversation(&self, conversation_id: &str) -> Result<(), BridgeError> {
        let body = json!({ "conversationId": conversation_id });
        let _ = self.post_method("DeleteConversation", &body).await?;
        Ok(())
    }

    async fn post_method(&self, method: &str, body: &Value) -> Result<Value, BridgeError> {
        let url = format!("{}/product.v1.ConversationService/{method}", self.base_url);
        let response = self
            .http
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Connect-Protocol-Version", "1")
            .header("x-antigravity-csrf-token", &self.csrf_token)
            .json(body)
            .send()
            .await
            .map_err(|err| {
                BridgeError::Internal(format!(
                    "ConversationService/{method} request failed: {err}"
                ))
            })?;

        let status = response.status();
        let text = response.text().await.map_err(|err| {
            BridgeError::Internal(format!(
                "ConversationService/{method} read body failed: {err}"
            ))
        })?;

        if !status.is_success() {
            return Err(BridgeError::Internal(format!(
                "ConversationService/{method} returned HTTP {status}: {text}"
            )));
        }

        serde_json::from_str(&text).map_err(BridgeError::Serde)
    }
}

fn parse_conversation_summary(val: &Value) -> Option<GuiConversationSummary> {
    let id = val.get("id")?.as_str()?.to_owned();
    let title = val
        .pointer("/annotations/title")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| val.pointer("/state/summary").and_then(Value::as_str))
        .unwrap_or_default()
        .to_owned();
    let project_id = val
        .pointer("/metadata/projectId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let run_state = val
        .pointer("/state/runState")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some(GuiConversationSummary {
        id,
        title,
        project_id,
        run_state,
    })
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use veon_protocol::{DecisionId, ParticipantId, RoomId, SessionAttachMode};

    use super::*;

    #[tokio::test]
    async fn sends_connect_headers_and_parses_created_conversation()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;

        let server = tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return String::new();
            };
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let resp_body = r#"{"conversation":{"id":"conv-new-99","metadata":{"projectId":"proj-abc"},"annotations":{"title":"Veon Decision"},"state":{"runState":"RUN_STATE_RUNNING"}}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            req
        });

        let client = ConversationServiceClient::new(
            &addr.to_string(),
            "csrf-test-token".to_owned(),
            Some("proj-abc".to_owned()),
        )?;
        let payload = DecisionSyncPayload {
            decision_id: DecisionId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("gui-origin".to_owned()),
            attach_mode: SessionAttachMode::ForkNewSession,
            content: "Return Retry-After on 429 and add client jitter.".to_owned(),
            source_message_ids: Vec::new(),
            selected_proposals: Vec::new(),
            discussion_summary: String::new(),
            agent_conclusions: Vec::new(),
            referenced_files: Vec::new(),
            runtime_session_ref: None,
            adapter_kind: Some(veon_protocol::AdapterKind::Antigravity),
        };

        let created = client
            .create_decision_followup(
                &payload,
                Path::new("/repo/.veon/rooms/r/decision.md"),
                Some("flash_lite"),
                None,
            )
            .await?;

        assert_eq!(created.id, "conv-new-99");
        assert_eq!(created.project_id.as_deref(), Some("proj-abc"));

        let raw_req = server.await?;
        let lower = raw_req.to_ascii_lowercase();
        assert!(raw_req.starts_with("POST /product.v1.ConversationService/CreateConversation"));
        assert!(lower.contains("connect-protocol-version: 1"));
        assert!(lower.contains("x-antigravity-csrf-token: csrf-test-token"));
        assert!(raw_req.contains("Retry-After"));
        Ok(())
    }
}
