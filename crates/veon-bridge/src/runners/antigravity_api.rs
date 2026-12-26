use std::fs;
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
/// Reads the documented Antigravity environment variables, or the local daemon discovery file
/// when a desktop-launched process did not inherit that environment.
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

    /// Builds a client from the shell environment or Antigravity's local daemon discovery file.
    /// Desktop-launched Bridge processes generally do not inherit the environment of an
    /// Antigravity terminal, while the running language server records the same endpoint and
    /// CSRF token in `~/.gemini/antigravity/daemon/hub_<port>.json`.
    pub fn from_env_or_home(home_dir: &Path) -> Result<Self, BridgeError> {
        let env_address = std::env::var("ANTIGRAVITY_LS_ADDRESS")
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        let env_token = std::env::var("ANTIGRAVITY_CSRF_TOKEN")
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        if let (Some(address), Some(token)) = (env_address, env_token) {
            return Self::new(
                &address,
                token,
                std::env::var("ANTIGRAVITY_PROJECT_ID")
                    .ok()
                    .map(|value| value.trim().to_owned())
                    .filter(|value| !value.is_empty()),
            );
        }

        Self::from_daemon_home(home_dir)
    }

    pub(crate) fn from_daemon_home(home_dir: &Path) -> Result<Self, BridgeError> {
        let daemon_dir = home_dir.join(".gemini").join("antigravity").join("daemon");
        let Ok(entries) = fs::read_dir(&daemon_dir) else {
            return Err(BridgeError::AdapterUnavailable {
                adapter: "antigravity_gui".to_owned(),
                detail: "Antigravity ConversationService daemon discovery directory is unavailable"
                    .to_owned(),
            });
        };
        let mut candidates = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| {
                        name.starts_with("hub_")
                            && Path::new(name)
                                .extension()
                                .is_some_and(|extension| extension.eq_ignore_ascii_case("json"))
                    })
            })
            .collect::<Vec<_>>();
        candidates.sort_by_key(|path| {
            fs::metadata(path)
                .and_then(|metadata| metadata.modified())
                .ok()
        });
        for path in candidates.into_iter().rev() {
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(metadata) = serde_json::from_str::<HubDiscovery>(&raw) else {
                continue;
            };
            if metadata.http_port == 0 || metadata.csrf_token.trim().is_empty() {
                continue;
            }
            return Self::new(
                &format!("127.0.0.1:{}", metadata.http_port),
                metadata.csrf_token,
                std::env::var("ANTIGRAVITY_PROJECT_ID")
                    .ok()
                    .map(|value| value.trim().to_owned())
                    .filter(|value| !value.is_empty()),
            );
        }

        Err(BridgeError::AdapterUnavailable {
            adapter: "antigravity_gui".to_owned(),
            detail: "Antigravity ConversationService endpoint was not found in environment or daemon discovery files".to_owned(),
        })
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

#[derive(Debug, Deserialize)]
struct HubDiscovery {
    #[serde(rename = "httpPort")]
    http_port: u16,
    #[serde(rename = "csrfToken")]
    csrf_token: String,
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
            ..Default::default()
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

    #[test]
    fn reads_desktop_language_server_endpoint_from_hub_discovery_file()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let daemon_dir = dir
            .path()
            .join(".gemini")
            .join("antigravity")
            .join("daemon");
        std::fs::create_dir_all(&daemon_dir)?;
        std::fs::write(
            daemon_dir.join("hub_4567.json"),
            r#"{"pid":123,"httpsPort":0,"httpPort":4567,"csrfToken":"csrf-from-hub","lsVersion":"test","subclientType":"hub"}"#,
        )?;

        let client = ConversationServiceClient::from_daemon_home(dir.path())?;
        assert_eq!(client.base_url, "http://127.0.0.1:4567");
        assert_eq!(client.csrf_token, "csrf-from-hub");
        Ok(())
    }
}
