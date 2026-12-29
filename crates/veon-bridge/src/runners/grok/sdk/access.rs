use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use serde::Serialize;
use serde_json::json;
use tokio::time::timeout;

use super::browser::{Browser, Grant};
use super::transport::Bridge;
use super::{Config, failed, unauthorized};
use crate::BridgeError;

/// Shared by a registry and its adapters. Never expose credentials to IPC or logs.
#[derive(Clone, Default)]
pub struct GrokSdkAccess {
    session: Arc<RwLock<Option<String>>>,
    browser: Browser,
}

#[derive(Serialize)]
pub struct GrokSdkStatus {
    pub installed: bool,
    #[serde(flatten)]
    pub browser: BrowserStatus,
    pub authorized: bool,
    pub source: Option<&'static str>,
}

#[derive(Serialize)]
pub struct BrowserStatus {
    pub browser_available: bool,
    pub browser_connected: bool,
}

fn binary() -> Option<PathBuf> {
    executable("VEON_GROK_SDK_BIN", "cursor-sdk-bridge")
}

fn login_helper() -> Option<PathBuf> {
    executable("VEON_GROK_LOGIN_BIN", "veon-grok-login")
}

fn executable(env: &str, name: &str) -> Option<PathBuf> {
    // Do not search PATH or the project directory for a program receiving the API key.
    let path = match std::env::var_os(env) {
        Some(value) => PathBuf::from(value),
        None => std::env::current_exe()
            .ok()?
            .parent()?
            .join(format!("{name}{}", std::env::consts::EXE_SUFFIX)),
    };
    if !path.is_absolute() || !path.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.metadata().ok()?.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(path)
}

pub(super) fn valid(key: &str) -> bool {
    !key.is_empty() && key.len() <= 4096 && key.bytes().all(|b| b.is_ascii_graphic())
}

impl GrokSdkAccess {
    pub fn with_home(home: &Path) -> Self {
        Self {
            browser: Browser::new(home),
            ..Self::default()
        }
    }

    pub async fn login(&self) -> Result<GrokSdkStatus, BridgeError> {
        let helper = login_helper()
            .filter(|_| binary().is_some())
            .ok_or_else(failed)?;
        self.browser.login(&helper).await?;
        Ok(self.status())
    }

    pub fn cancel_login(&self) {
        self.browser.cancel();
    }

    pub fn logout(&self) -> Result<GrokSdkStatus, BridgeError> {
        self.browser.logout()?;
        Ok(self.status())
    }

    fn key(&self, grant: Option<Grant>) -> Option<(String, &'static str)> {
        if let Some(key) = self.session.read().ok()?.as_ref() {
            return Some((key.clone(), "session"));
        }
        ["VEON_GROK_API_KEY", "CURSOR_API_KEY"]
            .into_iter()
            .filter_map(|name| std::env::var(name).ok())
            .find(|key| valid(key))
            .map(|key| (key, "environment"))
            .or_else(|| grant.filter(Grant::current).map(|g| (g.key, "browser")))
    }

    pub fn status(&self) -> GrokSdkStatus {
        let grant = self.browser.load();
        let browser_connected = grant.is_some();
        let source = self.key(grant).map(|(_, source)| source);
        GrokSdkStatus {
            installed: binary().is_some(),
            browser: BrowserStatus {
                browser_available: login_helper().is_some(),
                browser_connected,
            },
            authorized: source.is_some(),
            source,
        }
    }

    pub(in crate::runners::grok) fn config(&self) -> Option<Config> {
        Some(Config {
            binary: binary()?,
            key: self.key(self.browser.load())?.0,
        })
    }

    pub async fn set_key(&self, key: Option<String>) -> Result<GrokSdkStatus, BridgeError> {
        if let Some(candidate) = &key {
            if !valid(candidate) {
                return Err(unauthorized());
            }
            let config = Config {
                binary: binary().ok_or_else(failed)?,
                key: candidate.clone(),
            };
            // Check the user's explicit authorization without opening a project or starting a run.
            timeout(Duration::from_secs(25), verify(&config))
                .await
                .map_err(|_| failed())??;
        }
        *self.session.write().map_err(|_| failed())? = key;
        Ok(self.status())
    }
}

pub(super) async fn verify(config: &Config) -> Result<(), BridgeError> {
    let dir = tempfile::tempdir().map_err(|_| failed())?;
    let bridge = Bridge::start(config, dir.path()).await?;
    let result = bridge
        .rpc(
            "SdkCursorService",
            "Me",
            json!({"options":{"apiKey":config.key}}),
        )
        .await;
    bridge.shutdown().await;
    if result?["user"].is_object() {
        Ok(())
    } else {
        Err(unauthorized())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn access_is_scoped_to_a_registry_and_never_returns_the_key() -> Result<(), BridgeError> {
        let access = GrokSdkAccess::default();
        let copy = access.clone();
        let key = "synthetic-session-key";
        *access.session.write().map_err(|_| failed())? = Some(key.into());
        let status = copy.status();
        assert_eq!(status.source, Some("session"));
        assert!(status.authorized);
        assert!(!serde_json::to_string(&status)?.contains(key));
        assert_ne!(GrokSdkAccess::default().status().source, Some("session"));
        for invalid in ["", "bad key", "test\n", &"a".repeat(4097)] {
            assert!(access.set_key(Some(invalid.into())).await.is_err());
            assert_eq!(copy.status().source, Some("session"));
        }
        copy.set_key(None).await?;
        assert_ne!(access.status().source, Some("session"));
        Ok(())
    }
}
