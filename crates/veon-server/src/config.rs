use std::net::SocketAddr;
use std::time::Duration;

use crate::error::ServerError;

pub const DEFAULT_TURN_LEASE_SECONDS: u64 = 120;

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
    pub turn_lease: Duration,
    pub allow_directory_lookup: bool,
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

        let lease_secs = match std::env::var("VEON_TURN_LEASE_SECONDS") {
            Ok(raw) if !raw.trim().is_empty() => raw.trim().parse::<u64>().map_err(|_| {
                ServerError::Config(format!("invalid VEON_TURN_LEASE_SECONDS: {raw}"))
            })?,
            _ => DEFAULT_TURN_LEASE_SECONDS,
        };
        if lease_secs == 0 {
            return Err(ServerError::Config(
                "VEON_TURN_LEASE_SECONDS must be at least 1".to_owned(),
            ));
        }

        let allow_directory_lookup = match std::env::var("VEON_ALLOW_DIRECTORY_LOOKUP") {
            Ok(raw) if !raw.trim().is_empty() => match raw.trim().to_ascii_lowercase().as_str() {
                "1" | "true" | "yes" | "on" => true,
                "0" | "false" | "no" | "off" => false,
                other => {
                    return Err(ServerError::Config(format!(
                        "invalid VEON_ALLOW_DIRECTORY_LOOKUP: {other} (expected true or false)"
                    )));
                }
            },
            _ => true,
        };

        Ok(Self {
            bind_addr,
            database_url,
            auth_mode,
            turn_lease: Duration::from_secs(lease_secs),
            allow_directory_lookup,
            github_client_id: std::env::var("VEON_GITHUB_CLIENT_ID")
                .ok()
                .filter(|v| !v.trim().is_empty()),
            github_client_secret: std::env::var("VEON_GITHUB_CLIENT_SECRET")
                .ok()
                .filter(|v| !v.trim().is_empty()),
        })
    }
}
