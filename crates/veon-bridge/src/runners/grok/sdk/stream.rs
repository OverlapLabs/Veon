//! Connect uses a flag byte and a big-endian u32 length for each JSON envelope.
use reqwest::Response;
use serde_json::Value;
use tokio::sync::mpsc;

use super::{failed, unauthorized};
use crate::{BridgeError, LocalTurnEvent};

const MAX_FRAME: usize = 8 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Reply {
    pub run: Option<String>,
    text: Option<String>,
    done: bool,
    end: bool,
    reported: bool,
}

fn finished(value: &Value) -> bool {
    (value["status"] == "RUN_LIFECYCLE_STATUS_FINISHED" || value["status"] == 3)
        && value["errorCode"].as_str().is_none_or(str::is_empty)
}

impl Reply {
    fn bind(&mut self, expected: &str, agent: &Value, run: &Value) -> Result<(), BridgeError> {
        let id = run
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 200)
            .ok_or_else(failed)?;
        if agent != expected || self.run.as_deref().is_some_and(|prev| prev != id) {
            return Err(failed());
        }
        if self.run.is_none() {
            self.run = Some(id.to_owned());
        }
        Ok(())
    }

    fn frame(
        &mut self,
        agent: &str,
        flags: u8,
        body: &[u8],
        events: &mpsc::Sender<LocalTurnEvent>,
    ) -> Result<(), BridgeError> {
        let event: Value = serde_json::from_slice(body).map_err(|_| failed())?;
        if self.end || !event.is_object() {
            return Err(failed());
        }
        if flags == 2 {
            if event["error"]["code"] == "unauthenticated" {
                return Err(unauthorized());
            }
            if !self.done || event.get("error").is_some() {
                return Err(failed());
            }
            self.end = true;
            return Ok(());
        }
        if flags != 0 || self.done {
            return Err(failed());
        }
        if let Some(done) = event.get("done") {
            self.bind(agent, &done["agentId"], &done["runId"])?;
            if self.text.is_none() {
                return Err(failed());
            }
            self.done = true;
        } else if let Some(result) = event.get("result") {
            self.bind(agent, &result["agentId"], &result["runId"])?;
            let final_reply = &result["result"];
            self.bind(agent, &final_reply["agentId"], &final_reply["runId"])?;
            if self.text.is_some() || !finished(result) || !finished(final_reply) {
                return Err(failed());
            }
            self.text = Some(
                final_reply["result"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(failed)?
                    .to_owned(),
            );
        } else if let Some(message) = event.get("sdkMessage") {
            let payload = &message["message"];
            if payload.get("agent_id").is_some() || payload.get("run_id").is_some() {
                self.bind(agent, &payload["agent_id"], &payload["run_id"])?;
            }
            // Only a fixed status is safe before checking the complete answer for secrets.
            if !self.reported && message["type"] == "tool_call" {
                self.reported = true;
                let _ = events.try_send(LocalTurnEvent::Status {
                    status_text: "Grok Build · 正在只读核对".into(),
                    active_file: None,
                });
            }
        }
        // Empty keepalives, raw reasoning, tool output and unfamiliar SDK events are ignored.
        Ok(())
    }

    pub async fn read(
        &mut self,
        mut response: Response,
        agent: &str,
        events: &mpsc::Sender<LocalTurnEvent>,
    ) -> Result<String, BridgeError> {
        let mut buffer = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
            buffer.extend_from_slice(&chunk);
            let mut cursor = 0;
            while buffer.len() - cursor >= 5 {
                let header = &buffer[cursor..cursor + 5];
                let length =
                    u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
                if length > MAX_FRAME {
                    return Err(failed());
                }
                let end = cursor + 5 + length;
                if end > buffer.len() {
                    break;
                }
                self.frame(agent, header[0], &buffer[cursor + 5..end], events)?;
                cursor = end;
            }
            buffer.drain(..cursor);
        }
        if !self.end || !buffer.is_empty() {
            return Err(failed());
        }
        self.text.take().ok_or_else(failed)
    }
}
