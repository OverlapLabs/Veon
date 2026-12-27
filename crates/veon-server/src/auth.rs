use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::Arc;

use async_trait::async_trait;
use uuid::Uuid;
use veon_protocol::UserId;

use crate::config::{AuthMode, ServerConfig};
use crate::error::ServerError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthenticatedUser {
    pub user_id: UserId,
    pub handle: String,
    pub display_name: String,
}

impl AuthenticatedUser {
    pub(crate) fn signoff_reference(&self) -> String {
        format!("{} ({})", self.display_name, self.user_id)
    }
}

#[async_trait]
pub trait AuthProvider: Send + Sync {
    fn mode(&self) -> AuthMode;
    async fn authenticate_token(&self, token: &str) -> Result<AuthenticatedUser, ServerError>;
}

/// Lightweight local development auth provider (strictly gated behind `VEON_AUTH_MODE=dev`).
///
/// Token format:
/// - `dev:<handle>`
/// - `dev:<handle>:<display_name>`
pub struct DevTokenAuthProvider;

impl DevTokenAuthProvider {
    fn deterministic_user_id(handle: &str) -> UserId {
        let mut h1 = DefaultHasher::new();
        "veon:dev:user:hi".hash(&mut h1);
        handle.hash(&mut h1);
        let hi = h1.finish();

        let mut h2 = DefaultHasher::new();
        "veon:dev:user:lo".hash(&mut h2);
        handle.hash(&mut h2);
        let lo = h2.finish();

        let mut bytes = [0u8; 16];
        bytes[..8].copy_from_slice(&hi.to_be_bytes());
        bytes[8..].copy_from_slice(&lo.to_be_bytes());
        // Mark RFC 4122 variant & version 4 layout for clean UUID formatting.
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        UserId::from_uuid(Uuid::from_bytes(bytes))
    }
}

#[async_trait]
impl AuthProvider for DevTokenAuthProvider {
    fn mode(&self) -> AuthMode {
        AuthMode::Dev
    }

    async fn authenticate_token(&self, token: &str) -> Result<AuthenticatedUser, ServerError> {
        let Some(rest) = token.strip_prefix("dev:") else {
            return Err(ServerError::Unauthorized(
                "dev auth expects token format 'dev:<handle>[:<display_name>]'".to_owned(),
            ));
        };

        let mut parts = rest.splitn(2, ':');
        let handle = parts.next().unwrap_or_default().trim();
        if handle.is_empty()
            || !handle
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return Err(ServerError::Unauthorized(
                "invalid handle in dev token".to_owned(),
            ));
        }

        let display_name = parts
            .next()
            .map(percent_decode_utf8)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| handle.to_owned());

        Ok(AuthenticatedUser {
            user_id: Self::deterministic_user_id(handle),
            handle: handle.to_owned(),
            display_name,
        })
    }
}

/// Reserved M1 GitHub OAuth + JWT provider.
pub struct GitHubOAuthProvider {
    _client_id: String,
    _client_secret: String,
}

impl GitHubOAuthProvider {
    pub fn new(client_id: String, client_secret: String) -> Self {
        Self {
            _client_id: client_id,
            _client_secret: client_secret,
        }
    }
}

#[async_trait]
impl AuthProvider for GitHubOAuthProvider {
    fn mode(&self) -> AuthMode {
        AuthMode::GitHub
    }

    async fn authenticate_token(&self, _token: &str) -> Result<AuthenticatedUser, ServerError> {
        Err(ServerError::NotImplemented(
            "GitHub OAuth token verification is scheduled for M1".to_owned(),
        ))
    }
}

pub fn build_auth_provider(config: &ServerConfig) -> Result<Arc<dyn AuthProvider>, ServerError> {
    match config.auth_mode {
        AuthMode::Dev => Ok(Arc::new(DevTokenAuthProvider)),
        AuthMode::GitHub => {
            let client_id = config.github_client_id.clone().ok_or_else(|| {
                ServerError::Config(
                    "VEON_GITHUB_CLIENT_ID is required when VEON_AUTH_MODE=github".to_owned(),
                )
            })?;
            let client_secret = config.github_client_secret.clone().ok_or_else(|| {
                ServerError::Config(
                    "VEON_GITHUB_CLIENT_SECRET is required when VEON_AUTH_MODE=github".to_owned(),
                )
            })?;
            Ok(Arc::new(GitHubOAuthProvider::new(client_id, client_secret)))
        }
    }
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

const fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn dev_token_is_deterministic_per_handle() -> Result<(), ServerError> {
        let provider = DevTokenAuthProvider;
        let first = provider.authenticate_token("dev:linxi:Lin Xi").await?;
        let second = provider.authenticate_token("dev:linxi").await?;
        assert_eq!(first.user_id, second.user_id);
        assert_eq!(first.display_name, "Lin Xi");
        assert_eq!(second.display_name, "linxi");
        Ok(())
    }

    #[tokio::test]
    async fn dev_token_decodes_percent_encoded_utf8_display_name() -> Result<(), ServerError> {
        let provider = DevTokenAuthProvider;
        let user = provider
            .authenticate_token("dev:lin:%E6%9E%97%E5%A4%95")
            .await?;
        assert_eq!(user.handle, "lin");
        assert_eq!(user.display_name, "林夕");
        Ok(())
    }

    #[tokio::test]
    async fn dev_token_rejects_malformed_input() {
        let provider = DevTokenAuthProvider;
        assert!(provider.authenticate_token("bearer xyz").await.is_err());
        assert!(
            provider
                .authenticate_token("dev:bad handle!")
                .await
                .is_err()
        );
    }
}
