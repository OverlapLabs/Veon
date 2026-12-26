use std::path::PathBuf;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum BridgeError {
    #[error("session not found: {0}")]
    SessionNotFound(String),
    #[error("adapter {adapter} is unavailable: {detail}")]
    AdapterUnavailable { adapter: String, detail: String },
    #[error("sandbox denied access to path {path}: {reason}")]
    SandboxDenied { path: PathBuf, reason: String },
    #[error(
        "outbound content flagged by secret scrubber ({count} finding(s)); human review required"
    )]
    SecretDetected { count: usize },
    #[error("session has an active writer conflict: {0}")]
    ActiveWriterConflict(String),
    #[error("turn cancelled: {0}")]
    Cancelled(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("internal bridge error: {0}")]
    Internal(String),
}
