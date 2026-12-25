use std::net::SocketAddr;

use crate::error::ServerError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
    Dev,
    GitHub,
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub bind_addr: SocketAddr,
    pub database_url: Option<String>,
    pub auth_mode: AuthMode,
    pub github_client_id: Option<String>,
    pub github_client_secret: Option<String>,
}

impl ServerConfig {
    pub fn from_env() -> Result<Self, ServerError> {
        let bind_raw =
            std::env::var("VEON_BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:8787".to_owned());
        let bind_addr: SocketAddr = bind_raw
            .parse()
            .map_err(|_| ServerError::Config(format!("invalid VEON_BIND_ADDR: {bind_raw}")))?;

        let database_url = std::env::var("DATABASE_URL")
            .ok()
            .filter(|v| !v.trim().is_empty());

        let auth_mode_raw = std::env::var("VEON_AUTH_MODE").unwrap_or_else(|_| "dev".to_owned());
        let auth_mode = match auth_mode_raw.to_ascii_lowercase().as_str() {
            "dev" => AuthMode::Dev,
            "github" => AuthMode::GitHub,
            other => {
                return Err(ServerError::Config(format!(
                    "unsupported VEON_AUTH_MODE: {other} (expected 'dev' or 'github')"
                )));
            }
        };

        Ok(Self {
            bind_addr,
            database_url,
            auth_mode,
            github_client_id: std::env::var("VEON_GITHUB_CLIENT_ID")
                .ok()
                .filter(|v| !v.trim().is_empty()),
            github_client_secret: std::env::var("VEON_GITHUB_CLIENT_SECRET")
                .ok()
                .filter(|v| !v.trim().is_empty()),
        })
    }
}
