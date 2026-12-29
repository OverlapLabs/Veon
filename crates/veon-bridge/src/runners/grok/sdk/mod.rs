mod access;
mod browser;
mod stream;
#[cfg(test)]
mod tests;
mod transport;

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

pub use self::access::{GrokSdkAccess, GrokSdkStatus};
use self::transport::{AGENT, Bridge};
use crate::discovery::grok::session_uuid;
use crate::runners::process::ParsedStreamState;
use crate::{BridgeError, LocalTurnEvent};

pub(super) struct Config {
    binary: PathBuf,
    key: String,
}

fn failed() -> BridgeError {
    BridgeError::Internal("Grok Build SDK 未完成请求，请检查授权、模型与网络连接".into())
}

pub(super) fn unauthorized() -> BridgeError {
    BridgeError::AdapterUnavailable {
        adapter: "Grok Build".into(),
        detail: "请登录 Grok Build 后重试，已登录时可在设置的本地 Agent 中重新登录".into(),
    }
}

fn cancelled() -> BridgeError {
    BridgeError::Cancelled("Grok Build 已停止".into())
}

fn valid_agent(id: &str) -> bool {
    id.strip_prefix("agent-").and_then(session_uuid).is_some()
}

fn options(config: &Config, workspace: &Path) -> Value {
    // An explicitly empty tool list disables all built-ins. Never omit the tools field.
    let tools: &[&str] = if super::workspace::chat_only(workspace) {
        &[]
    } else {
        &["read", "grep", "glob", "ls"]
    };
    json!({
        "apiKey":config.key,
        "tools":{"names":tools},
        "disallowedTools":["shell","mcp","task"],
        "local":{"cwd":[workspace],"settingSources":[],"sandboxOptions":{"enabled":true},"loadParentRules":false}
    })
}

async fn select_model(bridge: &Bridge, config: &Config) -> Result<Value, BridgeError> {
    // Router is opt-in on some teams. Use server-selected Auto on accounts without Balance.
    let catalog = bridge
        .rpc(
            "SdkCursorService",
            "ListModels",
            json!({"options":{"apiKey":config.key}}),
        )
        .await?;
    let models = catalog["items"]
        .as_array()
        .filter(|items| !items.is_empty())
        .ok_or_else(failed)?;
    let balance = models
        .iter()
        .find(|m| m["id"] == "auto-smart")
        .and_then(|m| m["parameters"].as_array())
        .and_then(|params| params.iter().find(|p| p["id"] == "optimize_for"))
        .and_then(|p| p["values"].as_array())
        .is_some_and(|values| values.iter().any(|v| v["value"] == "balanced"));
    if balance {
        Ok(json!({"id":"auto-smart","params":[{"id":"optimize_for","value":"balanced"}]}))
    } else {
        Ok(json!({"id":"auto"}))
    }
}

async fn open(
    bridge: &Bridge,
    config: &Config,
    workspace: &Path,
    prior: Option<&str>,
    model: Option<Value>,
) -> Result<String, BridgeError> {
    let mut request = json!({"options":options(config,workspace)});
    if let Some(model) = model {
        request["options"]["model"] = model;
    }
    let method = if let Some(id) = prior {
        request["agentId"] = json!(id);
        "ResumeAgent"
    } else {
        request["options"]["name"] = json!("Veon");
        "CreateAgent"
    };
    let response = bridge.rpc(AGENT, method, request).await?;
    response["agentId"]
        .as_str()
        .filter(|id| valid_agent(id) && prior.is_none_or(|requested| requested == *id))
        .map(str::to_owned)
        .ok_or_else(failed)
}

async fn turn(
    bridge: &Bridge,
    agent: &str,
    prompt: &str,
    events: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
) -> Result<ParsedStreamState, BridgeError> {
    let mut reply = stream::Reply::default();
    let session_id = format!("sdk-{agent}");
    let run = async {
        events
            .send(LocalTurnEvent::SessionBound {
                session_id: session_id.clone(),
            })
            .await
            .map_err(|_| cancelled())?;
        let response = bridge.send(agent, prompt).await?;
        reply.read(response, agent, events).await
    };
    let outcome = tokio::select! {
        biased;
        () = cancel.cancelled() => Err(cancelled()),
        result = timeout(Duration::from_secs(300),run) => result.unwrap_or_else(|_|Err(failed())),
    };
    if outcome.is_err()
        && let Some(id) = reply.run
    {
        // Disconnecting from Send alone does not cancel the provider's run.
        let _ = timeout(
            Duration::from_secs(1),
            bridge.rpc(AGENT, "CancelRun", json!({"agentId":agent,"runId":id})),
        )
        .await;
    }
    Ok(ParsedStreamState {
        full_text: outcome?,
        session_id: Some(session_id),
        ..Default::default()
    })
}

pub(super) async fn run(
    config: &Config,
    workspace: &Path,
    runtime: Option<&str>,
    prompt: &str,
    events: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
) -> Result<ParsedStreamState, BridgeError> {
    let prior = runtime
        .map(|raw| {
            raw.strip_prefix("sdk-")
                .filter(|id| valid_agent(id))
                .ok_or_else(failed)
        })
        .transpose()?;
    let bridge = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(cancelled()),
        result = timeout(Duration::from_secs(20),Bridge::start(config,workspace)) => result.map_err(|_|failed())??,
    };
    let handle = tokio::select! {
        biased;
        () = cancel.cancelled() => Err(cancelled()),
        result = timeout(Duration::from_secs(30), async {
            let model = select_model(&bridge,config).await?;
            open(&bridge,config,workspace,prior,Some(model)).await
        }) => result.unwrap_or_else(|_|Err(failed())),
    };
    let result = match handle {
        Ok(agent) => {
            let answer = turn(&bridge, &agent, prompt, events, cancel).await;
            let _ = timeout(
                Duration::from_secs(1),
                bridge.rpc(AGENT, "CloseAgent", json!({"agentId":agent})),
            )
            .await;
            answer
        }
        Err(err) => Err(err),
    };
    bridge.shutdown().await;
    if cancel.is_cancelled() {
        return Err(cancelled());
    }
    let state = result?;
    if state.full_text.contains(&config.key) {
        return Err(BridgeError::SecretDetected { count: 1 });
    }
    Ok(state)
}
