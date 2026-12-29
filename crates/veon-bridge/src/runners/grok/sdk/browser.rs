//! Browser authorization belongs to Veon. Never look up Grok Build's desktop credentials.
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use super::access::valid;
use crate::{BridgeError, private_file};

const MAX_RECORD: u64 = 8192;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Grant {
    #[serde(rename = "apiKey")]
    pub key: String,
    #[serde(rename = "apiKeyExpiresAtMs")]
    expires: i64,
}

impl Grant {
    pub fn current(&self) -> bool {
        valid(&self.key) && self.expires > Utc::now().timestamp_millis()
    }
}

fn failed() -> BridgeError {
    BridgeError::Internal("未完成 Grok Build 登录，请检查网络后重试".into())
}

fn unavailable() -> BridgeError {
    BridgeError::Internal("无法访问 Veon 本机登录目录，请检查目录权限".into())
}

fn stopped() -> BridgeError {
    BridgeError::Cancelled("已取消 Grok Build 登录".into())
}

#[derive(Clone, Default)]
pub(super) struct Browser {
    root: Option<PathBuf>,
    active: Arc<Mutex<Option<CancellationToken>>>,
}

struct Attempt<'a>(&'a Browser);

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.active.lock() {
            *active = None;
        }
    }
}

impl Browser {
    pub fn new(home: &Path) -> Self {
        Self {
            root: Some(home.join(".veon").join("grok")),
            ..Self::default()
        }
    }

    fn file(&self, create: bool) -> Result<PathBuf, BridgeError> {
        let root = self.root.as_deref().ok_or_else(unavailable)?;
        if create {
            let mut dirs = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                dirs.mode(0o700);
            }
            dirs.recursive(true)
                .create(root)
                .map_err(|_| unavailable())?;
        }
        let meta = root.symlink_metadata().map_err(|_| unavailable())?;
        if !meta.is_dir() {
            return Err(unavailable());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o077 != 0 {
                return Err(unavailable());
            }
        }
        Ok(root.join("auth.json"))
    }

    pub fn load(&self) -> Option<Grant> {
        let path = self.file(false).ok()?;
        let meta = path.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_RECORD {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o077 != 0 {
                return None;
            }
        }
        serde_json::from_slice(&fs::read(path).ok()?).ok()
    }

    fn save(&self, grant: &Grant) -> Result<(), BridgeError> {
        let data = serde_json::to_string(grant).map_err(|_| failed())?;
        private_file::replace(&self.file(true)?, &data).map_err(|_| unavailable())
    }

    pub fn cancel(&self) {
        if let Ok(active) = self.active.lock()
            && let Some(token) = active.as_ref()
        {
            token.cancel();
        }
    }

    pub fn logout(&self) -> Result<(), BridgeError> {
        let active = self.active.lock().map_err(|_| failed())?;
        if let Some(token) = active.as_ref() {
            token.cancel();
        }
        if !self.root.as_ref().is_some_and(|root| root.exists()) {
            return Ok(());
        }
        match fs::remove_file(self.file(false)?) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(unavailable()),
        }
    }

    pub async fn login(&self, helper: &Path) -> Result<(), BridgeError> {
        let token = CancellationToken::new();
        {
            let mut active = self.active.lock().map_err(|_| failed())?;
            if active.is_some() {
                return Err(BridgeError::Internal(
                    "Grok Build 正在等待浏览器确认".into(),
                ));
            }
            *active = Some(token.clone());
        }
        let _attempt = Attempt(self);
        let grant = tokio::select! {
            biased;
            () = token.cancelled() => return Err(stopped()),
            result = timeout(Duration::from_secs(300), authorize(helper)) => result.map_err(|_|failed())??,
        };
        // Serialize publication against logout, even if the browser finished concurrently.
        let _active = self.active.lock().map_err(|_| failed())?;
        if token.is_cancelled() {
            return Err(stopped());
        }
        self.save(&grant)
    }
}

async fn authorize(helper: &Path) -> Result<Grant, BridgeError> {
    let dir = tempfile::tempdir().map_err(|_| failed())?;
    let mut cmd = Command::new(helper);
    cmd.env_clear();
    // Only the production SDK browser flow is supported. Do not inherit Node injection
    // options, account overrides, custom service URLs, or the user's project environment.
    for var in [
        "HOME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "LANG",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "SYSTEMROOT",
        "WINDIR",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ] {
        if let Some(value) = std::env::var_os(var) {
            cmd.env(var, value);
        }
    }
    #[cfg(unix)]
    cmd.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let mut child = cmd
        .arg("--login")
        .current_dir(dir.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| failed())?;
    let stdout = child.stdout.take().ok_or_else(failed)?;
    let mut data = Vec::new();
    let len = stdout
        .take(MAX_RECORD + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|_| failed())?;
    if len as u64 > MAX_RECORD || !child.wait().await.map_err(|_| failed())?.success() {
        return Err(failed());
    }
    // The anonymous child pipe is the only transport for the grant. Never surface payloads.
    let grant: Grant = serde_json::from_slice(&data).map_err(|_| failed())?;
    if !grant.current() {
        return Err(failed());
    }
    Ok(grant)
}

#[cfg(test)]
mod tests;
