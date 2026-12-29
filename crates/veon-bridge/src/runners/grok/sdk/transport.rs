//! Minimal Connect/JSON client for the loopback sidecar. Never log handshake or RPC bodies.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use reqwest::{Client, Response, header};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::time::timeout;

use super::{Config, failed};
use crate::BridgeError;

const BANNER: &str = "cursor-sdk-bridge ready ";
const CONTROL: &str = "SdkBridgeControlService";
pub(super) const AGENT: &str = "SdkAgentService";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ready {
    schema_version: u32,
    pid: u32,
    transport: String,
    protocol: String,
    host: String,
    port: u16,
    auth_token_file: PathBuf,
}

pub(super) struct Bridge {
    child: Child,
    client: Client,
    port: u16,
    bearer: String,
}

impl Bridge {
    pub(super) async fn start(config: &Config, dir: &Path) -> Result<Self, BridgeError> {
        let mut command = Command::new(&config.binary);
        command.env_clear();
        for var in [
            "HOME",
            "PATH",
            "TMPDIR",
            "TMP",
            "TEMP",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "SYSTEMROOT",
            "WINDIR",
            "LANG",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "NO_PROXY",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        ] {
            if let Some(value) = std::env::var_os(var) {
                command.env(var, value);
            }
        }
        // Do not inherit other hosts' SDK callbacks, Node options or project settings.
        command
            .env("CURSOR_API_KEY", &config.key)
            .env("CURSOR_SDK_CLIENT_LANGUAGE", "rust")
            .args(["--host", "127.0.0.1", "--port", "0", "--workspace"])
            .arg(dir)
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let mut child = command.spawn().map_err(|_| failed())?;
        let mut lines = BufReader::new(child.stderr.take().ok_or_else(failed)?).lines();
        let ready: Ready = loop {
            let line = lines
                .next_line()
                .await
                .map_err(|_| failed())?
                .ok_or_else(failed)?;
            if let Some(data) = line.strip_prefix(BANNER) {
                break serde_json::from_str(data).map_err(|_| failed())?;
            }
        };
        if ready.schema_version != 1
            || Some(ready.pid) != child.id()
            || ready.protocol != "connect"
            || ready.transport != "tcp"
            || ready.host != "127.0.0.1"
            || ready.port == 0
        {
            return Err(failed());
        }
        // Drain diagnostics to prevent a full pipe from blocking shutdown.
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        let stat = ready
            .auth_token_file
            .symlink_metadata()
            .map_err(|_| failed())?;
        if !stat.is_file() || stat.len() > 4096 {
            return Err(failed());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if stat.permissions().mode() & 0o077 != 0 {
                return Err(failed());
            }
        }
        let token = std::fs::read_to_string(ready.auth_token_file).map_err(|_| failed())?;
        let bearer = token.trim().to_owned();
        if bearer.is_empty() || bearer.contains(char::is_whitespace) {
            return Err(failed());
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .build()
            .map_err(|_| failed())?;
        Ok(Self {
            child,
            client,
            port: ready.port,
            bearer,
        })
    }

    async fn request(
        &self,
        service: &str,
        method: &str,
        mime: &str,
        body: Vec<u8>,
    ) -> Result<Response, BridgeError> {
        // Construct the address from a validated port. Never follow a URL supplied by the child.
        let response = self
            .client
            .post(format!(
                "http://127.0.0.1:{}/sdk.v1.{service}/{method}",
                self.port
            ))
            .bearer_auth(&self.bearer)
            .header("Connect-Protocol-Version", "1")
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_ENCODING, "identity")
            .body(body)
            .send()
            .await
            .map_err(|_| failed())?;
        if matches!(response.status().as_u16(), 401 | 403) {
            return Err(super::unauthorized());
        }
        if !response.status().is_success() {
            return Err(failed());
        }
        Ok(response)
    }

    pub(super) async fn rpc(
        &self,
        service: &str,
        method: &str,
        input: Value,
    ) -> Result<Value, BridgeError> {
        let response = self
            .request(
                service,
                method,
                "application/json",
                serde_json::to_vec(&input)?,
            )
            .await?;
        response.json().await.map_err(|_| failed())
    }

    pub(super) async fn send(&self, agent: &str, prompt: &str) -> Result<Response, BridgeError> {
        let payload = serde_json::to_vec(&json!({"agentId":agent,"message":{"text":prompt}}))?;
        let mut frame = Vec::with_capacity(payload.len() + 5);
        frame.push(0);
        frame.extend_from_slice(
            &u32::try_from(payload.len())
                .map_err(|_| failed())?
                .to_be_bytes(),
        );
        frame.extend_from_slice(&payload);
        self.request(AGENT, "Send", "application/connect+json", frame)
            .await
    }

    pub(super) async fn shutdown(mut self) {
        let stop = async {
            let _ = self
                .rpc(CONTROL, "Shutdown", json!({"graceSeconds":0}))
                .await;
            self.child.wait().await
        };
        if timeout(Duration::from_secs(2), stop).await.is_err() {
            let _ = self.child.kill().await;
        }
    }
}
