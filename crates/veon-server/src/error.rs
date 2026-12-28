use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use thiserror::Error;
use uuid::Uuid;
use veon_protocol::{ErrorPayload, OrchestratorError, ProtocolErrorCode};

#[derive(Debug, Error)]
pub enum ServerError {
    #[error("configuration error: {0}")]
    Config(String),
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    RateLimited(String),
    #[error("invalid payload: {0}")]
    InvalidPayload(String),
    #[error("protocol version mismatch: expected {expected}, got {got}")]
    VersionMismatch { expected: u8, got: u8 },
    #[error("orchestrator error: {0}")]
    Orchestrator(#[from] OrchestratorError),
    #[error("not implemented yet: {0}")]
    NotImplemented(String),
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("internal server error: {0}")]
    Internal(String),
}

impl ServerError {
    pub(crate) fn stale_project() -> Self {
        Self::Conflict("项目已被修改，请刷新后重试。".to_owned())
    }

    pub fn to_protocol_payload(&self, request_id: Option<Uuid>) -> ErrorPayload {
        let (code, retryable) = match self {
            Self::Unauthorized(_) => (ProtocolErrorCode::Unauthorized, false),
            Self::Forbidden(_) => (ProtocolErrorCode::Forbidden, false),
            Self::NotFound(_) => (ProtocolErrorCode::NotFound, false),
            Self::VersionMismatch { .. } => (ProtocolErrorCode::VersionMismatch, false),
            Self::Orchestrator(OrchestratorError::RoomArchived) => {
                (ProtocolErrorCode::RoomArchived, false)
            }
            Self::Orchestrator(OrchestratorError::FloorBusy) => {
                (ProtocolErrorCode::FloorBusy, true)
            }
            Self::Orchestrator(OrchestratorError::NoEligibleAgent) => {
                (ProtocolErrorCode::AgentOffline, false)
            }
            Self::RateLimited(_) => (ProtocolErrorCode::RateLimited, true),
            Self::Conflict(_)
            | Self::InvalidPayload(_)
            | Self::Config(_)
            | Self::Orchestrator(_) => (ProtocolErrorCode::InvalidPayload, false),
            Self::NotImplemented(_) | Self::Database(_) | Self::Internal(_) => {
                (ProtocolErrorCode::Internal, true)
            }
        };

        ErrorPayload {
            code,
            message: self.to_string(),
            retryable,
            request_id,
        }
    }

    pub const fn http_status(&self) -> StatusCode {
        match self {
            Self::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            Self::Forbidden(_) => StatusCode::FORBIDDEN,
            Self::NotFound(_) => StatusCode::NOT_FOUND,
            Self::InvalidPayload(_)
            | Self::VersionMismatch { .. }
            | Self::Orchestrator(
                OrchestratorError::InvalidBudget | OrchestratorError::TurnMismatch(_),
            ) => StatusCode::BAD_REQUEST,
            Self::Conflict(_)
            | Self::Orchestrator(
                OrchestratorError::FloorBusy
                | OrchestratorError::RoomArchived
                | OrchestratorError::NoEligibleAgent,
            ) => StatusCode::CONFLICT,
            Self::RateLimited(_) => StatusCode::TOO_MANY_REQUESTS,
            Self::NotImplemented(_) => StatusCode::NOT_IMPLEMENTED,
            Self::Config(_) | Self::Database(_) | Self::Internal(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        }
    }
}

impl IntoResponse for ServerError {
    fn into_response(self) -> Response {
        let status = self.http_status();
        let payload = self.to_protocol_payload(None);
        (status, Json(payload)).into_response()
    }
}
