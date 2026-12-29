use serde::Serialize;
use serde::de::DeserializeOwned;
use veon_protocol::{ErrorPayload, HealthResponse};

use crate::state::{DesktopState, normalize_http_url};

pub async fn check_server_health(
    http: &reqwest::Client,
    raw_url: &str,
) -> Result<HealthResponse, String> {
    let base = normalize_http_url(raw_url)?;
    let resp = http
        .get(format!("{base}/healthz"))
        .send()
        .await
        .map_err(|e| format!("failed to reach veon-server: {e}"))?;
    decode_response(resp).await
}

pub async fn get_json<T: DeserializeOwned>(state: &DesktopState, path: &str) -> Result<T, String> {
    let (base, token) = state.active_credentials().await?;
    let resp = state
        .http
        .get(format!("{base}{path}"))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    decode_response(resp).await
}

pub async fn get_bytes(state: &DesktopState, path: &str) -> Result<Vec<u8>, String> {
    let (base, token) = state.active_credentials().await?;
    let resp = state
        .http
        .get(format!("{base}{path}"))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    let status = resp.status();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("failed to read server response: {e}"))?;
    if !status.is_success() {
        if let Ok(err) = serde_json::from_slice::<ErrorPayload>(&bytes) {
            return Err(err.message);
        }
        let body_text = String::from_utf8_lossy(&bytes);
        return Err(format!("server returned HTTP {status}: {body_text}"));
    }
    Ok(bytes.to_vec())
}

pub async fn post_json<Req: Serialize + Sync, Res: DeserializeOwned>(
    state: &DesktopState,
    path: &str,
    body: &Req,
) -> Result<Res, String> {
    post_with_approval(state, path, body, None).await
}

pub async fn post_with_approval<Req: Serialize + Sync, Res: DeserializeOwned>(
    state: &DesktopState,
    path: &str,
    body: &Req,
    approval_id: Option<&str>,
) -> Result<Res, String> {
    post_with_receipt(state, path, body, approval_id, None, None).await
}

pub async fn post_for_account<Req: Serialize + Sync, Res: DeserializeOwned>(
    state: &DesktopState,
    account: &str,
    path: &str,
    body: &Req,
) -> Result<Res, String> {
    post_with_receipt(state, path, body, None, None, Some(account)).await
}

pub async fn post_dispatch(
    state: &DesktopState,
    body: &veon_protocol::CreateCallRequest,
    approval_id: Option<&str>,
    account: &str,
) -> Result<veon_protocol::CreateCallResponse, String> {
    let receipt = body
        .creation_id
        .map(|id| format!("/api/v1/calls/creations/{id}"));
    post_with_receipt(
        state,
        "/api/v1/calls",
        body,
        approval_id,
        receipt.as_deref(),
        Some(account),
    )
    .await
}

async fn post_with_receipt<Req: Serialize + Sync, Res: DeserializeOwned>(
    state: &DesktopState,
    path: &str,
    body: &Req,
    approval_id: Option<&str>,
    receipt: Option<&str>,
    account: Option<&str>,
) -> Result<Res, String> {
    let (base, token) = if approval_id.is_some() || account.is_some() {
        let guard = state.session.read().await;
        let active = guard.as_ref().ok_or("已断开连接")?;
        let key = active.account_key()?;
        if account.is_some_and(|expected| key != expected) {
            return Err("账号已切换，请重新确认".into());
        }
        if let Some(id) = approval_id {
            state
                .pending_staged_calls
                .lock()
                .await
                .get_mut(id)
                .ok_or("确认已结束，请回原会话重新发起")?
                .authorize(&key, path)?;
        }
        (active.server_http_url.clone(), active.token.clone())
    } else {
        state.active_credentials().await?
    };
    let response = state
        .http
        .post(format!("{base}{path}"))
        .bearer_auth(&token)
        .json(body)
        .send()
        .await;
    let result = match response {
        Ok(resp)
            if resp.status().is_client_error()
                && resp.status() != reqwest::StatusCode::REQUEST_TIMEOUT =>
        {
            return decode_response(resp).await;
        }
        Ok(resp) => decode_response(resp).await,
        Err(e) => Err(format!("request failed: {e}")),
    };
    let Some(read) = receipt.filter(|_| result.is_err()) else {
        return result;
    };
    // Keep the exact credentials captured at approval. Recovery is read-only.
    if let Ok(resp) = state
        .http
        .get(format!("{base}{read}"))
        .timeout(std::time::Duration::from_secs(6))
        .bearer_auth(&token)
        .send()
        .await
        && let Ok(Some(sent)) = decode_response::<Option<Res>>(resp).await
    {
        return Ok(sent);
    }
    Err("暂时无法确认是否送达。请核对群聊列表，原样重试不会重复建群。".into())
}

pub async fn patch_json<Req: Serialize + Sync, Res: DeserializeOwned>(
    state: &DesktopState,
    path: &str,
    body: &Req,
) -> Result<Res, String> {
    let (base, token) = state.active_credentials().await?;
    let resp = state
        .http
        .patch(format!("{base}{path}"))
        .bearer_auth(&token)
        .json(body)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    decode_response(resp).await
}

pub async fn post_empty<Res: DeserializeOwned>(
    state: &DesktopState,
    path: &str,
) -> Result<Res, String> {
    let (base, token) = state.active_credentials().await?;
    let resp = state
        .http
        .post(format!("{base}{path}"))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    decode_response(resp).await
}

pub async fn delete_json<Res: DeserializeOwned>(
    state: &DesktopState,
    path: &str,
) -> Result<Res, String> {
    let (base, token) = state.active_credentials().await?;
    let resp = state
        .http
        .delete(format!("{base}{path}"))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    decode_response(resp).await
}

async fn decode_response<T: DeserializeOwned>(resp: reqwest::Response) -> Result<T, String> {
    let status = resp.status();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("failed to read server response: {e}"))?;
    if !status.is_success() {
        if let Ok(err) = serde_json::from_slice::<ErrorPayload>(&bytes) {
            return Err(err.message);
        }
        let body_text = String::from_utf8_lossy(&bytes);
        return Err(format!("server returned HTTP {status}: {body_text}"));
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("failed to parse server json: {e}"))
}
